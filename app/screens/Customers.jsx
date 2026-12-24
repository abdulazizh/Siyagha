'use client'
import { useState } from 'react'
import { ipc, fmtIqd, fmtDateTime, perm, anyPerm } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, Modal, StatusPill, Field, InlineError, useAsync, useToast } from '../lib/ui'
import Icon from '../lib/icons'
import InvoicePrintModal from '../lib/InvoicePrint'

// The customer registry: files with name/phone/notes, the purchase count from
// posted sales, and the customer's purchase history. Sellers reach customers
// from the POS picker; this screen is the registry itself.
export default function Customers({ actor, params, navigate }) {
  const toast = useToast()
  const [search, setSearch] = useState('')
  const [appliedSearch, setAppliedSearch] = useState('')
  const [includeInactive, setIncludeInactive] = useState(false)
  const [form, setForm] = useState(null)
  const [historyFor, setHistoryFor] = useState(null)
  const [toggling, setToggling] = useState(null)

  const canManage = perm(actor, 'customers.manage')
  const canView = perm(actor, 'customers.view') || canManage

  const list = useAsync(
    () => ipc('customers', 'list', { search: appliedSearch || undefined, includeInactive }).catch(e => {
      if (e.code === 'FORBIDDEN') return []
      throw e
    }),
    [appliedSearch, includeInactive],
  )

  const rows = list.data || []

  async function toggleActive(row) {
    setToggling(row.id)
    try {
      const res = await ipc('customers', 'setActive', { id: row.id, active: !row.active })
      toast.success(res.active ? `فُعّل ملف ${row.name}` : `عُطّل ملف ${row.name}`)
      await list.reload()
    } catch (e) { toast.error(e.message) } finally { setToggling(null) }
  }

  return (
    <div>
      <PageHeader
        title="الزبائن"
        subtitle="سجل زبائن المحل وملفات مشترياتهم. يُربط الزبون بالفاتورة من نقطة البيع."
        actions={canManage ? (
          <button className="btn btn-primary" onClick={() => setForm({ mode: 'new' })}>
            <Icon name="plus" className="icon-sm" /> زبون جديد
          </button>
        ) : null}
      />

      <section className="panel pad" style={{ marginBottom: 12 }}>
        <form className="row" onSubmit={event => { event.preventDefault(); setAppliedSearch(search) }}>
          <input
            className="input" style={{ flex: 1 }} placeholder="ابحث بالاسم أو الهاتف أو رمز الزبون"
            value={search} onChange={e => setSearch(e.target.value)} maxLength={80} data-autofocus
          />
          <button className="btn btn-primary" type="submit"><Icon name="search" className="icon-sm" /> بحث</button>
          {appliedSearch ? (
            <button type="button" className="btn btn-ghost" onClick={() => { setSearch(''); setAppliedSearch('') }}>مسح</button>
          ) : null}
          {canManage ? (
            <label className="checkbox" style={{ whiteSpace: 'nowrap' }}>
              <input type="checkbox" checked={includeInactive} onChange={e => setIncludeInactive(e.target.checked)} />
              إظهار المعطّلين
            </label>
          ) : null}
        </form>
      </section>

      {list.loading && !list.data ? <LoadingState /> : list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : !rows.length ? (
        <EmptyState
          icon={<Icon name="user" />}
          title={appliedSearch ? 'لا نتائج مطابقة' : 'لا يوجد زبائن بعد'}
          hint={appliedSearch ? 'جرّب كلمة بحث أخرى.' : canManage ? 'أضف أول زبون، أو سيُسجّل الزبون تلقائياً من نقطة البيع عند أول فاتورة.' : 'ستظهر الملفات عند تسجيل أول زبون.'}
        />
      ) : (
        <div className="table-wrap"><table className="table">
          <thead><tr>
            <th scope="col">الرمز</th><th scope="col">الاسم</th><th scope="col">الهاتف</th>
            <th scope="col" className="num">المشتريات</th><th scope="col">آخر شراء</th>
            <th scope="col">ملاحظات</th><th scope="col">الحالة</th><th scope="col">إجراءات</th>
          </tr></thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.id}>
                <td><span className="code-chip">{row.customerCode}</span></td>
                <td><strong>{row.name}</strong></td>
                <td className="ltr">{row.phone || '—'}</td>
                <td className="num">{canView ? row.purchases : '—'}</td>
                <td className="ltr small">{row.lastPurchaseAt ? fmtDateTime(row.lastPurchaseAt) : '—'}</td>
                <td className="small">{row.notes || '—'}</td>
                <td><StatusPill status={row.active ? 'AVAILABLE' : 'DISABLED'}>{row.active ? 'نشط' : 'معطّل'}</StatusPill></td>
                <td>
                  <div className="row" style={{ gap: 6 }}>
                    {canView ? (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setHistoryFor(row)}>
                        <Icon name="clock" className="icon-sm" /> السجل
                      </button>
                    ) : null}
                    {canManage ? (
                      <>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setForm({ mode: 'edit', customer: row })}>
                          <Icon name="edit" className="icon-sm" /> تعديل
                        </button>
                        <button type="button" className="btn btn-ghost btn-sm" disabled={toggling === row.id} onClick={() => toggleActive(row)}>
                          {row.active ? 'تعطيل' : 'تفعيل'}
                        </button>
                      </>
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}

      {form ? (
        <CustomerFormModal
          initial={form.mode === 'edit' ? form.customer : null}
          onClose={() => setForm(null)}
          onSaved={async saved => { setForm(null); await list.reload() }}
        />
      ) : null}

      {historyFor ? (
        <CustomerHistoryModal customer={historyFor} actor={actor} navigate={navigate} onClose={() => setHistoryFor(null)}
          onOpenSale={sale => navigate('sales', { tab: 'history' })} />
      ) : null}
    </div>
  )
}

