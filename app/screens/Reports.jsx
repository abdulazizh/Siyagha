'use client'
import { useEffect, useState } from 'react'
import { ipc, fmtWeight, fmtIqd, perm } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, Field, Tabs, useAsync, useToast, Metric } from '../lib/ui'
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
  const requestedTab = resolveTab(params?.tab)
  const [tab, setTab] = useState(requestedTab)
  const [filters, setFilters] = useState(DEFAULT_FILTERS)
  const [applied, setApplied] = useState(DEFAULT_FILTERS)
  const [exporting, setExporting] = useState(null)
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

  function doPrint() {
    if (typeof window !== 'undefined') window.print()
  }

  const data = report.data
  const rows = data?.rows || []
  const categories = catalog.data?.categories || []
  const showPeriodFilters = tab === 'sales' || tab === 'metal'
  const exportDisabled = Boolean(exporting) || report.loading || (tab !== 'ledger' && !data)

  return (
    <div>
      <PageHeader
        title="التقارير"
        subtitle="تقارير المالك من قاعدة البيانات مباشرة: المخزون والمبيعات وأرصدة الموردين وحركة الذهب والكسر والخالص. كل الأرقام بالغرام والدينار العراقي دون رسوم بيانية."
        actions={(
          <>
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
    </div>
  )
}
