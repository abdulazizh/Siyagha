import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import appPkg from '../services/app.cjs'
import connPkg from '../database/connection.cjs'

const { createApp } = appPkg
const { openDatabase, SCHEMA_VERSION } = connPkg

// MIGR-004: an installation already running schema v3 (anonymous sales) must
// migrate to v4: the customers registry appears, sale_details gains its
// customer reference, and the existing anonymous sales stay exactly as they
// were — plus a customer can be attached to a new sale after the migration.
describe('database migration v3 -> v4 (customers)', () => {
  it('adds the registry and the sale link without touching existing data', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siyagha-migrate4-'))
    const file = path.join(dir, 'app.db')
    const dbKey = randomBytes(32)
    const clock = new Date('2026-12-15T10:00:00.000Z')
    let db = await openDatabase({ file, key: dbKey })
    const app = createApp({ db, localBackupDir: path.join(dir, 'backups'), now: () => clock, installationId: 'migrate-test' })
    const { actor: owner } = await app.auth.setup({ shopName: 'محل الترحيل', username: 'owner', displayName: 'المالك', password: 'owner-pass-1234' })
    const { addSupplier, receive, key } = await import('./helpers.mjs')
    const supplier = await addSupplier(app, owner)
    const rec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '1.000' }] })
    const item = rec.result.items[0].id
    const sale = await app.sales.post(owner, { key: key(), lines: [{ itemId: item, finalIqd: 120000 }] })
    expect(sale.customer).toBe(null)

    // Downgrade the file back to the v3 shape: no customers table and no
    // customer link on sale_details (and no invoice template registry).
    await db.iface.exec('PRAGMA foreign_keys=OFF')
    await db.iface.exec('DROP TABLE customers')
    await db.iface.exec('DROP TABLE invoice_templates')
    await db.iface.exec(`CREATE TABLE sale_details__v3 (
        operation_id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE RESTRICT,
        seller_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        currency_code TEXT NOT NULL DEFAULT 'IQD' REFERENCES currencies(code),
        total_iqd INTEGER NOT NULL CHECK (total_iqd > 0),
        notes TEXT)`)
    await db.iface.exec('INSERT INTO sale_details__v3 SELECT operation_id, seller_id, currency_code, total_iqd, notes FROM sale_details')
    await db.iface.exec('DROP TABLE sale_details')
    await db.iface.exec('ALTER TABLE sale_details__v3 RENAME TO sale_details')
    await db.iface.exec('DELETE FROM schema_migrations WHERE version > 3')
    await db.iface.exec("INSERT INTO schema_migrations(version, applied_at, checksum) VALUES (3, '2026-12-15T10:00:00.000Z', 'legacy-v3')")
    await db.iface.exec('PRAGMA foreign_keys=ON')
    await db.close()

    // Reopen: the migration must run on its own and keep the existing sale.
    db = await openDatabase({ file, key: dbKey })
    const migrated = createApp({ db, localBackupDir: path.join(dir, 'backups'), now: () => clock, installationId: 'migrate-test' })
    try {
      const version = Number(await db.read(q => q.scalar('SELECT max(version) FROM schema_migrations')))
      expect(version).toBe(SCHEMA_VERSION)

      const columns = await db.read(q => q.all('PRAGMA table_info(sale_details)'))
      expect(columns.map(c => c.name)).toContain('customer_id')
      const tables = await db.read(q => q.all("SELECT name FROM sqlite_master WHERE type='table' AND name='customers'"))
      expect(tables).toHaveLength(1)

      // The anonymous sale survived untouched and still loads without a customer.
      const { actor: owner2 } = await migrated.auth.login({ username: 'owner', password: 'owner-pass-1234' })
      const loaded = await migrated.sales.get(owner2, { id: sale.saleId })
      expect(loaded.customer).toBe(null)
      expect(loaded.totalIqd).toBe(120000)

      // The registry works end to end on the migrated file.
      const customer = await migrated.customers.save(owner2, { name: 'مها رشيد', phone: '07700112233' })
      expect(customer.customerCode).toBe('CUS-000001')
      const rec2 = await receive(migrated, owner2, { supplierId: supplier.id, lines: [{ karat: 21, gross: '0.500' }] })
      const sale2 = await migrated.sales.post(owner2, {
        key: key(), lines: [{ itemId: rec2.result.items[0].id, finalIqd: 90000 }], customerId: customer.id,
      })
      expect(sale2.customer).toMatchObject({ id: customer.id, name: 'مها رشيد' })
      const history = await migrated.customers.history(owner2, { id: customer.id })
      expect(history.sales.map(s => s.number)).toEqual([sale2.number])
      expect(history.totalIqd).toBe(90000)

      // Foreign keys still guard the link.
      await expect(db.read(q => q.run('DELETE FROM customers WHERE id = ?', [customer.id]))).rejects.toThrow()
    } finally {
      await db.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
