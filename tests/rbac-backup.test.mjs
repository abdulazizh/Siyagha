import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { describe, it, expect, afterEach } from 'vitest'
import { makeHarness, addSupplier, receive, key, expectCode } from './helpers.mjs'
import backupInfra from '../infrastructure/backup.cjs'
import connPkg from '../database/connection.cjs'

const { inspectBackupFile } = backupInfra
const { Database } = connPkg
const harnesses = []
async function harness(opts) { const h = await makeHarness(opts); harnesses.push(h); return h }
afterEach(async () => { while (harnesses.length) await harnesses.pop().close() })

describe('authentication and lockout', () => {
  it('requires first-run setup once, enforces 8-char passwords, and locks for 5 minutes after 5 failures', async () => {
    const h = await harness()
    const app = h.app
    expect(await app.auth.status()).toMatchObject({ setupRequired: true })
    await expectCode(app.auth.setup({ shopName: 'محل', username: 'owner', password: 'short' }), 'INVALID_INPUT')
    await expectCode(app.auth.setup({ shopName: 'محل', username: '1bad', password: 'owner-pass-1234' }), 'INVALID_INPUT')
    const setup = await app.auth.setup({ shopName: 'محل', username: 'Owner', displayName: 'المالك', password: 'owner-pass-1234' })
    expect(setup.actor.roleCodes).toEqual(['owner'])
    expect(setup.actor.permissions).toContain('dashboard.view')
    await expectCode(app.auth.setup({ shopName: 'محل', username: 'owner2', password: 'owner-pass-1234' }), 'CONFLICT')
    expect(await app.auth.status()).toMatchObject({ setupRequired: false, shopName: 'محل' })

    for (let i = 0; i < 4; i++) {
      await expectCode(app.auth.login({ username: 'owner', password: 'wrong-password' }), 'INVALID_CREDENTIALS')
    }
    await expectCode(app.auth.login({ username: 'owner', password: 'wrong-password' }), 'AUTH_LOCKED')
    // Correct password is still refused while locked, even after clock advances 4 minutes.
    h.setClock('2026-12-15T10:04:00.000Z')
    await expectCode(app.auth.login({ username: 'owner', password: 'owner-pass-1234' }), 'AUTH_LOCKED')
    h.setClock('2026-12-15T10:05:01.000Z')
    const login = await app.auth.login({ username: 'owner', password: 'owner-pass-1234' })
    expect(login.actor.username).toBe('owner')
    await expectCode(app.auth.login({ username: 'nobody', password: 'whatever-12345' }), 'INVALID_CREDENTIALS')

    // Passwords are never stored in clear text.
    const row = await h.db.read(q => q.get('SELECT password_hash FROM users WHERE username = ?', ['owner']))
    expect(row.password_hash.startsWith('scrypt$')).toBe(true)
    expect(row.password_hash).not.toContain('owner-pass-1234')
    await app.auth.changePassword(login.actor, { currentPassword: 'wrong', newPassword: 'new-owner-pass-99' })
      .then(() => { throw new Error('expected failure') }, error => expect(error.code).toBe('AUTH_REQUIRED'))
    await app.auth.changePassword(login.actor, { currentPassword: 'owner-pass-1234', newPassword: 'new-owner-pass-99' })
    await expectCode(app.auth.login({ username: 'owner', password: 'owner-pass-1234' }), 'INVALID_CREDENTIALS')
    expect((await app.auth.login({ username: 'owner', password: 'new-owner-pass-99' })).actor.username).toBe('owner')
  })
})

