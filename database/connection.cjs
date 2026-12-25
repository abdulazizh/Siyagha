'use strict'
const driver = require('@journeyapps/sqlcipher')
const { randomBytes, randomUUID, createHash } = require('node:crypto')
const assert = require('node:assert/strict')
const { AppError } = require('../core/errors.cjs')
const { SCHEMA_VERSION, DDL } = require('./schema.cjs')
const { PERMISSIONS, ROLE_DEFS } = require('../core/permissions.cjs')
const { PRESETS, DEFAULT_FIELDS, normalize } = require('../core/labels.cjs')
const { normalizeSpec } = require('../core/invoice.cjs')

const rawKey = key => {
  assert(Buffer.isBuffer(key) && key.length === 32, 'Database key must be 32 bytes')
  return '"x\'' + key.toString('hex') + '\'' + '"'
}

function call(handle, method, ...args) {
  return new Promise((resolve, reject) => {
    handle[method](...args, function (error, result) {
      if (error) reject(error)
      else resolve(result)
    })
  })
}

function makeIface(handle) {
  const all = async (sql, params = []) => {
    const rows = await new Promise((resolve, reject) => {
      handle.all(sql, params, (error, result) => (error ? reject(error) : resolve(result)))
    })
    return rows || []
  }
  const exec = sql => call(handle, 'exec', sql)
  const run = (sql, params = []) => new Promise((resolve, reject) => {
    handle.run(sql, params, function (error) {
      if (error) reject(error)
      else resolve({ changes: this.changes, lastID: this.lastID })
    })
  })
  const get = async (sql, params = []) => (await all(sql, params))[0]
  const scalar = async (sql, params = []) => {
    const row = await get(sql, params)
    return row ? Object.values(row)[0] : undefined
  }
  return { all, get, run, exec, scalar }
}

class Database {
  constructor(handle, file, cipher) {
    this.handle = handle
    this.file = file
    this.cipher = cipher
    this.iface = makeIface(handle)
    this._queue = Promise.resolve()
    this.closed = false
  }

  static async openRaw(file, key, create = false) {
    const mode = driver.OPEN_READWRITE | (create ? driver.OPEN_CREATE : 0)
    const handle = await new Promise((resolve, reject) => {
      const db = new driver.Database(file, mode, error => (error ? reject(error) : resolve(db)))
    })
    try {
      await call(handle, 'exec', 'PRAGMA key = ' + rawKey(key))
      const iface = makeIface(handle)
      const cipher = await iface.scalar('PRAGMA cipher_version')
      assert.match(String(cipher || ''), /^\d+\./, 'SQLCipher is not available')
      await iface.scalar('SELECT count(*) FROM sqlite_master')
      await iface.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000')
      return new Database(handle, file, cipher)
    } catch (error) {
      try { await call(handle, 'close') } catch { /* ignore */ }
      throw error
    }
  }

  _enqueue(task) {
    const run = this._queue.then(task, task)
    this._queue = run.then(() => undefined, () => undefined)
    return run
  }

  read(fn) {
    return this._enqueue(async () => fn(this.iface))
  }

  tx(fn) {
    return this._enqueue(async () => {
      await this.iface.exec('BEGIN IMMEDIATE')
      try {
        const result = await fn(this.iface)
        await this.iface.exec('COMMIT')
        return result
      } catch (error) {
        try { await this.iface.exec('ROLLBACK') } catch { /* ignore rollback failure */ }
        throw error
      }
    })
  }

  async check() {
    return this.read(async q => {
      const integrity = await q.scalar('PRAGMA integrity_check')
      if (integrity !== 'ok') throw new AppError('DB_UNAVAILABLE', 'فحص سلامة قاعدة البيانات لم ينجح')
      const fk = await q.all('PRAGMA foreign_key_check')
      if (fk.length) throw new AppError('DB_UNAVAILABLE', 'توجد سجلات يتيمة في قاعدة البيانات')
      return true
    })
  }

  async close() {
    if (this.closed) return
    this.closed = true
    await this._queue
    await call(this.handle, 'close')
  }
}

