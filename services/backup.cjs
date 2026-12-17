'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { id, requirePermission, fail, audit, baghdadToday } = require('./helpers.cjs')
const { SCHEMA_VERSION } = require('../database/schema.cjs')
const { createBackupInQueue, inspectBackupFile } = require('../infrastructure/backup.cjs')

const LOCAL_RETENTION_MS = 24 * 60 * 60 * 1000
const EXTERNAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

function safeStamp(iso) {
  return iso.replace(/[:.]/g, '-')
}

module.exports = function createBackup(ctx) {
  const { db } = ctx

  async function history(actor, input = {}) {
    requirePermission(actor, 'backup.manage')
    return db.read(async q => {
      const rows = await q.all('SELECT * FROM backup_history ORDER BY created_at DESC LIMIT ?', [Math.min(200, Number(input.limit) || 60)])
      return rows.map(row => ({
        id: row.id, backupId: row.backup_id, createdAt: row.created_at, schemaVersion: row.schema_version, path: row.path,
        scope: row.scope, status: row.status, digest: row.digest, verifiedAt: row.verified_at, reason: row.reason, error: row.error,
      }))
    })
  }

  async function prune(scope, keepFile) {
    const folder = scope === 'EXTERNAL' ? await ctx.getExternalBackupDir() : ctx.localBackupDir
    if (!folder || !fs.existsSync(folder)) return { removed: 0 }
    const retention = scope === 'EXTERNAL' ? EXTERNAL_RETENTION_MS : LOCAL_RETENTION_MS
    const now = Date.now()
    const files = fs.readdirSync(folder).filter(name => name.endsWith('.sgbak')).map(name => {
      const file = path.join(folder, name)
      const stat = fs.statSync(file)
      return { file, name, mtime: stat.mtimeMs }
    })
    // Never delete the newest good backup (just written) even if retention clock says so.
    const verified = await db.read(q => q.all("SELECT path FROM backup_history WHERE status = 'VERIFIED' AND scope = ? ORDER BY created_at DESC, rowid DESC", [scope]))
    const keep = new Set([keepFile, verified[0]?.path].filter(Boolean))
    let removed = 0
    for (const entry of files) {
      if (keep.has(entry.file)) continue
      if (now - entry.mtime <= retention) continue
      try {
        fs.rmSync(entry.file, { force: true })
        removed += 1
      } catch { /* keep file if it cannot be removed */ }
    }
    return { removed }
  }

  async function perform({ secret, scope, directory, reason, actorId, reauthPassword = null }) {
    const folder = directory || ctx.localBackupDir
    if (!folder) fail('INVALID_INPUT', 'لم يُحدد مجلد النسخ الاحتياطي', { field: 'directory' })
    fs.mkdirSync(folder, { recursive: true })
    const backupId = randomUUID()
    const createdAt = ctx.now().toISOString()
    const target = path.join(folder, `${safeStamp(createdAt)}-${scope.toLowerCase()}-${backupId.slice(0, 8)}.sgbak`)
    let created = null
    try {
      created = await db.read(async q => {
        if (reauthPassword !== null && actorId) {
          const user = await q.get('SELECT id, password_hash, active FROM users WHERE id = ?', [actorId])
          if (!user || !user.active) fail('AUTH_REQUIRED', 'الحساب غير متاح. سجّل الدخول من جديد.')
          if (!ctx.auth.verifyPassword(reauthPassword, user.password_hash)) fail('AUTH_REQUIRED', 'كلمة المرور غير صحيحة', { field: 'reauthPassword' })
        }
        const header = await createBackupInQueue(q, {
          secret, targetFile: target, meta: { backupId, createdAt, scope, reason, appVersion: '0.7.0' },
        })
        // Record inside the same snapshot? The snapshot is already taken; history is written to the live DB after.
        return header
      })
      fs.mkdirSync(path.dirname(target), { recursive: true })
      // Re-check the freshly written package end to end (decrypt + open + integrity) before marking verified.
      const verified = await inspectBackupFile({ file: target, secret })
      await db.tx(async q => {
        await q.run(
          `INSERT INTO backup_history(id, backup_id, created_at, schema_version, path, status, digest, verified_at, scope, reason)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [id(), created.backupId, createdAt, SCHEMA_VERSION, target, 'VERIFIED', verified.header.digest, ctx.now().toISOString(), scope, reason || null],
        )
        await audit(q, ctx, {
          actorId, action: 'BACKUP_CREATED', entityType: 'backup', entityId: created.backupId,
          after: { scope, path: target, digest: verified.header.digest, byteLength: verified.header.byteLength, summary: verified.summary },
        })
      })
      const pruned = scope === 'LOCAL' ? await prune('LOCAL', target) : scope === 'EXTERNAL' ? await prune('EXTERNAL', target) : { removed: 0 }
      return {
        backupId: created.backupId, createdAt, path: target, scope, status: 'VERIFIED', digest: verified.header.digest,
        byteLength: verified.header.byteLength, summary: verified.summary, pruned,
      }
    } catch (error) {
      // A missing/failed backup must leave the previous good backup and surface the failure clearly.
      try {
        if (fs.existsSync(target) && !created) fs.rmSync(target, { force: true })
        await db.tx(async q => {
          await q.run(
            `INSERT INTO backup_history(id, backup_id, created_at, schema_version, path, status, digest, verified_at, scope, reason, error)
             VALUES (?,?,?,?,?,?,NULL,NULL,?,?,?)`,
            [id(), backupId, createdAt, SCHEMA_VERSION, target, 'FAILED', scope, reason || null, String(error.code || 'ERROR')],
          )
        })
      } catch { /* history failure must not hide the original error */ }
      fail('IO_ERROR', 'تعذّر إنشاء النسخة الاحتياطية: ' + (error.message || 'خطأ غير متوقع'), { cause: error })
    }
  }

  async function create(actor, input = {}) {
    requirePermission(actor, 'backup.manage')
    const scope = ['LOCAL', 'EXTERNAL', 'MANUAL'].includes(input.scope) ? input.scope : 'MANUAL'
    if (typeof input.secret !== 'string' || input.secret.length < 8) fail('INVALID_INPUT', 'سر الاسترداد يجب أن يكون 8 محارف على الأقل', { field: 'secret' })
    const directory = input.directory ? String(input.directory) : scope === 'LOCAL' ? ctx.localBackupDir : null
    if (!directory) fail('INVALID_INPUT', 'اختر مجلد الحفظ للنسخة الاحتياطية', { field: 'directory' })
    return perform({ secret: input.secret, scope, directory, reason: input.reason || 'نسخة يدوية', actorId: actor.id })
  }

  async function createAutomatic({ secret, scope = 'LOCAL', directory = null, reason = 'تلقائية' }) {
    const dir = directory || ctx.localBackupDir
    if (!dir) throw new Error('NO_BACKUP_DIR')
    return perform({ secret, scope, directory: dir, reason, actorId: null })
  }

  async function verify(actor, input = {}) {
    requirePermission(actor, 'backup.manage')
    if (!input.file) fail('INVALID_INPUT', 'اختر ملف النسخة الاحتياطية', { field: 'file' })
    const result = await inspectBackupFile({ file: String(input.file), secret: String(input.secret || '') })
    return { valid: true, header: { backupId: result.header.backupId, createdAt: result.header.createdAt, schemaVersion: result.header.schemaVersion, scope: result.header.scope, reason: result.header.reason, digest: result.header.digest, appVersion: result.header.appVersion }, summary: result.summary }
  }

  // Owner-authorized restore preview: verifies package and re-authenticates before any swap.
  async function restorePreview(actor, input = {}) {
    requirePermission(actor, 'backup.manage')
    await ctx.access.requireReauth(actor, input.reauthPassword)
    if (!input.file) fail('INVALID_INPUT', 'اختر ملف النسخة الاحتياطية', { field: 'file' })
    const result = await inspectBackupFile({ file: String(input.file), secret: String(input.secret || '') })
    return {
      preview: true, file: String(input.file), secret: String(input.secret),
      header: { backupId: result.header.backupId, createdAt: result.header.createdAt, schemaVersion: result.header.schemaVersion, scope: result.header.scope, reason: result.header.reason, digest: result.header.digest },
      summary: result.summary, currentBusinessDate: baghdadToday(ctx),
      warning: 'الاستعادة تستبدل قاعدة البيانات الحالية بالكامل. الحركات المسجلة بعد تاريخ النسخة ستُفقد (تُحفظ نسخة أمان من الحالية).',
    }
  }

  async function recordRestore(actorId, info) {
    return db.tx(async q => {
      await q.run(
        `INSERT INTO backup_history(id, backup_id, created_at, schema_version, path, status, digest, verified_at, scope, reason)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [id(), 'restore-' + randomUUID(), ctx.now().toISOString(), SCHEMA_VERSION, info.source || '', 'RESTORED', null, ctx.now().toISOString(), 'RESTORE', info.backupId || null],
      )
      await audit(q, ctx, {
        actorId, action: 'BACKUP_RESTORED', entityType: 'backup', entityId: info.backupId || null,
        before: info.currentSummary || null, after: info.newSummary || null, reason: 'استعادة نسخة احتياطية معتمدة',
      })
    })
  }

  return { history, create, createAutomatic, verify, restorePreview, recordRestore, prune }
}
