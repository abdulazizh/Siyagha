'use client'
import { useState } from 'react'
import { ipc, fmtDateTime, perm } from '../lib/api'
import { LoadingState, ErrorState, EmptyState, Field, useAsync, useToast } from '../lib/ui'
import Icon from '../lib/icons'

// Backend report id — services/reports.cjs → generate() → "stocktakes".
export const STOCKTAKE_REPORT_ID = 'stocktakes'

const EXPORTS = [
  { format: 'docx', label: 'تصدير Word', icon: 'file', tone: 'btn-primary' },
  { format: 'csv', label: 'تصدير CSV', icon: 'download', tone: 'btn-secondary' },
  { format: 'xlsx', label: 'تصدير Excel', icon: 'download', tone: 'btn-secondary' },
  { format: 'pdf', label: 'تصدير PDF', icon: 'download', tone: 'btn-secondary' },
]

const TYPE_LABELS = {
  FULL: 'جرد كامل',
  SCRAP: 'جرد الكسر',
  PURE: 'جرد الخالص 24',
}

function cellText(row, col) {
  const value = row[col.key]
  if (value === null || value === undefined || value === '') return '—'
  if (col.key === 'type') return TYPE_LABELS[value] || value
  if (col.key === 'startedAt' || col.key === 'completedAt') return fmtDateTime(value)
  return String(value)
}

// Self-contained stocktake report (filter bar + summary + table).
// It renders no page header: the Stocktake screen owns the page title.
export default function StocktakeReport({ actor }) {
  const toast = useToast()
  const canExport = perm(actor, 'reports.export')
  const [filters, setFilters] = useState({ from: '', to: '' })
  const [applied, setApplied] = useState({ from: '', to: '' })
  const [exporting, setExporting] = useState(null)

  const report = useAsync(
    () => ipc('reports', 'generate', {
      report: STOCKTAKE_REPORT_ID,
      from: applied.from || undefined,
      to: applied.to || undefined,
    }),
    [applied],
  )

  function apply() { setApplied({ ...filters }) }
  function resetFilters() {
    const empty = { from: '', to: '' }
    setFilters(empty)
    setApplied(empty)
  }

  async function doExport(format) {
    setExporting(format)
    try {
      const res = await ipc('reports', 'export', {
        report: STOCKTAKE_REPORT_ID,
        from: applied.from || undefined,
        to: applied.to || undefined,
        format,
      })
      if (res.printHtml) toast.info('اختر الحفظ بصيغة PDF من نافذة الطباعة')
      else if (!res.canceled) toast.success(`صُدّر تقرير الجرد (${res.rows} صف) إلى ${res.filePath}`)
    } catch (error) {
      toast.error(error.message)
    } finally {
      setExporting(null)
    }
  }

  const data = report.data
  const rows = data?.rows || []
  const columns = data?.columns || []

  return (
    <div className="stack-sm">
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
        {canExport ? (
          <div className="row" style={{ marginInlineStart: 'auto', alignSelf: 'flex-end' }}>
            <span className="muted">تصدير:</span>
            {EXPORTS.map(item => (
              <button key={item.format} type="button" className={`btn ${item.tone} btn-sm`}
                onClick={() => doExport(item.format)} disabled={Boolean(exporting) || report.loading}>
                <Icon name={item.icon} className="icon-sm" />
                {exporting === item.format ? '…' : item.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {report.loading && !data ? <LoadingState label="جارٍ تحضير تقرير الجرد…" />
        : report.error && !data ? <ErrorState error={report.error} onRetry={report.reload} />
        : data ? (
          <div className="stack-sm">
            <div className="panel">
              <div className="panel-head">
                <div>
                  <h2>{data.title || 'تقرير الجرد'}</h2>
                  <div className="panel-sub">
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

            <div className="panel">
              <div className="panel-body flush">
                {rows.length === 0 ? (
                  <EmptyState icon="▤" title="لا توجد جلسات جرد" hint="تُحفظ جلسات الجرد المكتملة والملغاة هنا بعد اعتمادها." />
                ) : (
                  <div className="table-scroll" style={{ maxHeight: 560 }}>
                    <table className="table report-table table-compact">
                      <thead><tr>{columns.map(col => <th key={col.key}>{col.label}</th>)}</tr></thead>
                      <tbody>
                        {rows.map((row, index) => (
                          <tr key={row.number || index}>
                            {columns.map(col => (
                              <td key={col.key}>
                                {col.key === 'number'
                                  ? <span className="code-chip">{row[col.key]}</span>
                                  : cellText(row, col)}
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
          </div>
        ) : <EmptyState icon="▤" title="اختر الفلاتر ثم اضغط عرض" hint="سيظهر تقرير الجرد هنا." />}
    </div>
  )
}