async function seed(iface, now) {
  for (const permission of PERMISSIONS) {
    await iface.run('INSERT INTO permissions(code, name, group_name) VALUES (?,?,?)', [permission.code, permission.name, permission.group])
  }
  const roleIds = {}
  for (const [code, def] of Object.entries(ROLE_DEFS)) {
    const id = 'role_' + code
    roleIds[code] = id
    await iface.run('INSERT INTO roles(id, code, name, active) VALUES (?,?,?,1)', [id, code, def.name])
    for (const permission of def.permissions) {
      await iface.run('INSERT INTO role_permissions(role_id, permission_code) VALUES (?,?)', [id, permission])
    }
  }
  await iface.run('INSERT INTO karats(id, karat, name, active, sort_order) VALUES (?,?,?,1,1)', ['k21', 21, 'عيار 21'])
  await iface.run('INSERT INTO karats(id, karat, name, active, sort_order) VALUES (?,?,?,1,2)', ['k24', 24, 'عيار 24'])
  await iface.run('INSERT INTO currencies(code, name, minor_unit_scale) VALUES (?,?,0)', ['IQD', 'الدينار العراقي'])
  const categories = ['خاتم', 'طخم', 'أسوار', 'مفردات', 'مراود']
  for (let i = 0; i < categories.length; i++) {
    await iface.run('INSERT INTO categories(id, name, active, sort_order, created_at) VALUES (?,?,1,?,?)', ['cat_' + randomUUID().slice(0, 8), categories[i], i + 1, now])
  }
  const settings = [
    ['shop_name', 'محل الصياغة'],
    ['theme', 'light'],
    ['lock_minutes', '10'],
    ['logo_data_url', ''],
    ['backup_external_interval_days', '1'],
  ]
  for (const [key, value] of settings) {
    await iface.run('INSERT INTO app_settings(key, value, version) VALUES (?,?,1)', [key, value])
  }
  const preset = PRESETS[0]
  const tpl = normalize({ baseTemplateId: preset.id, name: 'الافتراضي', widthMm: preset.widthMm, heightMm: preset.heightMm, tailMm: preset.tailMm, faceCount: preset.faceCount, fields: DEFAULT_FIELDS })
  await iface.run(
    `INSERT INTO label_templates(id, name, base_template_id, width_mm, height_mm, tail_mm, face_count, layout_spec, version, is_default, active, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,1,1,1,?,?)`,
    ['tpl_default', tpl.name, tpl.baseTemplateId, tpl.widthMm, tpl.heightMm, tpl.tailMm, tpl.faceCount, JSON.stringify(tpl), now, now],
  )
  const invoiceSpec = normalizeSpec({ name: 'الفاتورة القياسية' })
  await iface.run(
    'INSERT INTO invoice_templates(id, name, kind, spec, version, is_default, active, created_at, updated_at) VALUES (?,?,?,?,1,1,1,?,?)',
    ['inv_default', invoiceSpec.name, 'DESIGN', JSON.stringify(invoiceSpec), now, now],
  )
}

// ---------------------------------------------------------------------------
// Karat migration (v1 -> v2): the CHECK constraints `karat IN (21, 24)` are
// relaxed to 1..24 by rebuilding the affected tables in place (SQLite cannot
// alter a CHECK). Foreign keys are disabled for the rebuild, data is copied
// row-for-row (identical column order), then integrity is left to db.check().
// ---------------------------------------------------------------------------
const KARAT_CHECK_TABLES = ['karats', 'jewelry_items', 'receipt_draft_lines', 'receipt_expected_totals', 'inventory_ledger', 'receipt_debt_lines']

function extractCreateTable(ddl, name) {
  const marker = `CREATE TABLE ${name} (`
  const start = ddl.indexOf(marker)
  if (start < 0) return null
  const end = ddl.indexOf('\n);', start)
  if (end < 0) return null
  return ddl.slice(start, end + 3)
}

async function migrateKarats(db, now) {
  await db.iface.exec('PRAGMA foreign_keys=OFF')
  try {
    await db.tx(async q => {
      for (const name of KARAT_CHECK_TABLES) {
        const block = extractCreateTable(DDL, name)
        if (!block) throw new AppError('DB_UNAVAILABLE', 'تعذّر ترحيل قاعدة البيانات (جدول ' + name + ')')
        const relaxed = block
          .replace(`CREATE TABLE ${name} (`, `CREATE TABLE ${name}__v2 (`)
          .replace(/karat IN \(21, 24\)/g, 'karat BETWEEN 1 AND 24')
          .replace(/source_karat IN \(21, 24\)/g, 'source_karat BETWEEN 1 AND 24')
        await q.exec(relaxed)
        await q.exec(`INSERT INTO ${name}__v2 SELECT * FROM ${name}`)
        await q.exec(`DROP TABLE ${name}`)
        await q.exec(`ALTER TABLE ${name}__v2 RENAME TO ${name}`)
      }
      // Indexes are dropped together with the rebuilt inventory_ledger.
      await q.exec('CREATE INDEX IF NOT EXISTS idx_inventory_ledger_item ON inventory_ledger(item_id, seq)')
      await q.exec('CREATE INDEX IF NOT EXISTS idx_inventory_ledger_operation ON inventory_ledger(operation_id)')
      await q.run('INSERT INTO schema_migrations(version, applied_at, checksum) VALUES (?,?,?)', [2, now, 'karat-checks-relaxed'])
    })
  } finally {
    await db.iface.exec('PRAGMA foreign_keys=ON')
  }
}

