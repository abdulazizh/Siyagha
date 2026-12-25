'use client'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ipc, fmtWeight, fmtIqd, perm } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, Field, Tabs, Modal, InlineError, useAsync, useToast, Metric } from '../lib/ui'
import Icon from '../lib/icons'
import Operations from './Operations'

// The reports page mirrors the V0.7 prototype exactly: five tabs, the same
// order and the same Arabic labels.
const REPORT_TABS = [
  { id: 'stock', label: 'المخزون' },
  { id: 'sales', label: 'المبيعات' },
  { id: 'suppliers', label: 'أرصدة الموردين' },
  { id: 'ledger', label: 'حركة الذهب' },
  { id: 'metal', label: 'الكسر والخالص' },
]

// Backend report ids — see services/reports.cjs → generate().
const REPORT_IDS = {
  stock: 'inventory',
  sales: 'sales',
  suppliers: 'suppliers',
  ledger: 'operations',
  metal: 'scrap',
}

// Tab ids used by older links and bookmarks.
const TAB_ALIASES = {
  inventory: 'stock',
  operations: 'ledger',
  scrap: 'metal',
  suppliers: 'suppliers',
  sales: 'sales',
}

// Prototype order first (Word, CSV, print) then the formats the plan adds.
const EXPORTS = [
  { format: 'docx', label: 'تصدير Word', icon: 'file', tone: 'btn-primary' },
  { format: 'csv', label: 'تصدير CSV', icon: 'download', tone: 'btn-secondary' },
  { format: 'xlsx', label: 'تصدير Excel', icon: 'download', tone: 'btn-secondary' },
  { format: 'pdf', label: 'تصدير PDF', icon: 'download', tone: 'btn-secondary' },
]

const DEFAULT_FILTERS = { from: '', to: '', status: 'AVAILABLE', karat: '', categoryId: '' }

// The gold side of every supplier account is always 24k
// (services/reports.cjs → "الدين عيار 24 (غ)").
const SUPPLIER_GOLD_KARAT = 24

// ---- تصميم التقرير المطبوع (مواصفة لكل نوع تقرير) ----
const DESIGN_PAPERS = [
  { id: 'a4', label: 'A4 — صفحة كاملة' },
  { id: 'a5', label: 'A5 — نصف صفحة' },
]
const DESIGN_SCALES = [
  { id: '0.85', label: 'صغير' }, { id: '1', label: 'عادي' }, { id: '1.15', label: 'كبير' }, { id: '1.2', label: 'أكبر' },
]
const DESIGN_SECTIONS = [
  { key: 'showLogo', label: 'شعار المحل في الترويسة' },
  { key: 'showShopName', label: 'اسم المحل في الترويسة' },
  { key: 'showCards', label: 'بطاقات الأرقام المهمة' },
  { key: 'showSummary', label: 'سطر الملخص تحت البطاقات' },
  { key: 'showTotalsRow', label: 'صف الإجماليات أسفل الجدول' },
  { key: 'showStamp', label: 'ختم وقت التوليد' },
  { key: 'showFooter', label: 'التذييل أسفل الصفحة' },
]
const DEFAULT_DESIGN = {
  title: '', paper: 'a4', orientation: 'portrait', accent: '#1f4e46', fontScale: 1,
  showLogo: true, showShopName: true, showCards: true, showSummary: true,
  showTotalsRow: true, showStamp: true, showFooter: true, footerText: '',
}
const DESIGN_PAPER_PX = { a4: [794, 1123], a5: [559, 794] }

function resolveTab(raw) {
  const id = TAB_ALIASES[raw] || raw
  return REPORT_TABS.some(tab => tab.id === id) ? id : 'stock'
}

function reportTitle(type, data) {
  return data?.title || (type === 'stock' ? 'تقرير المصاغ' : '')
}

