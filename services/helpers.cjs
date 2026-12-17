'use strict'
const {OWNER_ONLY} = require('../core/permissions.cjs')
const { createHash, randomUUID } = require('node:crypto')
const { AppError, fail } = require('../core/errors.cjs')
const { baghdadDate } = require('../core/dates.cjs')

const id = () => randomUUID()

function requireActor(actor) {
  if (!actor || !actor.id) fail('AUTH_REQUIRED', 'سجّل الدخول أولاً')
  return actor
}

function can(actor, code) {
  return Boolean(actor && (!OWNER_ONLY.has(code) || actor.roleCodes?.includes('owner')) && Array.isArray(actor.permissions) && actor.permissions.includes(code))
}

function requirePermission(actor, ...codes) {
  requireActor(actor)
  if (!codes.some(code => can(actor, code))) {
    fail('FORBIDDEN', 'لا تملك صلاحية تنفيذ هذا الإجراء', { details: { missing: codes } })
  }
}

function requireAllPermissions(actor, ...codes) {
  requireActor(actor)
  for (const code of codes) {
    if (!can(actor, code)) fail('FORBIDDEN', 'لا تملك صلاحية تنفيذ هذا الإجراء', { details: { missing: [code] } })
  }
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = stable(value[key])
    return out
  }
  return value
}

function digestOf(payload) {
  return createHash('sha256').update(JSON.stringify(stable(payload))).digest('hex')
}

function requireKey(key) {
  if (typeof key !== 'string' || key.length < 8 || key.length > 128) {
    fail('INVALID_INPUT', 'مفتاح الاعتماد مطلوب لمنع تكرار العملية', { field: 'key' })
  }
  return key
}

// Returns {replay} when the same idempotency key + payload was already posted.
// Throws CONFLICT when the key was used for different content.
async function checkIdempotency(q, key, payload) {
  requireKey(key)
  const digest = digestOf(payload)
  const existing = await q.get('SELECT id, payload_digest, result_json, status FROM operations WHERE idempotency_key = ?', [key])
  if (existing) {
    if (existing.payload_digest !== digest) fail('CONFLICT', 'مفتاح الاعتماد مستخدم لطلب مختلف. أعد المحاولة بمفتاح جديد.')
    if (existing.status === 'POSTED' && existing.result_json) {
      return { replay: JSON.parse(existing.result_json), digest, existingId: existing.id }
    }
    fail('CONFLICT', 'طلب بهذا المفتاح قيد المعالجة أو لم يكتمل')
  }
  return { digest }
}

async function nextSequence(q, namespace) {
  const row = await q.get('SELECT next_number FROM number_sequences WHERE namespace = ?', [namespace])
  if (!row) {
    await q.run('INSERT INTO number_sequences(namespace, epoch, next_number) VALUES (?, 1, 2)', [namespace])
    return 1
  }
  await q.run('UPDATE number_sequences SET next_number = next_number + 1 WHERE namespace = ?', [namespace])
  return Number(row.next_number)
}

async function allocateNumber(q, prefix, width = 6) {
  const n = await nextSequence(q, 'NUM_' + prefix)
  return prefix + '-' + String(n).padStart(width, '0')
}

function cleanText(value, { max = 200, optional = true } = {}) {
  if (value === undefined || value === null) {
    if (optional) return null
    fail('INVALID_INPUT', 'هذا الحقل مطلوب')
  }
  const text = String(value).trim()
  if (!text) {
    if (optional) return null
    fail('INVALID_INPUT', 'هذا الحقل مطلوب')
  }
  if (text.length > max) fail('INVALID_INPUT', `النص أطول من الحد المسموح (${max} محرف)`)
  return text
}

function cleanBarcode(value, field = 'barcode') {
  const text = String(value ?? '').trim()
  if (!/^[A-Za-z0-9._-]{1,48}$/.test(text)) {
    fail('INVALID_INPUT', 'الباركود يقبل الأحرف اللاتينية والأرقام والرموز - _ . فقط دون مسافات', { field })
  }
  return text
}

async function audit(q, ctx, { actorId = null, action, entityType, entityId = null, operationId = null, before = null, after = null, reason = null }) {
  await q.run(
    `INSERT INTO audit_logs(id, user_id, action, entity_type, entity_id, operation_id, before_snapshot, after_snapshot, reason, created_at, installation_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [id(), actorId, action, entityType, entityId, operationId,
      before === null ? null : JSON.stringify(before), after === null ? null : JSON.stringify(after), reason, ctx.now().toISOString(), ctx.installationId],
  )
}

async function assertNoStocktake(q) {
  const open = await q.get("SELECT id, number, status FROM stocktake_sessions WHERE open_key = 'OPEN'")
  if (open) {
    fail('STOCKTAKE_LOCKED', 'الجرد جارٍ (' + open.number + '). أكمل الجرد أو ألغِه قبل اعتماد الحركات.', { details: { sessionId: open.id, number: open.number, status: open.status } })
  }
}

async function getSetting(q, key, fallback = null) {
  const row = await q.get('SELECT value FROM app_settings WHERE key = ?', [key])
  return row ? row.value : fallback
}

// Karats managed from Settings (references tab). Every service validates and
// groups by this list; falls back to the ledger's original pair when the
// karats table has no active rows.
async function activeKarats(q) {
  const rows = await q.all('SELECT karat FROM karats WHERE active = 1 ORDER BY sort_order, karat')
  const list = rows.map(row => Number(row.karat)).filter(Number.isFinite)
  return list.length ? list : [21, 24]
}

async function setSetting(q, key, value) {
  const existing = await q.get('SELECT version FROM app_settings WHERE key = ?', [key])
  if (existing) await q.run('UPDATE app_settings SET value = ?, version = version + 1 WHERE key = ?', [String(value), key])
  else await q.run('INSERT INTO app_settings(key, value, version) VALUES (?,?,1)', [key, String(value)])
}

function baghdadToday(ctx) {
  return baghdadDate(ctx.now())
}

function pageParams({ page = 1, pageSize = 50 } = {}) {
  const size = Math.min(200, Math.max(1, Number(pageSize) || 50))
  const current = Math.max(1, Number(page) || 1)
  return { limit: size, offset: (current - 1) * size, page: current, pageSize: size }
}

module.exports = {
  id, requireActor, can, requirePermission, requireAllPermissions, stable, digestOf, requireKey,
  checkIdempotency, nextSequence, allocateNumber, cleanText, cleanBarcode, audit, assertNoStocktake,
  getSetting, setSetting, baghdadToday, pageParams, AppError, fail, activeKarats,
}