// ---------------------------------------------------------------------------
// Scrap karat migration (v2 -> v3): the owner ruled that scrap is not weight
// only — every scrap piece carries its own karat (21 in most cases). The
// weight ledger gains a mandatory karat column so the scrap balance is kept
// per karat and a melt can be checked against the expected pure output.
// ---------------------------------------------------------------------------
async function migrateScrapKarats(db, now) {
  await db.iface.exec('PRAGMA foreign_keys=OFF')
  try {
    await db.tx(async q => {
      await q.exec('ALTER TABLE scrap_lines ADD COLUMN karat INTEGER NOT NULL DEFAULT 21 CHECK (karat BETWEEN 1 AND 24)')
      await q.exec('ALTER TABLE melt_details ADD COLUMN input_karat INTEGER NOT NULL DEFAULT 21 CHECK (input_karat BETWEEN 1 AND 24)')
      const block = extractCreateTable(DDL, 'weight_ledger')
      if (!block) throw new AppError('DB_UNAVAILABLE', 'تعذّر ترحيل قاعدة البيانات (جدول weight_ledger)')
      await q.exec(block.replace('CREATE TABLE weight_ledger (', 'CREATE TABLE weight_ledger__v3 ('))
      await q.exec(
        `INSERT INTO weight_ledger__v3 (id, operation_id, bucket, karat, container_id, delta_mg, seq, posted_at, source_id)
         SELECT id, operation_id, bucket, CASE bucket WHEN 'SCRAP' THEN 21 ELSE 24 END, container_id, delta_mg, seq, posted_at, source_id FROM weight_ledger`,
      )
      await q.exec('DROP TABLE weight_ledger')
      await q.exec('ALTER TABLE weight_ledger__v3 RENAME TO weight_ledger')
      await q.exec('CREATE INDEX IF NOT EXISTS idx_weight_ledger_bucket ON weight_ledger(bucket, karat, seq)')
      await q.exec('CREATE INDEX IF NOT EXISTS idx_weight_ledger_operation ON weight_ledger(operation_id)')
      await q.run('INSERT INTO schema_migrations(version, applied_at, checksum) VALUES (?,?,?)', [3, now, 'scrap-karats'])
    })
  } finally {
    await db.iface.exec('PRAGMA foreign_keys=ON')
  }
}

// ---------------------------------------------------------------------------
// Customers migration (v3 -> v4): sales used to be anonymous. The shop now
// keeps a customer registry (name/phone/notes) and every sale may reference
// the customer it belongs to. Existing sales stay anonymous (NULL customer).
// ---------------------------------------------------------------------------
async function migrateCustomers(db, now) {
  await db.tx(async q => {
    const block = extractCreateTable(DDL, 'customers')
    if (!block) throw new AppError('DB_UNAVAILABLE', 'تعذّر ترحيل قاعدة البيانات (جدول customers)')
    await q.exec(block)
    await q.exec('CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(name)')
    await q.exec('CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone)')
    await q.exec('ALTER TABLE sale_details ADD COLUMN customer_id TEXT REFERENCES customers(id) ON DELETE RESTRICT')
    await q.run('INSERT INTO schema_migrations(version, applied_at, checksum) VALUES (?,?,?)', [4, now, 'customers'])
  })
}

// ---------------------------------------------------------------------------
// Invoice templates migration (v4 -> v5): the customer invoice gets its own
// template registry — designs saved from the invoice designer (DESIGN) and
// uploaded HTML files (HTML). A fresh default design is seeded so printing
// works out of the box.
// ---------------------------------------------------------------------------
async function migrateInvoices(db, now) {
  await db.tx(async q => {
    const block = extractCreateTable(DDL, 'invoice_templates')
    if (!block) throw new AppError('DB_UNAVAILABLE', 'تعذّر ترحيل قاعدة البيانات (جدول invoice_templates)')
    await q.exec(block)
    const spec = normalizeSpec({ name: 'الفاتورة القياسية' })
    await q.run(
      'INSERT INTO invoice_templates(id, name, kind, spec, version, is_default, active, created_at, updated_at) VALUES (?,?,?,?,1,1,1,?,?)',
      ['inv_default', spec.name, 'DESIGN', JSON.stringify(spec), now, now],
    )
    await q.run('INSERT INTO schema_migrations(version, applied_at, checksum) VALUES (?,?,?)', [5, now, 'invoice-templates'])
  })
}