describe('RBAC roles, revocation and last-owner protection', () => {
  it('applies role boundaries to seller, inventory and suppliers duties', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const seller = (await h.createUser(owner, { username: 'seller1', displayName: 'بائع', roleIds: ['role_seller'] })).actor
    const stock = (await h.createUser(owner, { username: 'stock1', displayName: 'مخزون', roleIds: ['role_inventory'] })).actor
    const supply = (await h.createUser(owner, { username: 'supply1', displayName: 'موردون', roleIds: ['role_suppliers'] })).actor
    const supplier = await addSupplier(app, owner, 'المورد')

    // Supplier files: owner or suppliers manager only.
    await expectCode(app.suppliers.save(stock, { name: 'x' }), 'FORBIDDEN')
    expect((await app.suppliers.list(supply)).length).toBeGreaterThanOrEqual(1)

    // Inventory posts a receipt without fee; a fee needs receipt.fee (supplier role/owner).
    const draft = await app.receiving.create(stock, { supplierId: supplier.id, dealType: 'GOLD' })
    const cats = await app.settings.catalog(stock)
    await app.receiving.addLine(stock, { id: draft.id, categoryId: cats.categories[0].id, karat: 21, grossText: '4.000', otherText: '0' })
    await expectCode(app.receiving.setFee(stock, { id: draft.id, feeIqd: 5000 }), 'FORBIDDEN')
    // Supplier role can create with a fee and post its own fee draft (receipt.post-with-fee),
    // but cannot post a fee-less draft (no receipt.post) and inventory cannot post a fee draft.
    const feeDraft = await app.receiving.create(supply, { supplierId: supplier.id, dealType: 'GOLD', feeIqd: 5000 })
    expect((await app.receiving.get(supply, { id: feeDraft.id })).draft.feeIqd).toBe(5000)
    await app.receiving.addLine(supply, { id: feeDraft.id, categoryId: cats.categories[0].id, karat: 21, grossText: '2.000', otherText: '0' })
    await expectCode(app.receiving.post(supply, { id: draft.id, key: key() }), 'FORBIDDEN') // inventory's fee-less draft
    const feeReceipt = await app.receiving.post(supply, { id: feeDraft.id, key: key() })
    expect(feeReceipt.feeIqd).toBe(5000)
    expect(feeReceipt.debt24Mg).toBe(1750)
    // Inventory role cannot attach a fee, and posting its fee-less draft works.
    await expectCode(app.receiving.create(stock, { supplierId: supplier.id, dealType: 'GOLD', feeIqd: 1000 }), 'FORBIDDEN')
    const receipt = await app.receiving.post(stock, { id: draft.id, key: key() })
    expect(receipt.items).toHaveLength(1)

    // Seller: can search, cannot see debt or dashboard, cannot post receipts/scrap.
    const item = receipt.items[0]
    const resolved = await app.inventory.resolve(seller, { barcode: item.itemCode })
    expect(resolved.itemId).toBe(item.id)
    // Supplier debt is hidden from the seller role (null/absent, never numeric).
    expect(resolved.debt ?? null).toBeNull()
    const card = await app.inventory.getItem(seller, { itemId: item.id })
    expect(card.debt ?? null).toBeNull()
    await expectCode(app.reports.dashboard(seller), 'FORBIDDEN')
    await expectCode(app.reports.inventoryReport(seller, {}), 'FORBIDDEN')
    // Inventory role records scrap, prints labels, runs stocktake, but cannot sell, settle, reverse or view reports.
    const scrap = await app.scrap.postScrap(stock, { weights: ['1.000'], key: key() })
    expect(scrap.totalMg).toBe(1000)
    await expectCode(app.sales.post(stock, { lines: [{ itemId: item.id, finalIqd: 1000 }], key: key() }), 'FORBIDDEN')
    await expectCode(app.settlements.post(stock, { supplierId: supplier.id, pure24Text: '1.000', key: key() }), 'FORBIDDEN')
    await expectCode(app.reports.dashboard(stock), 'FORBIDDEN')
    // Supplier role can settle and return goods but cannot melt, reverse, view reports or view the dashboard.
    await app.scrap.postPure(owner, { sourceType: 'OPENING', weightText: '3.000', key: key() })
    await app.settlements.post(supply, { supplierId: supplier.id, pure24Text: '1.000', key: key() })
    await expectCode(app.scrap.postMelt(supply, { inputText: '1.000', outputText: '1.000', key: key() }), 'FORBIDDEN')
    await expectCode(app.operations.reverse(supply, { operationId: receipt.operationId, reason: 'x', reauthPassword: supply.password, key: key() }), 'FORBIDDEN')
    await expectCode(app.reports.dashboard(supply), 'FORBIDDEN')
  })

  it('limits sellers to their own sales, hides all prices, and applies permission revocation immediately', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const sellerA = (await h.createUser(owner, { username: 'sellerA', displayName: 'بائع أ', roleIds: ['role_seller'] })).actor
    const sellerB = (await h.createUser(owner, { username: 'sellerB', displayName: 'بائع ب', roleIds: ['role_seller'] })).actor
    const supplier = await addSupplier(app, owner, 'مورد')
    const { result } = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 24, gross: '1.000' }, { karat: 24, gross: '2.000' }] })
    const [item1, item2] = result.items
    const saleA = await app.sales.post(sellerA, { lines: [{ itemId: item1.id, finalIqd: 120000 }], key: key() })
    const saleB = await app.sales.post(sellerB, { lines: [{ itemId: item2.id, finalIqd: 260000 }], key: key() })
    expect((await app.sales.get(sellerA, { id: saleA.operationId })).totalIqd).toBe(120000)
    await expectCode(app.sales.get(sellerA, { id: saleB.operationId }), 'FORBIDDEN')
    const listA = await app.sales.list(sellerA, {})
    expect(listA.map(row => row.number)).toEqual([saleA.number])
    expect(JSON.stringify(listA)).not.toContain('260000')
    // Owner sees all sales with prices.
    const listOwner = await app.sales.list(owner, {})
    expect(listOwner).toHaveLength(2)
    expect(listOwner.map(row => row.totalIqd).sort((a, b) => a - b)).toEqual([120000, 260000])
    // A seller cannot see prices in item cards either.
    const card = await app.inventory.getItem(sellerA, { itemId: item2.id })
    expect(card.salesPrices).toBeUndefined()

    // Give seller A one more available piece so a sale can be attempted after revocation.
    const more = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 24, gross: '1.500' }] })
    const item3 = more.result.items[0]
    // Revoke sales.create from seller role.
    const overview = await app.access.overview(owner)
    const sellerRole = overview.roles.find(role => role.id === 'role_seller')
    const newPerms = sellerRole.permissions.filter(code => code !== 'sales.create')
    await app.access.saveRole(owner, { roleId: 'role_seller', permissionIds: newPerms, reauthPassword: owner.password })
    // Reload actor as the IPC layer does on every request: the open session immediately loses the permission.
    const refreshedA = await app.auth.loadActor(sellerA.id)
    expect(refreshedA.permissions).not.toContain('sales.create')
    await expectCode(app.sales.post(refreshedA, { lines: [{ itemId: item3.id, finalIqd: 150000 }], key: key() }), 'FORBIDDEN')
    expect((await app.inventory.getItem(owner, { itemId: item3.id })).status).toBe('AVAILABLE')
    // Seller B (same role) is equally blocked.
    const refreshedB = await app.auth.loadActor(sellerB.id)
    await expectCode(app.sales.post(refreshedB, { lines: [{ itemId: item3.id, finalIqd: 150000 }], key: key() }), 'FORBIDDEN')

    // Restore the permission: the same open session works again.
    await app.access.saveRole(owner, { roleId: 'role_seller', permissionIds: sellerRole.permissions, reauthPassword: owner.password })
    const freshA = await app.auth.loadActor(sellerA.id)
    expect(freshA.permissions).toContain('sales.create')
    const saleAgain = await app.sales.post(freshA, { lines: [{ itemId: item3.id, finalIqd: 150000 }], key: key() })
    expect(saleAgain.totalIqd).toBe(150000)

    // Deactivate seller A: loadActor returns null immediately and login is refused.
    await app.access.updateUser(owner, { userId: sellerA.id, active: false, reauthPassword: owner.password })
    expect(await app.auth.loadActor(sellerA.id)).toBeNull()
    await expectCode(app.auth.login({ username: 'sellera', password: sellerA.password }), 'FORBIDDEN')
  })

  it('never lets the owner remove access.manage from the owner role or demote the last active owner', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const overview = await app.access.overview(owner)
    const ownerRole = overview.roles.find(role => role.id === 'role_owner')
    await expectCode(app.access.saveRole(owner, {
      roleId: 'role_owner', permissionIds: ownerRole.permissions.filter(code => code !== 'access.manage'), reauthPassword: owner.password,
    }), 'FORBIDDEN')
    await expectCode(app.access.updateUser(owner, { userId: owner.id, roleIds: ['role_seller'], reauthPassword: owner.password }), 'FORBIDDEN')
    await expectCode(app.access.updateUser(owner, { userId: owner.id, active: false, reauthPassword: owner.password }), 'FORBIDDEN')
    // Missing reauth on access changes fails.
    await expectCode(app.access.updateUser(owner, { userId: owner.id, displayName: 'المالك الجديد' }), 'AUTH_REQUIRED')
    await expectCode(app.access.saveRole(owner, { roleId: 'role_owner', permissionIds: ownerRole.permissions }), 'AUTH_REQUIRED')
    // With a second owner, demoting the first is allowed.
    const second = await h.createUser(owner, { username: 'owner2', displayName: 'مالك ثان', roleIds: ['role_owner'] })
    const updated = await app.access.updateUser(owner, { userId: owner.id, roleIds: ['role_seller'], reauthPassword: owner.password })
    expect(updated.roleIds).toEqual(['role_seller'])
    // Now owner2 is the last admin and cannot be demoted.
    const owner2Fresh = await app.auth.loadActor(second.userId)
    await expectCode(app.access.updateUser(owner2Fresh, { userId: second.userId, roleIds: ['role_seller'], reauthPassword: second.password }), 'FORBIDDEN')
  })
})

