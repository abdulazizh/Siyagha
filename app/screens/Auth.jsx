'use client'
import { useEffect, useState } from 'react'
import { ipc } from '../lib/api'
import { Field, InlineError, useAsync } from '../lib/ui'

function AuthAside({ title, text, lines }) {
  return (
    <aside className="auth-aside">
      <div>
        <div className="auth-brand" style={{ color: 'var(--sidebar-ink)' }}>
          <img className="brand-mark-img" src="/logo-mark-dark.svg" alt="" aria-hidden="true" />
          <strong>صياغة</strong>
        </div>
        <h2>{title}</h2>
        <p>{text}</p>
        {lines ? (
          <div className="ledger-lines">
            {lines.map(line => (
              <div className="ledger-line" key={line.label}><span>{line.label}</span><span>{line.value}</span></div>
            ))}
          </div>
        ) : null}
      </div>
      <div style={{ fontSize: 12, color: 'var(--sidebar-muted)' }}>نظام محلي يعمل دون اتصال — البيانات مشفّرة على هذا الجهاز</div>
    </aside>
  )
}

export function SetupScreen({ status, onAuthed, onRestore }) {
  const [form, setForm] = useState({ shopName: status?.shopName === 'محل الصياغة' ? '' : (status?.shopName || ''), displayName: '', username: '', password: '', confirm: '' })
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const set = (key, value) => setForm(prev => ({ ...prev, [key]: value }))

  async function submit(event) {
    event.preventDefault()
    setError(null)
    if (!form.shopName.trim()) return setError({ message: 'أدخل اسم المحل', field: 'shopName' })
    if (form.password !== form.confirm) return setError({ message: 'كلمتا المرور غير متطابقتين', field: 'confirm' })
    setBusy(true)
    try {
      const session = await ipc('auth', 'setup', {
        shopName: form.shopName.trim(), displayName: form.displayName.trim() || form.username.trim(),
        username: form.username.trim(), password: form.password,
      })
      onAuthed(session)
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  return (
    <div className="auth-page">
      <div className="auth-panel">
        <form className="auth-card" onSubmit={submit}>
          <div className="auth-brand"><img className="brand-mark-img" src="/logo-mark-light.svg" alt="صياغة" aria-hidden="true" style={{ width: 64, height: 64 }} /><strong>صياغة</strong></div>
          <div>
            <h1>إعداد المحل لأول مرة</h1>
            <p className="muted" style={{ marginTop: 4 }}>أنشئ حساب المالك وبيانات المحل. يمكنك استيراد المخزون والملصقات لاحقاً من داخل البرنامج.</p>
          </div>
          <InlineError error={error} />
          <Field label="اسم المحل" required>
            <input className="input" value={form.shopName} onChange={e => set('shopName', e.target.value)} maxLength={80} autoFocus />
          </Field>
          <div className="form-grid">
            <Field label="اسم المالك" required>
              <input className="input" value={form.displayName} onChange={e => set('displayName', e.target.value)} maxLength={80} placeholder="مثال: أبو أحمد" />
            </Field>
            <Field label="اسم المستخدم للدخول" required hint="أحرف إنجليزية صغيرة وأرقام، 4 أحرف على الأقل">
              <input className="input ltr" dir="ltr" value={form.username} onChange={e => set('username', e.target.value.toLowerCase())} maxLength={32} autoComplete="off" placeholder="owner" />
            </Field>
          </div>
          <div className="form-grid">
            <Field label="كلمة المرور" required hint="8 محارف على الأقل">
              <input className="input ltr" dir="ltr" type="password" value={form.password} onChange={e => set('password', e.target.value)} autoComplete="new-password" />
            </Field>
            <Field label="تأكيد كلمة المرور" required>
              <input className="input ltr" dir="ltr" type="password" value={form.confirm} onChange={e => set('confirm', e.target.value)} autoComplete="new-password" />
            </Field>
          </div>
          <button className="btn btn-primary btn-lg btn-block" disabled={busy}>{busy ? 'جارٍ إنشاء المحل…' : 'إنشاء المحل والدخول'}</button>
          {onRestore ? (
            <button type="button" className="btn btn-ghost btn-block" onClick={onRestore} disabled={busy}>لديّ نسخة احتياطية سابقة — استعادة بدل إنشاء محل جديد</button>
          ) : null}
        </form>
      </div>
      <AuthAside
        title="دفتر الصائغ الرقمي"
        text="كل قطعة مصاغة تُسجَّل بوزنها وعيارها وحسابها لدى المورد. البيع بالوزن المسترجع والسعر المدخل، والكسر بوزن وعيار لكل قطعة (العيار 21 هو الشائع)، وحساب المورد بالعيار 24."
        lines={[{ label: 'العيار المعتمد للمصاغ', value: '21 / 24' }, { label: 'دقة الوزن', value: '0.001 غ' }, { label: 'العملة', value: 'دينار عراقي' }]}
      />
    </div>
  )
}

export function LoginScreen({ status, onAuthed, onRestore }) {
  const [form, setForm] = useState({ username: '', password: '' })
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  async function submit(event) {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const session = await ipc('auth', 'login', { username: form.username.trim(), password: form.password })
      onAuthed(session)
    } catch (e) { setError(e); setForm(prev => ({ ...prev, password: '' })) } finally { setBusy(false) }
  }

  return (
    <div className="auth-page">
      <div className="auth-panel">
        <form className="auth-card" onSubmit={submit}>
          <div className="auth-brand"><img className="brand-mark-img" src="/logo-mark-light.svg" alt="صياغة" aria-hidden="true" style={{ width: 64, height: 64 }} /><strong>صياغة</strong></div>
          <div>
            <h1>تسجيل الدخول</h1>
            <p className="muted" style={{ marginTop: 4 }}>{status?.shopName || 'محل الصياغة'} — أدخل بيانات حسابك للمتابعة.</p>
          </div>
          <InlineError error={error} />
          <Field label="اسم المستخدم" required>
            <input className="input ltr" dir="ltr" value={form.username} onChange={e => setForm({ ...form, username: e.target.value })} autoComplete="username" autoFocus maxLength={32} />
          </Field>
          <Field label="كلمة المرور" required>
            <input className="input ltr" dir="ltr" type="password" value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} autoComplete="current-password" />
          </Field>
          <button className="btn btn-primary btn-lg btn-block" disabled={busy || !form.username || !form.password}>{busy ? 'جارٍ التحقق…' : 'دخول'}</button>
          <div className="auth-foot">بعد 5 محاولات خاطئة يُقفل الحساب مؤقتاً 5 دقائق. الصلاحيات تُقرأ من قاعدة البيانات عند كل عملية.</div>
          {onRestore ? <button type="button" className="link-btn" onClick={onRestore}>استعادة نسخة احتياطية معتمدة</button> : null}
        </form>
      </div>
      <AuthAside
        title="كل حركة تُسجَّل بوزنها وتاريخها ومن اعتمدها"
        text="الاستلام والبيع والكسر والصهر والجرد والتسديد — عمليات ذرية مع تدقيق كامل، ولا يمكن تعديل المعتمد أو حذفه."
      />
    </div>
  )
}

