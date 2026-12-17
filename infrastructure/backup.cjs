'use strict'
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomBytes, randomUUID, createHash, createCipheriv, createDecipheriv, scryptSync } = require('node:crypto')
const { AppError } = require('../core/errors.cjs')
const { Database, rawKey } = require('../database/connection.cjs')
const { SCHEMA_VERSION } = require('../database/schema.cjs')

const MAGIC = Buffer.from('SGBK1\n', 'ascii')
const KDF = { name: 'scrypt', N: 16384, r: 8, p: 1, keylen: 32 }

function deriveKey(secret, salt, kdf = KDF) {
  const text = String(secret ?? '')
  if (text.length < 8) throw new AppError('INVALID_INPUT', 'سر الاسترداد يجب أن يكون 8 محارف على الأقل', { field: 'secret' })
  return scryptSync(text, salt, kdf.keylen, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 64 * 1024 * 1024 })
}

async function snapshotBytes(iface, tempDir) {
  const key = randomBytes(32)
  const tmp = path.join(tempDir, 'snap-' + randomUUID() + '.db')
  const escaped = tmp.replaceAll("'", "''")
  await iface.exec(`ATTACH DATABASE '${escaped}' AS bksnap KEY ${rawKey(key)}`)
  try {
    await iface.all("SELECT sqlcipher_export('bksnap')")
  } finally {
    try { await iface.exec('DETACH DATABASE bksnap') } catch { /* ignore */ }
  }
  const bytes = fs.readFileSync(tmp)
  try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
  return { bytes, key }
}

