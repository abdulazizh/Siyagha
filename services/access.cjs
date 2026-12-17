'use strict'
const {OWNER_ONLY} = require('../core/permissions.cjs')
const { id, requirePermission, requireActor, fail, cleanText, audit } = require('./helpers.cjs')
const { hashPassword } = require('./auth.cjs')

module.exports = function createAccess(ctx, auth) {
  const { db } = ctx

  async function requireReauth(actor, password) {
    if (typeof password !== 'string' || !password) fail('AUTH_REQUIRED', 'أدخل كلمة مرورك لتأكيد الإجراء', { field: 'reauthPassword' })
    await auth.verifyPasswordForUser(actor.id, password)
  }

  async function overview(actor) {
    requirePermission(actor, 'access.manage')
    return db.read(async q => {
      const users = await q.all('SELECT id, username, display_name, active, failed_attempts, lock_until, created_at FROM users ORDER BY created_at')
      const userRoles = await q.all('SELECT user_id, role_id FROM user_roles')
      const roles = await q.all('SELECT id, code, name, active FROM roles ORDER BY code')
      const rolePerms = await q.all('SELECT role_id, permission_code FROM role_permissions')
      const permissions = await q.all('SELECT code, name, group_name FROM permissions ORDER BY group_name, code')
      const roleMap = new Map(roles.map(role => [role.id, role]))
      return {
        users: users.map(user => ({
          id: user.id,
          username: user.username,
          displayName: user.display_name,
          active: Boolean(user.active),
          locked: Boolean(user.lock_until && new Date(user.lock_until).getTime() > ctx.now().getTime()),
          createdAt: user.created_at,
          roles: userRoles.filter(row => row.user_id === user.id).map(row => roleMap.get(row.role_id)).filter(Boolean),
        })),
        roles: roles.map(role => ({ ...role, active: Boolean(role.active), permissions: rolePerms.filter(row => row.role_id === role.id && (role.code==='owner'||!OWNER_ONLY.has(row.permission_code))).map(row => row.permission_code) })),
        permissions: permissions.map(p => ({ ownerOnly:OWNER_ONLY.has(p.code), code: p.code, name: p.name, group: p.group_name })),
      }
    })
  }

  async function adminCount(q, excludeUserId = null) {
    const rows = await q.all(
      `SELECT DISTINCT u.id FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
       JOIN roles r ON r.id = ur.role_id AND r.active = 1
       JOIN role_permissions rp ON rp.role_id = r.id AND rp.permission_code = 'access.manage'
       WHERE u.active = 1`,
    )
    return rows.filter(row => row.id !== excludeUserId).length
  }

  async function hasAdmin(q, userId) {
    const row = await q.get(
      `SELECT 1 AS ok FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
       JOIN roles r ON r.id = ur.role_id AND r.active = 1
       JOIN role_permissions rp ON rp.role_id = r.id AND rp.permission_code = 'access.manage'
       WHERE u.id = ? AND u.active = 1 LIMIT 1`, [userId],
    )
    return Boolean(row)
  }

  async function createUser(actor, input = {}) {
    requirePermission(actor, 'access.manage')
    const username = String(input.username ?? '').trim().toLowerCase()
    if (!/^[a-z][a-z0-9_.-]{2,31}$/.test(username)) fail('INVALID_INPUT', 'اسم الحساب 3 إلى 32 محرفاً لاتينياً صغيراً، يبدأ بحرف', { field: 'username' })
    const displayName = cleanText(input.displayName, { max: 80, optional: false })
    if (typeof input.password !== 'string' || input.password.length < 8) fail('INVALID_INPUT', 'كلمة المرور 8 محارف على الأقل (يُفضّل 12)', { field: 'password' })
    const roleIds = [...new Set(Array.isArray(input.roleIds) ? input.roleIds : [])]
    if (!roleIds.length) fail('INVALID_INPUT', 'اختر دوراً واحداً على الأقل', { field: 'roleIds' })
    const passwordHash = hashPassword(input.password)
    return db.tx(async q => {
      if (await q.get('SELECT id FROM users WHERE username = ?', [username])) fail('CONFLICT', 'اسم الحساب مستخدم', { field: 'username' })
      for (const roleId of roleIds) {
        if (!(await q.get('SELECT id FROM roles WHERE id = ? AND active = 1', [roleId]))) fail('INVALID_INPUT', 'الدور المحدد غير موجود', { field: 'roleIds' })
      }
      const userId = id(), now = ctx.now().toISOString()
      await q.run('INSERT INTO users(id, username, display_name, password_hash, active, created_at) VALUES (?,?,?,?,1,?)', [userId, username, displayName, passwordHash, now])
      for (const roleId of roleIds) await q.run('INSERT INTO user_roles(user_id, role_id, assigned_by, assigned_at) VALUES (?,?,?,?)', [userId, roleId, actor.id, now])
      await audit(q, ctx, { actorId: actor.id, action: 'USER_CREATED', entityType: 'user', entityId: userId, after: { username, displayName, roleIds } })
      return { id: userId, username, displayName }
    })
  }

  async function updateUser(actor, input = {}) {
    requirePermission(actor, 'access.manage')
    requireActor(actor)
    await requireReauth(actor, input.reauthPassword)
    const userId = String(input.userId || '')
    return db.tx(async q => {
      const user = await q.get('SELECT * FROM users WHERE id = ?', [userId])
      if (!user) fail('NOT_FOUND', 'الحساب غير موجود', { field: 'userId' })
      const beforeRoles = (await q.all('SELECT role_id FROM user_roles WHERE user_id = ?', [userId])).map(row => row.role_id)
      const displayName = input.displayName !== undefined ? cleanText(input.displayName, { max: 80, optional: false }) : user.display_name
      const active = input.active !== undefined ? (input.active ? 1 : 0) : user.active
      const roleIds = input.roleIds !== undefined ? [...new Set(input.roleIds || [])] : beforeRoles
      if (!roleIds.length) fail('INVALID_INPUT', 'يجب أن يملك الحساب دوراً واحداً على الأقل', { field: 'roleIds' })
      for (const roleId of roleIds) {
        if (!(await q.get('SELECT id FROM roles WHERE id = ?', [roleId]))) fail('INVALID_INPUT', 'الدور المحدد غير موجود', { field: 'roleIds' })
      }
      // Determine whether the resulting user would still hold access.manage.
      let holdsAdmin = false
      if (active === 1) {
        const rows = await q.all(
          `SELECT 1 FROM role_permissions rp JOIN roles r ON r.id = rp.role_id AND r.active = 1
           WHERE rp.permission_code = 'access.manage' AND rp.role_id IN (${roleIds.map(() => '?').join(',')})`, roleIds,
        )
        holdsAdmin = rows.length > 0
      }
      if ((!active || !holdsAdmin) && (await hasAdmin(q, userId)) && (await adminCount(q, userId)) === 0) {
        fail('FORBIDDEN', 'لا يمكن تعطيل أو تجريد آخر حساب فعّال قادر على إدارة المستخدمين والأدوار')
      }
      const now = ctx.now().toISOString()
      await q.run('UPDATE users SET display_name = ?, active = ? WHERE id = ?', [displayName, active, userId])
      if (input.roleIds !== undefined) {
        await q.run('DELETE FROM user_roles WHERE user_id = ?', [userId])
        for (const roleId of roleIds) await q.run('INSERT INTO user_roles(user_id, role_id, assigned_by, assigned_at) VALUES (?,?,?,?)', [userId, roleId, actor.id, now])
      }
      await audit(q, ctx, {
        actorId: actor.id, action: 'USER_UPDATED', entityType: 'user', entityId: userId,
        before: { displayName: user.display_name, active: Boolean(user.active), roleIds: beforeRoles },
        after: { displayName, active: Boolean(active), roleIds },
      })
      return { id: userId, username: user.username, displayName, active: Boolean(active), roleIds }
    })
  }

  async function saveRole(actor, input = {}) {
    requirePermission(actor, 'access.manage')
    await requireReauth(actor, input.reauthPassword)
    const roleId = String(input.roleId || '')
    const permissionIds = [...new Set(Array.isArray(input.permissionIds) ? input.permissionIds : [])]
    return db.tx(async q => {
      const role = await q.get('SELECT * FROM roles WHERE id = ?', [roleId])
      if (!role) fail('NOT_FOUND', 'الدور غير موجود', { field: 'roleId' })
      if(role.code!=='owner' && permissionIds.some(p=>OWNER_ONLY.has(p))) fail('FORBIDDEN','الصلاحيات المحجوزة للمالك لا تُمنح لدور آخر')
      for (const code of permissionIds) {
        if (!(await q.get('SELECT code FROM permissions WHERE code = ?', [code]))) fail('INVALID_INPUT', 'صلاحية غير معروفة: ' + code, { field: 'permissionIds' })
      }
      const before = (await q.all('SELECT permission_code FROM role_permissions WHERE role_id = ?', [roleId])).map(row => row.permission_code)
      if (role.code === 'owner' && !permissionIds.includes('access.manage')) {
        fail('FORBIDDEN', 'لا يمكن إزالة صلاحية إدارة المستخدمين من دور المالك')
      }
      await q.run('DELETE FROM role_permissions WHERE role_id = ?', [roleId])
      for (const code of permissionIds) await q.run('INSERT INTO role_permissions(role_id, permission_code) VALUES (?,?)', [roleId, code])
      if ((await adminCount(q)) === 0) fail('FORBIDDEN', 'يجب أن يبقى حساب فعّال قادر على إدارة المستخدمين والأدوار')
      await audit(q, ctx, { actorId: actor.id, action: 'ROLE_UPDATED', entityType: 'role', entityId: roleId, before: { permissions: before }, after: { permissions: permissionIds } })
      return { id: roleId, code: role.code, name: role.name, permissions: permissionIds.sort() }
    })
  }

  return { overview, createUser, updateUser, saveRole, requireReauth }
}
