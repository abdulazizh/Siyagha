'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ipc, fmtWeight, fmtIqd, fmtDateTime, perm, newKey } from '../lib/api'
import { LoadingState, ErrorState, EmptyState, Modal, Field, WeightInput, InlineError, useAsync, useToast } from '../lib/ui'
import Icon from '../lib/icons'

// ---------------------------------------------------------------------------
// «استلام ذهب» — the V0.7 prototype receipt() wizard: three steps
// (بيانات المورد → تسجيل القطع → المراجعة والاعتماد) with the same fields,
// the same order and the same wording.
// ---------------------------------------------------------------------------
const STEP_LABELS = ['بيانات المورد', 'تسجيل القطع', 'المراجعة والاعتماد']

const AGREEMENTS = [
  { value: 'gold', label: 'دين ذهب عيار 24' },
  { value: 'paid', label: 'شراء مسدد' },
  { value: 'opening', label: 'رصيد افتتاحي' },
]
const DEAL_BY_AGREEMENT = { gold: 'GOLD', paid: 'CASH', opening: 'OPENING' }

// Batch conversion 21 → 24, rounded once (WGT-005).
function debt24Of(totals) {
  if (!totals) return 0
  const num = BigInt(totals.byKarat?.[21]?.netMg || 0) * 21n
  const den = 24n
  const rounded = (num + den / 2n) / den
  return Number(rounded) + (totals.byKarat?.[24]?.netMg || 0)
}