// Must be called inside db.read(...) / db.tx(...) so the snapshot is consistent and serialized.
async function createBackupInQueue(iface, { secret, targetFile, meta = {} }) {
  const now = new Date().toISOString()
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'siyagha-bak-'))
  try {
    if (fs.existsSync(targetFile)) throw new AppError('CONFLICT', 'ملف النسخة موجود مسبقاً')
    fs.mkdirSync(path.dirname(targetFile), { recursive: true })
    const { bytes, key } = await snapshotBytes(iface, tempDir)
    if (bytes.length < 1024) throw new AppError('BACKUP_INVALID', 'لقطة قاعدة البيانات فارغة أو غير مكتملة')
    const salt = randomBytes(16)
    const iv = randomBytes(12)
    const derived = deriveKey(secret, salt)
    const digest = createHash('sha256').update(bytes).digest('hex')
    const header = {
      format: 1, backupId: meta.backupId || randomUUID(), createdAt: meta.createdAt || now,
      schemaVersion: SCHEMA_VERSION, appVersion: meta.appVersion || '0.7.0', scope: meta.scope || 'MANUAL',
      reason: meta.reason || null, digest, byteLength: bytes.length,
      kdf: { ...KDF, salt: salt.toString('hex') }, cipher: { name: 'aes-256-gcm', iv: iv.toString('hex') },
    }
    const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
    const cipher = createCipheriv('aes-256-gcm', derived, iv)
    cipher.setAAD(headerBytes)
    const plaintext = Buffer.concat([key, bytes])
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()
    const len = Buffer.alloc(4)
    len.writeUInt32LE(headerBytes.length, 0)
    const out = Buffer.concat([MAGIC, len, headerBytes, tag, ciphertext])
    const tmp = targetFile + '.tmp-' + randomUUID()
    fs.writeFileSync(tmp, out, { flag: 'wx' })
    fs.renameSync(tmp, targetFile)
    return { ...header, file: targetFile }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

function parsePackage(buffer) {
  if (buffer.length < MAGIC.length + 4 + 16 || !buffer.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new AppError('BACKUP_INVALID', 'الملف ليس حزمة نسخة احتياطية صالحة من صياغة')
  }
  let offset = MAGIC.length
  const headerLength = buffer.readUInt32LE(offset); offset += 4
  if (headerLength <= 0 || headerLength > 64 * 1024 || offset + headerLength + 16 > buffer.length) {
    throw new AppError('BACKUP_INVALID', 'ترويسة النسخة الاحتياطية تالفة')
  }
  const headerBytes = buffer.subarray(offset, offset + headerLength); offset += headerLength
  let header
  try { header = JSON.parse(headerBytes.toString('utf8')) } catch { throw new AppError('BACKUP_INVALID', 'ترويسة النسخة الاحتياطية غير قابلة للقراءة') }
  if (header.format !== 1 || !header.kdf || header.kdf.name !== 'scrypt' || !header.cipher || header.cipher.name !== 'aes-256-gcm') {
    throw new AppError('BACKUP_INVALID', 'إصدار حزمة النسخة غير مدعوم')
  }
  const tag = buffer.subarray(offset, offset + 16); offset += 16
  const ciphertext = buffer.subarray(offset)
  return { header, headerBytes, tag, ciphertext }
}

async function summarizeDb(db) {
  const q = db.iface
  const version = Number(await q.scalar('SELECT max(version) FROM schema_migrations'))
  if (!version) throw new AppError('BACKUP_INVALID', 'قاعدة النسخة لا تحتوي سجلات الترقية')
  if (version > SCHEMA_VERSION) {
    throw new AppError('BACKUP_INVALID', 'النسخة مأخوذة من إصدار أحدث من البرنامج. ثبّت الإصدار الأحدث ثم أعد المحاولة.')
  }
  if (version < SCHEMA_VERSION) {
    throw new AppError('BACKUP_INVALID', 'النسخة من إصدار أقدم وتحتاج ترقية غير متاحة في هذا الإصدار.')
  }
  const integrity = await q.scalar('PRAGMA integrity_check')
  if (integrity !== 'ok') throw new AppError('BACKUP_INVALID', 'فحص سلامة النسخة لم ينجح')
  const fk = await q.all('PRAGMA foreign_key_check')
  if (fk.length) throw new AppError('BACKUP_INVALID', 'النسخة تحتوي سجلات يتيمة وترفض الاستعادة')
  const counts = {
    users: Number(await q.scalar('SELECT count(*) FROM users')),
    items: Number(await q.scalar('SELECT count(*) FROM jewelry_items')),
    operations: Number(await q.scalar('SELECT count(*) FROM operations')),
    sales: Number(await q.scalar("SELECT count(*) FROM operations WHERE type = 'SALE' AND status = 'POSTED'")),
  }
  const availableNetMg = Number(await q.scalar("SELECT coalesce(sum(net_weight_mg),0) FROM jewelry_items WHERE stock_status = 'AVAILABLE'"))
  const scrapMg = Number(await q.scalar("SELECT coalesce(sum(delta_mg),0) FROM weight_ledger WHERE bucket = 'SCRAP'"))
  const pure24Mg = Number(await q.scalar("SELECT coalesce(sum(delta_mg),0) FROM weight_ledger WHERE bucket = 'PURE24'"))
  const gold24Mg = Number(await q.scalar("SELECT coalesce(sum(sl.amount_delta),0) FROM supplier_ledger sl JOIN supplier_accounts sa ON sa.id = sl.account_id WHERE sa.type = 'GOLD'"))
  const feeIqd = Number(await q.scalar("SELECT coalesce(sum(sl.amount_delta),0) FROM supplier_ledger sl JOIN supplier_accounts sa ON sa.id = sl.account_id WHERE sa.type = 'CASH'"))
  const lastOp = await q.get("SELECT business_date, posted_at FROM operations WHERE status = 'POSTED' ORDER BY post_sequence DESC LIMIT 1")
  const openStocktake = await q.get("SELECT number FROM stocktake_sessions WHERE open_key = 'OPEN'")
  return {
    schemaVersion: version, counts, balances: { availableNetMg, scrapMg, pure24Mg, gold24Mg, feeIqd },
    lastBusinessDate: lastOp ? lastOp.business_date : null, lastOperationAt: lastOp ? lastOp.posted_at : null,
    openStocktake: openStocktake ? openStocktake.number : null,
  }
}

// Verifies a backup package. Decrypts only into a private temp folder and deletes it.
// With extractTo: exports the verified database to that path encrypted with newKey (or the backup's random key).
async function inspectBackupFile({ file, secret, extractTo = null, newKey = null }) {
  let buffer
  try { buffer = fs.readFileSync(file) } catch (error) { throw new AppError('BACKUP_INVALID', 'تعذّر قراءة ملف النسخة الاحتياطية', { cause: error }) }
  const { header, headerBytes, tag, ciphertext } = parsePackage(buffer)
  const salt = Buffer.from(header.kdf.salt, 'hex')
  const iv = Buffer.from(header.cipher.iv, 'hex')
  const derived = deriveKey(secret, salt, header.kdf)
  let plaintext
  try {
    const decipher = createDecipheriv('aes-256-gcm', derived, iv)
    decipher.setAAD(headerBytes)
    decipher.setAuthTag(tag)
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new AppError('BACKUP_INVALID', 'سر الاسترداد غير صحيح أو ملف النسخة محرّف')
  }
  if (plaintext.length < 33) throw new AppError('BACKUP_INVALID', 'محتوى النسخة الاحتياطية تالف')
  const dbKey = plaintext.subarray(0, 32)
  const dbBytes = plaintext.subarray(32)
  const digest = createHash('sha256').update(dbBytes).digest('hex')
  if (digest !== header.digest) throw new AppError('BACKUP_INVALID', 'بصمة النسخة الاحتياطية لا تطابق المحتوى')
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'siyagha-restore-'))
  const staged = path.join(tempDir, 'staged.db')
  let db
  try {
    fs.writeFileSync(staged, dbBytes, { flag: 'wx' })
    // Open with create flag so the connection is allowed to ATTACH a fresh export file.
    db = await Database.openRaw(staged, dbKey, true)
    const summary = await summarizeDb(db)
    let resultKey = dbKey
    if (extractTo) {
      const targetKey = newKey || dbKey
      fs.mkdirSync(path.dirname(extractTo), { recursive: true })
      const tmp = extractTo + '.stage-' + randomUUID()
      const escaped = tmp.replaceAll("'", "''")
      await db.iface.exec(`ATTACH DATABASE '${escaped}' AS restored KEY ${rawKey(targetKey)}`)
      try { await db.iface.all("SELECT sqlcipher_export('restored')") } finally { try { await db.iface.exec('DETACH DATABASE restored') } catch { /* ignore */ } }
      // Verify the extracted copy opens and passes integrity before swapping it in.
      const check = await Database.openRaw(tmp, targetKey, true)
      try {
        const integrity = await check.iface.scalar('PRAGMA integrity_check')
        if (integrity !== 'ok') throw new AppError('BACKUP_INVALID', 'النسخة المستخرجة لم تجتز فحص السلامة')
        await check.iface.scalar('PRAGMA foreign_keys=ON')
        const fk = await check.iface.all('PRAGMA foreign_key_check')
        if (fk.length) throw new AppError('BACKUP_INVALID', 'النسخة المستخرجة تحتوي سجلات يتيمة')
      } finally { await check.close() }
      fs.renameSync(tmp, extractTo)
      resultKey = targetKey
    }
    return { header, summary, key: resultKey }
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('BACKUP_INVALID', 'تعذّر فتح قاعدة النسخة الاحتياطية أو أنها تالفة', { cause: error })
  } finally {
    if (db) await db.close().catch(() => {})
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

function listBackupFiles(folder) {
  if (!folder || !fs.existsSync(folder)) return []
  const out = []
  for (const name of fs.readdirSync(folder)) {
    if (!name.endsWith('.sgbak')) continue
    const file = path.join(folder, name)
    try {
      const stat = fs.statSync(file)
      if (stat.isFile()) out.push({ file, name, size: stat.size, modifiedAt: stat.mtime.toISOString() })
    } catch { /* ignore unreadable entry */ }
  }
  return out.sort((a, b) => (a.modifiedAt < b.modifiedAt ? 1 : -1))
}

module.exports = { createBackupInQueue, inspectBackupFile, listBackupFiles, parsePackage, deriveKey, MAGIC }
