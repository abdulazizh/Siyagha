'use client'
import { useEffect, useRef, useState } from 'react'
import { ipc, fmtDateTime } from '../lib/api'
import { PageHeader, Tabs, LoadingState, ErrorState, EmptyState, Modal, Field, InlineError, StatusPill, ConfirmDialog, useAsync, useToast } from '../lib/ui'
import Icon from '../lib/icons'

// Paper sizes of the preview iframe (96dpi ≈ 3.78 px/mm).
const PAPER_PX = { a4: { w: 794, h: 1123 }, a5: { w: 559, h: 794 }, roll80: { w: 302, h: 1123 } }
const PAPERS = [
  { id: 'a5', label: 'A5 — نصف صفحة' },
  { id: 'a4', label: 'A4 — صفحة كاملة' },
  { id: 'roll80', label: 'رول حراري 80مم' },
]
const MARGINS = [
  { id: '', label: 'افتراضي للورق' },
  { id: '6', label: 'ضيق (6مم)' },
  { id: '10', label: 'متوسط (10مم)' },
  { id: '14', label: 'واسع (14مم)' },
]
const SECTIONS = [
  { key: 'showLogo', label: 'شعار المحل' },
  { key: 'showShopName', label: 'اسم المحل' },
  { key: 'showSeller', label: 'اسم البائع' },
  { key: 'showCustomer', label: 'بيانات الزبون' },
  { key: 'showWeights', label: 'أعمدة الأوزان في جدول القطع' },
  { key: 'showKaratSummary', label: 'ملخص الأوزان حسب العيار' },
  { key: 'showAmountWords', label: 'المبلغ كتابةً (تفقيط)' },
  { key: 'showNotes', label: 'ملاحظات البيع' },
  { key: 'showSignature', label: 'مربعا التوقيع' },
  { key: 'showFooter', label: 'نص التذييل' },
]
// إعدادات مسبقة جاهزة — نقطة بداية سريعة بدل التصميم من الصفر.
const PRESET_CHIPS = [
  { id: 'classic', label: 'كلاسيكي ذهبي', spec: { name: 'قالب كلاسيكي ذهبي', paper: 'a5', accent: '#8a6a2e', title: 'فاتورة بيع', fontScale: 1 } },
  { id: 'minimal', label: 'بسيط نظيف', spec: { name: 'قالب بسيط نظيف', paper: 'a5', accent: '#31475a', title: 'فاتورة بيع', fontScale: 1, showLogo: false, showKaratSummary: false, showSignature: false, footerText: 'الأثمن درعكم — أمانة وثقة' } },
  { id: 'official', label: 'رسمي A4 مع تفقيط', spec: { name: 'فاتورة رسمية A4', paper: 'a4', accent: '#1f4e46', title: 'فاتورة بيع مصاغ', fontScale: 1.15, showAmountWords: true, marginMm: 14 } },
  { id: 'thermal', label: 'رول حراري مدمج', spec: { name: 'رول حراري مدمج', paper: 'roll80', accent: '#222222', title: 'فاتورة', fontScale: 1.15, showLogo: false, showKaratSummary: false, showNotes: false, showSignature: false, showFooter: false } },
]
// The tokens an uploaded HTML/Word template may use (kept in sync with
// core/invoice.cjs and infrastructure/wordInvoice.cjs).
const TOKENS = [
  ['{{shop}}', 'اسم المحل'], ['{{logo}}', 'شعار المحل'], ['{{title}}', 'عنوان الفاتورة'],
  ['{{number}}', 'رقم البيع'], ['{{date}}', 'التاريخ'], ['{{time}}', 'الوقت'], ['{{seller}}', 'البائع'],
  ['{{customer}}', 'اسم الزبون'], ['{{customer_code}}', 'رمز الزبون'], ['{{customer_phone}}', 'هاتف الزبون'],
  ['{{items}}', 'جدول القطع'], ['{{totals}}', 'صندوق الإجماليات'], ['{{karat_summary}}', 'ملخص العيارات'],
  ['{{count}}', 'عدد القطع'], ['{{total}}', 'المبلغ الإجمالي'], ['{{total_weight}}', 'صافي الوزن'],
  ['{{amount_words}}', 'المبلغ كتابةً (تفقيط)'], ['{{notes}}', 'ملاحظات البيع'], ['{{footer}}', 'نص التذييل'],
]
const EMPTY_FORM = {
  name: '', paper: 'a5', accent: '#8a6a2e', title: 'فاتورة بيع', fontScale: 1, marginMm: '',
  showLogo: true, showShopName: true, showSeller: true, showCustomer: true, showWeights: true,
  showKaratSummary: true, showAmountWords: false, showNotes: true, showSignature: true, showFooter: true,
  footerText: 'شكراً لتعاملكم معنا',
}