describe('encrypted backups: encryption, tamper detection, wrong secret, verification and restore', () => {
  it('creates a verified .sgbak, hides shop data at rest, rejects tamper and wrong secrets, and restores data intact', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner, 'مورد سري')
    const { result } = await receive(app, owner, { supplierId: supplier.id, feeIqd: 25000, lines: [{ karat: 21, gross: '8.000' }, { karat: 24, gross: '4.001' }] })
    await app.scrap.postPure(owner, { sourceType: 'OPENING', weightText: '10.000', key: key() })
    const secret = 'correct horse battery staple'
    const backup = await app.backup.create(owner, { scope: 'LOCAL', secret, reason: 'اختبار' })
    expect(backup.status).toBe('VERIFIED')
    expect(backup.path.endsWith('.sgbak')).toBe(true)
    expect(backup.summary.counts).toMatchObject({ users: 1, items: 2, operations: 2 })
    expect(backup.summary.balances).toMatchObject({ availableNetMg: 12001, pure24Mg: 10000, gold24Mg: 11001, feeIqd: 25000 })

    const raw = fs.readFileSync(backup.path)
    // Package is encrypted: no SQLite header and none of the plaintext business data appears in it.
    expect(raw.subarray(0, 6).toString('ascii')).not.toContain('SQLite')
    for (const needle of ['مورد سري', 'SALE-', 'REC-', 'supplier_code', 'owner']) {
      expect(raw.includes(Buffer.from(needle, 'utf8'))).toBe(false)
    }

    // Wrong secret is rejected without revealing anything.
    await expectCode(app.backup.verify(owner, { file: backup.path, secret: 'wrong secret value' }), 'BACKUP_INVALID')
    const verified = await app.backup.verify(owner, { file: backup.path, secret })
    expect(verified.valid).toBe(true)
    expect(verified.header.backupId).toBe(backup.backupId)

    // Flipping a single byte anywhere in the ciphertext or header must fail authentication.
    const tamperedPath = path.join(h.dir, 'tampered.sgbak')
    const tampered = Buffer.from(raw)
    tampered[tampered.length - 5] ^= 0x40
    fs.writeFileSync(tamperedPath, tampered)
    await expectCode(app.backup.verify(owner, { file: tamperedPath, secret }), 'BACKUP_INVALID')
    const headerTampered = Buffer.from(raw)
    headerTampered[20] ^= 0x01
    fs.writeFileSync(tamperedPath, headerTampered)
    await expectCode(app.backup.verify(owner, { file: tamperedPath, secret }), 'BACKUP_INVALID')
    fs.writeFileSync(tamperedPath, Buffer.from('not a backup'))
    await expectCode(app.backup.verify(owner, { file: tamperedPath, secret }), 'BACKUP_INVALID')
    await expectCode(app.backup.verify(owner, { file: path.join(h.dir, 'missing.sgbak'), secret }), 'BACKUP_INVALID')

    // History is recorded; restore preview requires owner re-authentication and reports the backup summary.
    const history = await app.backup.history(owner)
    expect(history[0]).toMatchObject({ backupId: backup.backupId, status: 'VERIFIED', scope: 'LOCAL' })
    await expectCode(app.backup.restorePreview(owner, { file: backup.path, secret, reauthPassword: 'wrong-password' }), 'AUTH_REQUIRED')
    const preview = await app.backup.restorePreview(owner, { file: backup.path, secret, reauthPassword: owner.password })
    expect(preview.preview).toBe(true)
    expect(preview.summary.balances.gold24Mg).toBe(11001)

    // Extract to a new database with a fresh random key and verify the restored data opens and balances.
    const restoredFile = path.join(h.dir, 'restored.db')
    const newKey = randomBytes(32)
    const extracted = await inspectBackupFile({ file: backup.path, secret, extractTo: restoredFile, newKey })
    expect(extracted.key.equals(newKey)).toBe(true)
    const restored = await Database.openRaw(restoredFile, newKey, false)
    try {
      expect(await restored.iface.scalar('SELECT count(*) FROM jewelry_items')).toBe(2)
      expect(await restored.iface.scalar('SELECT display_name FROM users LIMIT 1')).toBe('المالك')
      expect(Number(await restored.iface.scalar("SELECT coalesce(sum(delta_mg),0) FROM weight_ledger WHERE bucket = 'PURE24'"))).toBe(10000)
      expect(Number(await restored.iface.scalar("SELECT coalesce(sum(sl.amount_delta),0) FROM supplier_ledger sl JOIN supplier_accounts sa ON sa.id = sl.account_id WHERE sa.type = 'GOLD'"))).toBe(11001)
    } finally {
      await restored.close()
    }
    // The extracted copy is encrypted with the new key, not the backup's internal key.
    expect(fs.readFileSync(restoredFile).subarray(0, 6).toString('ascii')).not.toBe('SQLite')
  })

  it('supports automatic local backups and prunes stale files while keeping the newest good backup', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const secret = 'local-recovery-key-123'
    const first = await app.backup.createAutomatic({ secret, scope: 'LOCAL', reason: 'تلقائية' })
    expect(first.scope).toBe('LOCAL')
    expect(path.dirname(first.path)).toBe(h.localBackupDir)
    // Age the first backup beyond 24h and create a second one; the stale one is pruned, the new one kept.
    const old = new Date(Date.now() - 26 * 60 * 60 * 1000)
    fs.utimesSync(first.path, old, old)
    const second = await app.backup.createAutomatic({ secret, scope: 'LOCAL', reason: 'تلقائية' })
    expect(fs.existsSync(first.path)).toBe(false)
    expect(fs.existsSync(second.path)).toBe(true)
    const history = await app.backup.history(owner)
    expect(history.filter(row => row.status === 'VERIFIED')).toHaveLength(2)
    // External scope uses the configured external folder and requires a directory from the host.
    const ext = await app.backup.create(owner, { scope: 'EXTERNAL', secret, directory: h.externalBackupDir, reason: 'خارجية' })
    expect(ext.path.startsWith(h.externalBackupDir)).toBe(true)
    // Manual backup needs a secret of at least 8 characters and never overwrites an existing file.
    await expectCode(app.backup.create(owner, { scope: 'MANUAL', secret: 'short', directory: h.dir }), 'INVALID_INPUT')
    // Non-owner roles cannot manage backups.
    const stock = (await h.createUser(owner, { username: 'stock2', displayName: 'مخزون', roleIds: ['role_inventory'] })).actor
    await expectCode(app.backup.create(stock, { scope: 'LOCAL', secret }), 'FORBIDDEN')
    await expectCode(app.backup.history(stock), 'FORBIDDEN')
  })
})

