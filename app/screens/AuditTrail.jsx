'use client'
import { useEffect, useState } from 'react'
import { ipc, fmtDateTime, perm } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, Modal, Field, useAsync } from '../lib/ui'

// Audit trail — the immutable log of every mutating action with the value
// before and after the change plus the reason that was recorded with it.
// In the V0.7 prototype this lives under Settings as "سجل التدقيق".
export default function AuditTrail({ actor, embedded = false }) {
  const canAudit = perm(actor, 'audit.view')
  const [filters, setFilters] = useState({ from: '', to: '', action: '', entityType: '' })
  const [applied, setApplied] = useState({ from: '', to: '', action: '', entityType: '' })
  const [auditTarget, setAuditTarget] = useState(null)
  const [state, setState] = useState({ loading: false, data: null, error: null })

  async function load(params = applied) {
    setState(prev => ({ ...prev, loading: true, error: null }))
    try {
      const data = await ipc('reports', 'audit', {
        from: params.from || undefined,
        to: params.to || undefined,
        action: params.action || undefined,
        entityType: params.entityType || undefined,
        limit: 300,
      })
      setState({ loading: false, data, error: null })
    } catch (error) {
      setState(prev => ({ ...prev, loading: false, error }))
    }
  }

  useEffect(() => {
    if (!canAudit) return
    load(applied)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applied, canAudit])

  function apply() { setApplied({ ...filters }) }
  function resetFilters() {
    const empty = { from: '', to: '', action: '', entityType: '' }
    setFilters(empty)
    setApplied(empty)
  }

  const rows = state.data || []

  const body = (
    <>
      <div className="filter-bar">
        <Field label="من تاريخ"><input type="date" className="input ltr" dir="ltr" value={filters.from} onChange={e => setFilters({ ...filters, from: e.target.value })} /></Field>
        <Field label="إلى تاريخ"><input type="date" className="input ltr" dir="ltr" value={filters.to} onChange={e => setFilters({ ...filters, to: e.target.value })} /></Field>
        <Field label="نوع الإجراء"><input className="input ltr" dir="ltr" value={filters.action} onChange={e => setFilters({ ...filters, action: e.target.value.toUpperCase() })} placeholder="مثال: SALE_POSTED" /></Field>
        <Field label="نوع الكيان"><input className="input ltr" dir="ltr" value={filters.entityType} onChange={e => setFilters({ ...filters, entityType: e.target.value })} placeholder="operation / user / supplier" /></Field>
        <button className="btn btn-secondary" style={{ alignSelf: 'flex-end' }} onClick={apply} disabled={state.loading}>{state.loading ? 'جارٍ التحضير…' : 'عرض'}</button>
        <button className="btn btn-ghost" style={{ alignSelf: 'flex-end' }} onClick={resetFilters}>مسح</button>
        <span className="muted" style={{ marginInlineStart: 'auto', alignSelf: 'flex-end' }}>{rows.length} سجل</span>
      </div>

      {state.loading && !state.data ? <LoadingState /> : state.error && !state.data ? <ErrorState error={state.error} onRetry={() => load(applied)} /> : rows.length === 0 ? (
        <EmptyState icon="▤" title="لا توجد سجلات تدقيق مطابقة" hint="جرّب توسيع الفترة أو مسح الفلاتر." />
      ) : (
        <div className="table-scroll">
          <table className="table table-compact">
            <thead><tr><th>الوقت</th><th>المستخدم</th><th>الإجراء</th><th>الكيان</th><th>السبب</th><th></th></tr></thead>
            <tbody>
              {rows.map(row => (
                <tr key={row.id}>
                  <td className="ltr nowrap">{fmtDateTime(row.createdAt)}</td>
                  <td>{row.userName || 'النظام'}</td>
                  <td><span className="code-chip">{row.action}</span></td>
                  <td>{row.entityType || '—'}{row.entityId ? <div className="cell-sub ltr">{String(row.entityId).slice(0, 12)}…</div> : null}</td>
                  <td className="cell-sub">{row.reason || ''}</td>
                  <td><button className="btn btn-secondary btn-sm" onClick={() => setAuditTarget(row)}>التفاصيل</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={Boolean(auditTarget)} title={auditTarget ? auditTarget.action : ''}
        subtitle={auditTarget ? `${fmtDateTime(auditTarget.createdAt)} · ${auditTarget.userName || 'النظام'} · ${auditTarget.entityType || ''}` : ''}
        onClose={() => setAuditTarget(null)} size="lg">
        {auditTarget ? (
          <div className="stack-sm">
            {auditTarget.reason ? <div className="muted">السبب: {auditTarget.reason}</div> : null}
            {auditTarget.operationId ? <div className="muted">رقم العملية الداخلي: <span className="ltr mono-sm">{auditTarget.operationId}</span></div> : null}
            <div className="grid-2">
              <div><strong>قبل</strong><pre className="audit-pre" dir="ltr">{auditTarget.before ? JSON.stringify(auditTarget.before, null, 2) : '—'}</pre></div>
              <div><strong>بعد</strong><pre className="audit-pre" dir="ltr">{auditTarget.after ? JSON.stringify(auditTarget.after, null, 2) : '—'}</pre></div>
            </div>
          </div>
        ) : null}
      </Modal>
    </>
  )

  if (embedded) return body

  return (
    <div>
      <PageHeader
        title="سجل التدقيق"
        subtitle="سجل غير قابل للتعديل لكل حركة مؤثرة على المخزون أو الأرصدة، مع القيمة قبل وبعد والسبب الذي سُجّل معها."
      />
      {canAudit ? body : (
        <EmptyState icon="◇" title="لا تملك صلاحية عرض سجل التدقيق" hint="سجل التدقيق متاح للمالك فقط." />
      )}
    </div>
  )
}