export default function Receiving({ actor, params, navigate, embedded }) {
  const toast = useToast()
  const [step, setStep] = useState(1)
  const [draftId, setDraftId] = useState(null)
  const [review, setReview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [form, setForm] = useState({ supplierId: '', agreement: 'gold', expectedTotalText: '', notes: '', feeText: '', expectedCount: '' })
  const [line, setLine] = useState({ karat: '21', categoryId: '', countryId: '', mode: 'auto', grossText: '', otherText: '0', externalBarcode: '', notes: '' })
  const [editingLine, setEditingLine] = useState(null)
  const pieceFormRef = useRef(null)
  const [ack, setAck] = useState({ diff: false, conversion: false, reason: '' })
  const [postResult, setPostResult] = useState(null)
  const [diffPrompt, setDiffPrompt] = useState(null)
  const [diffReason, setDiffReason] = useState('')
  const [expectedForm, setExpectedForm] = useState({ 21: { net: '', gross: '' }, 24: { net: '', gross: '' } })
  const keyRef = useRef(newKey())

  const suppliers = useAsync(() => ipc('suppliers', 'list', {}), [])
  const catalog = useAsync(() => ipc('settings', 'catalog'), [])
  const categories = useMemo(() => (catalog.data?.categories || []).filter(c => c.active), [catalog.data])
  const activeKarats = useMemo(() => (catalog.data?.karats || []).filter(k => k.active).map(k => k.karat), [catalog.data])
  const karatChoices = activeKarats.length ? activeKarats : [21, 24]
  // Keep the default line karat valid when the settings-managed list changes.
  useEffect(() => {
    if (!karatChoices.length) return
    setLine(prev => (karatChoices.includes(Number(prev.karat)) ? prev : { ...prev, karat: String(karatChoices[0]) }))
  }, [catalog.data])
  const countries = useMemo(() => (catalog.data?.countries || []).filter(c => c.active), [catalog.data])
  const supplierList = useMemo(() => (suppliers.data || []).filter(s => s.active), [suppliers.data])

  const canCreate = perm(actor, 'receipt.create')
  const canFee = perm(actor, 'receipt.fee')
  const canPost = perm(actor, 'receipt.post') || canFee

  const load = useCallback(async (id) => {
    const data = await ipc('receiving', 'get', { id })
    setReview(data)
    return data
  }, [])

  // Open an existing batch when the page is entered from «وجبات الاستلام».
  useEffect(() => {
    const id = params?.receiptId
    if (!id) return
    let cancelled = false
    ;(async () => {
      try {
        const data = await load(id)
        if (cancelled) return
        setDraftId(id)
        setStep(data.draft.status === 'DRAFT' ? 2 : 3)
        setForm(prev => ({
          ...prev,
          supplierId: data.draft.supplierId || '',
          agreement: data.draft.agreement || (data.draft.dealType === 'OPENING' ? 'opening' : data.draft.dealType === 'CASH' ? 'paid' : 'gold'),
          expectedTotalText: data.draft.expectedTotalMg ? String(data.draft.expectedTotalMg / 1000) : '',
          expectedCount: data.draft.expectedCount ? String(data.draft.expectedCount) : '',
          notes: data.draft.notes || '',
          feeText: data.draft.feeIqd ? String(data.draft.feeIqd) : '',
        }))
      } catch (e) { setError(e) }
    })()
    return () => { cancelled = true }
  }, [params?.receiptId, load])

  useEffect(() => {
    if (!line.categoryId && categories.length) setLine(prev => ({ ...prev, categoryId: categories[0].id }))
  }, [categories, line.categoryId])

  const draft = review?.draft
  const totals = review?.totals
  const lines = review?.lines || []
  const isDraft = draft?.status === 'DRAFT'
  const editable = isDraft && canCreate
  const anyDiff = Boolean(review?.anyDiff)
  const batchDiff = (review?.differences || []).find(d => d.scope === 'batch')
  const countDiff = (review?.differences || []).find(d => d.scope === 'count')
  const has21 = (totals?.byKarat?.[21]?.count || 0) > 0
  const debt24 = debt24Of(totals)

  async function startReceipt(event) {
    event.preventDefault()
    setError(null)
    if (draftId) { setStep(2); return }
    if (!canCreate) { setError({ message: 'تسجيل الاستلام غير متاح لهذا الدور' }); return }
    if (form.agreement === 'opening') {
      if (form.expectedCount && Number(form.expectedCount) < 1) { setError({ message: 'عدد القطع المتوقع يجب أن يكون 1 أو أكثر' }); return }
    } else if (!form.supplierId) {
      setError({ message: 'اختر المورد' }); return
    }
    if (form.agreement === 'gold' && form.feeText && !canFee) { setError({ message: 'تسجيل الأجر يحتاج صلاحية أجر الاستلام' }); return }
    setBusy(true)
    try {
      const created = await ipc('receiving', 'create', {
        dealType: DEAL_BY_AGREEMENT[form.agreement],
        supplierId: form.agreement === 'opening' ? undefined : form.supplierId,
        feeIqd: form.agreement === 'gold' && form.feeText ? form.feeText.replace(/[^\d]/g, '') : 0,
        notes: form.notes,
        agreement: form.agreement,
        expectedTotalText: form.expectedTotalText || undefined,
        expectedCount: form.expectedCount || undefined,
      })
      setDraftId(created.id)
      await load(created.id)
      setStep(2)
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  async function addPiece(event) {
    event.preventDefault()
    setError(null)
    if (!line.categoryId) { setError({ message: 'اختر الصنف' }); return }
    if (!line.grossText) { setError({ message: 'أدخل الوزن الإجمالي بالغرام' }); return }
    if (line.mode === 'external' && !line.externalBarcode.trim()) { setError({ message: 'أدخل باركود المورد' }); return }
    setBusy(true)
    try {
      const data = await ipc('receiving', 'addLine', {
        id: draftId, categoryId: line.categoryId, karat: Number(line.karat),
        ...(editingLine ? { lineId: editingLine.id, version: editingLine.version } : {}),
        grossText: line.grossText, otherText: line.otherText || '0',
        externalBarcode: line.mode === 'external' ? line.externalBarcode.trim() : undefined,
        countryId: line.countryId || undefined,
        notes: line.notes || undefined,
      })
      setReview(data)
      setEditingLine(null)
      setLine(prev => ({ ...prev, grossText: '', otherText: '0', externalBarcode: '', notes: '' }))
      toast.success(editingLine ? 'حُفظ تعديل القطعة في المسودة' : 'تمت إضافة القطعة')
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  function editPiece(piece) {
    setEditingLine({ id: piece.id, version: draft.version, previousForm: line })
    setError(null)
    setLine({
      karat: String(piece.karat), categoryId: piece.categoryId, countryId: piece.countryId || '',
      mode: piece.externalBarcode ? 'external' : 'auto', externalBarcode: piece.externalBarcode || '',
      grossText: piece.gross, otherText: piece.other, notes: piece.notes || '',
    })
    pieceFormRef.current?.querySelector('select')?.focus()
  }

  function cancelEditingLine() {
    setLine(editingLine.previousForm)
    setEditingLine(null)
    setError(null)
  }

  async function removePiece(lineId) {
    setError(null)
    setBusy(true)
    try {
      setReview(await ipc('receiving', 'removeLine', { id: draftId, lineId }))
      toast.success('حُذفت القطعة من المسودة')
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  async function saveExpected(karat) {
    setBusy(true)
    setError(null)
    try {
      const form2 = expectedForm[karat]
      const data = await ipc('receiving', 'setExpected', { id: draftId, karat, expectedNetText: form2.net || undefined, expectedGrossText: form2.gross || undefined })
      setReview(data)
      setExpectedForm(prev => ({ ...prev, [karat]: { net: '', gross: '' } }))
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  async function approve() {
    setError(null)
    if (anyDiff && (!ack.diff || !ack.reason.trim())) {
      setError({ message: 'أكد مراجعة الفرق واذكر سببه قبل الاعتماد' })
      return
    }
    if (draft?.dealType === 'GOLD' && has21 && !ack.conversion) {
      setError({ message: 'أكّد تحويل صافي عيار 21 إلى عيار 24 قبل الاعتماد' })
      return
    }
    setBusy(true)
    try {
      const result = await ipc('receiving', 'post', { id: draftId, key: keyRef.current, differenceReason: ack.reason.trim() || undefined })
      setPostResult(result)
      keyRef.current = newKey()
      toast.success('اعتُمد الاستلام ' + result.number + ' — ' + result.totals.count + ' قطعة')
    } catch (e) {
      if (e.code === 'REVIEW_REQUIRED' && e.field === 'differenceReason') {
        setDiffPrompt({ message: e.message, differences: e.details?.differences || [] })
        setDiffReason(ack.reason || '')
      } else { setError(e); toast.error(e.message) }
    } finally { setBusy(false) }
  }

  if (!canCreate && !draftId) {
    return <EmptyState title="استلام ذهب غير متاح لهذا الدور" hint="وجبات الاستلام تظهر في تبويب «وجبات الاستلام»." />
  }

  return (
    <div className="receiving-v07">
      <div className="steps">
        {STEP_LABELS.map((label, index) => <div key={label} className={'step ' + (step === index + 1 ? 'on' : '')}>{index + 1}. {label}</div>)}
      </div>

      {step === 1 ? (
        <section className="panel pad">
          <form className="stack" onSubmit={startReceipt}>
            <div className="grid2">
              <Field label="المورد">
                <select className="select" value={form.agreement === 'opening' ? 'opening' : form.supplierId} disabled={Boolean(draftId)}
                  onChange={e => {
                    if (e.target.value === 'opening') setForm({ ...form, agreement: 'opening', supplierId: '' })
                    else setForm({ ...form, supplierId: e.target.value, agreement: form.agreement === 'opening' ? 'gold' : form.agreement })
                  }}>
                  <option value="opening">مخزون افتتاحي</option>
                  {supplierList.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </Field>
              <Field label="طريقة الاستلام">
                <select className="select" value={form.agreement} disabled={Boolean(draftId)} onChange={e => setForm({ ...form, agreement: e.target.value })}>
                  {AGREEMENTS.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
                </select>
              </Field>
              <Field label="الصافي المتوقع (غ، اختياري)">
                <WeightInput value={form.expectedTotalText} onChange={v => setForm({ ...form, expectedTotalText: v })} disabled={Boolean(draftId)} />
              </Field>
              <Field label="ملاحظات الوجبة">
                <input className="input" value={form.notes} maxLength={300} disabled={Boolean(draftId)} onChange={e => setForm({ ...form, notes: e.target.value })} />
              </Field>
              {canFee ? (
                <Field label="أجور المورد للوجبة (د.ع، اختياري)">
                  <input className="input ltr" dir="ltr" inputMode="numeric" value={form.feeText} disabled={Boolean(draftId) || form.agreement !== 'gold'}
                    onChange={e => setForm({ ...form, feeText: e.target.value.replace(/[^\d]/g, '') })} />
                </Field>
              ) : null}
              <Field label="عدد القطع المتوقع (اختياري)">
                <input className="input ltr" dir="ltr" type="number" min="1" step="1" value={form.expectedCount} disabled={Boolean(draftId)}
                  onChange={e => setForm({ ...form, expectedCount: e.target.value })} />
              </Field>
            </div>
            <InlineError error={error} />
            <div className="notice">الدين بعيار 24. يُحوّل صافي عيار 21 فقط. الشراء المسدّد والافتتاحي لا ينشئان ديناً.</div>
            <button className="btn btn-primary" disabled={busy}>{busy ? 'جارٍ الحفظ…' : draftId ? 'متابعة تسجيل القطع' : 'بدء تسجيل القطع'}</button>
          </form>
        </section>
      ) : null}

      {step === 2 && draftId ? (
        <div className="stack">
          <section className="panel pad">
            <div className="between">
              <h2>{editingLine ? 'تعديل قطعة في المسودة' : 'القيم المشتركة'}</h2>
              <button type="button" className="btn btn-ghost" onClick={() => setStep(1)} disabled={busy || Boolean(editingLine)}><Icon name="back"/> بيانات المورد</button>
            </div>
            <form ref={pieceFormRef} className="stack" style={{ marginTop: 14 }} onSubmit={addPiece}>
              <div className="grid4">
                <Field label="العيار">
                  <select className="select" value={line.karat} onChange={e => setLine({ ...line, karat: e.target.value })}>
                    {!karatChoices.includes(Number(line.karat)) && <option disabled value={line.karat}>{line.karat} (موقوف)</option>}
                    {karatChoices.map(k => <option key={k} value={String(k)}>{k}</option>)}
                  </select>
                </Field>
                <Field label="الصنف">
                  <select className="select" value={line.categoryId} onChange={e => setLine({ ...line, categoryId: e.target.value })}>
                    {line.categoryId && !categories.some(c => c.id === line.categoryId) && <option disabled value={line.categoryId}>صنف معطّل</option>}
                    {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </Field>
                <Field label="بلد المنشأ">
                  <select className="select" value={line.countryId} onChange={e => setLine({ ...line, countryId: e.target.value })}>
                    <option value="">—</option>
                    {line.countryId && !countries.some(c => c.id === line.countryId) && <option disabled value={line.countryId}>منشأ معطّل</option>}
                    {countries.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </Field>
                <Field label="مصدر الباركود">
                  <select className="select" value={line.mode} onChange={e => setLine({ ...line, mode: e.target.value })}>
                    <option value="auto">تلقائي</option>
                    <option value="external">باركود المورد</option>
                  </select>
                </Field>
              </div>
              <div className="rule" style={{ margin: 0 }} />
              <div className="grid4">
                <Field label="الوزن الإجمالي (غ)" required>
                  <WeightInput value={line.grossText} onChange={v => setLine({ ...line, grossText: v })} />
                </Field>
                <Field label="وزن الأحجار (غ)">
                  <WeightInput value={line.otherText} onChange={v => setLine({ ...line, otherText: v })} />
                </Field>
                <Field label="الصافي المحسوب">
                  <div className="panel pad net-preview"><b className="num">{fmtWeight(Math.max(0, (Number(line.grossText || 0) - Number(line.otherText || 0)) * 1000))}</b> <span className="unit">غ</span></div>
                </Field>
                <Field label="باركود المورد (عند الحاجة)">
                  <input className="input ltr" dir="ltr" value={line.externalBarcode} placeholder="امسح الرمز"
                    onChange={e => setLine({ ...line, externalBarcode: e.target.value })} maxLength={48} disabled={line.mode !== 'external'} />
                </Field>
              </div>
              <Field label="ملاحظات القطعة">
                <input className="input" value={line.notes} placeholder="اختياري" maxLength={200} onChange={e => setLine({ ...line, notes: e.target.value })} />
              </Field>
              <InlineError error={error} />
              <div className="between">
                <span className="muted small">الباركود الداخلي التالي: <span className="code">{review?.nextItemCode || '—'}</span></span>
                <div className="row">
                  {editingLine && <button type="button" className="btn btn-secondary" disabled={busy} onClick={cancelEditingLine}>تراجع</button>}
                  <button className="btn btn-primary" disabled={busy || !editable}><Icon name={editingLine ? 'check' : 'plus'}/>{editingLine ? 'حفظ تعديل القطعة' : 'إضافة القطعة التالية'}</button>
                </div>
              </div>
            </form>
          </section>

          <section className="panel">
            <div className="sectionhead between">
              <h2>القطع المسجلة</h2>
              <span className="pill">مسودة محفوظة محلياً</span>
            </div>
            <DraftTable lines={lines} editable={editable} busy={busy || Boolean(editingLine)} onEdit={editPiece} onRemove={removePiece} />
          </section>

          <div className="stickyfoot">
            <div><span className="muted small">العدد</span> <b>{lines.length}</b></div>
            <div><span className="muted small">الوزن الصافي</span> <b className="num">{fmtWeight(totals?.netMg || 0)} غ</b></div>
            <div><span className="muted small">الأجور</span> <b className="num">{canFee ? fmtIqd(draft?.feeIqd || 0, false) + ' د.ع' : '—'}</b></div>
            <button type="button" className="btn btn-gold" onClick={() => setStep(3)} disabled={!lines.length || busy || Boolean(editingLine)}><Icon name="check"/> مراجعة الوجبة</button>
          </div>
        </div>
      ) : null}

      {step === 3 && draftId ? (
        <div className="split inventory-split">
          <section className="panel">
            <div className="sectionhead">
              <h2>مراجعة الوجبة</h2>
              <p className="muted small">{draft?.supplierName || 'مخزون افتتاحي'}</p>
            </div>
            <DraftTable lines={lines} editable={false} onRemove={() => {}} />
            <div className="pad">
              {batchDiff ? <div className="notice error">فرق الوزن المتوقع: {fmtWeight(batchDiff.diffNetMg)} غ. راجع الفرق قبل الاعتماد.</div> : null}
              {countDiff ? <div className="notice error">فرق عدد القطع المتوقع: العدد المتوقع {countDiff.expectedCount} قطعة.</div> : null}
            </div>
            {isDraft && canCreate ? (
              <details className="extra-details pad">
                <summary>مطابقة الوزن المتوقع لكل عيار (اختياري)</summary>
                <div className="grid-2" style={{ marginTop: 10 }}>
                  {karatChoices.map(karat => (
                    <div className="preview-box" key={karat}>
                      <strong>عيار {karat}</strong>
                      <div className="form-grid">
                        <Field label="صافي متوقع (غ)"><WeightInput value={expectedForm[karat]?.net || ''} onChange={v => setExpectedForm(prev => ({ ...prev, [karat]: { ...prev[karat], net: v } }))} allowZero /></Field>
                        <Field label="إجمالي متوقع (غ)"><WeightInput value={expectedForm[karat]?.gross || ''} onChange={v => setExpectedForm(prev => ({ ...prev, [karat]: { ...prev[karat], gross: v } }))} allowZero /></Field>
                      </div>
                      <div className="row">
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => saveExpected(karat)} disabled={busy}>حفظ المتوقع لعيار {karat}</button>
                        {review.expected?.find(e => e.karat === karat) ? <span className="muted">محفوظ: صافي <span className="ltr">{fmtWeight(review.expected.find(e => e.karat === karat).expectedNetMg)}</span> غ</span> : null}
                      </div>
                    </div>
                  ))}
                </div>
              </details>
            ) : null}
          </section>

          <section className="panel pad stack">
            <h2>المجاميع</h2>
            <div className="num big">{fmtWeight(totals?.netMg || 0)}</div>
            <span className="muted">غ صافي / {totals?.count || 0} قطعة</span>
            {karatChoices.filter(k => totals?.byKarat?.[k]?.count).map(karat => (
              <div className="between" key={karat}><b>{karat}K</b><bdi className="num">{fmtWeight(totals.byKarat[karat].netMg)} غ</bdi></div>
            ))}
            <div className="rule" />
            <div className="between"><span>أجور الوجبة</span><b>{canFee ? fmtIqd(draft?.feeIqd || 0, false) + ' د.ع' : '—'}</b></div>

            {anyDiff ? (
              <div className="notice error">
                فرق في الوزن أو العدد المتوقع.{draft?.expectedCount ? ' العدد المتوقع: ' + draft.expectedCount + '.' : ''}
                <label className="row" style={{ gap: 8, marginTop: 8 }}>
                  <input type="checkbox" className="check" checked={ack.diff} onChange={e => setAck({ ...ack, diff: e.target.checked })} />
                  <span>راجعت الفرق</span>
                </label>
                <Field label="سبب الفرق">
                  <input className="input" value={ack.reason} maxLength={300} onChange={e => setAck({ ...ack, reason: e.target.value })} placeholder="سبب الفرق" />
                </Field>
              </div>
            ) : null}

            {draft?.dealType === 'GOLD' ? (
              <div className="notice">
                الدين · {fmtWeight(debt24)} عيار 24
                {has21 ? (
                  <label className="row" style={{ gap: 8, marginTop: 8 }}>
                    <input type="checkbox" className="check" checked={ack.conversion} onChange={e => setAck({ ...ack, conversion: e.target.checked })} />
                    <span>تأكيد تحويل صافي عيار 21 × 21 ÷ 24</span>
                  </label>
                ) : null}
              </div>
            ) : null}

            <InlineError error={error} />

            {isDraft ? (
              <>
                <button type="button" className="btn btn-primary" onClick={approve} disabled={busy || !lines.length || !canPost}>
                  {busy ? 'جارٍ الاعتماد…' : <><Icon name="check"/> اعتماد الاستلام</>}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => setStep(2)}><Icon name="back"/> تعديل القطع</button>
              </>
            ) : (
              <div className="muted">هذه الوجبة معتمدة (رقم {draft?.number}).</div>
            )}
          </section>
        </div>
      ) : null}

      <Modal
        open={Boolean(diffPrompt)}
        title="فرق في الوزن — توثيق السبب"
        subtitle="الوزن الفعلي يختلف عن المتوقع. اكتب سبب الفرق لإتمام الاعتماد."
        onClose={() => setDiffPrompt(null)}
        busy={busy}
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => setDiffPrompt(null)} disabled={busy}>رجوع</button>
            <button className="btn btn-primary" onClick={async () => {
              setBusy(true)
              try {
                const result = await ipc('receiving', 'post', { id: draftId, key: keyRef.current, differenceReason: diffReason })
                setPostResult(result); setDiffPrompt(null); keyRef.current = newKey()
                toast.success('اعتُمد الاستلام ' + result.number + ' — ' + result.totals.count + ' قطعة')
              } catch (e) { setError(e); toast.error(e.message) } finally { setBusy(false) }
            }} disabled={busy || !diffReason.trim()}>{busy ? 'جارٍ الاعتماد…' : 'توثيق السبب والاعتماد'}</button>
          </>
        }
      >
        {diffPrompt ? (
          <>
            <div className="table-wrap">
              <table className="table table-compact">
                <thead><tr><th>النطاق</th><th className="num">متوقع</th><th className="num">فعلي</th><th className="num">الفرق</th></tr></thead>
                <tbody>{diffPrompt.differences.map((diff, index) => (
                  <tr key={index}>
                    <td>{diff.label || (diff.karat ? 'عيار ' + diff.karat : '—')}</td>
                    <td className="num">{diff.scope === 'count' ? diff.expectedCount : fmtWeight(diff.expectedNetMg)}</td>
                    <td className="num">{diff.scope === 'count' ? diff.actualCount : fmtWeight(diff.actualNetMg)}</td>
                    <td className="num diff-bad">{diff.scope === 'count' ? diff.diffCount : (Number(diff.diffNetMg) >= 0 ? '+' : '') + fmtWeight(diff.diffNetMg)}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
            <Field label="سبب الفرق" required>
              <textarea className="textarea" value={diffReason} onChange={e => setDiffReason(e.target.value)} maxLength={300} data-autofocus />
            </Field>
          </>
        ) : null}
      </Modal>

      <Modal
        open={Boolean(postResult)}
        title={postResult ? 'اعتُمد الاستلام ' + postResult.number : ''}
        subtitle={postResult ? (postResult.totals?.count || 0) + ' قطعة جديدة · ' + (postResult.dealType === 'OPENING' ? 'مخزون افتتاحي' : postResult.supplierName || '') : ''}
        onClose={() => setPostResult(null)}
        size="lg"
        footer={
          <>
            {postResult && perm(actor, 'labels.print') ? (
              <button className="btn btn-primary" onClick={() => {
                const ids = postResult.items.map(i => i.id)
                setPostResult(null)
                navigate('labels', { itemIds: ids, autoBatch: true })
              }}>طباعة ملصقات القطع ({postResult.items.length})</button>
            ) : null}
            <button className="btn btn-secondary" onClick={() => setPostResult(null)}>إغلاق</button>
          </>
        }
      >
        {postResult ? (
          <>
            <div className="detail-grid">
              <div className="detail-box"><span>قطعة جديدة</span><strong className="ltr">{postResult.totals.count}</strong></div>
              <div className="detail-box"><span>صافي الوزن</span><strong className="ltr">{fmtWeight(postResult.totals.netMg)} غ</strong></div>
              {postResult.dealType === 'GOLD' ? <div className="detail-box"><span>دين المورد بعيار 24</span><strong className="ltr">{fmtWeight(postResult.debt24Mg)} غ</strong></div> : null}
              {postResult.dealType !== 'OPENING' ? <div className="detail-box"><span>أجر الوجبة</span><strong className="ltr">{fmtIqd(postResult.feeIqd)}</strong></div> : null}
            </div>
            {postResult.conversionInfo ? (
              <div className="preview-box">
                <strong>تحويل عيار 21 إلى 24 (مرة واحدة لكل الوجبة)</strong>
                <span className="ltr">({postResult.conversionInfo.sourceNum} × 21 + 12) ÷ 24 ← {postResult.conversionInfo.roundedUnits} غ بعيار 24</span>
                <span className="muted">توزيع حصة الدين على القطع محفوظ لكل قطعة ويُستخدم عند الإرجاع للمورد.</span>
              </div>
            ) : null}
            {postResult.warnings?.length ? (
              <div className="inline-error" role="alert"><span>!</span><div>{postResult.warnings.map((w, i) => <div key={i}>صف {w.lineNo}: {w.message}</div>)}</div></div>
            ) : null}
            <div className="table-scroll" style={{ maxHeight: 280 }}>
              <table className="table table-compact">
                <thead><tr><th>الرمز الداخلي</th><th>الصنف</th><th>العيار</th><th className="num">الصافي (غ)</th><th className="num">حصة الدين 24 (غ)</th><th>حالة باركود المورد</th></tr></thead>
                <tbody>
                  {postResult.items.map(item => (
                    <tr key={item.id}>
                      <td><span className="code">{item.itemCode}</span></td><td>{item.categoryName}</td><td>{item.karat}</td>
                      <td className="num">{fmtWeight(item.netMg)}</td>
                      <td className="num">{fmtWeight(item.debt24Mg)}</td>
                      <td className="cell-sub">{item.externalBarcode ? (item.externalScannable ? 'باركود المورد مسجّل وقابل للمسح' : 'باركود المورد مكرر/متعارض — غير قابل للمسح') : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </Modal>
    </div>
  )
}

// ---------------------------------------------------------------------------
// draftTable() — the pieces registered in the current batch.
// ---------------------------------------------------------------------------
function DraftTable({ lines, editable, busy, onEdit, onRemove }) {
  if (!lines.length) {
    return <EmptyState title="لا توجد قطع في الوجبة" hint="أدخل الوزن وأضف القطعة الأولى" />
  }
  return (
    <div className="table-wrap">
      <table className="table inventory-table">
        <thead><tr>{['الباركود','الصنف','العيار','الإجمالي (غ)','الأحجار (غ)','الصافي (غ)',''].map(title=><th scope="col" key={title}>{title}</th>)}</tr></thead>
        <tbody>
          {lines.map(l => (
            <tr key={l.id}>
              <td><span className="code">{l.externalBarcode || '—'}</span></td>
              <td>{l.categoryName}</td><td><bdi>{l.karat}</bdi></td>
              <td><bdi>{fmtWeight(l.grossMg)}</bdi></td><td><bdi>{fmtWeight(l.otherMg)}</bdi></td>
              <td><bdi>{fmtWeight(l.netMg)}</bdi></td>
              <td>{editable && <div className="row">
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => onEdit(l)}><Icon name="edit"/> تعديل</button>
                <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => onRemove(l.id)}><Icon name="close"/> حذف</button>
              </div>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
