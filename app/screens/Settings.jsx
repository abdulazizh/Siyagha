'use client'
import { useEffect, useRef, useState } from 'react'
import { ipc, perm } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, StatusPill, Field, InlineError, useAsync, useToast } from '../lib/ui'
import Icon from '../lib/icons'
import LabelDesigner from './LabelDesigner'
import Backup from './Backup'
import AuditTrail from './AuditTrail'
import Access from './Access'

export function applyTheme(theme) {
  const value = theme === 'dark' ? 'dark' : 'light'
  try {
    document.documentElement.setAttribute('data-theme', value)
    localStorage.setItem('siyagha-theme', value)
  } catch { /* ignore storage errors */ }
  return value
}

const MAX_LOGO_BYTES = 5 * 1024 * 1024

// The V0.7 prototype shows the settings as a grid of panels; every panel opens
// a sub-page. The sub-page lives in params.tab so the whole screen is driven
// by one route, exactly like the prototype's state.tab.
// Match prototype V0.7 settings list exactly, with "users" kept per product decision.
const SETTINGS_ENTRIES = [
  { id: 'identity', title: 'هوية المحل', desc: 'اسم المحل ورفع الشعار', icon: 'gem' },
  { id: 'templates', title: 'قوالب تقارير Word', desc: 'رفع قالب DOCX وتجربة التصدير', icon: 'file' },
  { id: 'designer', title: 'تصميم ملصق الباركود', desc: 'قوالب جاهزة ومقاسات ومعاينة الطباعة', icon: 'print' },
  { id: 'references', title: 'القوائم المرجعية', desc: 'الأصناف وبلدان المنشأ', icon: 'box' },
  { id: 'appearance', title: 'المظهر', desc: 'الوضع النهاري والليلي', icon: 'sun' },
  { id: 'backup', title: 'حماية البيانات', desc: 'تصدير واستعادة تجريبية', icon: 'download' },
  { id: 'auditLog', title: 'سجل التدقيق', desc: 'التصحيحات وعكس العمليات', icon: 'audit' },
  { id: 'setup', title: 'الإعداد الأولي', desc: 'معاينة خطوات تهيئة المحل', icon: 'gem' },
  { id: 'users', title: 'المستخدمون والأدوار', desc: 'الحسابات والصلاحيات', icon: 'users' },
]