// «الفواتير» — the invoice template workshop: the menu of saved templates
// (designed, uploaded HTML and uploaded Word), the upload box for ready
// files, and the designer that compiles the owner's choices into the printed
// invoice.
export default function InvoiceDesigner({ actor, params, navigate, onBack }) {
  const toast = useToast()
  const templates = useAsync(() => ipc('invoices', 'list'), [])
  const [tab, setTab] = useState(params?.tab === 'designer' ? 'designer' : 'templates')
  const [previewing, setPreviewing] = useState(null)
  const [deleting, setDeleting] = useState(null)
  const [editTarget, setEditTarget] = useState(null)
  const [duplicateTarget, setDuplicateTarget] = useState(null)

  const list = (templates.data || []).filter(t => t.active)

  function kindLabel(kind) {
    return kind === 'DESIGN' ? 'تصميم' : kind === 'DOCX' ? 'Word مرفوع' : 'HTML مرفوع'
  }

  return (
    <div>
      <PageHeader
        title="الفواتير"
        subtitle="تصميم فاتورة الزبون، رفع قوالب HTML وWord جاهزة، واختيار القالب الافتراضي الذي تُطبع به الفواتير."
        actions={onBack ? (
          <button type="button" className="btn btn-secondary btn-sm" onClick={onBack}>
            <Icon name="back" className="icon-sm" /> إلى الإعدادات
          </button>
        ) : undefined}
      />
      <Tabs
        active={tab}
        onChange={setTab}
        tabs={[{ id: 'templates', label: 'القوالب' }, { id: 'designer', label: 'تصميم الفاتورة' }]}
      />

      {tab === 'templates' ? (
        <div className="stack">
          <UploadBox onUploaded={async () => { await templates.reload(); }} />
          <section className="panel">
            <div className="panel-head"><h2>قائمة القوالب</h2><span className="muted small">القالب المعلّم ★ هو الذي تُطبع به الفواتير افتراضياً</span></div>
            <div className="panel-body">
              {templates.loading && !templates.data ? <LoadingState /> : templates.error ? <ErrorState error={templates.error} onRetry={templates.reload} /> : !list.length ? (
                <EmptyState icon={<Icon name="receipt" />} title="لا توجد قوالب فواتير" hint="ارفع قالباً أو أنشئ تصميماً من تبويب «تصميم الفاتورة»." />
              ) : (
                <div className="table-wrap"><table className="table">
                  <thead><tr>
                    <th scope="col">الاسم</th><th scope="col">النوع</th><th scope="col">الافتراضي</th>
                    <th scope="col">آخر تحديث</th><th scope="col">إجراءات</th>
                  </tr></thead>
                  <tbody>
                    {list.map(t => (
                      <tr key={t.id}>
                        <td><strong>{t.name}</strong></td>
                        <td>{kindLabel(t.kind)}</td>
                        <td>{t.isDefault ? <span title="القالب الافتراضي">★</span> : <span className="muted">—</span>}</td>
                        <td className="ltr small">{fmtDateTime(t.updatedAt)}</td>
                        <td>
                          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                            {t.kind === 'DOCX' ? (
                              <button type="button" className="btn btn-secondary btn-sm" onClick={async () => {
                                try { await ipc('invoices', 'sample', { templateId: t.id }); toast.success(`نُزّلت عينة «${t.name}» ببيانات تجريبية — افتحها في Word للتأكد من الشكل.`) }
                                catch (e) { toast.error(e.message) }
                              }}><Icon name="download" className="icon-sm" /> عينة Word</button>
                            ) : (
                              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPreviewing(t)}><Icon name="eye" className="icon-sm" /> معاينة</button>
                            )}
                            {!t.isDefault ? (
                              <button type="button" className="btn btn-secondary btn-sm" onClick={async () => {
                                try { await ipc('invoices', 'setDefault', { id: t.id }); toast.success(`صار «${t.name}» القالب الافتراضي`); await templates.reload() }
                                catch (e) { toast.error(e.message) }
                              }}>تعيين افتراضياً</button>
                            ) : null}
                            {t.kind === 'DESIGN' ? (
                              <>
                                <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setEditTarget(t); setTab('designer') }}>
                                  <Icon name="edit" className="icon-sm" /> تعديل
                                </button>
                                <button type="button" className="btn btn-secondary btn-sm" title="نسخ القالب كتصميم جديد" onClick={() => { setDuplicateTarget(t); setTab('designer') }}>
                                  <Icon name="copy" className="icon-sm" /> نسخ
                                </button>
                              </>
                            ) : null}
                            {!t.isDefault ? (
                              <button type="button" className="btn btn-ghost btn-sm" style={{ color: 'var(--error)' }} onClick={() => setDeleting(t)}>
                                <Icon name="trash" className="icon-sm" /> حذف
                              </button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table></div>
              )}
            </div>
          </section>
        </div>
      ) : (
        <DesignerTab actor={actor} templates={templates} navigate={navigate} editTarget={editTarget} duplicateTarget={duplicateTarget} onConsumed={() => { setEditTarget(null); setDuplicateTarget(null) }} />
      )}

      {previewing ? (
        <TemplatePreviewModal template={previewing} onClose={() => setPreviewing(null)} />
      ) : null}

      <ConfirmDialog
        open={Boolean(deleting)}
        title={`حذف القالب «${deleting?.name || ''}»`}
        message="لن يظهر القالب بعد الآن في قائمة طباعة الفواتير. لا تتأثر الفواتير المطبوعة سابقاً."
        confirmLabel="حذف القالب"
        tone="danger"
        busy={false}
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          try {
            await ipc('invoices', 'deleteTemplate', { id: deleting.id })
            toast.success(`حُذف القالب «${deleting.name}»`)
            setDeleting(null)
            await templates.reload()
          } catch (e) { toast.error(e.message) }
        }}
      />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Upload: a ready HTML file or Word document with {{tokens}} becomes a
// printable template.
// ---------------------------------------------------------------------------
function UploadBox({ onUploaded }) {
  const toast = useToast()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  function readFile(file, as) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(Error('تعذّرت قراءة الملف'))
      if (as === 'base64') reader.readAsDataURL(file)
      else reader.readAsText(file)
    })
  }

  async function upload(file) {
    if (!file) return
    setError(null)
    const isDocx = /\.docx$/i.test(file.name)
    if (!isDocx && !/\.html?$/i.test(file.name)) { setError({ message: 'الملفات المقبولة: ‎.html‎ أو ‎.docx‎ فقط' }); return }
    const baseName = file.name.replace(/\.(html?|docx)$/i, '')
    if (!name.trim()) setName(baseName)
    if (file.size > (isDocx ? 1536 : 512) * 1024) { setError({ message: isDocx ? 'الحد الأقصى لحجم قالب Word 1.5 ميغابايت' : 'الحد الأقصى لحجم قالب HTML 512 كيلوبايت' }); return }
    setBusy(true)
    try {
      if (isDocx) {
        const dataUrl = await readFile(file, 'base64')
        const saved = await ipc('invoices', 'uploadTemplate', { name: (name.trim() || baseName), docx: dataUrl.split(',')[1], docxName: file.name })
        toast.success(`رُفع قالب Word «${saved.name}» — جرّبه بزر «عينة Word» في القائمة.`)
      } else {
        const html = await readFile(file, 'text')
        const saved = await ipc('invoices', 'uploadTemplate', { name: (name.trim() || baseName), html })
        toast.success(`رُفع القالب «${saved.name}»`)
      }
      setName('')
      await onUploaded()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel">
      <div className="panel-head"><h2>رفع قالب جاهز</h2><span className="muted small">ملف ‎.html‎ أو مستند ‎.docx‎ يحتوي الرموز أدناه</span></div>
      <div className="panel-body stack-sm">
        <InlineError error={error} />
        <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
          <input className="input" style={{ flex: '1 1 220px' }} placeholder="اسم القالب (اختياري — يُؤخذ من اسم الملف)" value={name} onChange={e => setName(e.target.value)} maxLength={60} disabled={busy} />
          <label className="btn btn-secondary" style={{ cursor: 'pointer' }}>
            <Icon name="download" className="icon-sm" style={{ transform: 'rotate(180deg)' }} />
            {busy ? 'جارٍ الرفع…' : 'اختر ملف .html أو .docx'}
            <input type="file" accept=".html,.htm,.docx" hidden disabled={busy} onChange={e => { upload(e.target.files?.[0]); e.target.value = '' }} />
          </label>
        </div>
        <details className="muted small">
          <summary style={{ cursor: 'pointer' }}>الرموز المتاحة داخل القالب المرفوع</summary>
          <div className="row" style={{ gap: '4px 14px', flexWrap: 'wrap', marginTop: 8 }}>
            {TOKENS.map(([token, desc]) => (
              <span key={token}><code className="ltr" style={{ background: 'var(--bg-inset, #eef1ef)', padding: '1px 5px', borderRadius: 4 }}>{token}</code> {desc}</span>
            ))}
          </div>
          <p style={{ marginTop: 8 }}>
            {'في قالب HTML يُمنع <script> والأحداث التفاعلية؛ تُحذف تلقائياً عند الرفع. في قالب Word: ضع كل رمز في فقرة مستقلة، ورموز الجداول ({{items}} / {{totals}} / {{karat_summary}}) تستبدل فقرتها كاملة بجدول جاهز. يجب أن يحتوي الملف على رمز واحد على الأقل.'}
          </p>
        </details>
      </div>
    </section>
  )
}