// ---------------------------------------------------------------------------
// Word invoice templates migration (v5 -> v6): the customer invoice may now
// be a ready .docx file uploaded by the owner (kind DOCX), rendered with the
// sale data into a downloadable Word document. The registry table is rebuilt
// because the kind column carries a CHECK constraint.
// ---------------------------------------------------------------------------
async function migrateInvoiceWord(db, now) {
  await db.iface.exec('PRAGMA foreign_keys=OFF')
  try {
    await db.tx(async q => {
      const block = extractCreateTable(DDL, 'invoice_templates')
      if (!block) throw new AppError('DB_UNAVAILABLE', 'تعذّر ترحيل قاعدة البيانات (جدول invoice_templates)')
      const rebuilt = block
        .replace('CREATE TABLE invoice_templates (', 'CREATE TABLE invoice_templates__v6 (')
        .replace("kind TEXT NOT NULL CHECK (kind IN ('DESIGN', 'HTML'))", "kind TEXT NOT NULL CHECK (kind IN ('DESIGN', 'HTML', 'DOCX'))")
      await q.exec(rebuilt)
      await q.exec('INSERT INTO invoice_templates__v6 SELECT * FROM invoice_templates')
      await q.exec('DROP TABLE invoice_templates')
      await q.exec('ALTER TABLE invoice_templates__v6 RENAME TO invoice_templates')
      await q.run('INSERT INTO schema_migrations(version, applied_at, checksum) VALUES (?,?,?)', [6, now, 'invoice-word-templates'])
    })
  } finally {
    await db.iface.exec('PRAGMA foreign_keys=ON')
  }
}

async function initialize(db, now = new Date().toISOString()) {
  const hasTable = await db.read(q => q.scalar("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='schema_migrations'"))
  if (!hasTable) {
    await db.tx(async q => {
      await q.exec(DDL)
      await seed(q, now)
      await q.run('INSERT INTO schema_migrations(version, applied_at, checksum) VALUES (?,?,?)', [SCHEMA_VERSION, now, createHash('sha256').update(DDL).digest('hex').slice(0, 16)])
    })
    return { fresh: true, version: SCHEMA_VERSION }
  }
  const version = await db.read(q => q.scalar('SELECT max(version) FROM schema_migrations'))
  if (!version || version > SCHEMA_VERSION) {
    throw new AppError('DB_UNAVAILABLE', 'إصدار قاعدة البيانات أحدث من البرنامج. ثبّت الإصدار الأحدث.')
  }
  if (version < SCHEMA_VERSION) {
    // v1 stored only 21/24 karats through CHECK constraints; v2 relaxes them so
    // the karat list can be managed from Settings. v3 gives scrap its own
    // karat per piece and keeps the weight ledger per karat. v4 adds the
    // customer registry and links sales to customers. v5 adds the customer
    // invoice template registry (designed + uploaded templates). v6 lets the
    // registry carry uploaded Word templates (kind DOCX).
    let current = Number(version)
    if (current < 2) { await migrateKarats(db, now); current = 2 }
    if (current < 3) { await migrateScrapKarats(db, now); current = 3 }
    if (current < 4) { await migrateCustomers(db, now); current = 4 }
    if (current < 5) { await migrateInvoices(db, now); current = 5 }
    if (current < 6) { await migrateInvoiceWord(db, now); current = 6 }
    return { fresh: false, version: SCHEMA_VERSION, migrated: true }
  }
  return { fresh: false, version }
}

// Opens (or creates) the application database. `key` is a 32-byte Buffer.
async function openDatabase({ file, key, create = true, migrate = true }) {
  let db
  try {
    db = await Database.openRaw(file, key, create)
  } catch (error) {
    throw new AppError('DB_UNAVAILABLE', 'تعذّر فتح قاعدة البيانات. الملف غير موجود أو المفتاح غير صحيح.', { cause: error })
  }
  try {
    await db.read(async q => {
      const mode = await q.scalar('PRAGMA journal_mode=WAL')
      assert.equal(String(mode).toLowerCase(), 'wal')
    })
    if (migrate) await initialize(db)
    return db
  } catch (error) {
    await db.close().catch(() => {})
    if (error instanceof AppError) throw error
    throw new AppError('DB_UNAVAILABLE', 'تعذّر تجهيز قاعدة البيانات.', { cause: error })
  }
}

function generateDbKey() {
  return randomBytes(32)
}

module.exports = { Database, openDatabase, initialize, generateDbKey, rawKey, makeIface, SCHEMA_VERSION }