describe('labels, reports permissions and daily close', () => {
  it('prints labels with a payload snapshot and restricts template design to the owner', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const stock = (await h.createUser(owner, { username: 'stock3', displayName: 'مخزون', roleIds: ['role_inventory'] })).actor
    const supplier = await addSupplier(app, owner, 'مورد')
    const { result } = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '5.950', other: '0.200' }] })
    const item = result.items[0]
    const before = await app.labels.listTemplates(stock)
    expect(before.presets.length).toBeGreaterThanOrEqual(5)
    expect(before.templates.length).toBeGreaterThanOrEqual(1)
    // Inventory role can print, not edit templates.
    await expectCode(app.labels.saveTemplate(stock, { name: 'x', widthMm: 50, heightMm: 25, faceCount: 1, fields: {} }), 'FORBIDDEN')
    const batch = await app.labels.createPrintBatch(stock, { itemIds: [item.id], copies: 2 })
    expect(batch.jobs).toHaveLength(1)
    expect(batch.jobs[0]).toMatchObject({ barcode: item.itemCode, copies: 2, status: 'QUEUED' })
    expect(batch.jobs[0].payload).toMatchObject({ karat: 21, net: '5.75', gross: '5.95', other: '0.2', netMg: 5750, shopName: 'محل الاختبار', copies: 2 })
    const got = await app.labels.getBatch(stock, { batchId: batch.batchId })
    expect(got.jobs[0].payload.net).toBe('5.75')
    await app.labels.updateJobStatus(stock, { jobId: batch.jobs[0].id, status: 'SENT' })
    const sent = await app.labels.getBatch(stock, { batchId: batch.batchId })
    expect(sent.jobs[0].status).toBe('SENT')
    expect(sent.jobs[0].sentAt).toBeTruthy()
    await expectCode(app.labels.updateJobStatus(stock, { jobId: batch.jobs[0].id, status: 'BOGUS' }), 'INVALID_INPUT')
    expect((await app.labels.listBatches(stock, {})).length).toBe(1)

    // Owner designs a custom template; invalid sizes are refused; version guards concurrent edits.
    const created = await app.labels.saveTemplate(owner, { name: 'قالب خاص', baseTemplateId: 'box_50x25', widthMm: 55, heightMm: 30, faceCount: 2, tailMm: 12, fields: { shopName: true, weightNet: true, barcode: true } })
    expect(created).toMatchObject({ name: 'قالب خاص', widthMm: 55, heightMm: 30, faceCount: 2, tailMm: 12, version: 1 })
    await expectCode(app.labels.saveTemplate(owner, { name: 'صغير جداً', widthMm: 10, heightMm: 30, faceCount: 1, fields: {} }), 'INVALID_INPUT')
    await expectCode(app.labels.saveTemplate(owner, { name: 'ذيل كبير', widthMm: 50, heightMm: 25, faceCount: 2, tailMm: 30, fields: {} }), 'INVALID_INPUT')
    const updated = await app.labels.saveTemplate(owner, { id: created.id, version: 1, name: 'قالب خاص 2', baseTemplateId: 'box_50x25', widthMm: 60, heightMm: 30, faceCount: 2, tailMm: 10, fields: { shopName: true, weightNet: true, barcode: true } })
    expect(updated.version).toBe(2)
    await expectCode(app.labels.saveTemplate(owner, { id: created.id, version: 1, name: 'قديم', baseTemplateId: 'box_50x25', widthMm: 60, heightMm: 30, faceCount: 2, tailMm: 10, fields: { shopName: true } }), 'STALE_VERSION')
    await app.labels.setDefault(owner, { id: created.id })
    const batch2 = await app.labels.createPrintBatch(stock, { itemIds: [item.id] })
    expect(batch2.template.id).toBe(created.id)
    expect(batch2.template.version).toBe(2)
  })

  it('restricts reports, audit and daily close to the owner, and records a daily closing snapshot', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const seller = (await h.createUser(owner, { username: 'seller9', displayName: 'بائع', roleIds: ['role_seller'] })).actor
    const supplier = await addSupplier(app, owner, 'مورد')
    const { result } = await receive(app, owner, { supplierId: supplier.id, feeIqd: 25000, lines: [{ karat: 21, gross: '8.000' }, { karat: 24, gross: '4.001' }] })
    const item = result.items.find(i => i.karat === 21)
    await app.sales.post(seller, { lines: [{ itemId: item.id, finalIqd: 480000 }], key: key() })

    for (const report of ['inventory', 'sales', 'suppliers', 'scrap', 'stocktakes', 'operations']) {
      await expectCode(app.reports.generate(seller, { report }), 'FORBIDDEN')
      const out = await app.reports.generate(owner, { report })
      expect(out.type).toBe(report)
      expect(Array.isArray(out.columns)).toBe(true)
      expect(Array.isArray(out.rows)).toBe(true)
    }
    await expectCode(app.reports.generate(owner, { report: 'unknown' }), 'INVALID_INPUT')
    await expectCode(app.reports.salesReport(owner, { from: '2026-13-40' }), 'INVALID_INPUT')
    await expectCode(app.reports.auditLogs(seller, {}), 'FORBIDDEN')
    await expectCode(app.reports.dailyClose(seller, {}), 'FORBIDDEN')
    await expectCode(app.operations.list(seller, {}), 'FORBIDDEN')

    const sales = await app.reports.generate(owner, { report: 'sales', from: '2026-12-15', to: '2026-12-15' })
    expect(sales.totals).toMatchObject({ salesCount: 1, totalIqd: 480000, totalWeightMg: 8000 })
    const outOfRange = await app.reports.generate(owner, { report: 'sales', from: '2026-12-16' })
    expect(outOfRange.totals.salesCount).toBe(0)
    const suppliersReport = await app.reports.generate(owner, { report: 'suppliers' })
    // Selling to a customer does not change what the shop owes the supplier: 7.000 g + 4.001 g and fee 25,000 remain.
    expect(suppliersReport.totals).toMatchObject({ gold24Mg: 11001, feeIqd: 25000, suppliers: 1 })
    const operationsReport = await app.reports.generate(owner, { report: 'operations' })
    expect(operationsReport.totals.count).toBe(2) // receipt + sale (supplier master data is not an operation)

    const close = await app.reports.dailyClose(owner, { notes: 'إغلاق تجريبي' })
    expect(close).toMatchObject({ businessDate: '2026-12-15', revision: 1 })
    expect(close.summary.available).toMatchObject({ count: 1, netMg: 4001 })
    expect(close.summary.todaySales).toMatchObject({ count: 1, totalIqd: 480000 })
    expect(close.summary.suppliers).toMatchObject({ gold24Mg: 11001, feeIqd: 25000 })
    const close2 = await app.reports.dailyClose(owner, {})
    expect(close2.revision).toBe(2)
    const closings = await app.reports.closings(owner)
    expect(closings).toHaveLength(2)
    // Restaurant-style audit of the sales action still exists and is searchable.
    const logs = await app.reports.auditLogs(owner, { action: 'SALE_POSTED' })
    expect(logs.length).toBeGreaterThanOrEqual(1)
  })
})
