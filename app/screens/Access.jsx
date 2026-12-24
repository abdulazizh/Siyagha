'use client'
import { useEffect, useMemo, useState } from 'react'
import { ipc, fmtDateTime } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, Modal, StatusPill, Field, InlineError, Tabs, useAsync, useToast } from '../lib/ui'
import Icon from '../lib/icons'

function RoleChecks({ roles, selected, onToggle, disabled }) {
  return (
    <div className="permission-grid">
      {roles.map(role => (
        <label key={role.id} className="checkbox">
          <input type="checkbox" checked={selected.includes(role.id)} onChange={() => onToggle(role.id)} disabled={disabled || !role.active} />
          <span>{role.name} <span className="muted mono-sm">{role.code}</span></span>
        </label>
      ))}
    </div>
  )
}

export default function Access({ actor, embedded }) {
  const toast = useToast()
  const overview = useAsync(() => ipc('access', 'overview'), [])
  const [tab, setTab] = useState('users')
  const [pair,setPair]=useState(null)
  const [phoneBusy,setPhoneBusy]=useState(false)
  const network=overview.data?.phoneNetwork
  useEffect(()=>{
    if(!network||tab!=='users')return
    const timer=setInterval(()=>{
      if(!document.hidden&&!phoneBusy)overview.reload()
    },15000)
    return ()=>clearInterval(timer)
  },[Boolean(network),tab,phoneBusy,overview.reload])
  useEffect(()=>{
    if(pair&&pair.origin!==overview.data?.phoneOrigin){
      setPair(null)
      toast.error('تغيّر عنوان الخدمة. أنشئ رمز ربط جديدًا.')
    }
  },[pair,overview.data?.phoneOrigin])
  async function phoneService(action,choice){
    if(action==='trust'&&!window.confirm('تشغيل خدمة البائع تلقائيًا على شبكة المحل المتصلة بالعنوان '+choice.host+'؟ لا تعتمد شبكة عامة أو غير موثوقة.'))return
    setPhoneBusy(true)
    try{
      const result=await ipc('access','phone',{action,networkId:choice?.id})
      if(result.error)toast.error(result.error)
      if(action!=='certificate')await overview.reload()
    }catch(e){toast.error(e.message)}finally{setPhoneBusy(false)}
  }
  async function managePhone(user,action='invite'){
    if(action==='revoke'&&!window.confirm('إلغاء ربط هاتف '+user.username+' وإبطال الرمز؟'))return
    setPhoneBusy(true)
    try {
      const result=await ipc('access','phone',{action,userId:user.id})
      if(action==='invite')setPair({...result,user})
      else {setPair(null);toast.success('أُلغي ربط الهاتف');await overview.reload()}
    } catch(e){toast.error(e.message)} finally{setPhoneBusy(false)}
  }
  useEffect(()=>{
    if(!pair)return
    let stopped=false
    const timer=setInterval(async()=>{
      if(Date.now()>=pair.expires){setPair(null);toast.error('انتهت مهلة الربط. أنشئ رمزًا جديدًا.');return}
      try{
        const status=await ipc('access','phone',{action:'status',userId:pair.user.id})
        if(!stopped&&status?.linked>=pair.issued){
          setPair(null);toast.success('تم ربط هاتف '+pair.username);overview.reload()
        }
      }catch{if(!stopped)setPair(null)}
    },3000)
    return ()=>{stopped=true;clearInterval(timer)}
  },[pair])

  const users = overview.data?.users || []
  const roles = overview.data?.roles || []
  const permissions = overview.data?.permissions || []

  // ---- create / edit user ----
  const [userModal, setUserModal] = useState(null) // {mode:'create'|'edit', ...}
  const [userForm, setUserForm] = useState({ username: '', displayName: '', password: '', confirm: '', active: true, roleIds: [] })
  const [userError, setUserError] = useState(null)
  const [userBusy, setUserBusy] = useState(false)

  function openCreate() {
    setUserError(null)
    setUserForm({ username: '', displayName: '', password: '', confirm: '', active: true, roleIds: [] })
    setUserModal({ mode: 'create' })
  }
  function openEdit(user) {
    setUserError(null)
    setUserForm({ username: user.username, displayName: user.displayName, password: '', confirm: '', active: user.active, roleIds: user.roles.map(r => r.id) })
    setUserModal({ mode: 'edit', user })
  }
  function toggleRole(roleId) {
    setUserForm(prev => ({ ...prev, roleIds: prev.roleIds.includes(roleId) ? prev.roleIds.filter(id => id !== roleId) : [...prev.roleIds, roleId] }))
  }
  async function submitUser(event) {
    event.preventDefault(); setUserError(null)
    if (!userForm.roleIds.length) { setUserError({ message: 'اختر دوراً واحداً على الأقل', field: 'roleIds' }); return }
    if (userModal.mode === 'create') {
      if (userForm.password !== userForm.confirm) { setUserError({ message: 'كلمتا المرور غير متطابقتين', field: 'confirm' }); return }
    } else if (!userForm.password) { setUserError({ message: 'أدخل كلمة مرورك لتأكيد التعديل', field: 'reauthPassword' }); return }
    setUserBusy(true)
    try {
      if (userModal.mode === 'create') {
        const created=await ipc('access', 'createUser', { username: userForm.username.trim().toLowerCase(), displayName: userForm.displayName.trim(), password: userForm.password, roleIds: userForm.roleIds })
        toast.success('أُنشئ المستخدم')
        if(userForm.roleIds.length===1&&roles.some(r=>r.code==='seller'&&userForm.roleIds.includes(r.id)))await managePhone(created)
      } else {
        await ipc('access', 'updateUser', {
          userId: userModal.user.id, displayName: userForm.displayName.trim(), active: Boolean(userForm.active),
          roleIds: userForm.roleIds, reauthPassword: userForm.password,
        })
        toast.success('حُدّث المستخدم. الصلاحيات الجديدة تُطبق فوراً على الجلسات المفتوحة.')
      }
      setUserModal(null)
      await overview.reload()
    } catch (e) { setUserError(e) } finally { setUserBusy(false) }
  }

  // ---- roles ----
  const [selectedRoleId, setSelectedRoleId] = useState(null)
  const selectedRole = roles.find(r => r.id === selectedRoleId) || roles[0] || null
  const [permOverride, setPermOverride] = useState(null) // {roleId, codes}
  const [rolePassword, setRolePassword] = useState('')
  const [roleError, setRoleError] = useState(null)
  const [roleBusy, setRoleBusy] = useState(false)

  const currentPerms = permOverride && selectedRole && permOverride.roleId === selectedRole.id
    ? permOverride.codes
    : (selectedRole?.permissions || [])

  function selectRole(roleId) {
    setSelectedRoleId(roleId); setPermOverride(null); setRolePassword(''); setRoleError(null)
  }
  function togglePerm(code) {
    if (!selectedRole) return
    if (selectedRole.code === 'owner' && code === 'access.manage') return
    setPermOverride({ roleId: selectedRole.id, codes: currentPerms.includes(code) ? currentPerms.filter(c => c !== code) : [...currentPerms, code] })
  }
  async function saveRole(event) {
    event.preventDefault(); setRoleError(null)
    if (!selectedRole) return
    if (!rolePassword) { setRoleError({ message: 'أدخل كلمة مرورك لتأكيد تعديل الصلاحيات', field: 'reauthPassword' }); return }
    setRoleBusy(true)
    try {
      await ipc('access', 'saveRole', { roleId: selectedRole.id, permissionIds: currentPerms, reauthPassword: rolePassword })
      toast.success(`حُفظت صلاحيات دور «${selectedRole.name}» وتُطبق فوراً`)
      setPermOverride(null); setRolePassword('')
      await overview.reload()
    } catch (e) { setRoleError(e) } finally { setRoleBusy(false) }
  }

  const grouped = useMemo(() => {
    const groups = []
    const map = new Map()
    for (const p of permissions) {
      const key = p.group || 'أخرى'
      if (!map.has(key)) { map.set(key, { group: key, items: [] }); groups.push(map.get(key)) }
      map.get(key).items.push(p)
    }
    return groups
  }, [permissions])

  const tabs = [{ id: 'users', label: 'المستخدمون', badge: users.length }, { id: 'roles', label: 'الأدوار والصلاحيات', badge: roles.length }]

  // Preview of the permissions a user inherits from the roles assigned to them.
  function userPermCount(user) {
    const ids = new Set(user.roles.map(role => role.id))
    return roles.filter(role => ids.has(role.id)).reduce((sum, role) => sum + (role.permissions?.length || 0), 0)
  }

  if (overview.loading && !overview.data) return <LoadingState label="جارٍ تحميل المستخدمين والصلاحيات…" />
  if (overview.error && !overview.data) return <ErrorState error={overview.error} onRetry={overview.reload} />

  const refreshButton = (
    <button type="button" className="btn btn-ghost btn-sm" onClick={overview.reload} disabled={overview.loading}>
      <Icon name="refresh" className="icon-sm" /> تحديث
    </button>
  )

  return (
    <div>
      {embedded ? null : (
        <PageHeader
          title="المستخدمون والصلاحيات"
          subtitle="إدارة حسابات العاملين وأدوارهم. الصلاحيات تُقرأ من قاعدة البيانات عند كل طلب، فأي تعديل أو تعطيل يسري فوراً على الجلسات المفتوحة."
          actions={refreshButton}
        />
      )}
      <Tabs active={tab} onChange={setTab} tabs={tabs} />

      {tab === 'users' ? (
        <section className="panel">
          <div className="panel-head">
            <h2><Icon name="users" className="icon-sm" /> حسابات المستخدمين ({users.length})</h2>
            <div className="row">
              {embedded ? refreshButton : null}
              <button type="button" className="btn btn-primary btn-sm" onClick={openCreate}><Icon name="plus" className="icon-sm" /> مستخدم جديد</button>
            </div>
          </div>
          {network&&<div className="panel-body stack-sm">
            <div className="row" style={{flexWrap:'wrap'}}>
              <strong>خدمة هاتف البائع</strong>
              <span>{network.host?'تعمل على شبكة المحل':network.enabled?'بانتظار شبكة المحل':'متوقفة'}</span>
              {network.host&&<bdi dir="ltr">{overview.data.phoneOrigin}</bdi>}
              <button type="button" className="btn btn-secondary btn-sm" disabled={phoneBusy} onClick={()=>phoneService('refresh')}>فحص الشبكة</button>
              {network.host&&<button type="button" className="btn btn-secondary btn-sm" disabled={phoneBusy} onClick={()=>phoneService('certificate')}>تنزيل شهادة الهاتف</button>}
              {network.enabled&&<button type="button" className="btn btn-ghost btn-sm" disabled={phoneBusy} onClick={()=>phoneService('disable')}>إيقاف التشغيل التلقائي</button>}
            </div>
            {network.error&&<p role="alert">{network.error}</p>}
            {!network.host&&network.choices.map(choice=><button type="button" key={choice.id+choice.host} className="btn btn-secondary btn-sm" disabled={phoneBusy} onClick={()=>phoneService('trust',choice)}>اعتماد شبكة المحل للتشغيل التلقائي <bdi>{choice.host}</bdi></button>)}
            <p className="muted small">{network.host?'اتصل بالشبكة نفسها من الهاتف. إذا لم تكن الشهادة موثوقة، انقل شهادة المحل إلى الهاتف وثبّتها قبل مسح الرمز.':'اتصل بشبكة المحل ثم اضغط فحص الشبكة. لا تعتمد شبكة عامة.'}</p>
          </div>}
          <div className="panel-body flush">
            {users.length === 0 ? <EmptyState icon="▤" title="لا يوجد مستخدمون" /> : (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>اسم المستخدم</th><th>الاسم المعروض</th><th>الأدوار</th><th>الحالة</th><th>أُنشئ</th><th></th></tr></thead>
                  <tbody>
                    {users.map(user => (
                      <tr key={user.id}>
                        <td><span className="code-chip">{user.username}</span>{user.id === actor.id ? <span className="muted" style={{ fontSize: 12, marginInlineStart: 6 }}>(أنت)</span> : null}</td>
                        <td className="cell-main">{user.displayName}</td>
                        <td>
                          <div className="row" style={{ gap: 4 }}>
                            {user.roles.map(role => <span key={role.id} className="pill pill-muted">{role.name}</span>)}
                          </div>
                          {user.roles.length ? <div className="cell-sub">{userPermCount(user)} صلاحية ممنوحة</div> : null}
                        </td>
                        <td>
                          <div className="row" style={{ gap: 4 }}>
                            <StatusPill status={user.active ? 'active' : 'VOID'} tone={user.active ? 'success' : 'muted'}>{user.active ? 'فعّال' : 'معطّل'}</StatusPill>
                            {user.locked ? <StatusPill status="MISSING" tone="error">مقفل مؤقتاً</StatusPill> : null}
                          </div>
                        </td>
                        <td className="nowrap ltr">{fmtDateTime(user.createdAt)}</td>
                        <td>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => openEdit(user)}>تعديل</button>
                          {user.active&&user.roles.length===1&&user.roles[0].code==='seller'&&<>
                            <button type="button" className="btn btn-secondary btn-sm" disabled={phoneBusy||!overview.data.phoneOrigin} onClick={()=>managePhone(user)}>{user.phone?'ربط هاتف بديل':'ربط هاتف البائع'}</button>
                            {user.phone&&<button type="button" className="btn btn-ghost btn-sm" disabled={phoneBusy} onClick={()=>managePhone(user,'revoke')}>إلغاء الربط</button>}
                            <div className="cell-sub">{user.phone?'مرتبط · آخر نشاط '+fmtDateTime(new Date(user.phone.lastSeen).toISOString()):'لا يوجد هاتف مرتبط'}</div>
                          </>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      ) : null}

      {tab === 'roles' ? (
        <div className="split-list">
          <section className="panel">
            <div className="panel-head">
              <h2><Icon name="shield" className="icon-sm" /> الأدوار ({roles.length})</h2>
            </div>
            <div className="panel-body flush list-panel">
              {roles.map(role => {
                const active = selectedRole && selectedRole.id === role.id
                return (
                  <button key={role.id} type="button" className={`list-row ${active ? 'is-active' : ''}`} onClick={() => selectRole(role.id)}>
                    <span className="list-row-title"><strong>{role.name}</strong> <span className="code-chip" dir="ltr">{role.code}</span></span>
                    <span className="list-row-meta">
                      <span className={`pill ${role.permissions.length ? 'pill-success' : 'pill-muted'}`}>{role.permissions.length} صلاحية</span>
                      <span className={`pill ${role.active ? 'pill-success' : 'pill-muted'}`}>{role.active ? 'فعّال' : 'معطّل'}</span>
                    </span>
                  </button>
                )
              })}
            </div>
          </section>

          <div>
            {!selectedRole ? <EmptyState icon="▤" title="اختر دوراً" /> : (
              <form className="panel" onSubmit={saveRole}>
                <div className="panel-head">
                  <div>
                    <h2><Icon name="lock" className="icon-sm" /> صلاحيات دور: {selectedRole.name}</h2>
                    <div className="panel-sub">علّم الصلاحيات الممنوحة لهذا الدور ثم أدخل كلمة مرورك للحفظ. تُطبّق التغييرات فوراً.</div>
                  </div>
                  <span className="pill pill-muted ltr">{currentPerms.length} / {permissions.length}</span>
                </div>
                <div className="panel-body stack-sm">
                  <InlineError error={roleError} />
                  {grouped.map(group => (
                    <div key={group.group}>
                      <div className="field-label" style={{ marginBottom: 4 }}>{group.group}</div>
                      <div className="permission-grid">
                        {group.items.map(p => {
                          const restricted = p.ownerOnly && selectedRole.code !== 'owner'
                    const locked = selectedRole.code === 'owner' && p.code === 'access.manage'
                          return (
                            <label key={p.code} className="permission-item checkbox">
                              <input type="checkbox" checked={currentPerms.includes(p.code) || locked} onChange={() => togglePerm(p.code)} disabled={roleBusy || locked || restricted} />
                              <span>
                                <strong>{p.name}</strong>
                                <span className="muted mono-sm" style={{ display: 'block' }}>{p.code}</span>
                                {restricted && <small className="muted">للمالك فقط</small>}
                          {locked ? <span className="muted" style={{ fontSize: 11.5, display: 'block' }}>لا يمكن إزالتها من دور المالك</span> : null}
                              </span>
                            </label>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                  {selectedRole.code === 'owner' ? (
                    <div className="preview-box"><span className="muted">دور المالك يمكنه كل شيء. أبقت الصلاحية الأساسية «إدارة المستخدمين» مفعّلة دائماً منعاً لقفل النظام.</span></div>
                  ) : null}
                  <div className="form-grid" style={{ alignItems: 'end' }}>
                    <Field label="كلمة مرورك للتأكيد" required hint="مطلوبة لأن تغيير الصلاحيات إجراء حساس">
                      <input className="input ltr" dir="ltr" type="password" value={rolePassword} onChange={e => setRolePassword(e.target.value)} autoComplete="current-password" disabled={roleBusy} />
                    </Field>
                    <div className="row">
                      <button className="btn btn-primary" disabled={roleBusy}>{roleBusy ? 'جارٍ الحفظ…' : 'حفظ صلاحيات الدور'}</button>
                      <button type="button" className="btn btn-ghost" onClick={() => { setPermOverride(null); setRolePassword(''); setRoleError(null) }} disabled={roleBusy}>تراجع</button>
                    </div>
                  </div>
                </div>
              </form>
            )}
          </div>
        </div>
      ) : null}

      <Modal open={Boolean(pair)} title="ربط هاتف البائع" size="md" onClose={()=>setPair(null)}>
        {pair&&<div style={{textAlign:'center',lineHeight:1.9}}>
          <strong>{pair.user.displayName} · <bdi>{pair.username}</bdi></strong>
          <p>اتصل بشبكة المحل، وامسح الرمز بكاميرا الهاتف وافتحه في Chrome.</p>
          <img src={pair.image} width="280" height="280" style={{maxWidth:'100%',height:'auto'}} alt="رمز ربط هاتف البائع"/>
          <p>سيتم الربط تلقائيًا. أدخل كلمة مرور البائع ثم اختر «تثبيت التطبيق».</p>
          <p className="muted">لمرة واحدة خلال ١٠ دقائق. عند نجاح الربط يتوقف الهاتف السابق.</p>
          <button type="button" className="btn btn-secondary" onClick={()=>managePhone(pair.user,'revoke')}>إلغاء الربط والرمز</button>
        </div>}
      </Modal>
      <Modal open={Boolean(userModal)} size="md"
        title={userModal?.mode === 'create' ? 'مستخدم جديد' : 'تعديل مستخدم'}
        subtitle={userModal?.mode === 'edit' ? `${userModal.user.displayName} (${userModal.user.username})` : 'أنشئ حساباً بدور محدد. يمكن للمستخدم تغيير كلمة مروره لاحقاً من قائمة حسابه.'}
        onClose={() => { if (!userBusy) setUserModal(null) }} busy={userBusy}
        footer={(
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setUserModal(null)} disabled={userBusy}>إلغاء</button>
            <button type="submit" form="user-form" className="btn btn-primary" disabled={userBusy}>{userBusy ? 'جارٍ الحفظ…' : (userModal?.mode === 'create' ? 'إنشاء المستخدم' : 'حفظ التعديلات')}</button>
          </>
        )}>
        <form id="user-form" className="stack-sm" onSubmit={submitUser}>
          <InlineError error={userError} />
          <div className="form-grid">
            <Field label="اسم المستخدم للدخول" required hint="أحرف لاتينية صغيرة وأرقام، 3–32 محرفاً، يبدأ بحرف">
              <input className="input ltr" dir="ltr" value={userForm.username} onChange={e => setUserForm({ ...userForm, username: e.target.value.toLowerCase().replace(/[^a-z0-9_.-]/g, '') })} disabled={userBusy || userModal?.mode === 'edit'} maxLength={32} autoComplete="off" placeholder="seller1" />
            </Field>
            <Field label="الاسم المعروض" required>
              <input className="input" value={userForm.displayName} onChange={e => setUserForm({ ...userForm, displayName: e.target.value })} disabled={userBusy} maxLength={80} placeholder="مثال: أحمد" />
            </Field>
          </div>
          {userModal?.mode === 'create' ? (
            <div className="form-grid">
              <Field label="كلمة المرور" required hint="8 محارف على الأقل">
                <input className="input ltr" dir="ltr" type="password" value={userForm.password} onChange={e => setUserForm({ ...userForm, password: e.target.value })} disabled={userBusy} autoComplete="new-password" />
              </Field>
              <Field label="تأكيد كلمة المرور" required>
                <input className="input ltr" dir="ltr" type="password" value={userForm.confirm} onChange={e => setUserForm({ ...userForm, confirm: e.target.value })} disabled={userBusy} autoComplete="new-password" />
              </Field>
            </div>
          ) : (
            <>
              <Field label="كلمة مرورك للتأكيد" required hint="كلمة مرور حسابك الحالي، مطلوبة لتأكيد أي تعديل على مستخدم">
                <input className="input ltr" dir="ltr" type="password" value={userForm.password} onChange={e => setUserForm({ ...userForm, password: e.target.value })} disabled={userBusy} autoComplete="current-password" />
              </Field>
              <label className="checkbox">
                <input type="checkbox" checked={Boolean(userForm.active)} onChange={e => setUserForm({ ...userForm, active: e.target.checked })} disabled={userBusy} />
                الحساب فعّال (إلغاء التحديد يعطّل الدخول فوراً)
              </label>
            </>
          )}
          <Field label="الأدوار" required hint="يمكن منح أكثر من دور؛ تُجمع الصلاحيات">
            <RoleChecks roles={roles} selected={userForm.roleIds} onToggle={toggleRole} disabled={userBusy} />
          </Field>
          {userModal?.mode === 'edit' && userModal.user.id === actor.id ? (
            <div className="preview-box"><span className="muted">هذا حسابك الحالي. لا يمكن تعطيل آخر حساب قادر على إدارة المستخدمين أو تجريده من صلاحية إدارة المستخدمين.</span></div>
          ) : null}
        </form>
      </Modal>
    </div>
  )
}