// ---------------------------------------------------------------------------
// The designer: ready presets, the spec form on one side and the live sample
// preview on the other; every change re-renders the invoice with sample data.
// ---------------------------------------------------------------------------
function DesignerTab({ actor, templates, navigate, editTarget, duplicateTarget, onConsumed }) {
  const toast = useToast()
  const [form, setForm] = useState(EMPTY_FORM)
  const [editing, setEditing] = useState(null)
  const [previewHtml, setPreviewHtml] = useState(null)
  const [previewPaper, setPreviewPaper] = useState('a5')
  const [previewBusy, setPreviewBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  const [scale, setScale] = useState(1)
  const boxRef = useRef(null)

  // Live preview with a short debounce so typing stays smooth.
  useEffect(() => {
    const spec = { ...form, marginMm: form.marginMm === '' ? undefined : Number(form.marginMm) }
    const timer = setTimeout(async () => {
      setPreviewBusy(true)
      try {
        const res = await ipc('invoices', 'preview', { spec })
        setPreviewHtml(res.html)
        setPreviewPaper(res.paper || 'a5')
        setError(null)
      } catch (e) { setError(e) } finally { setPreviewBusy(false) }
    }, 300)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form])

  // A template opened for editing loads into the form once.
  useEffect(() => {
    if (!editTarget) return
    setForm({ ...EMPTY_FORM, ...(editTarget.spec || {}), marginMm: (editTarget.spec && editTarget.spec.marginMm) || '', name: editTarget.name })
    setEditing({ id: editTarget.id, version: editTarget.version })
    setError(null)
    onConsumed()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editTarget])

  // A template chosen for duplication starts a fresh design from its spec.
  useEffect(() => {
    if (!duplicateTarget) return
    setForm({ ...EMPTY_FORM, ...(duplicateTarget.spec || {}), marginMm: (duplicateTarget.spec && duplicateTarget.spec.marginMm) || '', name: `${duplicateTarget.name} — نسخة` })
    setEditing(null)
    setError(null)
    onConsumed()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [duplicateTarget])

  useEffect(() => {
    const paper = PAPER_PX[previewPaper] || PAPER_PX.a5
    const boxWidth = boxRef.current?.clientWidth || 520
    setScale(Math.min(1.55, Math.max(0.3, (boxWidth - 12) / paper.w)))
  }, [previewPaper, previewHtml])

  function patch(next) { setForm(prev => ({ ...prev, ...next })) }

  function applyPreset(preset) {
    setForm({ ...EMPTY_FORM, ...preset.spec })
    setEditing(null)
    setError(null)
  }

  async function save(setDefault) {
    if (!String(form.name || '').trim()) { setError({ message: 'أدخل اسم القالب قبل الحفظ' }); return }
    setSaving(true)
    setError(null)
    try {
      const spec = { ...form, marginMm: form.marginMm === '' ? undefined : Number(form.marginMm) }
      const payload = { spec, setDefault }
      if (editing) { payload.id = editing.id; payload.version = editing.version }
      const saved = await ipc('invoices', 'saveTemplate', payload)
      setEditing({ id: saved.id, version: saved.version })
      toast.success(editing ? 'حُدّث التصميم' : `حُفظ التصميم «${saved.name}»`)
      await templates.reload()
    } catch (e) {
      setError(e)
    } finally {
      setSaving(false)
    }
  }

  function resetForm() {
    setForm(EMPTY_FORM)
    setEditing(null)
    setError(null)
  }

  const paper = PAPER_PX[previewPaper] || PAPER_PX.a5

  return (
    <div className="inv-designer" style={{ display: 'grid', gridTemplateColumns: 'minmax(300px, 420px) 1fr', gap: 14, alignItems: 'start' }}>
      <section className="panel">
        <div className="panel-head">
          <h2>{editing ? 'تعديل التصميم' : 'تصميم جديد'}</h2>
          {editing ? <button type="button" className="btn btn-ghost btn-sm" onClick={resetForm}>تصميم جديد بدلاً منه</button> : null}
        </div>
        <div className="panel-body stack-sm">
          <InlineError error={error} />
          {!editing ? (
            <fieldset className="stack-sm" style={{ border: 0, padding: 0, margin: 0 }}>
              <legend className="muted small">ابدأ من قالب جاهز (اختياري)</legend>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                {PRESET_CHIPS.map(preset => (
                  <button key={preset.id} type="button" className="btn btn-secondary btn-sm" onClick={() => applyPreset(preset)}>
                    {preset.label}
                  </button>
                ))}
              </div>
            </fieldset>
          ) : null}
          <Field label="اسم القالب" required hint="يظهر في قائمة اختيار القالب عند الطباعة">
            <input className="input" value={form.name} onChange={e => patch({ name: e.target.value })} maxLength={60} data-autofocus />
          </Field>
          <div className="form-grid">
            <Field label="الورق">
              <select className="select" value={form.paper} onChange={e => patch({ paper: e.target.value })}>
                {PAPERS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
              </select>
            </Field>
            <Field label="حجم الخط">
              <select className="select" value={String(form.fontScale)} onChange={e => patch({ fontScale: Number(e.target.value) })}>
                <option value="0.85">صغير</option>
                <option value="1">عادي</option>
                <option value="1.15">كبير</option>
              </select>
            </Field>
            <Field label="هوامش الورق">
              <select className="select" value={String(form.marginMm ?? '')} onChange={e => patch({ marginMm: e.target.value === '' ? undefined : e.target.value })}>
                {MARGINS.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
              </select>
            </Field>
            <Field label="عنوان الفاتورة">
              <input className="input" value={form.title} onChange={e => patch({ title: e.target.value })} maxLength={40} />
            </Field>
            <Field label="اللون المميز">
              <input className="input" type="color" value={form.accent} onChange={e => patch({ accent: e.target.value })} style={{ height: 38, padding: 4 }} />
            </Field>
          </div>
          <fieldset className="stack-sm" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend className="muted small">أقسام الفاتورة</legend>
            {SECTIONS.map(section => (
              <label key={section.key} className="checkbox">
                <input type="checkbox" checked={Boolean(form[section.key])}
                  onChange={e => patch({ [section.key]: e.target.checked })} />
                {section.label}
              </label>
            ))}
          </fieldset>
          <Field label="نص التذييل" hint="سطر الشكر أسفل الفاتورة">
            <input className="input" value={form.footerText} onChange={e => patch({ footerText: e.target.value })} maxLength={160} />
          </Field>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-primary" onClick={() => save(false)} disabled={saving}>
              <Icon name="check" className="icon-sm" /> {saving ? 'جارٍ الحفظ…' : editing ? 'حفظ التعديل' : 'حفظ التصميم'}
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => save(true)} disabled={saving}>
              حفظ وتعيينه افتراضياً
            </button>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>المعاينة الحية</h2>
          <span className="muted small">{previewBusy ? 'جارٍ التحديث…' : 'بعينة بيانات — تُطبع الفاتورة الحقيقية ببيانات البيع'}</span>
        </div>
        <div className="panel-body">
          <div ref={boxRef} style={{ background: 'var(--bg-inset, #eef1ef)', overflow: 'auto', maxHeight: '72vh', padding: 10, borderRadius: 8 }}>
            {previewHtml ? (
              <div style={{ width: paper.w * scale, height: paper.h * scale, margin: '0 auto', boxShadow: '0 2px 10px rgba(0,0,0,.18)', background: '#fff' }}>
                <iframe
                  srcDoc={previewHtml}
                  sandbox="allow-same-origin"
                  title="معاينة تصميم الفاتورة"
                  style={{ width: paper.w, height: paper.h, border: 0, transform: `scale(${scale})`, transformOrigin: 'top right', background: '#fff' }}
                />
              </div>
            ) : <LoadingState label="جارٍ تجهيز المعاينة…" />}
          </div>
        </div>
      </section>
    </div>
  )
}

// A saved template previewed with sample data, straight from the list.
function TemplatePreviewModal({ template, onClose }) {
  const [html, setHtml] = useState(null)
  const [paper, setPaper] = useState('a5')
  const [error, setError] = useState(null)
  const [scale, setScale] = useState(1)
  const boxRef = useRef(null)

  useEffect(() => {
    let cancelled = false
    ipc('invoices', 'preview', { templateId: template.id })
      .then(res => { if (!cancelled) { setHtml(res.html); setPaper(res.paper || 'a5') } })
      .catch(e => { if (!cancelled) setError(e) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [template.id])

  useEffect(() => {
    const p = PAPER_PX[paper] || PAPER_PX.a5
    const boxWidth = boxRef.current?.clientWidth || 560
    setScale(Math.min(1.55, Math.max(0.3, (boxWidth - 12) / p.w)))
  }, [paper, html])

  const p = PAPER_PX[paper] || PAPER_PX.a5
  return (
    <Modal open title={`معاينة «${template.name}»`} subtitle={template.kind === 'DESIGN' ? 'قالب مصمم داخل البرنامج' : 'قالب HTML مرفوع'} onClose={onClose} size="lg"
      footer={<button type="button" className="btn btn-secondary" onClick={onClose}>إغلاق</button>}>
      <InlineError error={error} />
      <div ref={boxRef} style={{ background: 'var(--bg-inset, #eef1ef)', overflow: 'auto', maxHeight: '64vh', padding: 10, borderRadius: 8 }}>
        {html ? (
          <div style={{ width: p.w * scale, height: p.h * scale, margin: '0 auto', boxShadow: '0 2px 10px rgba(0,0,0,.18)', background: '#fff' }}>
            <iframe srcDoc={html} sandbox="allow-same-origin" title="معاينة القالب"
              style={{ width: p.w, height: p.h, border: 0, transform: `scale(${scale})`, transformOrigin: 'top right', background: '#fff' }} />
          </div>
        ) : <LoadingState label="جارٍ تجهيز المعاينة…" />}
      </div>
    </Modal>
  )
}
