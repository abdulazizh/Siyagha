'use client'
import { useEffect, useState } from 'react'
import { ipc, fmtWeight, fmtIqd, fmtDateTime, fmtBytes } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, ConfirmDialog, StatusPill, Field, InlineError, Tabs, useAsync, useToast } from '../lib/ui'
import Icon from '../lib/icons'

const SCOPE_LABELS = { LOCAL: 'محلية (المجلد المحلي)', EXTERNAL: 'خارجية (وسيط منفصل)', MANUAL: 'يدوية (مجلد أختاره)', RESTORE: 'استعادة' }

function BackupHeader({ header }) {
  if (!header) return null
  return (
    <div className="preview-box">
      <div className="row-between">
        <strong>النسخة سليمة ✓</strong>
        <StatusPill status="VERIFIED" tone="success">{SCOPE_LABELS[header.scope] || header.scope}</StatusPill>
      </div>
      <div className="detail-grid">
        <div className="detail-box"><span>تاريخ الإنشاء</span><strong className="ltr">{fmtDateTime(header.createdAt)}</strong></div>
        <div className="detail-box"><span>إصدار المخطط</span><strong className="ltr">{header.schemaVersion}</strong></div>
        <div className="detail-box"><span>معرّف النسخة</span><strong className="ltr mono-sm">{header.backupId}</strong></div>
        {header.reason ? <div className="detail-box"><span>السبب</span><strong>{header.reason}</strong></div> : null}
        {header.digest ? <div className="detail-box"><span>البصمة</span><strong className="ltr mono-sm" title={header.digest}>{String(header.digest).slice(0, 16)}…</strong></div> : null}
      </div>
    </div>
  )
}

function BackupSummary({ summary }) {
  if (!summary) return null
  const counts = summary.counts || {}
  const balances = summary.balances || {}
  return (
    <div className="panel">
      <div className="panel-head"><h2><Icon name="box" className="icon-sm" /> محتويات النسخة</h2></div>
      <div className="panel-body">
        <div className="detail-grid">
          <div className="detail-box"><span>المستخدمون</span><strong className="ltr">{counts.users ?? '—'}</strong></div>
          <div className="detail-box"><span>القطع</span><strong className="ltr">{counts.items ?? '—'}</strong></div>
          <div className="detail-box"><span>العمليات</span><strong className="ltr">{counts.operations ?? '—'}</strong></div>
          <div className="detail-box"><span>عمليات البيع</span><strong className="ltr">{counts.sales ?? '—'}</strong></div>
          <div className="detail-box"><span>المصاغ المتاح (صافي)</span><strong className="ltr">{fmtWeight(balances.availableNetMg)} غ</strong></div>
          <div className="detail-box"><span>الكسر</span><strong className="ltr">{fmtWeight(balances.scrapMg)} غ</strong></div>
          <div className="detail-box"><span>الخالص عيار 24</span><strong className="ltr">{fmtWeight(balances.pure24Mg)} غ</strong></div>
          <div className="detail-box"><span>ديون الموردين (24)</span><strong className="ltr">{fmtWeight(balances.gold24Mg)} غ</strong></div>
          <div className="detail-box"><span>أجور الموردين</span><strong className="ltr">{fmtIqd(balances.feeIqd)}</strong></div>
          <div className="detail-box"><span>آخر يوم عمل</span><strong className="ltr">{summary.lastBusinessDate || '—'}</strong></div>
          <div className="detail-box"><span>آخر عملية</span><strong className="ltr">{summary.lastOperationAt ? fmtDateTime(summary.lastOperationAt) : '—'}</strong></div>
          {summary.openStocktake ? <div className="detail-box"><span>جرد مفتوح داخل النسخة</span><strong>{summary.openStocktake}</strong></div> : null}
        </div>
      </div>
    </div>
  )
}