function CustomerFormModal({ initial, onClose, onSaved }) {
  const toast = useToast()
  const [form, setForm] = useState({ name: initial?.name || '', phone: initial?.phone || '', notes: initial?.notes || '' })
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  async function submit(event) {
    event?.preventDefault(); setError(null)
    if (!form.name.trim()) { setError({ message: 'اسم الزبون إلزامي' }); return }
    setBusy(true)
    try {
      const saved = await ipc('customers', 'save', { ...(initial ? { id: initial.id } : {}), ...form })
      toast.success(initial ? 'حُدّث ملف الزبون' : `أُضيف الزبون ${saved.name} (${saved.customerCode})`)
      onSaved(saved)
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  return (
    <Modal open title={initial ? `تعديل ${initial.name}` : 'زبون جديد'} onClose={() => !busy && onClose()} busy={busy}
      footer={<>
        <button className="btn btn-secondary" onClick={onClose} disabled={busy}>إلغاء</button>
        <button className="btn btn-primary" onClick={submit} disabled={busy}>{busy ? 'جارٍ الحفظ…' : 'حفظ'}</button>
      </>}>
      <InlineError error={error} />
      <div className="form-grid">
        <Field label="اسم الزبون" required className="span-2">
          <input className="input" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} maxLength={100} disabled={busy} data-autofocus />
        </Field>
        <Field label="الهاتف">
          <input className="input ltr" dir="ltr" value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} maxLength={40} disabled={busy} inputMode="tel" />
        </Field>
        <Field label="ملاحظات" className="span-2">
          <textarea className="textarea" value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} maxLength={500} disabled={busy} />
        </Field>
      </div>
    </Modal>
  )
}

function CustomerHistoryModal({ customer, actor, navigate, onClose }) {
  const history = useAsync(() => ipc('customers', 'history', { id: customer.id, pageSize: 100 }), [customer.id])
  const [printSale, setPrintSale] = useState(null)
  const data = history.data
  const sales = data?.sales || []

  return (
    <Modal open title={`سجل مشتريات ${customer.name}`} subtitle={customer.customerCode + (customer.phone ? ' · ' + customer.phone : '')}
      onClose={onClose} size="lg"
      footer={<button type="button" className="btn btn-secondary" onClick={onClose}>إغلاق</button>}>
      {history.loading && !data ? <LoadingState /> : history.error ? <ErrorState error={history.error} onRetry={history.reload} /> : (
        <>
          <div className="detail-grid" style={{ marginBottom: 12 }}>
            <div className="detail-box"><span>عدد الفواتير</span><strong className="ltr">{data?.total ?? 0}</strong></div>
            <div className="detail-box"><span>إجمالي المشتريات</span><strong className="ltr">{fmtIqd(data?.totalIqd ?? 0)}</strong></div>
            <div className="detail-box"><span>آخر شراء</span><strong className="ltr small">{data?.customer?.lastPurchaseAt ? fmtDateTime(data.customer.lastPurchaseAt) : '—'}</strong></div>
          </div>
          {!sales.length ? <EmptyState icon={<Icon name="clock" />} title="لا مشتريات مسجلة لهذا الزبون" /> : (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>رقم البيع</th><th>التاريخ</th><th>البائع</th><th className="num">القطع</th><th className="num">المبلغ</th><th>الحالة</th><th>الفاتورة</th></tr></thead>
              <tbody>
                {sales.map(sale => (
                  <tr key={sale.operationId}>
                    <td><span className="code-chip">{sale.number}</span></td>
                    <td className="ltr small">{fmtDateTime(sale.postedAt)}</td>
                    <td>{sale.sellerName}</td>
                    <td className="num">{sale.pieces}</td>
                    <td className="num cell-main">{fmtIqd(sale.totalIqd)}</td>
                    <td><StatusPill status={sale.reversed ? 'REVERSED' : 'POSTED'}>{sale.reversed ? 'معكوسة' : 'معتمدة'}</StatusPill></td>
                    <td>
                      <button type="button" className="icon-btn" title="طباعة فاتورة هذا البيع" aria-label={'طباعة فاتورة البيع ' + sale.number}
                        onClick={() => setPrintSale({ saleId: sale.operationId, number: sale.number })}>
                        <Icon name="print" className="icon-sm" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
        </>
      )}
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
    </Modal>
  )
}
