import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import appPkg from '../services/app.cjs'
import connPkg from '../database/connection.cjs'

const { createApp } = appPkg
const { openDatabase, SCHEMA_VERSION } = connPkg

// MIGR-003: an installation that already runs schema v2 (scrap was weight
// only) must migrate to v3 without losing its balances: every legacy scrap
// row becomes karat 21 and every pure-24 row keeps karat 24.
describe('database migration v2 -> v3 (scrap karat)', () => {
  it('keeps the existing balances, assigns the legacy scrap to karat 21, and stays usable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siyagha-migrate-'))
    const file = path.join(dir, 'app.db')
    const dbKey = randomBytes(32)
    const clock = new Date('2026-12-15T10:00:00.000Z')
    let db = await openDatabase({ file, key: dbKey })
    const app = createApp({ db, localBackupDir: path.join(dir, 'backups'), now: () => clock, installationId: 'migrate-test' })
    const { actor: owner } = await app.auth.setup({ shopName: 'محل الترحيل', username: 'owner', displayName: 'المالك', password: 'owner-pass-1234' })

    await app.scrap.postScrap(owner, { lines: [{ weightText: '2.000', karat: 21 }], key: 'mig-scrap' })
    await app.scrap.postPure(owner, { sourceType: 'OPENING', weightText: '1.000', key: 'mig-pure' })

    // Downgrade the file back to the v2 shape: no karat on the scrap lines, no
    // karat on the weight ledger and no input karat on the melt details.
    await db.iface.exec('PRAGMA foreign_keys=OFF')
    await db.iface.exec(`CREATE TABLE scrap_lines__v2 (
        id TEXT PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
        sequence INTEGER NOT NULL, weight_mg INTEGER NOT NULL CHECK (weight_mg > 0), UNIQUE (operation_id, sequence))`)
    await db.iface.exec('INSERT INTO scrap_lines__v2 SELECT id, operation_id, sequence, weight_mg FROM scrap_lines')
    await db.iface.exec('DROP TABLE scrap_lines')
    await db.iface.exec('ALTER TABLE scrap_lines__v2 RENAME TO scrap_lines')
    await db.iface.exec(`CREATE TABLE weight_ledger__v2 (
        id TEXT PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
        bucket TEXT NOT NULL CHECK (bucket IN ('SCRAP', 'PURE24')),
        container_id TEXT REFERENCES scrap_containers(id) ON DELETE RESTRICT,
        delta_mg INTEGER NOT NULL, seq INTEGER NOT NULL, posted_at TEXT NOT NULL, source_id TEXT)`)
    await db.iface.exec('INSERT INTO weight_ledger__v2 SELECT id, operation_id, bucket, container_id, delta_mg, seq, posted_at, source_id FROM weight_ledger')
    await db.iface.exec('DROP TABLE weight_ledger')
    await db.iface.exec('ALTER TABLE weight_ledger__v2 RENAME TO weight_ledger')
    await db.iface.exec(`CREATE TABLE melt_details__v2 (
        operation_id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE RESTRICT,
        input_mg INTEGER NOT NULL CHECK (input_mg > 0), output_mg INTEGER NOT NULL CHECK (output_mg > 0),
        loss_mg INTEGER NOT NULL CHECK (loss_mg >= 0), reason TEXT NOT NULL,
        destination TEXT NOT NULL DEFAULT 'PURE24' CHECK (destination = 'PURE24'), CHECK (input_mg = output_mg + loss_mg))`)
    await db.iface.exec('INSERT INTO melt_details__v2 SELECT operation_id, input_mg, output_mg, loss_mg, reason, destination FROM melt_details')
    await db.iface.exec('DROP TABLE melt_details')
    await db.iface.exec('ALTER TABLE melt_details__v2 RENAME TO melt_details')
    // A real v2/v3 database has no customers registry and no customer link on
    // sale_details; rebuild it without the column so the v4 step really runs.
    await db.iface.exec(`CREATE TABLE sale_details__v3 (
        operation_id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE RESTRICT,
        seller_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        currency_code TEXT NOT NULL DEFAULT 'IQD' REFERENCES currencies(code),
        total_iqd INTEGER NOT NULL CHECK (total_iqd > 0),
        notes TEXT)`)
    await db.iface.exec('INSERT INTO sale_details__v3 SELECT operation_id, seller_id, currency_code, total_iqd, notes FROM sale_details')
    await db.iface.exec('DROP TABLE sale_details')
    await db.iface.exec('ALTER TABLE sale_details__v3 RENAME TO sale_details')
    await db.iface.exec('DROP TABLE IF EXISTS customers')
    // A real v2 database has no invoice template registry either; drop it so
    // the v5 step really runs.
    await db.iface.exec('DROP TABLE IF EXISTS invoice_templates')
    await db.iface.exec('DELETE FROM schema_migrations WHERE version > 2')
    await db.iface.exec("INSERT INTO schema_migrations(version, applied_at, checksum) VALUES (2, '2026-12-15T10:00:00.000Z', 'legacy-v2')")
    await db.iface.exec('PRAGMA foreign_keys=ON')
    await db.close()

    // Reopen: the migration must run on its own and keep every balance.
    db = await openDatabase({ file, key: dbKey })
    const migrated = createApp({ db, localBackupDir: path.join(dir, 'backups'), now: () => clock, installationId: 'migrate-test' })
    try {
      const version = Number(await db.read(q => q.scalar('SELECT max(version) FROM schema_migrations')))
      expect(version).toBe(SCHEMA_VERSION)

      const ledger = await db.read(q => q.all('SELECT bucket, karat, delta_mg FROM weight_ledger ORDER BY seq'))
      expect(ledger.filter(row => row.bucket === 'SCRAP')).toEqual([{ bucket: 'SCRAP', karat: 21, delta_mg: 2000 }])
      expect(ledger.filter(row => row.bucket === 'PURE24')).toEqual([{ bucket: 'PURE24', karat: 24, delta_mg: 1000 }])

      const lines = await db.read(q => q.all('SELECT weight_mg, karat FROM scrap_lines'))
      expect(lines).toEqual([{ weight_mg: 2000, karat: 21 }])

      // The migrated balance is still usable: the owner can add and melt scrap.
      const { actor: owner2 } = await migrated.auth.login({ username: 'owner', password: 'owner-pass-1234' })
      const state = await migrated.scrap.state(owner2)
      expect(state.scrapMg).toBe(2000)
      expect(state.scrapByKarat).toEqual([{ karat: 21, name: 'عيار 21', mg: 2000 }])
      expect(state.pure24Mg).toBe(1000)

      await migrated.scrap.postScrap(owner2, { lines: [{ weightText: '1.000', karat: 21 }], key: 'mig-after' })
      const melt = await migrated.scrap.postMelt(owner2, { inputText: '3.000', outputText: '2.625', reason: '', karat: 21, key: 'mig-melt' })
      expect(melt).toMatchObject({ inputMg: 3000, outputMg: 2625, karat: 21 })
      const after = await migrated.scrap.state(owner2)
      expect(after.scrapMg).toBe(0)
      expect(after.pure24Mg).toBe(3625)
    } finally {
      await db.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