export default function Backup({ actor, embedded }) {
  const toast = useToast()
  const auto = useAsync(() => ipc('backup', 'autoStatus'), [])
  const history = useAsync(() => ipc('backup', 'history'), [])
  const [tab, setTab] = useState('status')

  async function refreshAll() {
    await Promise.all([auto.reload(), history.reload()])
  }

  // ---- external dir ----
  const [dirBusy, setDirBusy] = useState(false)
  const [clearOpen, setClearOpen] = useState(false)
  const [clearBusy, setClearBusy] = useState(false)

  async function setExternalDir() {
    setDirBusy(true)
    try {
      const res = await ipc('backup', 'setExternalDir')
      if (!res.canceled) {
        toast.success(`ضُبط مجلد النسخ الخارجي: ${res.externalDir}${res.lastExternalAt ? ' — أُنشئت أول نسخة خارجية' : ''}`)
        await refreshAll()
      }
    } catch (e) { toast.error(e.message) } finally { setDirBusy(false) }
  }
  async function clearExternalDir() {
    setClearBusy(true)
    try {
      await ipc('backup', 'clearExternalDir')
      toast.success('أُلغي مجلد النسخ الخارجي')
      setClearOpen(false)
      await refreshAll()
    } catch (e) { toast.error(e.message) } finally { setClearBusy(false) }
  }

  // ---- reveal secret ----
  const [secretPassword, setSecretPassword] = useState('')
  const [secretError, setSecretError] = useState(null)
  const [secretBusy, setSecretBusy] = useState(false)
  const [revealed, setRevealed] = useState(null)
  async function revealSecret(event) {
    event.preventDefault(); setSecretError(null)
    if (!secretPassword) { setSecretError({ message: 'أدخل كلمة مرورك لعرض سر الاسترداد', field: 'reauthPassword' }); return }
    setSecretBusy(true)
    try {
      const res = await ipc('backup', 'revealSecret', { reauthPassword: secretPassword })
      setRevealed(res.secret); setSecretPassword('')
    } catch (e) { setSecretError(e) } finally { setSecretBusy(false) }
  }
  async function copySecret() {
    try {
      await navigator.clipboard.writeText(revealed)
      toast.success('نُسخ السر إلى الحافظة')
    } catch { toast.warn('تعذّر النسخ التلقائي. حدّد السر وانسخه يدوياً.') }
  }

  // ---- manual backup ----
  const [manual, setManual] = useState({ scope: 'MANUAL', useRecovery: true, secret: '', reason: '' })
  const [dirToken, setDirToken] = useState(null)
  const [dirName, setDirName] = useState('')
  const [manualError, setManualError] = useState(null)
  const [manualBusy, setManualBusy] = useState(false)
  const [lastResult, setLastResult] = useState(null)

  async function chooseManualDir() {
    setManualError(null)
    try {
      const res = await ipc('backup', 'chooseDir')
      if (!res.canceled) { setDirToken(res.token); setDirName(res.dirName) }
    } catch (e) { setManualError(e) }
  }
  async function runManualBackup(event) {
    event.preventDefault(); setManualError(null)
    if (!manual.useRecovery && manual.secret.length < 8) { setManualError({ message: 'سر الاسترداد يجب أن يكون 8 محارف على الأقل', field: 'secret' }); return }
    if (manual.scope === 'MANUAL' && !dirToken) { setManualError({ message: 'اختر مجلد الحفظ أولاً', field: 'directory' }); return }
    if (manual.scope === 'EXTERNAL' && !auto.data?.externalDir) { setManualError({ message: 'اضبط مجلد النسخ الخارجي أولاً من أعلى الشاشة', field: 'directory' }); return }
    setManualBusy(true)
    try {
      const res = await ipc('backup', 'create', {
        scope: manual.scope, useRecovery: Boolean(manual.useRecovery), secret: manual.useRecovery ? undefined : manual.secret,
        dirToken: manual.scope === 'MANUAL' ? dirToken : undefined, reason: manual.reason.trim() || 'نسخة يدوية من شاشة الحماية',
      })
      if (res.canceled) return
      setLastResult(res)
      setDirToken(null); setDirName(''); setManual(prev => ({ ...prev, secret: '', reason: '' }))
      toast.success('أُنشئت النسخة الاحتياطية وتحقّق البرنامج من سلامتها')
      await refreshAll()
    } catch (e) { setManualError(e) } finally { setManualBusy(false) }
  }

  // ---- verify ----
  const [verifyFile, setVerifyFile] = useState(null)
  const [verifySecret, setVerifySecret] = useState('')
  const [verifyError, setVerifyError] = useState(null)
  const [verifyBusy, setVerifyBusy] = useState(false)
  const [verifyResult, setVerifyResult] = useState(null)
  async function pickVerifyFile() {
    setVerifyError(null)
    try {
      const res = await ipc('backup', 'pickFile')
      if (!res.canceled) { setVerifyFile(res); setVerifyResult(null) }
    } catch (e) { setVerifyError(e) }
  }
  async function runVerify(event) {
    event.preventDefault(); setVerifyError(null); setVerifyResult(null)
    if (!verifyFile) { setVerifyError({ message: 'اختر ملف نسخة احتياطية أولاً', field: 'file' }); return }
    if (!verifySecret) { setVerifyError({ message: 'أدخل سر الاسترداد', field: 'secret' }); return }
    setVerifyBusy(true)
    try {
      const res = await ipc('backup', 'verify', { token: verifyFile.token, secret: verifySecret })
      setVerifyResult(res)
      setVerifySecret('')
      toast.success('النسخة سليمة ومطابقة')
    } catch (e) { setVerifyError(e) } finally { setVerifyBusy(false) }
  }

  // ---- restore wizard ----
  const [step, setStep] = useState(1)
  const [restoreFile, setRestoreFile] = useState(null)
  const [restoreSecret, setRestoreSecret] = useState('')
  const [restorePassword, setRestorePassword] = useState('')
  const [confirmText, setConfirmText] = useState('')
  const [preview, setPreview] = useState(null)
  const [restoreError, setRestoreError] = useState(null)
  const [restoreBusy, setRestoreBusy] = useState(false)
  const [restoredInfo, setRestoredInfo] = useState(null)

  function resetRestore() {
    setStep(1); setRestoreFile(null); setRestoreSecret(''); setRestorePassword(''); setConfirmText(''); setPreview(null); setRestoreError(null)
  }
  async function pickRestoreFile() {
    setRestoreError(null)
    try {
      const res = await ipc('backup', 'pickFile')
      if (!res.canceled) { setRestoreFile(res); setPreview(null); setStep(1); setConfirmText('') }
    } catch (e) { setRestoreError(e) }
  }
  async function runPreview(event) {
    event.preventDefault(); setRestoreError(null)
    if (!restoreFile) { setRestoreError({ message: 'اختر ملف النسخة الاحتياطية', field: 'file' }); return }
    if (!restoreSecret) { setRestoreError({ message: 'أدخل سر الاسترداد', field: 'secret' }); return }
    if (!restorePassword) { setRestoreError({ message: 'أدخل كلمة مرورك لتأكيد الاستعادة', field: 'reauthPassword' }); return }
    setRestoreBusy(true)
    try {
      const res = await ipc('backup', 'restorePreview', { token: restoreFile.token, secret: restoreSecret, reauthPassword: restorePassword })
      setPreview(res)
      setStep(2)
    } catch (e) { setRestoreError(e); setPreview(null) } finally { setRestoreBusy(false) }
  }
  async function runRestore() {
    setRestoreError(null)
    if (confirmText.trim() !== 'استعادة') { setRestoreError({ message: 'اكتب كلمة «استعادة» لتأكيد الاستبدال', field: 'confirmText' }); return }
    setRestoreBusy(true)
    try {
      const res = await ipc('backup', 'restore', { token: restoreFile.token, secret: restoreSecret, reauthPassword: restorePassword, confirmText: 'استعادة' })
      setRestoredInfo(res)
      setStep(4)
      setRestoreSecret(''); setRestorePassword(''); setConfirmText('')
      toast.success('استُعيدت النسخة الاحتياطية. سجّل الدخول من جديد.', { sticky: true })
      // Session was cleared in main; ask the shell to show the login screen.
      window.dispatchEvent(new CustomEvent('siyagha:auth-required', { detail: null }))
    } catch (e) { setRestoreError(e) } finally { setRestoreBusy(false) }
  }

  useEffect(() => {
    if (tab === 'history') history.reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab])

  const a = auto.data
  const rows = history.data || []
  const tabs = [
    { id: 'status', label: 'النسخ التلقائي واليدوي' },
    { id: 'verify', label: 'التحقق من نسخة' },
    { id: 'restore', label: 'الاستعادة' },
    { id: 'history', label: 'سجل النسخ', badge: rows.length || undefined },
  ]

  if (auto.loading && !auto.data) return <LoadingState label="جارٍ تحميل حالة النسخ الاحتياطي…" />
  if (auto.error && !auto.data) return <ErrorState error={auto.error} onRetry={auto.reload} />

  const refreshButton = (
    <button type="button" className="btn btn-ghost btn-sm" onClick={refreshAll} disabled={auto.loading}>
      <Icon name="refresh" className="icon-sm" /> تحديث
    </button>
  )

  return (
    <div>
      {embedded ? null : (
        <PageHeader
          title="الحماية والنسخ الاحتياطي"
          subtitle="نسخ تلقائية محلية كل 15 دقيقة عند تغيير البيانات وعند الإغلاق (تُحفظ 24 ساعة)، ونسخة خارجية يومية على وسيط منفصل (تُحفظ 30 يوماً). النسخ مشفّرة بمفتاح مشتق من سر الاسترداد."
          actions={refreshButton}
        />
      )}

      {a?.lastError ? (
        <div className="inline-error" role="alert">
          <strong>فشل النسخ ({a.lastError.scope}):</strong><span className="grow">{a.lastError.message}</span>
        </div>
      ) : null}
      {a?.openStocktake ? (
        <div className="preview-box" role="status">
          <div className="row">
            <span className="pill pill-warn">جرد مفتوح</span>
            <span className="grow muted">توجد جلسة جرد مفتوحة. النسخ الاحتياطي يعمل أثناء الجرد، لكن مراجعة الفروق تتم بعد إغلاقه.</span>
          </div>
        </div>
      ) : null}

      <Tabs active={tab} onChange={setTab} tabs={tabs} />

      {tab === 'status' ? (
        <div className="stack">
          <section className="panel">
            <div className="panel-head">
              <h2><Icon name="download" className="icon-sm" /> النسخ التلقائي</h2>
              <div className="row">
                {embedded ? refreshButton : null}
                {a?.running ? <StatusPill status="SENT" tone="warn">نسخ جارٍ الآن</StatusPill> : null}
                {a?.pendingChanges ? <StatusPill status="DRAFT" tone="warn">تغييرات بانتظار النسخ</StatusPill> : <StatusPill status="VERIFIED" tone="success">لا تغييرات معلّقة</StatusPill>}
              </div>
            </div>
            <div className="panel-body stack">
              <div className="backup-grid">
                <div className="backup-card">
                  <span className="metric-label">آخر نسخة محلية سليمة</span>
                  <span className="big-time ltr">{a?.lastLocal ? fmtDateTime(a.lastLocal.createdAt) : 'لا توجد بعد'}</span>
                  <span className="muted" style={{ fontSize: 12 }}>المجلد: <span className="ltr" dir="ltr" style={{ wordBreak: 'break-all' }}>{a?.localDir || '—'}</span></span>
                  <span className="muted" style={{ fontSize: 12 }}>تُنشأ تلقائياً كل 15 دقيقة عند وجود تغييرات وعند إغلاق البرنامج، ويُحتفظ بها 24 ساعة.</span>
                </div>
                <div className={`backup-card ${a?.lastExternal ? '' : 'tone-warn'}`}>
                  <span className="metric-label">آخر نسخة خارجية سليمة</span>
                  <span className="big-time ltr">{a?.lastExternal ? fmtDateTime(a.lastExternal.createdAt) : 'غير مضبوطة'}</span>
                  <span className="muted" style={{ fontSize: 12 }}>المجلد: {a?.externalDir ? <span className="ltr" dir="ltr" style={{ wordBreak: 'break-all' }}>{a.externalDir}</span> : 'لم يُضبط بعد'}</span>
                  <span className="muted" style={{ fontSize: 12 }}>نسخة يومية على وسيط منفصل (ذاكرة USB أو قرص خارجي) تُحفظ 30 يوماً. لا تُترك الوسائط في نفس الجهاز.</span>
                  <div className="row" style={{ marginTop: 4 }}>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={setExternalDir} disabled={dirBusy}>{dirBusy ? 'جارٍ الاختيار…' : (a?.externalDir ? 'تغيير المجلد الخارجي…' : 'ضبط المجلد الخارجي…')}</button>
                    {a?.externalDir ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => setClearOpen(true)}>إلغاء الربط</button> : null}
                  </div>
                </div>
              </div>
              {a?.lastAttemptAt ? <span className="muted" style={{ fontSize: 12 }}>آخر محاولة نسخ تلقائي: <span className="ltr">{fmtDateTime(a.lastAttemptAt)}</span></span> : null}
            </div>
          </section>

          <div className="grid-2">
            <form className="panel" onSubmit={runManualBackup}>
              <div className="panel-head"><h2><Icon name="plus" className="icon-sm" /> إنشاء نسخة احتياطية الآن</h2></div>
              <div className="panel-body stack-sm">
                <InlineError error={manualError} />
                <Field label="نوع النسخة" required>
                  <select className="select" value={manual.scope} onChange={e => setManual({ ...manual, scope: e.target.value })} disabled={manualBusy}>
                    <option value="MANUAL">يدوية — إلى مجلد أختاره (يُنصح به قبل أي صيانة)</option>
                    <option value="LOCAL">محلية — إلى مجلد النسخ المحلي</option>
                    <option value="EXTERNAL">خارجية — إلى المجلد الخارجي المضبوط</option>
                  </select>
                </Field>
                {manual.scope === 'MANUAL' ? (
                  <Field label="مجلد الحفظ" required hint="يفضّل وسيط خارجي (USB) للنسخ التي تُخرج من المحل">
                    <div className="row">
                      <button type="button" className="btn btn-secondary btn-sm" onClick={chooseManualDir} disabled={manualBusy}>اختيار مجلد…</button>
                      <span className="muted">{dirName || 'لم يُختر مجلد'}</span>
                    </div>
                  </Field>
                ) : null}
                <Field label="مفتاح التشفير">
                  <div className="stack-sm">
                    <label className="checkbox"><input type="checkbox" checked={manual.useRecovery} onChange={e => setManual({ ...manual, useRecovery: e.target.checked })} disabled={manualBusy} /> استخدام سر الاسترداد المحفوظ في البرنامج</label>
                    {!manual.useRecovery ? (
                      <Field label="سر استرداد خاص بهذه النسخة" required hint="8 محارف على الأقل. لن يمكن استعادة النسخة بدونه — احفظه في مكان آمن.">
                        <input className="input ltr" dir="ltr" value={manual.secret} onChange={e => setManual({ ...manual, secret: e.target.value })} disabled={manualBusy} autoComplete="off" />
                      </Field>
                    ) : <span className="muted" style={{ fontSize: 12 }}>لعرض سر الاسترداد المحفوظ استخدم لوحة «سر الاسترداد» أدناه (يتطلب كلمة مرورك).</span>}
                  </div>
                </Field>
                <Field label="سبب النسخة (اختياري)">
                  <input className="input" value={manual.reason} onChange={e => setManual({ ...manual, reason: e.target.value })} maxLength={120} disabled={manualBusy} placeholder="مثال: نسخة نهاية الأسبوع" />
                </Field>
                <button className="btn btn-primary" disabled={manualBusy}>{manualBusy ? 'جارٍ إنشاء النسخة والتحقق منها…' : <><Icon name="download" className="icon-sm" /> إنشاء النسخة الاحتياطية</>}</button>
                {lastResult ? (
                  <div className="preview-box">
                    <strong>نجحت النسخة ✓</strong>
                    <span className="muted" style={{ fontSize: 12 }}>المعرّف: <span className="ltr mono-sm">{lastResult.backupId}</span> · الحجم: {fmtBytes(lastResult.byteLength)}</span>
                    <span className="ltr" dir="ltr" style={{ fontSize: 12, wordBreak: 'break-all' }}>{lastResult.path}</span>
                    {lastResult.pruned?.removed ? <span className="muted" style={{ fontSize: 12 }}>حُذفت {lastResult.pruned.removed} نسخة قديمة خارج مدة الاحتفاظ.</span> : null}
                    <span className="muted" style={{ fontSize: 12 }}>انسخ هذا الملف إلى وسيط خارجي واحفظ سر الاسترداد في مكان منفصل.</span>
                  </div>
                ) : null}
              </div>
            </form>

            <div className="stack">
              <form className="panel" onSubmit={revealSecret}>
                <div className="panel-head"><h2><Icon name="lock" className="icon-sm" /> سر الاسترداد</h2></div>
                <div className="panel-body stack-sm">
                  <InlineError error={secretError} />
                  <span className="muted" style={{ fontSize: 13 }}>سر الاسترداد يُنشئه البرنامج محلياً ويُستخدم للنسخ التلقائية. بدون حفظه خارج الجهاز لا يمكن استعادة النسخ إذا تعطّل الجهاز.</span>
                  {revealed ? (
                    <>
                      <div className="secret-box" dir="ltr">{revealed}</div>
                      <div className="row">
                        <button type="button" className="btn btn-secondary btn-sm" onClick={copySecret}><Icon name="copy" className="icon-sm" /> نسخ السر</button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRevealed(null)}>إخفاء</button>
                      </div>
                      <span className="muted" style={{ fontSize: 12 }}>اكتب السر على ورقة أو احفظه في مدير كلمات مرور خارج الجهاز. لا تُشاركه مع أي جهة.</span>
                    </>
                  ) : (
                    <>
                      <Field label="كلمة مرورك للتأكيد" required hint="عرض السر مسجّل في سجل التدقيق">
                        <input className="input ltr" dir="ltr" type="password" value={secretPassword} onChange={e => setSecretPassword(e.target.value)} disabled={secretBusy} autoComplete="current-password" />
                      </Field>
                      <button className="btn btn-secondary" disabled={secretBusy || !secretPassword}>{secretBusy ? 'جارٍ التحقق…' : <><Icon name="eye" className="icon-sm" /> عرض سر الاسترداد</>}</button>
                    </>
                  )}
                </div>
              </form>
              <div className="preview-box">
                <strong>قبل أي صيانة أو نقل للجهاز</strong>
                <span className="muted" style={{ fontSize: 12.5 }}>أنشئ نسخة يدوية إلى وسيط خارجي، وتأكد من ظهور «نجحت النسخة». النسخ المحلية وحدها لا تحمي من تلف القرص أو سرقة الجهاز.</span>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {tab === 'verify' ? (
        <div className="grid-2">
          <form className="panel" onSubmit={runVerify}>
            <div className="panel-head">
              <h2><Icon name="check" className="icon-sm" /> التحقق من نسخة احتياطية</h2>
              {embedded ? refreshButton : null}
            </div>
            <div className="panel-body stack-sm">
              <InlineError error={verifyError} />
              <span className="muted" style={{ fontSize: 13 }}>اختر ملف <span className="ltr">.sgbak</span> وأدخل سر الاسترداد المستخدم عند إنشائه. يتحقق البرنامج من التشفير والسلامة والقيود المرجعية دون أي تعديل على قاعدة البيانات الحالية.</span>
              <Field label="ملف النسخة" required>
                <div className="row">
                  <button type="button" className="btn btn-secondary" onClick={pickVerifyFile} disabled={verifyBusy}>اختيار ملف…</button>
                  <span className="muted ltr" dir="ltr">{verifyFile?.fileName || 'لم يُختر ملف'}</span>
                </div>
              </Field>
              <Field label="سر الاسترداد" required>
                <input className="input ltr" dir="ltr" type="password" value={verifySecret} onChange={e => setVerifySecret(e.target.value)} disabled={verifyBusy} autoComplete="off" />
              </Field>
              <button className="btn btn-primary" disabled={verifyBusy || !verifyFile || !verifySecret}>{verifyBusy ? 'جارٍ فك التشفير والتحقق…' : <><Icon name="check" className="icon-sm" /> التحقق من النسخة</>}</button>
            </div>
          </form>
          <div className="stack">
            {verifyResult ? (
              <>
                <BackupHeader header={verifyResult.header} />
                <BackupSummary summary={verifyResult.summary} />
              </>
            ) : (
              <div className="panel"><div className="panel-body"><EmptyState icon="✓" title="نتيجة التحقق تظهر هنا" hint="لا تُعدّل عملية التحقق قاعدة البيانات الحالية." /></div></div>
            )}
          </div>
        </div>
      ) : null}

      {tab === 'restore' ? (
        <div className="grid-2">
          <section className="panel">
            <div className="panel-head">
              <div>
                <h2><Icon name="swap" className="icon-sm" /> استعادة نسخة احتياطية</h2>
                <div className="panel-sub">تستبدل قاعدة البيانات الحالية بالكامل بعد التحقق من النسخة وإعادة التحقق من كلمة مرورك.</div>
              </div>
              {embedded ? refreshButton : null}
            </div>
            <div className="panel-body stack-sm">
              <div className="restore-steps" aria-hidden="true">
                <span className={step >= 1 ? 'on' : ''} /><span className={step >= 2 ? 'on' : ''} /><span className={step >= 3 ? 'on' : ''} /><span className={step >= 4 ? 'on' : ''} />
              </div>
              <InlineError error={restoreError} />

              {step === 1 ? (
                <form className="stack-sm" onSubmit={runPreview}>
                  <Field label="ملف النسخة الاحتياطية" required>
                    <div className="row">
                      <button type="button" className="btn btn-secondary" onClick={pickRestoreFile} disabled={restoreBusy}>اختيار ملف…</button>
                      <span className="muted ltr" dir="ltr">{restoreFile?.fileName || 'لم يُختر ملف'}</span>
                    </div>
                  </Field>
                  <Field label="سر الاسترداد" required hint="السر الذي أُنشئت به النسخة (سر المحل المحفوظ أو سر خاص)">
                    <input className="input ltr" dir="ltr" type="password" value={restoreSecret} onChange={e => { setRestoreSecret(e.target.value); setPreview(null) }} disabled={restoreBusy} autoComplete="off" />
                  </Field>
                  <Field label="كلمة مرورك للتأكيد" required hint="يُعاد التحقق من كلمة مرور حسابك قبل أي استبدال">
                    <input className="input ltr" dir="ltr" type="password" value={restorePassword} onChange={e => setRestorePassword(e.target.value)} disabled={restoreBusy} autoComplete="current-password" />
                  </Field>
                  <button className="btn btn-primary" disabled={restoreBusy || !restoreFile || !restoreSecret || !restorePassword}>{restoreBusy ? 'جارٍ فك التشفير والتحقق…' : 'التحقق ومعاينة الاستعادة'}</button>
                </form>
              ) : null}

              {step === 2 && preview ? (
                <div className="stack-sm">
                  <div className="preview-box">
                    <strong>النسخة المختارة سليمة ✓</strong>
                    <span className="muted" style={{ fontSize: 12.5 }}>{preview.warning}</span>
                    <span className="muted" style={{ fontSize: 12 }}>يوم العمل الحالي: <span className="ltr">{preview.currentBusinessDate}</span></span>
                  </div>
                  <BackupHeader header={preview.header} />
                  <BackupSummary summary={preview.summary} />
                  <div className="row">
                    <button type="button" className="btn btn-secondary" onClick={() => { setStep(1); setPreview(null); setConfirmText('') }} disabled={restoreBusy}>رجوع</button>
                    <button type="button" className="btn btn-danger" onClick={() => { setStep(3); setRestoreError(null) }} disabled={restoreBusy}>متابعة إلى التأكيد النهائي</button>
                  </div>
                </div>
              ) : null}

              {step === 3 ? (
                <div className="stack-sm">
                  <div className="preview-box" style={{ borderColor: 'var(--error)' }}>
                    <strong style={{ color: 'var(--error)' }}>تحذير: الاستبدال نهائي</strong>
                    <span className="muted" style={{ fontSize: 12.5 }}>ستُستبدل قاعدة البيانات الحالية بنسخة <span className="ltr">{fmtDateTime(preview?.header?.createdAt)}</span>. كل الحركات التي سُجلت بعد تاريخ النسخة ستختفي من قاعدة البيانات الحالية. تُحفظ نسخة أمان من القاعدة الحالية في مجلد <span className="ltr">pre-restore</span> قبل التبديل.</span>
                  </div>
                  <Field label="اكتب كلمة «استعادة» للتأكيد" required>
                    <input className="input" value={confirmText} onChange={e => setConfirmText(e.target.value)} disabled={restoreBusy} autoComplete="off" placeholder="استعادة" />
                  </Field>
                  <div className="row">
                    <button type="button" className="btn btn-secondary" onClick={() => { setStep(2); setRestoreError(null) }} disabled={restoreBusy}>رجوع</button>
                    <button className="btn btn-danger" onClick={runRestore} disabled={restoreBusy || confirmText.trim() !== 'استعادة'}>{restoreBusy ? 'جارٍ الاستعادة والتحقق…' : <><Icon name="swap" className="icon-sm" /> استعادة واستبدال البيانات</>}</button>
                  </div>
                  <span className="muted" style={{ fontSize: 12 }}>سيُطلب منك تسجيل الدخول من جديد بعد نجاح الاستعادة.</span>
                </div>
              ) : null}

              {step === 4 && restoredInfo ? (
                <div className="stack-sm">
                  <div className="preview-box">
                    <strong>تمت الاستعادة بنجاح ✓</strong>
                    <span className="muted" style={{ fontSize: 12.5 }}>سُجّلت عملية الاستعادة في سجل التدقيق داخل قاعدة البيانات المستعادة. سجّل الدخول من جديد للمتابعة.</span>
                    <span className="muted" style={{ fontSize: 12 }}>نسخة الأمان من القاعدة السابقة: <span className="ltr" dir="ltr" style={{ wordBreak: 'break-all' }}>{restoredInfo.safetyCopy}</span></span>
                  </div>
                  <div className="row">
                    <button type="button" className="btn btn-primary" onClick={() => window.dispatchEvent(new CustomEvent('siyagha:auth-required', { detail: null }))}>الانتقال إلى تسجيل الدخول</button>
                    <button type="button" className="btn btn-ghost" onClick={() => { setRestoredInfo(null); resetRestore() }}>استعادة نسخة أخرى</button>
                  </div>
                </div>
              ) : null}
            </div>
          </section>
          <div className="stack">
            <div className="preview-box">
              <strong>ماذا يحدث عند الاستعادة؟</strong>
              <span className="muted" style={{ fontSize: 12.5 }}>1) يفك البرنامج تشفير الحزمة ويتحقق من سلامتها وقيودها المرجعية في ملف مؤقت. 2) تُحفظ نسخة أمان من قاعدة البيانات الحالية. 3) تُستبدل القاعدة الحالية بالنسخة المستعادة وتُفتح للتحقق. 4) عند أي فشل تُعاد القاعدة السابقة تلقائياً.</span>
            </div>
            <div className="preview-box">
              <strong>بعد الاستعادة</strong>
              <span className="muted" style={{ fontSize: 12.5 }}>راجع الأرصدة والحركات الأخيرة، وأنشئ نسخة احتياطية جديدة فوراً. الحركات المسجلة بعد تاريخ النسخة المستعادة غير موجودة فيها.</span>
            </div>
          </div>
        </div>
      ) : null}

      {tab === 'history' ? (
        <section className="panel">
          <div className="panel-head">
            <h2><Icon name="clock" className="icon-sm" /> سجل النسخ الاحتياطي</h2>
            <button type="button" className="btn btn-ghost btn-sm" onClick={history.reload} disabled={history.loading}>تحديث</button>
          </div>
          <div className="panel-body flush">
            {history.loading && !history.data ? <LoadingState /> : history.error && !history.data ? <ErrorState error={history.error} onRetry={history.reload} /> : rows.length === 0 ? (
              <EmptyState icon="▤" title="لا يوجد سجل نسخ بعد" hint="ستظهر هنا النسخ التلقائية واليدوية وعمليات الاستعادة." />
            ) : (
              <div className="table-scroll">
                <table className="table table-compact">
                  <thead><tr><th>التاريخ</th><th>النوع</th><th>الحالة</th><th>السبب</th><th>المسار</th><th>البصمة</th></tr></thead>
                  <tbody>
                    {rows.map(row => (
                      <tr key={row.id}>
                        <td className="nowrap ltr">{fmtDateTime(row.createdAt)}</td>
                        <td>{SCOPE_LABELS[row.scope] || row.scope}</td>
                        <td>
                          <StatusPill status={row.status}>{row.status === 'RESTORED' ? 'استعادة' : row.status === 'VERIFIED' ? 'سليمة' : row.status === 'FAILED' ? 'فاشلة' : row.status}</StatusPill>
                          {row.error ? <div className="cell-sub mono-sm">{row.error}</div> : null}
                        </td>
                        <td>{row.reason || '—'}</td>
                        <td><span className="ltr" dir="ltr" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>{row.path || '—'}</span></td>
                        <td className="mono-sm ltr" title={row.digest || ''}>{row.digest ? String(row.digest).slice(0, 10) + '…' : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      ) : null}

      <ConfirmDialog open={clearOpen} title="إلغاء ربط المجلد الخارجي" tone="danger" confirmLabel="إلغاء الربط" busy={clearBusy}
        message="لن تُنشأ نسخ خارجية يومية تلقائية بعد الآن. النسخ الموجودة على الوسيط الخارجي لا تُحذف."
        onClose={() => { if (!clearBusy) setClearOpen(false) }} onConfirm={clearExternalDir} />
    </div>
  )
}