// Balances strip for the "الكسر والخالص" tab (prototype weightStrip).
function MetalBalances({ state }) {
  if (state.loading && !state.data) return <LoadingState label="جارٍ تحميل أرصدة الكسر والخالص…" />
  if (state.error && !state.data) return <ErrorState error={state.error} onRetry={state.reload} />
  const data = state.data
  if (!data) return null
  return (
    <div className="metric-row" style={{ marginBottom: 16 }}>
      <Metric
        label="رصيد الكسر"
        value={fmtWeight(data.scrapMg)}
        tone="accent"
        big
        sub={(data.scrapByKarat || []).length
          ? `كسر غير مصهور — ${data.scrapByKarat.map(row => `عيار ${row.karat}: ${fmtWeight(row.mg)} غ`).join(' · ')}`
          : 'كسر غير مصهور — لا يوجد رصيد بعد'}
      />
      <Metric label="الخالص عيار 24" value={fmtWeight(data.pure24Mg)} big sub="مستقل عن المصاغ والكسر — يُستخدم للتسديد" />
      <Metric label="إجمالي الكسر والخالص" value={fmtWeight(data.scrapMg + data.pure24Mg)} sub="لا يشمل المصاغ المتاح للبيع" />
    </div>
  )
}

// Prototype supplier table: المورد · عيار الحساب · رصيد الذهب (غ) · الرصيد النقدي (د.ع)
function SupplierBalances({ data }) {
  const rows = data?.rows || []
  const totals = data?.totals
  return (
    <div className="panel">
      <div className="panel-body flush">
        {rows.length === 0 ? (
          <EmptyState icon="▤" title="لا يوجد موردون" hint="ستظهر أرصدة الموردين هنا بعد تسجيل أول مورد." />
        ) : (
          <div className="table-scroll" style={{ maxHeight: 560 }}>
            <table className="table report-table table-compact">
              <thead>
                <tr>
                  <th>المورد</th>
                  <th className="num">عيار الحساب</th>
                  <th className="num">رصيد الذهب (غ)</th>
                  <th className="num">الرصيد النقدي (د.ع)</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(row => (
                  <tr key={row.supplierCode || row.name}>
                    <td>{row.name}</td>
                    <td className="num">{SUPPLIER_GOLD_KARAT}</td>
                    <td className="num">{fmtWeight(row.gold24Mg)}</td>
                    <td className="num">{fmtIqd(row.feeIqd)}</td>
                  </tr>
                ))}
              </tbody>
              {totals ? (
                <tfoot>
                  <tr>
                    <td>الإجمالي ({totals.suppliers} مورد)</td>
                    <td className="num">—</td>
                    <td className="num">{fmtWeight(totals.gold24Mg)}</td>
                    <td className="num">{fmtIqd(totals.feeIqd)}</td>
                  </tr>
                </tfoot>
              ) : null}
            </table>
          </div>
        )}
      </div>
    </div>
  )
}

