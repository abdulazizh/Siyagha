'use client'
import { useState } from 'react'
import { ipc, fmtWeight, fmtIqd, fmtDateTime, perm, STATUS_LABELS } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, Modal, StatusPill, Field, useAsync, useToast } from '../lib/ui'
import ReversalModal from '../lib/Reversal'
import Icon from '../lib/icons'

const TYPE_OPTIONS = [
  ['', 'كل الأنواع'], ['RECEIPT', 'استلام وجبة'], ['OPENING_ITEMS', 'مخزون افتتاحي'], ['SALE', 'بيع'], ['SCRAP', 'إدخال كسر'],
  ['PURE_RECEIPT', 'إدخال خالص 24'], ['MELT', 'صهر'], ['SETTLEMENT', 'تسديد مورد'], ['SUPPLIER_RETURN', 'إرجاع للمورد'],
  ['OPENING_SUPPLIER', 'رصيد افتتاحي لمورد'], ['ADJUSTMENT', 'تصحيح مخزون'], ['REVERSAL', 'عكس عملية'],
]

export default function Operations({ actor, params, embedded }) {
  const toast = useToast()
  const [filters, setFilters] = useState({ type: params?.type || '', from: '', to: '' })
  const [applied, setApplied] = useState({ type: params?.type || '', from: '', to: '' })
  const [detail, setDetail] = useState(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [reverseTarget, setReverseTarget] = useState(null)
  const list = useAsync(() => ipc('operations', 'list', {
    type: applied.type || undefined, from: applied.from || undefined, to: applied.to || undefined, limit: 300,
  }), [applied])
  const canReverse = perm(actor, 'operations.reverse')

  const rows = list.data || []

  async function openDetail(id) {
    setDetailLoading(true)
    try { setDetail(await ipc('operations', 'get', { operationId: id })) } catch (e) { toast.error(e.message) } finally { setDetailLoading(false) }
  }

  async function reloadAll() {
    await list.reload()
    if (detail?.operation?.id) {
      try { setDetail(await ipc('operations', 'get', { operationId: detail.operation.id })) } catch { setDetail(null) }
    }
  }

  const op = detail?.operation

  const refreshButton = (
    <button type="button" className="btn btn-ghost btn-sm" onClick={list.reload} disabled={list.loading}>
      <Icon name="refresh" className="icon-sm" /> تحديث
    </button>
  )

  return (
    <div>
      {embedded ? null : (
        <PageHeader
          title="سجل العمليات"
          subtitle="كل العمليات المعتمدة بترتيب اعتمادها. لا تُعدَّل العملية المعتمدة ولا تُحذف؛ الخطأ يُعالج بعكس كامل موثّق من المالك مع إعادة تحقق من كلمة المرور."
          actions={refreshButton}
        />
      )}

      <section className="panel">
        <div className="panel-head">
          <h2><Icon name="receipt" className="icon-sm" /> سجل العمليات</h2>
          {embedded ? refreshButton : null}
        </div>

        <div className="panel-body">
          <div className="filter-bar" style={{ marginBottom: 0 }}>
            <Field label="النوع">
              <select className="select" value={filters.type} onChange={e => setFilters({ ...filters, type: e.target.value })}>
                {TYPE_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
            <Field label="من تاريخ"><input type="date" className="input ltr" dir="ltr" value={filters.from} onChange={e => setFilters({ ...filters, from: e.target.value })} /></Field>
            <Field label="إلى تاريخ"><input type="date" className="input ltr" dir="ltr" value={filters.to} onChange={e => setFilters({ ...filters, to: e.target.value })} /></Field>
            <button className="btn btn-secondary" style={{ alignSelf: 'flex-end' }} onClick={() => setApplied({ ...filters })}>عرض</button>
            <button className="btn btn-ghost" style={{ alignSelf: 'flex-end' }} onClick={() => { const empty = { type: '', from: '', to: '' }; setFilters(empty); setApplied(empty) }}>مسح</button>
            <span className="muted" style={{ marginInlineStart: 'auto', alignSelf: 'flex-end' }}>{rows.length} عملية</span>
          </div>
        </div>

        <div className="panel-body flush">
          {list.loading && !list.data ? <LoadingState /> : list.error && !list.data ? <ErrorState error={list.error} onRetry={list.reload} /> : rows.length === 0 ? (
            <EmptyState icon="▤" title="لا توجد عمليات مطابقة" hint="ستظهر هنا كل الاستلامات والمبيعات والكسر والصهر والتسديد والإرجاعات المعتمدة." />
          ) : (
            <div className="table-scroll" style={{ border: 0, borderRadius: 0 }}>
              <table className="table">
                <thead>
                  <tr><th>المرجع</th><th>النوع</th><th>التاريخ</th><th>المستخدم</th><th>المورد</th><th className="num">المبلغ / الوزن</th><th className="num">القطع</th><th>الحالة</th><th>ملاحظات</th><th></th></tr>
                </thead>
                <tbody>
                  {rows.map(row => (
                    <tr key={row.id}>
                      <td>
                        <span className="code-chip" dir="ltr">{row.number}</span>
                        {row.reversalOfId ? <div className="cell-sub">عكس العملية</div> : null}
                      </td>
                      <td>{row.typeLabel || STATUS_LABELS[row.type] || row.type}</td>
                      <td className="nowrap"><span className="ltr">{row.businessDate}</span><div className="cell-sub ltr">{fmtDateTime(row.postedAt)}</div></td>
                      <td>{row.createdByName || '—'}</td>
                      <td>{row.supplierName || '—'}</td>
                      <td className="num">{row.totalIqd !== null && row.totalIqd !== undefined ? fmtIqd(row.totalIqd) : '—'}</td>
                      <td className="num">{row.itemCount || '—'}</td>
                      <td>
                        {row.status === 'REVERSED'
                          ? <StatusPill status="REVERSED">معكوسة</StatusPill>
                          : <StatusPill status="POSTED">معتمدة</StatusPill>}
                        {row.reversedByNumber ? <div className="cell-sub">بعكس <span className="code-chip" dir="ltr">{row.reversedByNumber}</span></div> : null}
                      </td>
                      <td className="cell-sub" style={{ maxWidth: 220 }}>{row.notes || ''}</td>
                      <td><button className="btn btn-secondary btn-sm" onClick={() => openDetail(row.id)}>التفاصيل</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {detailLoading ? <LoadingState label="جارٍ فتح تفاصيل العملية…" /> : null}

      <Modal
        open={Boolean(detail)}
        title={op ? `${op.typeLabel} ${op.number}` : ''}
        subtitle={op ? `${op.businessDate} · ${op.createdByName || '—'}${op.supplierName ? ` · المورد ${op.supplierName}` : ''}` : ''}
        onClose={() => setDetail(null)}
        size="xl"
        footer={
          <>
            {op && op.status === 'POSTED' && !op.reversed && op.type !== 'REVERSAL' && canReverse ? (
              <button
                className="btn btn-danger"
                onClick={() => setReverseTarget({
                  id: op.id, number: op.number, typeLabel: op.typeLabel,
                  totalLabel: op.result?.totalIqd ? fmtIqd(op.result.totalIqd) : op.result?.debt24Mg ? `${fmtWeight(op.result.debt24Mg)} غ 24` : '',
                })}
              ><Icon name="swap" className="icon-sm" /> عكس العملية</button>
            ) : null}
            <button className="btn btn-secondary" onClick={() => setDetail(null)}>إغلاق</button>
          </>
        }
      >
        {detail && op ? (
          <div className="stack-sm">
            <div className="detail-grid">
              <div className="detail-box"><span>الحالة</span><strong>{op.reversed ? <StatusPill status="REVERSED">معكوسة</StatusPill> : <StatusPill status="POSTED">معتمدة</StatusPill>}</strong></div>
              <div className="detail-box"><span>تاريخ العمل</span><strong className="ltr">{op.businessDate}</strong></div>
              <div className="detail-box"><span>وقت الاعتماد</span><strong className="ltr" style={{ fontSize: 14 }}>{fmtDateTime(op.postedAt)}</strong></div>
              <div className="detail-box"><span>المستخدم</span><strong>{op.createdByName || '—'}</strong></div>
              {op.reversal ? <div className="detail-box"><span>عُكست بالعملية</span><strong><span className="code-chip" dir="ltr">{op.reversal.number}</span></strong></div> : null}
            </div>
            {op.reversalOfId ? <div className="inline-error" role="status"><span>↺</span><span>هذه العملية هي قيد عكس لعملية سابقة. لا يمكن عكسها.</span></div> : null}
            {op.notes ? <div className="muted">ملاحظات / سبب: {op.notes}</div> : null}

            {op.result ? (
              <div className="preview-box">
                <strong>نتيجة العملية المحفوظة (لقطة وقت الاعتماد)</strong>
                <pre className="audit-pre" dir="ltr" style={{ margin: 0 }}>{JSON.stringify(op.result, null, 2)}</pre>
              </div>
            ) : null}

            {detail.items.length ? (
              <div>
                <h3 style={{ fontSize: 14, marginBottom: 6 }}>بنود القطع ({detail.items.length})</h3>
                <div className="table-wrap">
                  <table className="table table-compact">
                    <thead><tr><th>الاتجاه</th><th>الرمز</th><th>الصنف</th><th>العيار</th><th className="num">الإجمالي (غ)</th><th className="num">غير الذهب (غ)</th><th className="num">الصافي (غ)</th><th>قبل ← بعد</th></tr></thead>
                    <tbody>
                      {detail.items.map(item => (
                        <tr key={item.id}>
                          <td>{item.direction === 'IN' ? 'دخول' : item.direction === 'OUT' ? 'خروج' : 'تصحيح'}</td>
                          <td><span className="code-chip" dir="ltr">{item.itemCode || item.barcode}</span></td>
                          <td>{item.categoryName}</td>
                          <td>{item.karat}</td>
                          <td className="num">{fmtWeight(item.grossMg)}</td>
                          <td className="num">{fmtWeight(item.otherMg)}</td>
                          <td className="num">{fmtWeight(item.netMg)}</td>
                          <td className="cell-sub">{item.beforeStatus ? `${STATUS_LABELS[item.beforeStatus] || item.beforeStatus} ← ` : ''}{STATUS_LABELS[item.afterStatus] || item.afterStatus || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {detail.supplierEntries.length ? (
              <div>
                <h3 style={{ fontSize: 14, marginBottom: 6 }}>قيود المورد</h3>
                <div className="table-wrap">
                  <table className="table table-compact">
                    <thead><tr><th>الحساب</th><th>النوع</th><th className="num">الأثر</th><th>البيان</th></tr></thead>
                    <tbody>
                      {detail.supplierEntries.map(entry => (
                        <tr key={entry.id}>
                          <td>{entry.accountType === 'GOLD' ? 'ذهب 24 (غ)' : 'أجر (د.ع)'}</td>
                          <td>{entry.entryType}</td>
                          <td className={`num ${Number(entry.amountDelta) < 0 ? 'diff-ok' : ''}`}>{entry.accountType === 'GOLD' ? fmtWeight(entry.amountDelta) : fmtIqd(entry.amountDelta)}</td>
                          <td className="cell-sub">{entry.description}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {detail.weightEntries.length ? (
              <div>
                <h3 style={{ fontSize: 14, marginBottom: 6 }}>قيود أوزان الكسر والخالص</h3>
                <div className="table-wrap">
                  <table className="table table-compact">
                    <thead><tr><th>الحساب</th><th className="num">الحركة (غ)</th><th>الوقت</th></tr></thead>
                    <tbody>
                      {detail.weightEntries.map(entry => (
                        <tr key={entry.id}>
                          <td>{entry.bucket === 'SCRAP' ? 'الكسر' : 'الخالص 24'}</td>
                          <td className={`num ${Number(entry.deltaMg) < 0 ? 'diff-bad' : 'diff-ok'}`}>{Number(entry.deltaMg) > 0 ? '+' : ''}{fmtWeight(entry.deltaMg)}</td>
                          <td className="ltr">{fmtDateTime(entry.postedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </Modal>

      <ReversalModal
        open={Boolean(reverseTarget)}
        operation={reverseTarget}
        onClose={() => setReverseTarget(null)}
        onDone={reloadAll}
      />
    </div>
  )
}