export function LockScreen({ session, onUnlocked, onLogout }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  async function submit(event) {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const next = await ipc('auth', 'unlock', { password })
      setPassword('')
      onUnlocked(next)
    } catch (e) { setError(e); setPassword('') } finally { setBusy(false) }
  }

  return (
    <div className="auth-page">
      <div className="auth-panel">
        <form className="auth-card" onSubmit={submit}>
          <div className="auth-brand"><img className="brand-mark-img" src="/logo-mark-light.svg" alt="صياغة" aria-hidden="true" style={{ width: 64, height: 64 }} /><strong>صياغة</strong></div>
          <div>
            <h1>الشاشة مقفلة</h1>
            <p className="muted" style={{ marginTop: 4 }}>مرحباً {session?.actor?.displayName || session?.actor?.username} — أدخل كلمة المرور لمتابعة العمل على {session?.shopName || 'المحل'}.</p>
          </div>
          <InlineError error={error} />
          <Field label="كلمة المرور" required>
            <input className="input ltr" dir="ltr" type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" autoFocus />
          </Field>
          <button className="btn btn-primary btn-lg btn-block" disabled={busy || !password}>{busy ? 'جارٍ التحقق…' : 'فتح القفل'}</button>
          <button type="button" className="btn btn-ghost btn-block" onClick={onLogout} disabled={busy}>تسجيل الخروج والدخول بحساب آخر</button>
        </form>
      </div>
      <AuthAside title="القفل يحمي جلستك عند الابتعاد عن الجهاز" text="الجلسة تُقفل تلقائياً بعد مدة الخمول المحددة في الإعدادات. العملاء المعتمدون لا يتأثرون بالقفل." />
    </div>
  )
}

