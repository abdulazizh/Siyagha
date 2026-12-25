'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ipc, fmtWeight, fmtIqd, fmtDateTime, perm, anyPerm, newKey } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, Modal, StatusPill, Field, WeightInput, InlineError, useAsync, useToast } from '../lib/ui'
import Icon from '../lib/icons'

const ENTRY_LABELS = {
  OPENING: 'رصيد افتتاحي', RECEIPT_DEBT: 'دين استلام (24)', FEE_CHARGE: 'أجر استلام',
  SETTLEMENT_GOLD: 'تسديد ذهب 24', SETTLEMENT_FEE: 'تسديد أجر', RETURN_GOLD: 'إرجاع بضاعة (دين)',
  RETURN_FEE_REDUCTION: 'تخفيض أجر بالإرجاع',
}

function entryLabel(type) {
  if (ENTRY_LABELS[type]) return ENTRY_LABELS[type]
  if (type && type.startsWith('REVERSAL_')) return 'عكس: ' + (ENTRY_LABELS[type.slice(9)] || type.slice(9))
  return type
}
export default function Suppliers({ actor, params, navigate }) {
  const toast = useToast()
  const [includeInactive, setIncludeInactive] = useState(true)
  const [selectedId, setSelectedId] = useState(null)
  const [period, setPeriod] = useState({ from: '', to: '' })
  const [appliedPeriod, setAppliedPeriod] = useState({ from: '', to: '' })
  const [supplierForm, setSupplierForm] = useState(null)
  const [openingFor, setOpeningFor] = useState(null)
  const [settleFor, setSettleFor] = useState(null)
  const [returnFor, setReturnFor] = useState(null)
  const [matchFor, setMatchFor] = useState(null)
  const [exportFor, setExportFor] = useState(null)
  const handledParams = useRef(null)
  const list = useAsync(() => ipc('suppliers', 'list', { includeInactive }), [includeInactive])
  const statement = useAsync(() => selectedId ? ipc('suppliers', 'statement', { supplierId: selectedId, from: appliedPeriod.from || undefined, to: appliedPeriod.to || undefined }) : Promise.resolve(null), [selectedId, appliedPeriod])

  const canManage = perm(actor, 'suppliers.manage')
  const canSettle = perm(actor, 'settlement.post')
  const canReturn = perm(actor, 'supplier.return')
  const canOpening = perm(actor, 'adjustment.post')
  const canReceive = perm(actor, 'receipt.create')
  const canMatch = perm(actor, 'suppliers.view') || canManage
  // Whoever may see the supplier debts may export that statement; the summary
  // of every supplier stays with the owner (reports.export).
  const canExport = perm(actor, 'suppliers.view')
  const canExportAll = perm(actor, 'reports.export')

  const rows = list.data || []
  const selected = rows.find(s => s.id === selectedId) || null
  const st = statement.data
  useEffect(() => {
    if (!selectedId && rows.length) setSelectedId(rows[0].id)
  }, [rows, selectedId])

  // F6 opens the settlement dialog of the selected supplier directly.
  useEffect(() => {
    if (params?.tab !== 'settlement') { handledParams.current = null; return }
    if (handledParams.current === params) return
    if (!selected || !canSettle) return
    handledParams.current = params
    setSettleFor(selected)
  }, [params, selected, canSettle])

  function refresh() {
    list.reload()
    statement.reload()
  }

  // Match prototype V0.7 suppliers() layout exactly (with real data + multi-karat settlement).
  if (!selected && rows.length === 0) {
    return (
      <div>
        <PageHeader title="الموردون" actions={canManage ? <button className="btn btn-primary" onClick={() => setSupplierForm({ mode: 'new' })}><Icon name="plus" className="icon-sm" /> مورد جديد</button> : null} />
        <EmptyState icon="◈" title="لا يوجد موردون" hint={canManage ? 'أضف أول مورد ثم سجّل رصيده الافتتاحي.' : 'لا يوجد موردون.'} />
        {supplierForm ? (
          <SupplierFormModal actor={actor} initial={supplierForm.mode === 'edit' ? supplierForm.supplier : null}
            onClose={() => setSupplierForm(null)} onSaved={async saved => { setSupplierForm(null); await list.reload(); if (saved?.id) setSelectedId(saved.id) }} />
        ) : null}
      </div>
    )
  }

  const stEntries = st?.entries || []
  const openingGold = st?.opening?.gold24Mg || 0
  const openingFee = st?.opening?.feeIqd || 0
  const showOpeningRow = openingGold !== 0 || openingFee !== 0

  return (
    <div>
      <PageHeader
        title="الموردون"
        actions={<>
          {canExport ? <button type="button" className="btn btn-secondary" onClick={() => setExportFor(selected)} disabled={!selected}><Icon name="download" className="icon-sm" /> تصدير التقرير</button> : null}
          {canManage ? <button className="btn btn-primary" onClick={() => setSupplierForm({ mode: 'new' })}><Icon name="plus" className="icon-sm" /> مورد جديد</button> : null}
        </>}
      />
      <div className="supplierlayout">
        <section className="panel pad" style={{ padding: 9 }}>
          {rows.map(row => (
            <button key={row.id} type="button" className={`supplieritem ${selectedId === row.id ? 'active' : ''}`} onClick={() => setSelectedId(row.id)}>
              <strong>{row.name}</strong><br />
              <span className="muted small">{fmtWeight(Math.abs(row.gold24Mg || 0))} غ / 24K</span>
              {!row.active ? <span className="muted small"> · معطّل</span> : null}
            </button>
          ))}
        </section>

        <div className="stack">
          {!selected ? <EmptyState icon="◈" title="اختر مورداً لعرض كشفه" /> : (
            <>
              <div className="ledgerbalance">
                <div>
                  <div className="muted small">{selected.name} · {(selected.gold24Mg || 0) >= 0 ? 'مطلوب منا' : 'مطلوب لنا'} · 24K</div>
                  <div className="num big">{fmtWeight(Math.abs(selected.gold24Mg || 0))}</div>
                  <div className="muted">غرام ذهب خالص عيار 24</div>
                </div>
                <div>
                  <div className="muted small">{(selected.feeIqd || 0) >= 0 ? 'مستحقات نقدية علينا' : 'مستحقات نقدية لنا'}</div>
                  <div className="num medium" style={{ color: '#c6a46a' }}>{fmtIqd(Math.abs(selected.feeIqd || 0), false)}</div>
                  <div className="muted small">دينار عراقي</div>
                </div>
              </div>

              <div className="supplier-actions flex wrap">
                {canReceive ? <button className="btn btn-primary" onClick={() => navigate?.('inventory', { tab: 'receive', supplierId: selected.id })} disabled={!selected.active}><Icon name="box" className="icon-sm" /> استلام ذهب</button> : null}
                {canSettle ? <button className="btn btn-secondary" onClick={() => setSettleFor(selected)} disabled={!selected.active}><Icon name="wallet" className="icon-sm" /> تسديد</button> : null}
                {canMatch ? <button className="btn btn-secondary" onClick={() => setMatchFor(selected)} disabled={!selected.active}><Icon name="audit" className="icon-sm" /> مطابقة الحساب</button> : null}
                {canReturn ? <button className="btn btn-secondary" onClick={() => setReturnFor(selected)} disabled={!selected.active}><Icon name="return" className="icon-sm" /> إرجاع بضاعة</button> : null}
                {canOpening ? <button className="btn btn-secondary" onClick={() => setOpeningFor(selected)} disabled={!selected.active}>رصيد افتتاحي</button> : null}
                {canManage ? <button className="btn btn-ghost" onClick={() => setSupplierForm({ mode: 'edit', supplier: selected })}>تعديل</button> : null}
                {canManage ? <button className="btn btn-ghost" onClick={async () => { try { await ipc('suppliers', 'setActive', { id: selected.id, active: !selected.active }); toast.success(selected.active ? 'عُطّل المورد' : 'فُعّل المورد'); refresh() } catch (e) { toast.error(e.message) } }}>{selected.active ? 'تعطيل' : 'تفعيل'}</button> : null}
              </div>

              <section className="panel">
                <div className="sectionhead between">
                  <h2>كشف الحساب</h2>
                  <div className="row">
                    <span className="muted small">عيار 24 / دينار عراقي</span>
                    {canExport ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => setExportFor(selected)}><Icon name="download" className="icon-sm" /> تصدير الكشف</button> : null}
                  </div>
                </div>
                <div className="panel-body flush">
                  {statement.loading && !st ? <LoadingState /> : statement.error && !st ? <ErrorState error={statement.error} onRetry={statement.reload} /> : (st && stEntries.length === 0 && !showOpeningRow) ? (
                    <EmptyState icon="▤" title="رصيد افتتاحي تجريبي" hint="ستظهر التعاملات الجديدة هنا" />
                  ) : st ? (
                    <div className="table-scroll">
                      <table className="table">
                        <thead>
                          <tr><th>الحركة</th><th>المرجع</th><th className="num">تغيّر الذهب (غ)</th><th className="num">تغيّر النقد (د.ع)</th><th className="num">رصيد الذهب (غ)</th><th className="num">رصيد النقد (د.ع)</th></tr>
                        </thead>
                        <tbody>
                          {showOpeningRow ? (
                            <tr>
                              <td>رصيد ما قبل الفترة</td>
                              <td className="muted">—</td>
                              <td className="num">{fmtWeight(openingGold)}</td>
                              <td className="num">{fmtIqd(openingFee, false)}</td>
                              <td className="num">{fmtWeight(openingGold)}</td>
                              <td className="num">{fmtIqd(openingFee, false)}</td>
                            </tr>
                          ) : null}
                          {stEntries.map(entry => (
                            <tr key={entry.id}>
                              <td>{entryLabel(entry.entryType)}</td>
                              <td><span className="code-chip">{entry.operationNumber}</span></td>
                              <td className="num">{fmtWeight(entry.goldDeltaMg)}</td>
                              <td className="num">{fmtIqd(entry.feeDeltaIqd, false)}</td>
                              <td className="num">{fmtWeight(entry.goldBalanceMg)}</td>
                              <td className="num">{fmtIqd(entry.feeBalanceIqd, false)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
                </div>
              </section>
            </>
          )}
        </div>
      </div>

      {supplierForm ? (
        <SupplierFormModal
          actor={actor}
          initial={supplierForm.mode === 'edit' ? supplierForm.supplier : null}
          onClose={() => setSupplierForm(null)}
          onSaved={async saved => { setSupplierForm(null); await list.reload(); if (saved?.id) setSelectedId(saved.id) }}
        />
      ) : null}
      {openingFor ? (
        <OpeningModal supplier={openingFor} onClose={() => setOpeningFor(null)} onDone={async () => { setOpeningFor(null); refresh() }} />
      ) : null}
      {settleFor ? (
        <SettlementModal actor={actor} supplier={settleFor} availability={st?.availableGold}
          onClose={() => setSettleFor(null)} onDone={async () => { setSettleFor(null); refresh() }} />
      ) : null}
      {returnFor ? (
        <ReturnModal supplier={returnFor} onClose={() => setReturnFor(null)} onDone={async () => { setReturnFor(null); refresh() }} />
      ) : null}
      {matchFor ? (
        <MatchModal supplier={matchFor} onClose={() => setMatchFor(null)} />
      ) : null}
      {exportFor ? (
        <ExportModal supplier={exportFor} canExportAll={canExportAll} period={appliedPeriod}
          onClose={() => setExportFor(null)} />
      ) : null}
    </div>
  )
}

function SupplierFormModal({ initial, onClose, onSaved }) {
  const toast = useToast()
  const [form, setForm] = useState({
    name: initial?.name || '', phone: initial?.phone || '', address: initial?.address || '',
    notes: initial?.notes || '', defaultDealType: initial?.defaultDealType || 'GOLD',
  })
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  async function submit(event) {
    event?.preventDefault(); setError(null)
    if (!form.name.trim()) { setError({ message: 'اسم المورد إلزامي' }); return }
    setBusy(true)
    try {
      const saved = await ipc('suppliers', 'save', { ...(initial ? { id: initial.id } : {}), ...form })
      toast.success(initial ? 'حُدّثت بيانات المورد' : `أُضيف المورد ${saved.name} (${saved.supplierCode})`)
      onSaved(saved)
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  return (
    <Modal open title={initial ? `تعديل المورد ${initial.name}` : 'مورد جديد'} onClose={() => !busy && onClose()} busy={busy}
      footer={<><button className="btn btn-secondary" onClick={onClose} disabled={busy}>إلغاء</button><button className="btn btn-primary" onClick={submit} disabled={busy}>{busy ? 'جارٍ الحفظ…' : 'حفظ'}</button></>}>
      <InlineError error={error} />
      <div className="form-grid">
        <Field label="اسم المورد" required className="span-2"><input className="input" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} maxLength={100} disabled={busy} data-autofocus /></Field>
        <Field label="الهاتف"><input className="input ltr" dir="ltr" value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} maxLength={40} disabled={busy} /></Field>
        <Field label="الاتفاق الافتراضي">
          <select className="select" value={form.defaultDealType} onChange={e => setForm({ ...form, defaultDealType: e.target.value })} disabled={busy}>
            <option value="GOLD">مقابل ذهب (دين 24 + أجر)</option><option value="CASH">شراء نقدي</option>
          </select>
        </Field>
        <Field label="العنوان" className="span-2"><input className="input" value={form.address} onChange={e => setForm({ ...form, address: e.target.value })} maxLength={200} disabled={busy} /></Field>
        <Field label="ملاحظات" className="span-2"><textarea className="textarea" value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} maxLength={500} disabled={busy} /></Field>
      </div>
    </Modal>
  )
}

function OpeningModal({ supplier, onClose, onDone }) {
  const toast = useToast()
  const [goldText, setGoldText] = useState('')
  const [notes, setNotes] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  async function submit() {
    setError(null)
    if (!goldText) { setError({ message: 'أدخل رصيد الذهب الافتتاحي بعيار 24' }); return }
    setBusy(true)
    try {
      const res = await ipc('suppliers', 'opening', { supplierId: supplier.id, goldText, notes })
      toast.success(`سُجّل الرصيد الافتتاحي ${res.number}: دين 24 = ${fmtWeight(res.after.gold24Mg)} غ`)
      onDone()
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  return (
    <Modal open title={`رصيد افتتاحي — ${supplier.name}`} subtitle="يُسجَّل بعيار 24 فقط ولا يغيّر المخزون. العكس متاح للمالك عبر سجل العمليات."
      onClose={() => !busy && onClose()} busy={busy} size="sm"
      footer={<><button className="btn btn-secondary" onClick={onClose} disabled={busy}>إلغاء</button><button className="btn btn-primary" onClick={submit} disabled={busy}>{busy ? 'جارٍ الحفظ…' : 'اعتماد الرصيد الافتتاحي'}</button></>}>
      <InlineError error={error} />
      <div className="muted">الرصيد الحالي: ذهب 24 <span className="ltr">{fmtWeight(supplier.gold24Mg)}</span> غ · أجر <span className="ltr">{fmtIqd(supplier.feeIqd)}</span></div>
      <Field label="وزن الذهب الافتتاحي بعيار 24 (غ)" required>
        <WeightInput value={goldText} onChange={setGoldText} disabled={busy} autoFocus />
      </Field>
      <Field label="ملاحظات"><input className="input" value={notes} onChange={e => setNotes(e.target.value)} maxLength={300} disabled={busy} /></Field>
    </Modal>
  )
}

function SettlementModal({ actor, supplier, availability, onClose, onDone }) {
  const toast = useToast()
  const [mode, setMode] = useState('gold') // gold | cash | both
  const [paymentKarat, setPaymentKarat] = useState(24)
  const [paymentText, setPaymentText] = useState('')
  const [feeText, setFeeText] = useState('')
  const [notes, setNotes] = useState('')
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const keyRef = useRef(newKey())
  const showGold = mode === 'gold' || mode === 'both'
  const showCash = mode === 'cash' || mode === 'both'
  const feeIqd = showCash && feeText ? Number(feeText.replace(/[^\d]/g, '')) : 0
  const goldText = showGold ? paymentText : ''
  // Client-side 24k equivalent (exact string maths, round half-up to the nearest
  // milligram) so the request also works against a server that only understands
  // pure24Text, and always matches the server-side conversion.
  const pure24Text = useMemo(() => {
    const raw = String(goldText || '').trim()
    const match = /^(\d{1,9})(?:\.(\d{1,3}))?$/.exec(raw)
    if (!match) return ''
    const totalMg = Number(match[1]) * 1000 + Number((match[2] || '').padEnd(3, '0'))
    if (totalMg <= 0) return ''
    const converted = paymentKarat === 24 ? totalMg : Math.floor((totalMg * paymentKarat + 12) / 24)
    const whole = Math.floor(converted / 1000)
    const frac = String(converted % 1000).padStart(3, '0').replace(/0+$/, '')
    return frac ? `${whole}.${frac}` : String(whole)
  }, [goldText, paymentKarat])
  const input = { supplierId: supplier.id, paymentKarat, paymentWeightText: goldText, pure24Text, feeIqd }
  const hasInput = (showGold && Number(goldText) > 0) || (showCash && feeIqd > 0)

  const runPreview = useCallback(async () => {
    setError(null)
    if (!((showGold && Number(goldText) > 0) || (showCash && feeIqd > 0))) { setPreview(null); return }
    try { setPreview(await ipc('settlements', 'preview', input)) } catch (e) { setPreview(null); setError(e) }
  }, [supplier.id, paymentKarat, goldText, feeIqd, showGold, showCash]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { keyRef.current = newKey(); const timer = setTimeout(runPreview, 250); return () => clearTimeout(timer) }, [runPreview])

  async function submit() {
    setError(null)
    if (!hasInput) { setError({ message: mode === 'cash' ? 'أدخل مبلغ الأجور المسددة نقداً' : 'أدخل وزن الذهب و/أو مبلغ الأجور' }); return }
    if (preview && !preview.valid) { setError({ message: preview.errors[0]?.message || 'المدخلات غير صالحة' }); return }
    setBusy(true)
    try {
      const res = await ipc('settlements', 'post', { ...input, notes, key: keyRef.current })
      toast.success(`اعتُمد التسديد ${res.number}`)
      onDone()
    } catch (e) { setError(e); keyRef.current = newKey() } finally { setBusy(false) }
  }

  const pureMg = availability?.pure24Mg ?? 0
  const piecesMg = availability?.piecesGoldMg ?? 0
  const availableMg = availability?.totalMg ?? 0

  return (
    <Modal open title={`تسديد مورد — ${supplier.name}`} onClose={() => !busy && onClose()} busy={busy} size="md"
      footer={<><button className="btn btn-secondary" onClick={onClose} disabled={busy}>إلغاء</button><button className="btn btn-primary" onClick={submit} disabled={busy || !hasInput || (preview && !preview.valid)}>{busy ? 'جارٍ الاعتماد…' : 'اعتماد التسديد'}</button></>}>
      <InlineError error={error} />
      <div className="notice">المستحق · {fmtWeight(supplier.gold24Mg)} غ عيار 24 و{fmtIqd(supplier.feeIqd)}</div>
      {showGold ? (
        <div className="notice" style={{ marginTop: 8 }}>
          الذهب المتاح للتسديد · <span className="ltr">{fmtWeight(availableMg)}</span> غ
          <span className="muted"> (الخالص <span className="ltr">{fmtWeight(pureMg)}</span> غ + قطع المورد <span className="ltr">{fmtWeight(piecesMg)}</span> غ)</span>
        </div>
      ) : null}
      <div className="form-grid" style={{ marginTop: 12 }}>
        <Field label="نوع التسديد" className="span-2">
          <select className="select" value={mode} onChange={e => { setMode(e.target.value); setError(null) }} disabled={busy}>
            <option value="gold">تسديد ذهب (عيار 18/21/22/24)</option>
            <option value="cash">تسديد نقدي (أجور بالدينار)</option>
            <option value="both">ذهب + نقد</option>
          </select>
        </Field>
        {showGold ? (
          <>
            <Field label="عيار الذهب المسدَّد">
              <select className="select" value={paymentKarat} onChange={e => setPaymentKarat(Number(e.target.value))} disabled={busy}>
                <option value={24}>عيار 24</option>
                <option value={22}>عيار 22</option>
                <option value={21}>عيار 21</option>
                <option value={18}>عيار 18</option>
              </select>
            </Field>
            <Field label={`الذهب المسدَّد عيار ${paymentKarat} (غ)`} hint={paymentKarat === 24 ? 'يُخصم من رصيد الخالص أو من قطع المورد' : 'سيُحوَّل إلى مكافئ عيار 24 ويُخصم من رصيد الخالص أو من قطع المورد'}>
              <WeightInput value={paymentText} onChange={setPaymentText} disabled={busy} placeholder="0" autoFocus />
            </Field>
          </>
        ) : null}
        {showCash ? (
          <Field label="مبلغ الأجور المسدّدة نقداً (د.ع)" hint="تسديد نقدي للأجور — لا يتجاوز دين الأجر" className="span-2">
            <input className="input ltr" dir="ltr" inputMode="numeric" value={feeText} onChange={e => setFeeText(e.target.value.replace(/[^\d]/g, ''))} disabled={busy} placeholder="0" autoFocus={!showGold} />
          </Field>
        ) : null}
        <Field label="ملاحظات" className="span-2"><input className="input" value={notes} onChange={e => setNotes(e.target.value)} maxLength={300} disabled={busy} /></Field>
      </div>
      <div className="notice" style={{ marginTop: 12 }} aria-live="polite">
        {preview ? (
          preview.errors?.length ? <span style={{ color: 'var(--error)' }}>{preview.errors[0]?.message || 'راجع المبلغ والوزن والرصيد المتاح'}</span> : (
            <span>
              {preview.paymentMg > 0 && preview.paymentKarat !== 24 ? <>المكافئ: <span className="ltr">{fmtWeight(preview.pure24Mg)}</span> غ عيار 24<br /></> : null}
              بعد الاعتماد · <span className="ltr">{fmtWeight(preview.after.gold24Mg)}</span> غ عيار 24 و<span className="ltr">{fmtIqd(preview.after.feeIqd)}</span>
              {preview.paymentMg > 0 ? <><br />يُقتطع من الخالص <span className="ltr">{fmtWeight(preview.source?.fromPureMg || 0)}</span> غ
                {preview.source?.fromPiecesMg > 0 ? <> ومن قطع المورد <span className="ltr">{fmtWeight(preview.source.fromPiecesMg)}</span> غ</> : null}
                {preview.source?.pieces?.length ? <><br />القطع: {preview.source.pieces.map(piece => `${piece.itemCode} (${fmtWeight(piece.takeMg)} غ عيار ${piece.karat})`).join('، ')}</> : null}
                <><br />المتبقي من الخالص <span className="ltr">{fmtWeight(preview.after.pure24Mg)}</span> غ · من قطع المورد <span className="ltr">{fmtWeight(preview.after.piecesGoldMg ?? 0)}</span> غ</>
              </> : null}
            </span>
          )
        ) : 'أدخل القيم لمراجعة الرصيد المتبقي'}
      </div>
    </Modal>
  )
}

// Account reconciliation: compares the balance recorded in the system with the
// balance reported by the supplier. It never mutates a balance on its own — the
// difference and its reason are settled as a separate, explicit operation.
function MatchModal({ supplier, onClose }) {
  const [goldText, setGoldText] = useState('')
  const [cashText, setCashText] = useState('')
  const [reason, setReason] = useState('')
  const [shown, setShown] = useState(false)

  const registeredGoldMg = Number(supplier.gold24Mg) || 0
  const registeredCash = Number(supplier.feeIqd) || 0
  const externalGoldMg = Math.round((Number(goldText) || 0) * 1000)
  const externalCash = Number(cashText) || 0
  const goldDiff = externalGoldMg - registeredGoldMg
  const cashDiff = externalCash - registeredCash
  const matched = goldDiff === 0 && cashDiff === 0

  return (
    <Modal open title={`مطابقة حساب ${supplier.name}`}
      subtitle="قارن الرصيد المسجّل في النظام مع رصيد المورد. المطابقة لا تغيّر الرصيد؛ التسوية تُعتمد حركة مستقلة بسبب موثّق."
      onClose={onClose} size="md"
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>إغلاق</button>
          <button className="btn btn-primary" onClick={() => setShown(true)}>عرض الفروقات</button>
        </>
      }>
      <div className="preview-box">
        <strong>الرصيد المسجّل</strong>
        <div className="row" style={{ gap: 18 }}>
          <span>ذهب عيار 24: <span className="ltr">{fmtWeight(registeredGoldMg)}</span> غ</span>
          <span>أجر: <span className="ltr">{fmtIqd(registeredCash)}</span></span>
        </div>
      </div>
      <div className="form-grid" style={{ marginTop: 12 }}>
        <Field label="رصيد الذهب حسب المورد (غ)" required hint="الرصيد الخارجي الذي يدّونه المورد">
          <WeightInput value={goldText} onChange={setGoldText} placeholder="0.000" />
        </Field>
        <Field label="الرصيد النقدي حسب المورد (د.ع)">
          <input className="input ltr" dir="ltr" inputMode="numeric" value={cashText} onChange={e => setCashText(e.target.value.replace(/[^\d]/g, ''))} placeholder="0" />
        </Field>
      </div>
      {shown ? (
        <div className="preview-box" style={{ marginTop: 12 }}>
          <strong>{matched ? 'الرصيدان مطابقان' : 'الفروقات'}</strong>
          <div className="row" style={{ gap: 18 }}>
            <span>فرق الذهب: <span className={`ltr ${goldDiff === 0 ? 'diff-ok' : 'diff-bad'}`}>{goldDiff > 0 ? '+' : ''}{fmtWeight(goldDiff)}</span> غ</span>
            <span>فرق النقد: <span className={`ltr ${cashDiff === 0 ? 'diff-ok' : 'diff-bad'}`}>{cashDiff > 0 ? '+' : ''}{fmtIqd(cashDiff, false)}</span></span>
          </div>
        </div>
      ) : null}
      <div style={{ marginTop: 12 }}>
        <Field label="سبب الفرق (اختياري)" hint="يُرفق بالتسوية عند اعتمادها كحركة مستقلة">
          <input className="input" value={reason} onChange={e => setReason(e.target.value)} maxLength={300} placeholder="مثال: تسوية جرد مع المورد" />
        </Field>
      </div>
    </Modal>
  )
}

// Export the supplier report: the statement of the selected supplier, or the
// balances of every supplier (owner only). Excel, CSV and PDF are written from
// the same rows the page shows.
const EXPORT_FORMATS = [
  { format: 'xlsx', label: 'Excel', icon: 'download', hint: 'جدول قابل للتعديل' },
  { format: 'csv', label: 'CSV', icon: 'file', hint: 'يفتح في Excel بترميز عربي' },
  { format: 'pdf', label: 'PDF', icon: 'print', hint: 'نسخة مطبوعة جاهزة للأرشفة' },
]

const PERIOD_PRESETS = [
  { key: 'all', label: 'كل الحركات' },
  { key: 'month', label: 'هذا الشهر' },
  { key: 'lastMonth', label: 'الشهر الماضي' },
  { key: 'd30', label: 'آخر 30 يوماً' },
]

function isoDay(date) {
  const y = date.getFullYear(), m = String(date.getMonth() + 1).padStart(2, '0'), d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

// The period shortcuts fill the two date boxes; an empty pair means every
// movement since the account was opened.
function presetRange(key) {
  const now = new Date()
  if (key === 'month') return { from: isoDay(new Date(now.getFullYear(), now.getMonth(), 1)), to: isoDay(now) }
  if (key === 'lastMonth') return { from: isoDay(new Date(now.getFullYear(), now.getMonth() - 1, 1)), to: isoDay(new Date(now.getFullYear(), now.getMonth(), 0)) }
  if (key === 'd30') return { from: isoDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29)), to: isoDay(now) }
  return { from: '', to: '' }
}

function ExportModal({ supplier, canExportAll, period, onClose }) {
  const toast = useToast()
  const [scope, setScope] = useState('statement') // statement | balances
  const [from, setFrom] = useState(period?.from || '')
  const [to, setTo] = useState(period?.to || '')
  const [preset, setPreset] = useState(period?.from || period?.to ? '' : 'all')
  const [format, setFormat] = useState('xlsx')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [preview, setPreview] = useState(null)

  // A live preview of the period: how many movements it holds and where the
  // balance starts and ends, so the file is known before it is written.
  useEffect(() => {
    if (scope !== 'statement' || !supplier) { setPreview(null); return undefined }
    let cancel = false
    const timer = setTimeout(async () => {
      try {
        const st = await ipc('suppliers', 'statement', { supplierId: supplier.id, from: from || undefined, to: to || undefined })
        if (!cancel) setPreview(st)
      } catch (e) { if (!cancel) setPreview(null) }
    }, 250)
    return () => { cancel = true; clearTimeout(timer) }
  }, [scope, supplier, from, to])

  function applyPreset(key) {
    const range = presetRange(key)
    setPreset(key)
    setFrom(range.from)
    setTo(range.to)
  }

  async function submit() {
    setError(null)
    if (scope === 'statement') {
      if (!supplier) { setError({ message: 'اختر المورد أولاً' }); return }
      if (from && to && from > to) { setError({ message: 'تاريخ البداية بعد تاريخ النهاية' }); return }
    }
    setBusy(true)
    try {
      const input = scope === 'statement'
        ? { report: 'supplierStatement', supplierId: supplier.id, from: from || undefined, to: to || undefined, format }
        : { report: 'suppliers', format }
      const res = await ipc('reports', 'export', input)
      if (res.printHtml) toast.info('اختر «حفظ كملف PDF» من نافذة الطباعة')
      else if (!res.canceled) toast.success(`صُدّر التقرير (${res.rows} صف) إلى ${res.filePath}`)
      onClose()
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  const entries = preview?.entries || []
  const opening = preview?.opening || { gold24Mg: 0, feeIqd: 0 }
  const closing = preview?.closing || { gold24Mg: 0, feeIqd: 0 }

  return (
    <Modal open title="تصدير تقرير الموردين" subtitle="يُصدَّر الكشف من قاعدة البيانات مباشرة بنفس الأرقام المعروضة في الصفحة."
      onClose={() => !busy && onClose()} busy={busy} size="md"
      footer={<><button className="btn btn-secondary" onClick={onClose} disabled={busy}>إلغاء</button><button className="btn btn-primary" onClick={submit} disabled={busy}>{busy ? 'جارٍ التصدير…' : 'تصدير'}</button></>}>
      <InlineError error={error} />
      {scope === 'statement' && supplier ? (
        <div className="detail-grid">
          <div className="detail-box"><span>المورد</span><strong>{supplier.name}</strong></div>
          <div className="detail-box"><span>الرمز</span><strong className="ltr">{supplier.supplierCode || '—'}</strong></div>
          <div className="detail-box"><span>الهاتف</span><strong className="ltr">{supplier.phone || '—'}</strong></div>
          <div className="detail-box"><span>رصيد الذهب عيار 24</span><strong className="ltr">{fmtWeight(supplier.gold24Mg)} غ</strong></div>
          <div className="detail-box"><span>رصيد الأجر</span><strong className="ltr">{fmtIqd(supplier.feeIqd, false)} د.ع</strong></div>
        </div>
      ) : null}
      <div className="form-grid" style={{ marginTop: 12 }}>
        <Field label="نطاق التقرير" className="span-2">
          <select className="select" value={scope} onChange={e => { setScope(e.target.value); setError(null) }} disabled={busy}>
            <option value="statement">كشف حساب {supplier?.name || 'المورد'}</option>
            {canExportAll ? <option value="balances">أرصدة جميع الموردين</option> : null}
          </select>
        </Field>
        {scope === 'statement' ? (
          <>
            <Field label="الفترة" className="span-2" hint="اختر فترة جاهزة أو حدّد التاريخين يدوياً">
              <div className="exportpresets">
                {PERIOD_PRESETS.map(item => (
                  <button key={item.key} type="button" className={`btn btn-sm ${preset === item.key ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => applyPreset(item.key)} disabled={busy} aria-pressed={preset === item.key}>{item.label}</button>
                ))}
              </div>
            </Field>
            <Field label="من تاريخ">
              <input type="date" className="input ltr" dir="ltr" value={from} onChange={e => { setFrom(e.target.value); setPreset('') }} disabled={busy} />
            </Field>
            <Field label="إلى تاريخ">
              <input type="date" className="input ltr" dir="ltr" value={to} onChange={e => { setTo(e.target.value); setPreset('') }} disabled={busy} />
            </Field>
          </>
        ) : null}
        <Field label="صيغة الملف" className="span-2" hint="Excel للجداول، CSV للنصوص، PDF للطباعة والأرشفة">
          <div className="exportformats">
            {EXPORT_FORMATS.map(item => (
              <button key={item.format} type="button" className={`exportcard ${format === item.format ? 'active' : ''}`}
                onClick={() => setFormat(item.format)} disabled={busy} aria-pressed={format === item.format}>
                <Icon name={item.icon} className="icon-lg" />
                <strong>{item.label}</strong>
                <small>{item.hint}</small>
              </button>
            ))}
          </div>
        </Field>
      </div>
      <div className="notice exportpreview" style={{ marginTop: 12 }}>
        {scope === 'statement' ? (
          preview ? (
            <>
              <div className="row" style={{ gap: 18 }}>
                <span>حركات الفترة: <b className="ltr">{entries.length}</b></span>
                <span>رصيد افتتاحي: <b className="ltr">{fmtWeight(opening.gold24Mg)}</b> غ · <b className="ltr">{fmtIqd(opening.feeIqd, false)}</b> د.ع</span>
                <span>رصيد ختامي: <b className="ltr">{fmtWeight(closing.gold24Mg)}</b> غ · <b className="ltr">{fmtIqd(closing.feeIqd, false)}</b> د.ع</span>
              </div>
              <div className="muted small">يتضمّن الكشف: التاريخ، الحركة، المرجع، الوصف، تغيّر الذهب والنقد مع الرصيد بعد كل حركة، ورصيد الفترة الافتتاحي والختامي.</div>
            </>
          ) : <span className="muted small">جارٍ حساب الكشف…</span>
        ) : (
          <span>يتضمّن التقرير: رمز المورد واسمه، دين الذهب عيار 24، المكافئ عيار 21، رصيد الأجر، والحالة، مع الإجماليات.</span>
        )}
      </div>
    </Modal>
  )
}

function ReturnModal({ supplier, onClose, onDone }) {
  const toast = useToast()
  const candidates = useAsync(() => ipc('returns', 'candidates', { supplierId: supplier.id }), [supplier.id])
  const [selected, setSelected] = useState([])
  const [feeReduction, setFeeReduction] = useState('')
  const [notes, setNotes] = useState('')
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const keyRef = useRef(newKey())

  const items = candidates.data?.items || []
  const feeValue = feeReduction ? Number(feeReduction.replace(/[^\d]/g, '')) : 0

  useEffect(() => {
    keyRef.current = newKey()
    if (!selected.length) { setPreview(null); return undefined }
    let cancel = false
    const timer = setTimeout(async () => {
      try {
        const res = await ipc('returns', 'preview', { supplierId: supplier.id, itemIds: selected })
        if (!cancel) { setPreview(res); setError(null) }
      } catch (e) { if (!cancel) { setPreview(null); setError(e) } }
    }, 200)
    return () => { cancel = true; clearTimeout(timer) }
  }, [selected, supplier.id])

  function toggle(itemId) {
    setSelected(prev => prev.includes(itemId) ? prev.filter(x => x !== itemId) : [...prev, itemId])
  }

  async function submit() {
    setError(null)
    if (!selected.length) { setError({ message: 'اختر قطعة واحدة على الأقل للإرجاع' }); return }
    if (preview && !preview.valid) { setError({ message: preview.errors[0]?.message || 'الإرجاع غير صالح' }); return }
    if (feeValue > (candidates.data?.feeBalanceIqd || 0)) { setError({ message: 'تخفيض الأجر أكبر من رصيد الأجر' }); return }
    setBusy(true)
    try {
      const res = await ipc('returns', 'post', { supplierId: supplier.id, itemIds: selected, feeReductionIqd: feeValue, notes, key: keyRef.current })
      toast.success(`اعتُمد إرجاع البضاعة ${res.number}: خُفّض الدين ${fmtWeight(res.totalDebt24Mg)} غ 24`)
      onDone()
    } catch (e) { setError(e); keyRef.current = newKey() } finally { setBusy(false) }
  }

  return (
    <Modal open title={`إرجاع بضاعة إلى ${supplier.name}`} subtitle="تُخصم حصة كل قطعة المحفوظة من دين المورد. القطع المباعة أو المدفوعة نقداً أو التي تتجاوز الدين لا تُقبل."
      onClose={() => !busy && onClose()} busy={busy} size="lg"
      footer={<><button className="btn btn-secondary" onClick={onClose} disabled={busy}>إلغاء</button><button className="btn btn-primary" onClick={submit} disabled={busy || !selected.length}>{busy ? 'جارٍ الاعتماد…' : 'اعتماد الإرجاع'}</button></>}>
      <InlineError error={error} />
      <div className="detail-grid">
        <div className="detail-box"><span>دين المورد الحالي</span><strong className="ltr">{fmtWeight(candidates.data?.goldBalanceMg ?? supplier.gold24Mg)} غ 24</strong></div>
        <div className="detail-box"><span>دين الأجر</span><strong className="ltr">{fmtIqd(candidates.data?.feeBalanceIqd ?? supplier.feeIqd)}</strong></div>
        <div className="detail-box"><span>حصة المحدد من الدين</span><strong className="ltr">{preview ? fmtWeight(preview.totalDebt24Mg) : '0'} غ 24</strong></div>
      </div>
      {candidates.loading && !candidates.data ? <LoadingState /> : candidates.error && !candidates.data ? <ErrorState error={candidates.error} onRetry={candidates.reload} /> : items.length === 0 ? (
        <EmptyState icon="▤" title="لا توجد قطع متاحة من هذا المورد" hint="الإرجاع متاح فقط لقطع المصاغ المتاحة التي دخلت باستلام آجل." />
      ) : (
        <div className="table-scroll" style={{ maxHeight: 300 }}>
          <table className="table table-compact">
            <thead><tr><th></th><th>الرمز</th><th>الصنف</th><th>العيار</th><th className="num">الصافي (غ)</th><th className="num">حصة الدين 24 (غ)</th><th>الأهلية</th></tr></thead>
            <tbody>
              {items.map(item => (
                <tr key={item.itemId} className={selected.includes(item.itemId) ? 'is-selected' : ''}>
                  <td><input type="checkbox" checked={selected.includes(item.itemId)} disabled={!item.eligible || busy} onChange={() => toggle(item.itemId)} aria-label={`إرجاع ${item.itemCode}`} /></td>
                  <td><span className="code-chip">{item.itemCode}</span></td><td>{item.category}</td><td>{item.karat}</td>
                  <td className="num">{fmtWeight(item.netMg)}</td><td className="num">{fmtWeight(item.debt24Mg)}</td>
                  <td>{item.eligible ? <StatusPill status="ok" tone="success">متاحة للإرجاع</StatusPill> : <span className="cell-sub" style={{ color: 'var(--error)' }}>{item.reason}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {preview?.exceedsDebt ? <div className="inline-error" role="alert"><span>!</span><span>مجموع حصص القطع المحددة يتجاوز دين المورد الحالي. اختر قطعاً أقل أو سدّد الفرق أولاً.</span></div> : null}
      {preview && !preview.valid && !preview.exceedsDebt ? <div className="inline-error" role="alert"><span>!</span><div>{preview.errors.map((e, i) => <div key={i}>{e.message}</div>)}</div></div> : null}
      <div className="form-grid">
        <Field label="تخفيض الأجر باتفاق صريح (د.ع) — اختياري" hint="لا يتجاوز دين الأجر، ولا يُخفَّض تلقائياً">
          <input className="input ltr" dir="ltr" inputMode="numeric" value={feeReduction} onChange={e => setFeeReduction(e.target.value.replace(/[^\d]/g, ''))} disabled={busy} placeholder="0" />
        </Field>
        <Field label="ملاحظات"><input className="input" value={notes} onChange={e => setNotes(e.target.value)} maxLength={300} disabled={busy} /></Field>
      </div>
      {preview?.valid ? <div className="preview-box"><strong>الأثر بعد الاعتماد</strong><div className="row" style={{ gap: 18 }}><span>دين ذهب: <span className="ltr">{fmtWeight(preview.goldBalanceMg)}</span> ← <b className="ltr">{fmtWeight(preview.goldBalanceMg - preview.totalDebt24Mg)}</b> غ</span><span>أجر: <span className="ltr">{fmtIqd(preview.feeBalanceIqd)}</span> ← <b className="ltr">{fmtIqd(preview.feeBalanceIqd - feeValue)}</b></span></div></div> : null}
    </Modal>
  )
}
