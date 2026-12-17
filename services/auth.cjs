'use strict'
const {OWNER_ONLY} = require('../core/permissions.cjs')
const { scryptSync, randomBytes, timingSafeEqual } = require('node:crypto')
const { id, fail, cleanText, audit, getSetting, setSetting } = require('./helpers.cjs')

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 }
const MAX_FAILED = 5
const LOCK_MS = 5 * 60 * 1000

function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 8) fail('INVALID_INPUT', 'كلمة المرور يجب أن تكون 8 محارف على الأقل (يُفضّل 12)', { field: 'password' })
  if (password.length > 200) fail('INVALID_INPUT', 'كلمة المرور طويلة جداً', { field: 'password' })
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024 })
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${hash.toString('hex')}`
}

function verifyPassword(password, stored) {
  if (typeof password !== 'string' || !stored) return false
  const parts = String(stored).split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const [, n, r, p, saltHex, hashHex] = parts
  try {
    const expected = Buffer.from(hashHex, 'hex')
    const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 128 * 1024 * 1024 })
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch { return false }
}

function normalizeUsername(value) {
  const username = String(value ?? '').trim().toLowerCase()
  if (!/^[a-z][a-z0-9_.-]{2,31}$/.test(username)) {
    fail('INVALID_INPUT', 'اسم الحساب 3 إلى 32 محرفاً لاتينياً صغيراً، يبدأ بحرف', { field: 'username' })
  }
  return username
}

module.exports = function createAuth(ctx) {
  const { db } = ctx

  async function loadActorIn(q, userId) {
    const user = await q.get('SELECT id, username, display_name, active FROM users WHERE id = ?', [userId])
    if (!user || !user.active) return null
    const rows = await q.all(
      `SELECT r.code AS role_code, r.name AS role_name, rp.permission_code
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id AND r.active = 1
       LEFT JOIN role_permissions rp ON rp.role_id = r.id
       WHERE ur.user_id = ?
       ORDER BY r.code, rp.permission_code`,
      [userId],
    )
    const rolesMap = new Map()
    const permissions = new Set()
    for (const row of rows) {
      if (!rolesMap.has(row.role_code)) rolesMap.set(row.role_code, row.role_name)
      if (row.permission_code) permissions.add(row.permission_code)
    }
    return {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      active: true,
      roles: [...rolesMap].map(([code, name]) => ({ code, name })),
      roleCodes: [...rolesMap.keys()],
      permissions: [...permissions].filter(code=>rolesMap.has('owner') || !OWNER_ONLY.has(code)).sort(),
    }
  }

  async function status() {
    return db.read(async q => {
      const users = Number(await q.scalar('SELECT count(*) FROM users'))
      const shopName = await getSetting(q, 'shop_name', 'محل الصياغة')
      const lockMinutes = Number(await getSetting(q, 'lock_minutes', '10'))
      return { setupRequired: users === 0, shopName, lockMinutes }
    })
  }

  async function setup(input = {}) {
    const shopName = cleanText(input.shopName, { max: 80, optional: false })
    const username = normalizeUsername(input.username)
    const displayName = cleanText(input.displayName ?? username, { max: 80, optional: false })
    const passwordHash = hashPassword(input.password)
    return db.tx(async q => {
      const users = Number(await q.scalar('SELECT count(*) FROM users'))
      if (users > 0) fail('CONFLICT', 'تم إعداد النظام مسبقاً. سجّل الدخول بحسابك.')
      const userId = id()
      const now = ctx.now().toISOString()
      await q.run('INSERT INTO users(id, username, display_name, password_hash, active, created_at) VALUES (?,?,?,?,1,?)', [userId, username, displayName, passwordHash, now])
      await q.run('INSERT INTO user_roles(user_id, role_id, assigned_by, assigned_at) VALUES (?,?,?,?)', [userId, 'role_owner', userId, now])
      await setSetting(q, 'shop_name', shopName)
      await audit(q, ctx, { actorId: userId, action: 'SETUP', entityType: 'installation', entityId: userId, after: { shopName, username } })
      const actor = await loadActorIn(q, userId)
      return { actor, user: { id: userId, username, displayName } }
    })
  }

  // Failed attempts, lockouts and their audit entries must be committed, so the
  // transaction returns an outcome object and the error is raised after COMMIT.
  async function login(input = {}) {
    const username = String(input.username ?? '').trim().toLowerCase()
    const password = typeof input.password === 'string' ? input.password : ''
    const outcome = await db.tx(async q => {
      const user = await q.get('SELECT * FROM users WHERE username = ?', [username])
      if (!user) {
        await audit(q, ctx, { action: 'LOGIN_FAILED', entityType: 'user', entityId: null, after: { username } })
        return { error: { code: 'INVALID_CREDENTIALS', message: 'اسم الحساب أو كلمة المرور غير صحيحة' } }
      }
      const now = ctx.now()
      if (!user.active) {
        await audit(q, ctx, { actorId: user.id, action: 'LOGIN_BLOCKED_INACTIVE', entityType: 'user', entityId: user.id })
        return { error: { code: 'FORBIDDEN', message: 'هذا الحساب معطل. راجع المالك.' } }
      }
      if (user.lock_until && new Date(user.lock_until).getTime() > now.getTime()) {
        const minutes = Math.max(1, Math.ceil((new Date(user.lock_until).getTime() - now.getTime()) / 60000))
        return { error: { code: 'AUTH_LOCKED', message: `الحساب مقفل مؤقتاً بسبب محاولات خاطئة. أعد المحاولة بعد ${minutes} دقيقة.`, retryable: true, details: { lockUntil: user.lock_until } } }
      }
      if (!verifyPassword(password, user.password_hash)) {
        const attempts = Number(user.failed_attempts) + 1
        const lockUntil = attempts >= MAX_FAILED ? new Date(now.getTime() + LOCK_MS).toISOString() : null
        await q.run('UPDATE users SET failed_attempts = ?, lock_until = ? WHERE id = ?', [attempts >= MAX_FAILED ? 0 : attempts, lockUntil, user.id])
        await audit(q, ctx, { actorId: user.id, action: 'LOGIN_FAILED', entityType: 'user', entityId: user.id, after: { attempts: attempts >= MAX_FAILED ? 'locked' : attempts } })
        if (lockUntil) return { error: { code: 'AUTH_LOCKED', message: 'تم قفل الحساب 5 دقائق بعد 5 محاولات خاطئة.', retryable: true, details: { lockUntil } } }
        return { error: { code: 'INVALID_CREDENTIALS', message: 'اسم الحساب أو كلمة المرور غير صحيحة' } }
      }
      await q.run('UPDATE users SET failed_attempts = 0, lock_until = NULL WHERE id = ?', [user.id])
      await audit(q, ctx, { actorId: user.id, action: 'LOGIN', entityType: 'user', entityId: user.id })
      const actor = await loadActorIn(q, user.id)
      return { ok: { actor, user: { id: actor.id, username: actor.username, displayName: actor.displayName, roles: actor.roles } } }
    })
    if (outcome.error) fail(outcome.error.code, outcome.error.message, { retryable: outcome.error.retryable || false, details: outcome.error.details })
    return outcome.ok
  }

  async function loadActor(userId) {
    return db.read(q => loadActorIn(q, userId))
  }

  async function verifyPasswordForUser(userId, password) {
    return db.read(async q => {
      const user = await q.get('SELECT id, password_hash, active FROM users WHERE id = ?', [userId])
      if (!user || !user.active) fail('AUTH_REQUIRED', 'الحساب غير متاح. سجّل الدخول من جديد.')
      if (!verifyPassword(password, user.password_hash)) fail('AUTH_REQUIRED', 'كلمة المرور غير صحيحة. أعد المحاولة.', { field: 'reauthPassword' })
      return true
    })
  }

  async function changePassword(actor, input = {}) {
    const newHash = hashPassword(input.newPassword)
    return db.tx(async q => {
      const user = await q.get('SELECT id, password_hash FROM users WHERE id = ?', [actor.id])
      if (!user || !verifyPassword(input.currentPassword, user.password_hash)) {
        fail('AUTH_REQUIRED', 'كلمة المرور الحالية غير صحيحة', { field: 'currentPassword' })
      }
      await q.run('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, actor.id])
      await audit(q, ctx, { actorId: actor.id, action: 'PASSWORD_CHANGED', entityType: 'user', entityId: actor.id })
      return true
    })
  }

  return { status, setup, login, loadActor, verifyPasswordForUser, changePassword, hashPassword, verifyPassword }
}

module.exports.hashPassword = hashPassword
module.exports.verifyPassword = verifyPassword
