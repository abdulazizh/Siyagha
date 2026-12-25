import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import JSZip from 'jszip'
import { describe, it, expect } from 'vitest'
import appPkg from '../services/app.cjs'
import connPkg from '../database/connection.cjs'
import { makeHarness } from './helpers.mjs'

const { createApp } = appPkg
const { openDatabase, SCHEMA_VERSION } = connPkg

async function minimalDocx() {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
  zip.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{{total}}</w:t></w:r></w:p></w:body></w:document>')
  return zip.generateAsync({ type: 'nodebuffer' })
}

// MIGR-006: an installation already running schema v5 (DESIGN + HTML invoice
// templates) must migrate to v6: the registry accepts uploaded Word templates
// (kind DOCX), and the templates saved before the migration survive it.
describe('database migration v5 -> v6 (Word invoice templates)', () => {
  it('يقبل قوالب Word بعد الترحيل ويحافظ على القوالب القديمة', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siyagha-migrate6-'))
    const file = path.join(dir, 'app.db')
    const dbKey = randomBytes(32)
    const clock = new Date('2026-12-25T10:00:00.000Z')
    let db = await openDatabase({ file, key: dbKey })
    const app = createApp({ db, localBackupDir: path.join(dir, 'backups'), now: () => clock, installationId: 'migrate-test' })
    const { actor: owner } = await app.auth.setup({ shopName: 'محل الترحيل', username: 'owner', displayName: 'المالك', password: 'owner-pass-1234' })
    const before = await app.invoices.listTemplates(owner, {})
    expect(before.length).toBeGreaterThanOrEqual(1)
    await db.close()

    // Downgrade the file back to the v5 shape: the old CHECK refused DOCX.
    db = await openDatabase({ file, key: dbKey, migrate: false })
    await db.iface.exec('PRAGMA foreign_keys=OFF')
    await db.iface.exec(`CREATE TABLE invoice_templates__v5 (
      id TEXT PRIMARY KEY, name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('DESIGN', 'HTML')),
      spec TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      is_default INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`)
    await db.iface.exec('INSERT INTO invoice_templates__v5 SELECT * FROM invoice_templates')
    await db.iface.exec('DROP TABLE invoice_templates')
    await db.iface.exec('ALTER TABLE invoice_templates__v5 RENAME TO invoice_templates')
    await db.iface.exec('DELETE FROM schema_migrations')
    await db.iface.exec("INSERT INTO schema_migrations(version, applied_at, checksum) VALUES (5, '2026-12-20T10:00:00.000Z', 'legacy-v5')")
    await db.iface.exec('PRAGMA foreign_keys=ON')
    await db.close()

    // Reopen: the migration must run on its own.
    db = await openDatabase({ file, key: dbKey })
    const migrated = createApp({ db, localBackupDir: path.join(dir, 'backups'), now: () => clock, installationId: 'migrate-test' })
    try {
      const version = Number(await db.read(q => q.scalar('SELECT max(version) FROM schema_migrations')))
      expect(version).toBe(SCHEMA_VERSION)
      expect(version).toBe(6)

      const { actor: owner2 } = await migrated.auth.login({ username: 'owner', password: 'owner-pass-1234' })
      const after = await migrated.invoices.listTemplates(owner2, {})
      expect(after.length).toBe(before.length)
      expect(after[0]).toMatchObject({ name: 'الفاتورة القياسية', kind: 'DESIGN' })

      // The rebuilt table now accepts a Word template.
      const saved = await migrated.invoices.uploadTemplate(owner2, { name: 'وورد بعد الترحيل', docx: (await minimalDocx()).toString('base64') })
      expect(saved.kind).toBe('DOCX')
      const list = await migrated.invoices.listTemplates(owner2, {})
      expect(list.find(t => t.id === saved.id).kind).toBe('DOCX')
    } finally {
      await db.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('تثبيت جديد يقبل DOCX من البداية', async () => {
    const h = await makeHarness()
    try {
      const owner = await h.setupOwner()
      const saved = await h.app.invoices.uploadTemplate(owner, { name: 'وورد تثبيت جديد', docx: (await minimalDocx()).toString('base64') })
      expect(saved.kind).toBe('DOCX')
    } finally {
      await h.close()
    }
  })
})