export default function Reports({ actor, params }) {
  const toast = useToast()
  const canExport = perm(actor, 'reports.export')
  const canDesign = perm(actor, 'identity.manage')
  const requestedTab = resolveTab(params?.tab)
  const [tab, setTab] = useState(requestedTab)
  const [filters, setFilters] = useState(DEFAULT_FILTERS)
  const [applied, setApplied] = useState(DEFAULT_FILTERS)
  const [exporting, setExporting] = useState(null)
  const [designing, setDesigning] = useState(false)
  const [report, setReport] = useState({ loading: false, data: null, error: null })
  const catalog = useAsync(() => ipc('settings', 'catalog'), [])
  const metalState = useAsync(() => ipc('scrap', 'state'), [])

  useEffect(() => { setTab(requestedTab) }, [requestedTab])

  function reportInput() {
    const report = REPORT_IDS[tab]
    if (tab === 'stock') {
      return { report, status: applied.status || undefined, karat: applied.karat || undefined, categoryId: applied.categoryId || undefined }
    }
    if (tab === 'sales' || tab === 'metal' || tab === 'ledger') {
      return { report, from: applied.from || undefined, to: applied.to || undefined }
    }
    return { report }
  }

  async function loadReport(input = reportInput()) {
    setReport(prev => ({ ...prev, loading: true, error: null }))
    try {
      const data = await ipc('reports', 'generate', input)
      setReport({ loading: false, data, error: null })
    } catch (error) {
      setReport(prev => ({ ...prev, loading: false, error }))
    }
  }

  useEffect(() => {
    if (tab === 'ledger') {
      setReport({ loading: false, data: null, error: null })
      return
    }
    loadReport(reportInput())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, applied])

  function apply() { setApplied({ ...filters }) }
  function resetFilters() {
    const empty = { ...DEFAULT_FILTERS }
    setFilters(empty)
    setApplied(empty)
  }

  async function doExport(format) {
    setExporting(format)
    try {
      const res = await ipc('reports', 'export', { ...reportInput(), format })
      if (res.printHtml) toast.info('اختر الحفظ بصيغة PDF من نافذة الطباعة')
      else if (!res.canceled) toast.success(`صُدّر التقرير (${res.rows} صف) إلى ${res.filePath}`)
    } catch (error) {
      toast.error(error.message)
    } finally {
      setExporting(null)
    }
  }

  // زر الطباعة الحقيقي: يفتح صفحة التقرير المطبوع بتصميمه المحفوظ في حوار
  // الطباعة بدل طباعة الشاشة. تبويب سجل الحركات يطبع الشاشة كما كان.
  async function doPrint() {
    if (tab === 'ledger' || !canExport) {
      if (typeof window !== 'undefined') window.print()
      return
    }
    setExporting('pdf')
    try {
      const res = await ipc('reports', 'export', { ...reportInput(), format: 'pdf' })
      if (res.printHtml) toast.info('اختر الطابعة أو «حفظ كملف PDF» من نافذة الطباعة')
    } catch (error) {
      toast.error(error.message)
    } finally {
      setExporting(null)
    }
  }

  const data = report.data
  const rows = data?.rows || []
  const categories = catalog.data?.categories || []
  const showPeriodFilters = tab === 'sales' || tab === 'metal'
  const exportDisabled = Boolean(exporting) || report.loading || (tab !== 'ledger' && !data)
  const designFilters = useMemo(() => reportInput(), [tab, applied]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div>
      <PageHeader
        title="التقارير"
        subtitle="تقارير المالك من قاعدة البيانات مباشرة: المخزون والمبيعات وأرصدة الموردين وحركة الذهب والكسر والخالص. كل الأرقام بالغرام والدينار العراقي دون رسوم بيانية."
        actions={(
          <>
            {canDesign && tab !== 'ledger' ? (
              <button type="button" className="btn btn-secondary" onClick={() => setDesigning(true)}>
                <Icon name="edit" className="icon-sm" /> تصميم التقرير
              </button>
            ) : null}
            {canExport ? EXPORTS.map(item => (
              <button key={item.format} type="button" className={`btn ${item.tone}`}
                onClick={() => doExport(item.format)} disabled={exportDisabled}>
                <Icon name={item.icon} className="icon-sm" />
                {exporting === item.format ? 'جارٍ التصدير…' : item.label}
              </button>
            )) : null}
            <button type="button" className="btn btn-secondary" onClick={doPrint}>
              <Icon name="print" className="icon-sm" /> طباعة
            </button>
          </>
        )}
      />

      <Tabs active={tab} onChange={setTab} tabs={REPORT_TABS} />

      {tab === 'ledger' ? (
        <Operations actor={actor} embedded />
      ) : (
        <>
          {showPeriodFilters ? (
            <div className="filter-bar">
              <Field label="من تاريخ">
                <input type="date" className="input ltr" dir="ltr" value={filters.from}
                  onChange={event => setFilters({ ...filters, from: event.target.value })} />
              </Field>
              <Field label="إلى تاريخ">
                <input type="date" className="input ltr" dir="ltr" value={filters.to}
                  onChange={event => setFilters({ ...filters, to: event.target.value })} />
              </Field>
              <button className="btn btn-secondary" style={{ alignSelf: 'flex-end' }} onClick={apply} disabled={report.loading}>
                {report.loading ? 'جارٍ التحضير…' : 'عرض'}
              </button>
              <button className="btn btn-ghost" style={{ alignSelf: 'flex-end' }} onClick={resetFilters}>مسح</button>
            </div>
          ) : null}

          {tab === 'stock' ? (
            <div className="filter-bar">
              <Field label="الحالة">
                <select className="select" value={filters.status} onChange={event => setFilters({ ...filters, status: event.target.value })}>
                  <option value="AVAILABLE">المتاحة</option>
                  <option value="SOLD">المباعة</option>
                  <option value="RETURNED">المعادة للمورد</option>
                  <option value="VOID">الملغاة</option>
                  <option value="ALL">كل الحالات</option>
                </select>
              </Field>
              <Field label="العيار">
                <select className="select" value={filters.karat} onChange={event => setFilters({ ...filters, karat: event.target.value })}>
                  <option value="">كل العيارات</option>
                  <option value="21">21</option>
                  <option value="24">24</option>
                </select>
              </Field>
              <Field label="الصنف">
                <select className="select" value={filters.categoryId} onChange={event => setFilters({ ...filters, categoryId: event.target.value })}>
                  <option value="">كل الأصناف</option>
                  {categories.map(category => <option key={category.id} value={category.id}>{category.name}</option>)}
                </select>
              </Field>
              <button className="btn btn-secondary" style={{ alignSelf: 'flex-end' }} onClick={apply} disabled={report.loading}>
                {report.loading ? 'جارٍ التحضير…' : 'عرض'}
              </button>
              <button className="btn btn-ghost" style={{ alignSelf: 'flex-end' }} onClick={resetFilters}>مسح</button>
            </div>
          ) : null}

          {tab === 'metal' ? <MetalBalances state={metalState} /> : null}

          {report.loading && !data ? <LoadingState label="جارٍ تحضير التقرير…" />
            : report.error && !data ? <ErrorState error={report.error} onRetry={() => loadReport()} />
            : data ? (
              <div className="stack-sm">
                <div className="panel">
                  <div className="panel-head">
                    <div>
                      <h2>{reportTitle(tab, data)}</h2>
                      <div className="panel-sub">
                        {data.meta?.from || data.meta?.to ? (
                          <>الفترة: <span className="ltr">{data.meta.from || 'البداية'}</span> ← <span className="ltr">{data.meta.to || 'اليوم'}</span> · </>
                        ) : null}
                        يوم العمل <span className="ltr">{data.meta?.businessDate}</span> · {rows.length} صف
                      </div>
                    </div>
                    {report.loading ? <span className="inline-loading"><span className="spinner" aria-hidden="true" /> تحديث…</span> : null}
                  </div>
                  <div className="panel-body">
                    <div className="report-summary">
                      {(data.summary || []).map((line, index) => <span key={index}>{line}</span>)}
                    </div>
                  </div>
                </div>

                {tab === 'metal' && data.melts?.length ? (
                  <div className="panel">
                    <div className="panel-head"><h2>عمليات الصهر والفاقد</h2></div>
                    <div className="panel-body flush">
                      <div className="table-scroll">
                        <table className="table table-compact">
                          <thead>
                            <tr>
                              <th>العملية</th>
                              <th>التاريخ</th>
                              <th className="num">الكسر المدخل (غ)</th>
                              <th className="num">الخالص الناتج (غ)</th>
                              <th className="num">الفاقد (غ)</th>
                              <th>سبب الفقد</th>
                            </tr>
                          </thead>
                          <tbody>
                            {data.melts.map(melt => (
                              <tr key={melt.number}>
                                <td><span className="code-chip">{melt.number}</span></td>
                                <td className="ltr">{melt.businessDate}</td>
                                <td className="num">{melt.input}</td>
                                <td className="num">{melt.output}</td>
                                <td className="num diff-bad">{melt.loss}</td>
                                <td>{melt.reason}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>
                ) : null}

                {tab === 'suppliers' ? <SupplierBalances data={data} /> : (
                  <div className="panel">
                    <div className="panel-body flush">
                      {rows.length === 0 ? (
                        <EmptyState icon="▤" title="لا توجد بيانات في التقرير" hint="غيّر الفلاتر أو الفترة ثم أعد العرض." />
                      ) : (
                        <div className="table-scroll" style={{ maxHeight: 560 }}>
                          <table className="table report-table table-compact">
                            <thead><tr>{(data.columns || []).map(col => <th key={col.key}>{col.label}</th>)}</tr></thead>
                            <tbody>
                              {rows.map((row, index) => (
                                <tr key={index}>
                                  {(data.columns || []).map(col => (
                                    <td key={col.key}>
                                      {row[col.key] === null || row[col.key] === undefined || row[col.key] === ''
                                        ? '—'
                                        : String(row[col.key])}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            ) : <EmptyState icon="▤" title="اختر الفلاتر ثم اضغط عرض" hint="سيظهر التقرير هنا." />}
        </>
      )}

      {designing ? (
        <ReportDesignModal
          reportKey={REPORT_IDS[tab]}
          filters={designFilters}
          onClose={() => setDesigning(false)}
          onSaved={() => { setDesigning(false); loadReport() }}
        />
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// تصميم التقرير المطبوع: مواصفة مستقلة لكل نوع تقرير (الورق والاتجاه واللون
// والأقسام والعنوان) مع معاينة حية بعينات حقيقية. تُحفظ المواصفة وتُستخدم
// تلقائياً عند الطباعة والتصدير PDF.
// ---------------------------------------------------------------------------
function ReportDesignModal({ reportKey, filters, onClose, onSaved }) {
  const toast = useToast()
  const saved = useAsync(() => ipc('reports', 'template', { key: reportKey }), [reportKey])
  const [form, setForm] = useState(null)
  const [previewHtml, setPreviewHtml] = useState(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  const [scale, setScale] = useState(1)
  const boxRef = useRef(null)

  // Load the saved spec (or the defaults) into the form once.
  useEffect(() => {
    if (saved.data && form === null) {
      setForm({ ...DEFAULT_DESIGN, ...(saved.data.spec || {}) })
    }
  }, [saved.data, form])

  // Live preview with a short debounce so typing stays smooth.
  useEffect(() => {
    if (!form) return
    const timer = setTimeout(async () => {
      setPreviewBusy(true)
      try {
        const res = await ipc('reports', 'templatePreview', { key: reportKey, spec: form, filters })
        setPreviewHtml(res.html)
        setError(null)
      } catch (e) { setError(e) } finally { setPreviewBusy(false) }
    }, 350)
    return () => clearTimeout(timer)
  }, [form, reportKey, filters])

  // Fit the paper into the preview box.
  useEffect(() => {
    const size = DESIGN_PAPER_PX[form?.paper || 'a4'] || DESIGN_PAPER_PX.a4
    const w = form?.orientation === 'landscape' ? size[1] : size[0]
    const boxWidth = boxRef.current?.clientWidth || 520
    setScale(Math.min(1.3, Math.max(0.25, (boxWidth - 12) / w)))
  }, [form?.paper, form?.orientation, previewHtml])

  function patch(next) { setForm(prev => ({ ...prev, ...next })) }

  async function save() {
    setSaving(true)
    setError(null)
    try {
      await ipc('reports', 'saveTemplate', { key: reportKey, spec: form })
      toast.success('حُفظ تصميم التقرير — ستُطبع التقارير والتصدير PDF بهذا الشكل')
      onSaved?.()
    } catch (e) { setError(e) } finally { setSaving(false) }
  }

  async function resetDesign() {
    setSaving(true)
    setError(null)
    try {
      await ipc('reports', 'saveTemplate', { key: reportKey, remove: true })
      setForm({ ...DEFAULT_DESIGN })
      toast.success('عاد التقرير إلى تصميمه الافتراضي')
    } catch (e) { setError(e) } finally { setSaving(false) }
  }

  const size = DESIGN_PAPER_PX[form?.paper || 'a4'] || DESIGN_PAPER_PX.a4
  const landscape = form?.orientation === 'landscape'
  const paperW = landscape ? size[1] : size[0]
  const paperH = landscape ? size[0] : size[1]

  return (
    <Modal open title="تصميم التقرير المطبوع" subtitle="تُطبق هذه المواصفة على هذا النوع من التقارير فقط: زر الطباعة وتصدير PDF" onClose={onClose} size="lg"
      footer={(
        <>
          <button type="button" className="btn btn-ghost" onClick={resetDesign} disabled={saving}>العودة للتصميم الافتراضي</button>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>إلغاء</button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={saving || !form}>{saving ? 'جارٍ الحفظ…' : 'حفظ التصميم'}</button>
        </>
      )}>
      {saved.loading && !saved.data ? <LoadingState /> : saved.error ? <ErrorState error={saved.error} onRetry={saved.reload} /> : (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(260px, 340px) 1fr', gap: 14, alignItems: 'start' }}>
          <div className="stack-sm">
            <InlineError error={error} />
            {form ? (<>
              <Field label="عنوان مخصص (اختياري)" hint="اتركه فارغاً لاستخدام عنوان التقرير الأصلي">
                <input className="input" value={form.title} onChange={e => patch({ title: e.target.value })} maxLength={60} />
              </Field>
              <div className="form-grid">
                <Field label="الورق">
                  <select className="select" value={form.paper} onChange={e => patch({ paper: e.target.value })}>
                    {DESIGN_PAPERS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                  </select>
                </Field>
                <Field label="الاتجاه">
                  <select className="select" value={form.orientation} onChange={e => patch({ orientation: e.target.value })}>
                    <option value="portrait">طولي</option>
                    <option value="landscape">عرضي</option>
                  </select>
                </Field>
                <Field label="حجم الخط">
                  <select className="select" value={String(form.fontScale)} onChange={e => patch({ fontScale: Number(e.target.value) })}>
                    {DESIGN_SCALES.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
                  </select>
                </Field>
                <Field label="اللون المميز">
                  <input className="input" type="color" value={form.accent} onChange={e => patch({ accent: e.target.value })} style={{ height: 38, padding: 4 }} />
                </Field>
              </div>
              <fieldset className="stack-sm" style={{ border: 0, padding: 0, margin: 0 }}>
                <legend className="muted small">أقسام الصفحة المطبوعة</legend>
                {DESIGN_SECTIONS.map(section => (
                  <label key={section.key} className="checkbox">
                    <input type="checkbox" checked={Boolean(form[section.key])} onChange={e => patch({ [section.key]: e.target.checked })} />
                    {section.label}
                  </label>
                ))}
              </fieldset>
              <Field label="نص التذييل" hint="سطر ثابت أسفل الصفحة — فارغ يعيد التلقائي">
                <input className="input" value={form.footerText} onChange={e => patch({ footerText: e.target.value })} maxLength={120} />
              </Field>
            </>) : <LoadingState />}
          </div>
          <div ref={boxRef} className="panel pad" style={{ background: 'var(--bg-inset, #eef1ef)', overflow: 'auto', maxHeight: '72vh', padding: 10, borderRadius: 8 }}>
            {previewHtml ? (
              <div style={{ width: paperW * scale, height: paperH * scale, margin: '0 auto', boxShadow: '0 2px 10px rgba(0,0,0,.18)', background: '#fff' }}>
                <iframe srcDoc={previewHtml} sandbox="allow-same-origin" title="معاينة التقرير المطبوع"
                  style={{ width: paperW, height: paperH, border: 0, transform: `scale(${scale})`, transformOrigin: 'top right', background: '#fff' }} />
              </div>
            ) : <LoadingState label={previewBusy ? 'جارٍ تحديث المعاينة…' : 'جارٍ تجهيز المعاينة…'} />}
          </div>
        </div>
      )}
    </Modal>
  )
}
