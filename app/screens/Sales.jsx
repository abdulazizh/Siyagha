'use client'
import { useEffect, useState } from 'react'
import { ipc, fmtWeight, fmtIqd, fmtDateTime, perm } from '../lib/api'
import { PageHeader, Tabs, LoadingState, ErrorState, EmptyState, Modal, StatusPill, useAsync, useToast } from '../lib/ui'
import Icon from '../lib/icons'
import ReversalModal from '../lib/Reversal'
import InvoicePrintModal from '../lib/InvoicePrint'
import POS from './POS'

const EMPTY_FILTERS = { from: '', to: '' }

// The sales log: one row per sold piece with the piece data (barcode,
// category, weight, price) beside the operation details (date, time and the
// seller). It prints as PDF and exports as Excel.
export default function Sales({ actor, params, navigate }) {
  const toast = useToast()
  const [tab, setTab] = useState(params?.tab === 'history' ? 'history' : 'pos')
  const [detail, setDetail] = useState(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [reverseTarget, setReverseTarget] = useState(null)
  const [printSale, setPrintSale] = useState(null)
  const [filters, setFilters] = useState(EMPTY_FILTERS)
  const [applied, setApplied] = useState(EMPTY_FILTERS)
  const [exporting, setExporting] = useState(null)
  const canExport = perm(actor, 'reports.export')
  const log = useAsync(
    () => ipc('reports', 'generate', { report: 'salesLog', from: applied.from, to: applied.to }),
    [applied.from, applied.to],
  )

  useEffect(() => {
    if (params?.tab === 'pos' || params?.tab === 'history') setTab(params.tab)
  }, [params?.tab])

  async function openSale(id) {
    setDetailLoading(true)
    try {
      const sale = await ipc('sales', 'get', { id })
      setDetail(sale)
    } catch (e) { toast.error(e.message) } finally { setDetailLoading(false) }
  }

  async function refresh() {
    await log.reload()
    if (detail) {
      try { setDetail(await ipc('sales', 'get', { id: detail.id })) } catch { setDetail(null) }
    }
  }

  async function doExport(format) {
    setExporting(format)
    try {
      const res = await ipc('reports', 'export', { report: 'salesLog', from: applied.from, to: applied.to, format })
      if (res.printHtml) toast.info('اختر «حفظ كملف PDF» من نافذة الطباعة')
      else if (!res.canceled) toast.success(`صُدّر سجل المبيعات (${res.rows} صف) إلى ${res.filePath}`)
    } catch (error) {
      toast.error(error.message)
    } finally {
      setExporting(null)
    }
  }

  const rows = log.data?.rows || []
  const totals = log.data?.totals

  return (
    <div className="sales-v07">
      <div className="sale-head">
        <PageHeader title="المبيعات"/>
        <Tabs active={tab} onChange={setTab} tabs={[{id:'pos',label:'نقطة البيع'},{id:'history',label:'السجل'}]}/>
      </div>

      {tab === 'pos' ? (
        <POS actor={actor} params={params} navigate={navigate} embedded />
      ) : (
        <section className="panel sale-history">
          <div className="sale-log-bar">
            <label className="sale-log-date">
              <span className="muted small">من</span>
              <input className="input ltr" type="date" value={filters.from}
                onChange={e => setFilters(prev => ({ ...prev, from: e.target.value }))} />
            </label>
            <label className="sale-log-date">
              <span className="muted small">إلى</span>
              <input className="input ltr" type="date" value={filters.to}
                onChange={e => setFilters(prev => ({ ...prev, to: e.target.value }))} />
            </label>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setApplied(filters)}>تطبيق</button>
            <button type="button" className="btn btn-ghost btn-sm"
              onClick={() => { setFilters(EMPTY_FILTERS); setApplied(EMPTY_FILTERS) }}>مسح</button>
            {canExport ? (
              <>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => doExport('pdf')}
                  disabled={Boolean(exporting) || log.loading}>
                  <Icon name="print" className="icon-sm" />
                  {exporting === 'pdf' ? 'جارٍ التصدير…' : 'طباعة PDF'}
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => doExport('xlsx')}
                  disabled={Boolean(exporting) || log.loading}>
                  <Icon name="download" className="icon-sm" />
                  {exporting === 'xlsx' ? 'جارٍ التصدير…' : 'تصدير Excel'}
                </button>
              </>
            ) : null}
          </div>

          {totals ? (
            <div className="result-totals" aria-live="polite">
              <span>عدد العمليات <bdi>{totals.operations}</bdi></span>
              <span>عدد القطع <bdi>{totals.pieces}</bdi></span>
              <span>إجمالي المبيعات <bdi>{fmtIqd(totals.totalIqd)}</bdi></span>
              <span>إجمالي الوزن <bdi>{fmtWeight(totals.totalNetMg)}</bdi> غ</span>
            </div>
          ) : null}

          {log.loading && !log.data ? <LoadingState/> : log.error && !log.data ? <ErrorState error={log.error} onRetry={log.reload}/> : !rows.length ?
            <EmptyState icon={<Icon name="clock"/>} title="لا توجد حركات مسجّلة"/> :
            <div className="table-wrap"><table className="table">
              <thead><tr>{['الوقت','التاريخ','رقم البيع','البائع','الزبون','الباركود','الصنف','العيار','الصافي (غ)','السعر','الحالة'].map(title=><th scope="col" key={title}>{title}</th>)}</tr></thead>
              <tbody>{rows.map((row, index) =>
                <tr key={row.number + '-' + row.barcode + '-' + index}>
                  <td className="ltr">{row.time}</td>
                  <td className="ltr">{row.date}</td>
                  <td>
                    <button type="button" className="link-btn" onClick={()=>openSale(row.operationId)}
                      aria-label={'تفاصيل عملية البيع ' + row.number}>{row.number}</button>
                  </td>
                  <td>{row.sellerName}</td>
                  <td>{row.customerName ? row.customerName : <span className="muted">—</span>}</td>
                  <td><span className="code-chip">{row.barcode}</span></td>
                  <td>{row.categoryName}</td>
                  <td><bdi>{row.karat}</bdi></td>
                  <td className="num"><bdi>{row.net}</bdi></td>
                  <td className="num cell-main">{row.price}</td>
                  <td><StatusPill status={row.reversed ? 'REVERSED' : 'POSTED'}>{row.reversed ? 'معكوسة' : 'معتمدة'}</StatusPill></td>
                </tr>)}</tbody>
            </table></div>}
        </section>
      )}

      {detailLoading ? <LoadingState label="جارٍ فتح تفاصيل البيع…" /> : null}

      <Modal
        open={Boolean(detail)}
        title={detail ? `بيع ${detail.number}` : ''}
        subtitle={detail ? `${detail.businessDate} · البائع ${detail.sellerName} · العملة ${detail.currency}` : ''}
        onClose={() => setDetail(null)}
        size="lg"
        footer={
          <>
            {detail ? (
              <button type="button" className="btn btn-secondary" onClick={() => setPrintSale({ saleId: detail.id, number: detail.number })}>
                <Icon name="print" className="icon-sm" /> طباعة فاتورة
              </button>
            ) : null}
            {detail && detail.reversed ? null : detail && perm(actor, 'operations.reverse') ? (
              <button type="button" className="btn btn-danger" onClick={() => setReverseTarget({ id: detail.id, number: detail.number, typeLabel: 'بيع', totalLabel: fmtIqd(detail.totalIqd) })}>عكس العملية</button>
            ) : null}
            <button type="button" className="btn btn-secondary" onClick={() => setDetail(null)}>إغلاق</button>
          </>
        }
      >
        {detail ? (
          <>
            {detail.reversed && detail.reversal ? (
              <div className="inline-error" role="status">
                <span aria-hidden="true">↺</span>
                <span>هذه العملية معكوسة بالقيد {detail.reversal.number} بتاريخ {fmtDateTime(detail.reversal.postedAt)} — السبب: {detail.reversal.reason || '—'} ({detail.reversal.createdByName || '—'})</span>
              </div>
            ) : null}
            <div className="detail-grid">
              {detail.customer ? (
                <div className="detail-box"><span>الزبون</span><strong>{detail.customer.name}{detail.customer.phone ? ' · ' + detail.customer.phone : ''}</strong></div>
              ) : null}
              <div className="detail-box"><span>الإجمالي</span><strong className="ltr">{fmtIqd(detail.totalIqd)}</strong></div>
              <div className="detail-box"><span>القطع</span><strong className="ltr">{detail.count}</strong></div>
              <div className="detail-box"><span>صافي الوزن</span><strong className="ltr">{fmtWeight(detail.totalWeightMg)} غ</strong></div>
              <div className="detail-box"><span>عيار 21</span><strong className="ltr">{fmtWeight(detail.byKarat?.[21]?.weightMg ?? 0)} غ</strong></div>
              <div className="detail-box"><span>عيار 24</span><strong className="ltr">{fmtWeight(detail.byKarat?.[24]?.weightMg ?? 0)} غ</strong></div>
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>الرمز</th><th>الصنف</th><th>العيار</th><th className="num">الإجمالي (غ)</th><th className="num">غير الذهب (غ)</th><th className="num">الصافي (غ)</th><th className="num">السعر النهائي</th></tr></thead>
                <tbody>
                  {detail.items.map(item => (
                    <tr key={item.operationItemId}>
                      <td><span className="code-chip">{item.barcode}</span></td>
                      <td>{item.categoryName}</td>
                      <td>{item.karat}</td>
                      <td className="num">{fmtWeight(item.grossMg)}</td>
                      <td className="num">{fmtWeight(item.otherMg)}</td>
                      <td className="num">{fmtWeight(item.netMg)}</td>
                      <td className="num cell-main">{fmtIqd(item.finalIqd)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot><tr><td colSpan={6}>إجمالي البيع</td><td className="num">{fmtIqd(detail.totalIqd)}</td></tr></tfoot>
              </table>
            </div>
            {detail.notes ? <div className="muted">ملاحظات: {detail.notes}</div> : null}
            <div className="muted" style={{ fontSize: 12 }}>تاريخ الاعتماد: {fmtDateTime(detail.postedAt)} — السعر محفوظ بعملة البيع التاريخية ولا يُستبدل بأي سعر لاحق. لا يوجد استرجاع زبائن.</div>
          </>
        ) : null}
      </Modal>

      <ReversalModal
        open={Boolean(reverseTarget)}
        operation={reverseTarget}
        onClose={() => setReverseTarget(null)}
        onDone={refresh}
      />

      {printSale ? (
        <InvoicePrintModal
          open
          saleId={printSale.saleId}
          saleNumber={printSale.number}
          actor={actor}
          navigate={navigate}
          onClose={() => setPrintSale(null)}
        />
      ) : null}
    </div>
  )
}