// First-run / lost-installation restore: available before any login.
export function InitialRestore({ onDone, onBack }) {
  const [picked, setPicked] = useState(null)
  const [secret, setSecret] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [checked, setChecked] = useState(null)

  async function pick() {
    setError(null)
    try {
      const res = await ipc('backup', 'pickFile')
      if (!res.canceled) { setPicked(res); setChecked(null) }
    } catch (e) { setError(e) }
  }

  async function verify() {
    setError(null); setBusy(true)
    try {
      const res = await ipc('backup', 'initialVerify', { token: picked.token, secret })
      setChecked(res)
    } catch (e) { setError(e); setChecked(null) } finally { setBusy(false) }
  }

  async function restore() {
    setError(null); setBusy(true)
    try {
      await ipc('backup', 'initialRestore', { token: picked.token, secret, confirmText: 'استعادة' })
      onDone()
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  return (
    <div className="auth-page">
      <div className="auth-panel">
        <div className="auth-card" style={{ maxWidth: 480 }}>
          <div className="auth-brand"><img className="brand-mark-img" src="/logo-mark-light.svg" alt="صياغة" aria-hidden="true" style={{ width: 64, height: 64 }} /><strong>صياغة</strong></div>
          <div>
            <h1>استعادة نسخة احتياطية</h1>
            <p className="muted" style={{ marginTop: 4 }}>اختر ملف نسخة صياغة (.sgbak) وأدخل سر الاسترداد الذي حفظته خارج الحاسوب. سيتم التحقق من سلامة النسخة قبل الاستبدال.</p>
          </div>
          <InlineError error={error} />
          <Field label="ملف النسخة" required>
            <div className="row">
              <button type="button" className="btn btn-secondary" onClick={pick} disabled={busy}>اختيار ملف…</button>
              <span className="muted">{picked ? picked.fileName : 'لم يُختر ملف'}</span>
            </div>
          </Field>
          <Field label="سر الاسترداد" required>
            <input className="input ltr" dir="ltr" type="password" value={secret} onChange={e => setSecret(e.target.value)} autoComplete="off" />
          </Field>
          {checked ? (
            <div className="preview-box">
              <strong>النسخة سليمة ✓</strong>
              <span className="muted">أُنشئت: {String(checked.header.createdAt).slice(0, 19).replace('T', ' ')} · الإصدار {checked.header.schemaVersion}</span>
              {checked.summary ? <span className="muted">القطع: {checked.summary.counts?.items ?? '—'} · العمليات: {checked.summary.counts?.operations ?? '—'} · المستخدمون: {checked.summary.counts?.users ?? '—'}</span> : null}
              {checked.summary?.lastBusinessDate ? <span className="muted">آخر يوم عمل داخل النسخة: <span className="ltr">{checked.summary.lastBusinessDate}</span></span> : null}
            </div>
          ) : null}
          <div className="row">
            <button type="button" className="btn btn-secondary" onClick={verify} disabled={busy || !picked || !secret}>تحقق من النسخة</button>
            <button type="button" className="btn btn-danger" onClick={restore} disabled={busy || !checked}>استعادة واستبدال البيانات</button>
          </div>
          <button type="button" className="btn btn-ghost btn-block" onClick={onBack} disabled={busy}>رجوع</button>
          <div className="auth-foot">تُحفظ نسخة أمان من القاعدة الحالية قبل الاستبدال، ويُطلب تسجيل الدخول من جديد.</div>
        </div>
      </div>
      <AuthAside title="استعادة معتمدة" text="تتحقق الاستعادة من التشفير والسلامة والقيود المرجعية قبل التبديل. بعد الاستعادة راجع الأرصدة والحركات، فقد تكون النسخة أقدم من آخر عمل." />
    </div>
  )
}

// Small helper hook screens can use for a session refresh.
export function useSessionRefresh(handler) {
  useEffect(() => {
    window.addEventListener('siyagha:auth-required', handler)
    return () => window.removeEventListener('siyagha:auth-required', handler)
  }, [handler])
}

// Keeps the linter aware that useAsync is re-exported for auth consumers.
export { useAsync }