export default function Settings({ actor, params, navigate, onIdentitySaved }) {
  const toast = useToast()
  const canManage = perm(actor, 'settings.manage')
  const canBackup = perm(actor, 'backup.manage')
  const canAccess = perm(actor, 'access.manage')
  const canAudit = perm(actor, 'audit.view')
  const tab = params?.tab || null

  const settings = useAsync(() => ipc('settings', 'get'), [])
  const catalog = useAsync(() => ipc('settings', 'catalog'), [])

  const [form, setForm] = useState(null)
  const [saveError, setSaveError] = useState(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (settings.data && !form) {
      setForm({
        theme: settings.data.theme === 'dark' ? 'dark' : 'light',
        lockMinutes: String(settings.data.lockMinutes || 10),
      })
    }
  }, [settings.data, form])

  // ---- categories ----
  const [newCategory, setNewCategory] = useState('')
  const [catError, setCatError] = useState(null)
  const [catBusy, setCatBusy] = useState(false)
  const categories = catalog.data?.categories || []

  // ---- karats ----
  const [newKarat, setNewKarat] = useState('')
  const [karatError, setKaratError] = useState(null)
  const [karatBusy, setKaratBusy] = useState(false)
  const karats = catalog.data?.karats || []

  function changeTheme(theme) {
    setForm(prev => ({ ...prev, theme }))
    applyTheme(theme)
  }

  function resetForm() {
    if (!settings.data) return
    setForm({
      theme: settings.data.theme === 'dark' ? 'dark' : 'light',
      lockMinutes: String(settings.data.lockMinutes || 10),
    })
    applyTheme(settings.data.theme === 'dark' ? 'dark' : 'light')
    setSaveError(null)
  }

  async function persist(changes, message) {
    setSaveError(null)
    setSaving(true)
    try {
      const saved = await ipc('settings', 'save', changes)
      if (changes.theme !== undefined) applyTheme(saved.theme)
      setForm({ theme: saved.theme, lockMinutes: String(saved.lockMinutes) })
      toast.success(message)
      await settings.reload()
    } catch (e) { setSaveError(e) } finally { setSaving(false) }
  }

  async function addCategory(event) {
    event.preventDefault(); setCatError(null)
    if (!newCategory.trim()) { setCatError({ message: 'أدخل اسم الصنف', field: 'name' }); return }
    setCatBusy(true)
    try {
      await ipc('settings', 'addCategory', { name: newCategory.trim() })
      toast.success('أُضيف الصنف')
      setNewCategory('')
      await catalog.reload()
      await settings.reload()
    } catch (e) { setCatError(e) } finally { setCatBusy(false) }
  }

  async function toggleCategory(cat) {
    setCatError(null)
    try {
      await ipc('settings', 'setCategoryActive', { id: cat.id, active: !cat.active })
      toast.success(cat.active ? `عُطّل الصنف «${cat.name}»` : `فُعّل الصنف «${cat.name}»`)
      await catalog.reload()
      await settings.reload()
    } catch (e) { toast.error(e.message) }
  }

  async function addKarat(event) {
    event.preventDefault(); setKaratError(null)
    const value = Number(newKarat)
    if (!Number.isInteger(value) || value < 1 || value > 24) { setKaratError({ message: 'أدخل رقم عيار بين 1 و 24', field: 'karat' }); return }
    setKaratBusy(true)
    try {
      await ipc('settings', 'addKarat', { karat: value })
      toast.success('تم حفظ العيار')
      setNewKarat('')
      await catalog.reload()
    } catch (e) { setKaratError(e) } finally { setKaratBusy(false) }
  }

  async function toggleKarat(k) {
    setKaratError(null)
    try {
      await ipc('settings', 'setKaratActive', { id: k.id, active: !k.active })
      toast.success(k.active ? `تم إيقاف عيار ${k.karat}` : `تم تفعيل عيار ${k.karat}`)
      await catalog.reload()
    } catch (e) { toast.error(e.message) }
  }

  const goTab = (id) => navigate('settings', id ? { tab: id } : undefined)
  const backToList = () => navigate('settings', undefined)

  function subPageHead(title) {
    // Match prototype V0.7 settingHead: title only + "إلى الإعدادات" back action.
    return (
      <PageHeader
        title={title}
        actions={(
          <button type="button" className="btn btn-secondary btn-sm" onClick={backToList}>
            <Icon name="back" className="icon-sm" /> إلى الإعدادات
          </button>
        )}
      />
    )
  }

  // The list page — matches prototype V0.7 settings list (exact), plus users/roles kept.
  if (!tab) {
    return (
      <div>
        <PageHeader title="الإعدادات" />
        <div className="settingslist">
          {SETTINGS_ENTRIES.map(entry => (
            <button
              key={entry.id}
              type="button"
              className="panel pad"
              onClick={() => goTab(entry.id)}
            >
              <Icon name={entry.icon} size={25} />
              <div>
                <strong>{entry.title}</strong>
                <small>{entry.desc}</small>
              </div>
            </button>
          ))}
        </div>

        <section className="panel pad" style={{ marginTop: 16 }}>
          <h2>عن النموذج</h2>
          <p className="muted" style={{ marginTop: 8 }}>
            يعمل هذا الملف دون اتصال. تحفظ بيانات التجربة في تخزين المتصفح المحلي إذا سمح به. لا تستخدمه لمخزون أو حسابات حقيقية، ولا يتصل بأي طابعة باركود مباشرة.
          </p>
        </section>
      </div>
    )
  }

  // ---- هوية المحل ----
  if (tab === 'identity') {
    if (settings.loading && !settings.data) return <LoadingState label="جارٍ تحميل الإعدادات…" />
    if (settings.error && !settings.data) return <ErrorState error={settings.error} onRetry={settings.reload} />
    if (!settings.data) return <LoadingState />
    return <ShopIdentity settings={settings.data} canManage={canManage} onBack={backToList} onSaved={onIdentitySaved} />
  }

  // ---- المظهر ----
  if (tab === 'appearance') {
    if (settings.loading && !settings.data) return <LoadingState label="جارٍ تحميل الإعدادات…" />
    if (settings.error && !settings.data) return <ErrorState error={settings.error} onRetry={settings.reload} />
    if (!form) return <LoadingState />
    return (
      <div>
        {subPageHead('المظهر')}
        <section className="panel">
          <div className="panel-head"><h2>المظهر</h2></div>
          <div className="panel-body stack-sm">
            <InlineError error={saveError} />
            <Field label="المظهر" hint={canManage ? 'يُحفظ لكل المحل ويُطبّق فوراً على هذا الجهاز' : 'يتطلب صلاحية إدارة الإعدادات'}>
              <div className="row" role="group" aria-label="المظهر">
                <button type="button" className={`btn ${form.theme === 'light' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => changeTheme('light')} disabled={saving} aria-pressed={form.theme === 'light'}>فاتح — دفتر ذهبي</button>
                <button type="button" className={`btn ${form.theme === 'dark' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => changeTheme('dark')} disabled={saving} aria-pressed={form.theme === 'dark'}>داكن — ورشة ليلية</button>
              </div>
            </Field>
            <span className="muted" style={{ fontSize: 12.5 }}>
              الوضع الحالي: {form.theme === 'dark' ? 'داكن — ورشة ليلية' : 'فاتح — دفتر ذهبي'}. يُطبّق التغيير فوراً على هذا الجهاز، ويُحفظ مع إعدادات المحل.
            </span>
            {canManage ? (
              <div className="row">
                <button type="button" className="btn btn-primary" disabled={saving} onClick={() => persist({ theme: form.theme }, 'حُفظ المظهر')}>{saving ? 'جارٍ الحفظ…' : 'حفظ المظهر'}</button>
                <button type="button" className="btn btn-ghost" disabled={saving} onClick={resetForm}>تراجع</button>
              </div>
            ) : (
              <div className="preview-box"><strong>وضع العرض فقط</strong><span className="muted">حفظ المظهر متاح لمن يملك صلاحية إدارة الإعدادات (المالك).</span></div>
            )}
          </div>
        </section>
      </div>
    )
  }

  // ---- قوالب تقارير Word ----
  if (tab === 'templates') {
    return (
      <div>
        {subPageHead('قوالب تقارير Word')}
        <WordTemplates />
        <section className="panel" style={{ marginTop: 12 }}>
          <div className="panel-head"><h2>قوالب فواتير الزبائن</h2></div>
          <div className="panel-body stack-sm">
            <p className="muted" style={{ margin: 0 }}>تصميم فاتورة الزبون، رفع قوالب HTML جاهزة، واختيار القالب الافتراضي الذي تُطبع به الفواتير بعد كل بيع.</p>
            <button type="button" className="btn btn-secondary" onClick={() => navigate('invoices')}>
              فتح شاشة الفواتير
            </button>
          </div>
        </section>
      </div>
    )
  }

  // ---- تصميم ملصق الباركود ----
  if (tab === 'designer') {
    return (
      <div>
        {subPageHead('تصميم ملصق الباركود')}
        <LabelDesigner actor={actor} navigate={navigate} embedded />
      </div>
    )
  }

  // ---- القوائم المرجعية ----
  if (tab === 'references') {
    return (
      <div>
        {subPageHead('القوائم المرجعية')}
        <div className="grid-2">
          <section className="panel">
            <div className="panel-head">
              <h2>الأصناف ({categories.length})</h2>
              <span className="muted" style={{ fontSize: 12.5 }}>{categories.filter(c => c.active).length} نشط</span>
            </div>
            <div className="panel-body flush">
              {catalog.loading && !catalog.data ? <LoadingState /> : catalog.error && !catalog.data ? <ErrorState error={catalog.error} onRetry={catalog.reload} /> : categories.length === 0 ? <EmptyState icon="▤" title="لا توجد أصناف" /> : (
                <div className="table-wrap">
                  <table className="table table-compact">
                    <thead><tr><th>الصنف</th><th>الحالة</th><th></th></tr></thead>
                    <tbody>
                      {categories.map(cat => (
                        <tr key={cat.id}>
                          <td className="cell-main">{cat.name}</td>
                          <td><StatusPill status={cat.active ? 'active' : 'VOID'} tone={cat.active ? 'success' : 'muted'}>{cat.active ? 'نشط' : 'معطّل'}</StatusPill></td>
                          <td className="nowrap">
                            {canManage ? (
                              <button type="button" className="btn btn-secondary btn-sm" onClick={() => toggleCategory(cat)}>{cat.active ? 'تعطيل' : 'تفعيل'}</button>
                            ) : <span className="muted" style={{ fontSize: 12 }}>للمالك فقط</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>

          <div className="stack">
            {canManage ? (
              <form className="panel" onSubmit={addCategory}>
                <div className="panel-head"><h2>إضافة صنف جديد</h2></div>
                <div className="panel-body stack-sm">
                  <InlineError error={catError} />
                  <Field label="اسم الصنف" required hint="مثال: خواتم، سلاسل، أساور، أقراط، تعليقات… إعادة إضافة اسم معطّل تفعّله من جديد.">
                    <input className="input" value={newCategory} onChange={e => setNewCategory(e.target.value)} maxLength={40} disabled={catBusy} placeholder="اسم الصنف" />
                  </Field>
                  <button className="btn btn-primary" disabled={catBusy || !newCategory.trim()}>{catBusy ? 'جارٍ الإضافة…' : 'إضافة الصنف'}</button>
                </div>
              </form>
            ) : null}

            <CountriesPanel catalog={catalog} canManage={canManage} />

            <section className="panel">
              <div className="panel-head">
                <h2>العيارات ({karats.length})</h2>
                <span className="muted" style={{ fontSize: 12.5 }}>{karats.filter(k => k.active).length} مفعّل</span>
              </div>
              <div className="panel-body stack-sm">
                <InlineError error={karatError} />
                <div className="table-wrap">
                  <table className="table table-compact">
                    <thead><tr><th>العيار</th><th>الحالة</th><th></th></tr></thead>
                    <tbody>
                      {karats.map(k => (
                        <tr key={k.id}>
                          <td className="cell-main">عيار {k.karat}</td>
                          <td><StatusPill status={k.active ? 'active' : 'VOID'} tone={k.active ? 'success' : 'muted'}>{k.active ? 'مفعّل' : 'موقوف'}</StatusPill></td>
                          <td className="nowrap">
                            {canManage ? (
                              <button type="button" className="btn btn-secondary btn-sm" onClick={() => toggleKarat(k)}>{k.active ? 'إيقاف' : 'تفعيل'}</button>
                            ) : <span className="muted" style={{ fontSize: 12 }}>للقراءة فقط</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {canManage ? (
                  <form className="row" onSubmit={addKarat}>
                    <input className="input ltr" dir="ltr" inputMode="numeric" value={newKarat} onChange={e => setNewKarat(e.target.value.replace(/\D/g, '').slice(0, 2))} placeholder="مثال: 18" style={{ maxWidth: 120 }} disabled={karatBusy} />
                    <button className="btn btn-primary" disabled={karatBusy || !newKarat}>{karatBusy ? 'جارٍ الحفظ…' : 'إضافة عيار'}</button>
                  </form>
                ) : null}
                <span className="muted" style={{ fontSize: 12.5 }}>
                  العيار الموقوف يختفي من كل الشاشات (الرئيسية، الاستلام، المخزون، التقارير) ولا يُقبل في العمليات الجديدة، وتبقى بياناته القديمة محفوظة. يجب أن يبقى عيار واحد مفعّلًا على الأقل.
                </span>
              </div>
            </section>

            {canBackup ? (
              <section className="panel">
                <div className="panel-head"><h2>النسخ الاحتياطي والاستعادة</h2></div>
                <div className="panel-body stack-sm">
                  <span className="muted" style={{ fontSize: 13 }}>النسخ التلقائية المحلية والخارجية، سر الاسترداد، التحقق من النسخ، والاستعادة المعتمدة من شاشة الحماية.</span>
                  <button type="button" className="btn btn-secondary" onClick={() => goTab('backup')}>فتح شاشة الحماية</button>
                </div>
              </section>
            ) : null}
          </div>
        </div>
      </div>
    )
  }

  // ---- حماية البيانات ----
  if (tab === 'backup') {
    return (
      <div>
        {subPageHead('حماية البيانات')}
        {canBackup ? <Backup actor={actor} embedded /> : (
          <EmptyState icon="◇" title="لا تملك صلاحية إدارة النسخ والاستعادة" hint="حماية البيانات متاحة لمن يملك صلاحية النسخ الاحتياطي (المالك)." />
        )}
      </div>
    )
  }

  // ---- سجل التدقيق ----
  if (tab === 'auditLog') {
    return (
      <div>
        {subPageHead('سجل التدقيق')}
        {canAudit ? <AuditTrail actor={actor} embedded /> : (
          <EmptyState icon="◇" title="لا تملك صلاحية عرض سجل التدقيق" hint="سجل التدقيق متاح للمالك فقط." />
        )}
      </div>
    )
  }

  // ---- المستخدمون والأدوار ----
  if (tab === 'users') {
    return (
      <div className="stack">
        {subPageHead('المستخدمون والأدوار')}
        {canManage && (
          <section className="panel">
            <div className="panel-head"><h2>القفل التلقائي</h2></div>
            {form ? (
              <form className="panel-body stack-sm" onSubmit={event => {
                event.preventDefault()
                persist({ lockMinutes: Number(form.lockMinutes) }, 'حُفظت مدة القفل التلقائي')
              }}>
                <InlineError error={saveError} />
                <Field label="القفل التلقائي بعد الخمول (بالدقائق)" hint="من 1 إلى 120 دقيقة. يُطبّق على الجلسة الحالية فور الحفظ وعلى تسجيلات الدخول اللاحقة.">
                  <input className="input" type="number" min={1} max={120} step={1} required
                    value={form.lockMinutes} onChange={event => setForm({ ...form, lockMinutes: event.target.value })}
                    disabled={saving} style={{ maxWidth: 140 }} />
                </Field>
                <div className="row"><button className="btn btn-primary" disabled={saving}>{saving ? 'جارٍ الحفظ…' : 'حفظ مدة القفل'}</button></div>
              </form>
            ) : settings.error ? <ErrorState error={settings.error} onRetry={settings.reload} /> : <LoadingState />}
          </section>
        )}
        {canAccess ? <Access actor={actor} embedded /> : (
          <EmptyState icon="◇" title="لا تملك صلاحية إدارة المستخدمين والأدوار" hint="إدارة الحسابات متاحة لمن يملك صلاحية إدارة المستخدمين (المالك)." />
        )}
      </div>
    )
  }

  // ---- الإعداد الأولي ----
  if (tab === 'setup') {
    return (
      <div>
        {subPageHead('الإعداد الأولي')}
        <SetupChecklist navigate={navigate} />
      </div>
    )
  }

  // Unknown tab — fall back to the list.
  return (
    <div>
      <PageHeader title="الإعدادات" />
      <div className="grid-3">
        {SETTINGS_ENTRIES.map(entry => (
          <button
            key={entry.id}
            type="button"
            className="panel"
            onClick={() => goTab(entry.id)}
            style={{ display: 'flex', gap: 12, alignItems: 'center', textAlign: 'start', width: '100%', padding: 16, cursor: 'pointer' }}
          >
            <span style={{ color: 'var(--accent-strong)', display: 'flex' }}><Icon name={entry.icon} size={22} /></span>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <strong>{entry.title}</strong>
              <small className="muted" style={{ fontSize: 12.5 }}>{entry.desc}</small>
            </div>
          </button>
        ))}
      </div>
    </div>
  )
}

function CountriesPanel({ catalog, canManage }) {
  const toast = useToast()
  const [name, setName] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const countries = catalog.data?.countries || []

  async function save(country) {
    setError(null)
    setBusy(true)
    try {
      if (country) {
        await ipc('settings', 'setCountryActive', { id: country.id, active: !country.active })
        toast.success(country.active ? 'عُطّل بلد المنشأ' : 'فُعّل بلد المنشأ')
      } else {
        await ipc('settings', 'addCountry', { name: name.trim() })
        setName('')
        toast.success('حُفظ بلد المنشأ')
      }
      await catalog.reload()
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  return (
    <section className="panel">
      <div className="panel-head"><h2>بلدان المنشأ ({countries.length})</h2></div>
      <div className="panel-body stack-sm">
        <InlineError error={error} />
        {catalog.loading && !catalog.data ? <LoadingState /> : catalog.error && !catalog.data ? <ErrorState error={catalog.error} onRetry={catalog.reload} /> : (
          <>
            {countries.length ? (
              <div className="table-wrap">
                <table className="table table-compact">
                  <thead><tr><th>بلد المنشأ</th><th>الحالة</th>{canManage && <th>الإجراء</th>}</tr></thead>
                  <tbody>{countries.map(country => (
                    <tr key={country.id}>
                      <td>{country.name}</td>
                      <td><StatusPill tone={country.active ? 'success' : 'muted'}>{country.active ? 'نشط' : 'معطّل'}</StatusPill></td>
                      {canManage && <td><button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => save(country)}>{country.active ? 'تعطيل' : 'تفعيل'}</button></td>}
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            ) : <p className="muted">لا توجد بلدان منشأ مسجّلة.</p>}
            {canManage && <form className="stack-sm" onSubmit={event => { event.preventDefault(); save() }}>
              <Field label="اسم بلد المنشأ">
                <input className="input" value={name} onChange={event => setName(event.target.value)} maxLength={40} required disabled={busy} />
              </Field>
              <div className="row"><button className="btn btn-primary" disabled={busy || !name.trim()}>إضافة منشأ</button></div>
            </form>}
          </>
        )}
      </div>
    </section>
  )
}

function ShopIdentity({ settings, canManage, onBack, onSaved }) {
  const toast = useToast()
  const fileRef = useRef(null)
  const [shopName, setShopName] = useState(settings.shopName || '')
  const [logoDataUrl, setLogoDataUrl] = useState(settings.logoDataUrl || null)
  const [logoError, setLogoError] = useState(null)
  const [saveError, setSaveError] = useState(null)
  const [reading, setReading] = useState(false)
  const [saving, setSaving] = useState(false)
  const busy = reading || saving

  async function onLogoFile(event) {
    const input = event.currentTarget
    const file = input.files[0]
    if (!file) return
    setLogoError(null)
    setReading(true)
    try {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > MAX_LOGO_BYTES) {
        throw new Error('اختر صورة PNG أو JPG أو WebP حتى 5 ميغابايت')
      }
      const image = await createImageBitmap(file)
      try {
        const scale = Math.min(1, 480 / Math.max(image.width, image.height))
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(image.width * scale))
        canvas.height = Math.max(1, Math.round(image.height * scale))
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height)
        const logo = canvas.toDataURL('image/png')
        if (input.isConnected && input.files[0] === file) setLogoDataUrl(logo)
      } finally {
        image.close()
      }
    } catch {
      input.value = ''
      setLogoError({ message: 'تعذّر تحميل الشعار. اختر صورة PNG أو JPG أو WebP صالحة حتى 5 ميغابايت.' })
    } finally {
      setReading(false)
    }
  }

  function clearLogo() {
    fileRef.current.value = ''
    setLogoError(null)
    setLogoDataUrl(null)
  }

  async function saveIdentity(event) {
    event.preventDefault()
    if (!canManage || busy) return
    const name = shopName.trim()
    if (!name) { setSaveError({ message: 'أدخل اسم المحل' }); return }
    setSaveError(null)
    setSaving(true)
    try {
      const saved = await ipc('settings', 'save', { shopName: name, logoDataUrl })
      setShopName(saved.shopName)
      setLogoDataUrl(saved.logoDataUrl)
      if (fileRef.current) fileRef.current.value = ''
      setLogoError(null)
      onSaved?.(saved)
      toast.success('حُفظ اسم المحل وشعاره')
    } catch (error) {
      setSaveError(error)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="shop-identity">
      <PageHeader title="هوية المحل" actions={(
        <button type="button" className="btn btn-secondary" onClick={onBack}>
          <Icon name="back" /> كل الإعدادات
        </button>
      )} />
      <form className="shop-identity-grid" onSubmit={saveIdentity}>
        <section className="panel stack">
          <h2>اسم المحل وشعاره</h2>
          <Field label="اسم المحل">
            <input className="input" name="shop" value={shopName} onChange={event => setShopName(event.target.value)}
              maxLength={80} required disabled={!canManage || saving} />
          </Field>
          <Field label="ملف الشعار">
            <input ref={fileRef} className="input" type="file" accept=".png,.jpg,.jpeg,.webp"
              onChange={onLogoFile} disabled={!canManage || busy} aria-describedby="shop-logo-limit" />
          </Field>
          <small className="muted" id="shop-logo-limit">PNG أو JPG أو WebP حتى 5 ميغابايت</small>
          <InlineError error={logoError} />
          <InlineError error={saveError} />
          {canManage ? (
            <div className="row">
              <button className="btn btn-primary" disabled={busy}>{saving ? 'جارٍ الحفظ…' : 'حفظ الهوية'}</button>
              <button type="button" className="btn btn-ghost shop-logo-remove" onClick={clearLogo} disabled={busy}>إزالة الشعار</button>
            </div>
          ) : <p className="muted">تعديل هوية المحل متاح للمالك.</p>}
        </section>
        <section className="panel stack">
          <h2>المعاينة</h2>
          <div className="shop-identity-preview">
            {logoDataUrl ? <img src={logoDataUrl} alt="شعار المحل" /> : <Icon name="gem" />}
            <strong>{shopName}</strong>
          </div>
          <p className="muted">يظهر الشعار في القائمة وملصقات الباركود وقوالب Word التي تتضمن الشعار.</p>
        </section>
      </form>
    </div>
  )
}

// Checklist of the first-run setup steps. Each row states only what can be
// read from the local database — nothing is assumed complete.
function SetupChecklist({ navigate }) {
  const settings = useAsync(() => ipc('settings', 'get'), [])
  const catalog = useAsync(() => ipc('settings', 'catalog'), [])
  const suppliers = useAsync(() => ipc('suppliers', 'list'), [])
  const items = useAsync(() => ipc('inventory', 'list', { page: 1, pageSize: 1 }), [])
  const labelTemplates = useAsync(() => ipc('labels', 'templates'), [])
  const backups = useAsync(() => ipc('backup', 'history'), [])

  const categories = catalog.data?.categories || []
  const supplierRows = suppliers.data || []
  const itemTotal = items.data?.total ?? items.data?.rows?.length ?? 0
  const templateCount = labelTemplates.data?.templates?.length || 0
  const backupRows = backups.data || []

  function step({ label, done, note, error, loading, button, target }) {
    const state = done ? 'مكتمل' : 'لم يُعتمد'
    const detail = error ? 'تعذّر التحقق من البيانات' : loading ? 'جارٍ التحقق…' : note
    return { label, state, done, detail, button, target }
  }

  const steps = [
    step({
      label: 'بيانات المحل',
      done: Boolean(settings.data?.shopName),
      note: settings.data?.shopName || 'لم يُحدَّد اسم المحل بعد',
      error: settings.error, loading: settings.loading,
      button: 'هوية المحل', target: ['settings', { tab: 'identity' }],
    }),
    step({
      label: 'القوائم المرجعية',
      done: categories.length > 0,
      note: categories.length ? `${categories.length} صنف في القائمة` : 'لا توجد أصناف مضافة',
      error: catalog.error, loading: catalog.loading,
      button: 'القوائم المرجعية', target: ['settings', { tab: 'references' }],
    }),
    step({
      label: 'الموردون والأرصدة',
      done: supplierRows.length > 0,
      note: supplierRows.length ? `${supplierRows.length} مورد مسجّل` : 'لا يوجد موردون',
      error: suppliers.error, loading: suppliers.loading,
      button: 'شاشة الموردين', target: ['suppliers'],
    }),
    step({
      label: 'المخزون الافتتاحي',
      done: itemTotal > 0,
      note: itemTotal ? `${itemTotal} قطعة في المخزون` : 'لا توجد قطع مسجّلة',
      error: items.error, loading: items.loading,
      button: 'المخزون الافتتاحي', target: ['inventory', { tab: 'import' }],
    }),
    step({
      label: 'الملصقات والطابعة',
      done: templateCount > 0,
      note: templateCount ? `${templateCount} قالب ملصق` : 'لا توجد قوالب ملصق',
      error: labelTemplates.error, loading: labelTemplates.loading,
      button: 'تصميم الملصق', target: ['settings', { tab: 'designer' }],
    }),
    step({
      label: 'حماية البيانات',
      done: backupRows.length > 0,
      note: backupRows.length ? 'توجد نسخة مسجّلة' : 'لا توجد نسخة مسجّلة',
      error: backups.error, loading: backups.loading,
      button: 'حماية البيانات', target: ['settings', { tab: 'backup' }],
    }),
  ]

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>خطوات تهيئة المحل</h2>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { settings.reload(); catalog.reload(); suppliers.reload(); items.reload(); labelTemplates.reload(); backups.reload() }}>تحديث</button>
      </div>
      <div className="panel-body flush">
        {steps.map((row, index) => (
          <div key={row.label} className="row-between" style={{ padding: '12px 16px', borderBottom: index < steps.length - 1 ? '1px solid var(--border)' : 'none' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <strong>{index + 1}. {row.label}</strong>
              <span className="muted" style={{ fontSize: 12.5 }}>{row.detail}</span>
            </div>
            <div className="row">
              <StatusPill status={row.done ? 'COMPLETED' : 'DRAFT'} tone={row.done ? 'success' : 'muted'}>{row.state}</StatusPill>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate(row.target[0], row.target[1])}>{row.button}</button>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

function WordTemplates(){
 const templates=useAsync(()=>ipc('settings','wordTemplates'),[])
 const [type,setType]=useState('all'),[busy,setBusy]=useState(false)
 const toast=useToast()
 async function save(file,remove=false){
  if(!file&&!remove)return
  setBusy(true)
  try{
   if(file&&file.size>1572864)throw Error('الحد الأقصى 1.5 ميغابايت')
   const data=file?await new Promise((ok,no)=>{const r=new FileReader();r.onload=()=>ok(r.result.split(',')[1]);r.onerror=no;r.readAsDataURL(file)}):''
   await ipc('settings','wordSave',{type,name:file?.name,base64:data,remove})
   await templates.reload();toast.success('حُفظ إعداد القالب')
  }catch(e){toast.error(e.message)}finally{setBusy(false)}
 }
 return <section className="panel"><div className="panel-head"><h2>قوالب تقارير Word</h2><a href="/Siyagha-Template.docx" download>تنزيل القالب النموذجي</a></div><div className="panel-body stack">
 <label>التقرير <select className="select" value={type} onChange={e=>setType(e.target.value)}>{Object.entries({all:'القالب العام',inventory:'المخزون',sales:'المبيعات',suppliers:'الموردون',scrap:'الكسر والخالص',stocktakes:'الجرد',operations:'الحركات'}).map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
 <span>{templates.data?.[type]||'يُستخدم القالب الافتراضي'}</span><label>رفع قالب DOCX <input type="file" accept=".docx" disabled={busy} onChange={e=>{save(e.target.files?.[0]);e.target.value=''}}/></label>
 {templates.data?.[type]&&<button className="btn btn-secondary" disabled={busy} onClick={()=>save(null,true)}>العودة للقالب الافتراضي</button>}</div></section>
}
