import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import appPkg from '../services/app.cjs'
import connPkg from '../database/connection.cjs'

const { createApp } = appPkg
const { openDatabase, SCHEMA_VERSION } = connPkg

// MIGR-005: an installation already running schema v4 (customers, anonymous
// invoice printing) must migrate to v5: the invoice template registry appears
// with a seeded default design, and a posted sale renders to a printable
// invoice right after the migration.
describe('database migration v4 -> v5 (invoice templates)', () => {
  it('adds the template registry with a default and renders existing sales', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siyagha-migrate5-'))
    const file = path.join(dir, 'app.db')
    const dbKey = randomBytes(32)
    const clock = new Date('2026-12-15T10:00:00.000Z')
    let db = await openDatabase({ file, key: dbKey })
    const app = createApp({ db, localBackupDir: path.join(dir, 'backups'), now: () => clock, installationId: 'migrate-test' })
    const { actor: owner } = await app.auth.setup({ shopName: 'محل الترحيل', username: 'owner', displayName: 'المالك', password: 'owner-pass-1234' })
    const { addSupplier, receive, key } = await import('./helpers.mjs')
    const supplier = await addSupplier(app, owner)
    const rec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '1.000' }] })
    const sale = await app.sales.post(owner, { key: key(), lines: [{ itemId: rec.result.items[0].id, finalIqd: 120000 }] })

    // Downgrade the file back to the v4 shape: no invoice template registry.
    await db.iface.exec('PRAGMA foreign_keys=OFF')
    await db.iface.exec('DROP TABLE invoice_templates')
    await db.iface.exec('DELETE FROM schema_migrations WHERE version > 4')
    await db.iface.exec("INSERT INTO schema_migrations(version, applied_at, checksum) VALUES (4, '2026-12-15T10:00:00.000Z', 'legacy-v4')")
    await db.iface.exec('PRAGMA foreign_keys=ON')
    await db.close()

    // Reopen: the migration must run on its own and seed the default design.
    db = await openDatabase({ file, key: dbKey })
    const migrated = createApp({ db, localBackupDir: path.join(dir, 'backups'), now: () => clock, installationId: 'migrate-test' })
    try {
      const version = Number(await db.read(q => q.scalar('SELECT max(version) FROM schema_migrations')))
      expect(version).toBe(SCHEMA_VERSION)
      expect(version).toBeGreaterThanOrEqual(5)

      const { actor: owner2 } = await migrated.auth.login({ username: 'owner', password: 'owner-pass-1234' })
      const templates = await migrated.invoices.listTemplates(owner2, {})
      expect(templates.length).toBeGreaterThanOrEqual(1)
      expect(templates[0]).toMatchObject({ name: 'الفاتورة القياسية', kind: 'DESIGN', isDefault: true })

      // The sale that predates the migration still loads and prints.
      const loaded = await migrated.sales.get(owner2, { id: sale.saleId })
      expect(loaded.totalIqd).toBe(120000)
      const res = await migrated.invoices.render(owner2, { saleId: sale.saleId })
      expect(res.printHtml).toContain('فاتورة بيع')
      expect(res.printHtml).toContain('120,000 د.ع')

      // The registry keeps working after the migration: save and switch default.
      const created = await migrated.invoices.saveTemplate(owner2, { spec: { name: 'رول بعد الترحيل', paper: 'roll80' }, setDefault: true })
      const after = await migrated.invoices.listTemplates(owner2, {})
      expect(after.find(t => t.id === created.id).isDefault).toBe(true)
      expect(after.find(t => t.id === templates[0].id).isDefault).toBe(false)
    } finally {
      await db.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
