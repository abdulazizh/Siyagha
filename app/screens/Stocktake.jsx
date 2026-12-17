'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ipc, fmtWeight, fmtIqd, fmtDateTime, perm, STATUS_LABELS } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, Modal, StatusPill, Field, WeightInput, InlineError, useAsync, useToast, Tabs } from '../lib/ui'
import Icon from '../lib/icons'
import StocktakeReport from './StocktakeReport'

const TYPE_LABELS = { FULL: 'جرد كامل (مصاغ + كسر + خالص)', SCRAP: 'جرد الكسر فقط', PURE: 'جرد الخالص 24 فقط' }
const DIFF_LABELS = { WEIGHT_DIFF: 'فرق وزن قطعة', UNKNOWN_BARCODE: 'باركود غير معروف', UNEXPECTED_ITEM: 'قطعة غير مشمولة', SCRAP_DIFF: 'فرق وزن الكسر', PURE_DIFF: 'فرق وزن الخالص' }
const MATCH_LABELS = { PENDING: 'بانتظار المسح', MATCH: 'مطابقة', DIFF: 'فرق' }
export default function Stocktake({ actor, params, navigate }) {
  const toast = useToast()
  const canManage = perm(actor, 'stocktake.manage')
  const list = useAsync(() => ipc('stocktake', 'list'), [])
  const [selectedId, setSelectedId] = useState(params?.sessionId || null)
  const [starting, setStarting] = useState({ type: 'FULL', notes: '' })
  const [startError, setStartError] = useState(null)
  const [startBusy, setStartBusy] = useState(false)
  const [closing, setClosing] = useState(false)
  const closings = useAsync(() => ipc('reports', 'closings'), [])

  const rows = list.data || []
  const openSession = rows.find(row => row.open)

  async function startSession(event) {
    event.preventDefault(); setStartError(null); setStartBusy(true)
    try {
      const state = await ipc('stocktake', 'start', { type: starting.type, notes: starting.notes })
      toast.success(`بدأت جلسة الجرد ${state.session.number}`)
      setStarting({ type: 'FULL', notes: '' })
      await list.reload()
      setSelectedId(state.session.id)
    } catch (e) { setStartError(e) } finally { setStartBusy(false) }
  }

  async function refreshList() { await list.reload() }

  return (
    <div>
      <PageHeader
        title="الجرد"
        subtitle="أثناء الجلسة المفتوحة (نشطة أو متوقفة أو قيد المراجعة) تُقفل كل العمليات المؤثرة على المخزون والأرصدة. الجرد يسجّل الفروق للمراجعة ولا يعدّل الأرصدة تلقائياً."
        actions={
          <>
            <button className="btn btn-secondary btn-sm" onClick={() => setClosing(true)}><Icon name="clock" /> إغلاق اليوم</button>
            <button className="btn btn-ghost btn-sm" onClick={list.reload} disabled={list.loading}>تحديث</button>
          </>
        }
      />
      {openSession ? (
        <div className="stocktake-lock" role="status">
          <span>جلسة جرد مفتوحة: <span className="code-chip">{openSession.number}</span> ({STATUS_LABELS[openSession.status] || openSession.status}) — العمليات المخزنية مجمّدة.</span>
          {selectedId !== openSession.id ? <button className="btn btn-secondary btn-sm" onClick={() => setSelectedId(openSession.id)}>فتح الجلسة</button> : null}
        </div>
      ) : null}

      <div className="split-list">
        <div className="stack">
          {canManage && !openSession ? (
            <form className="panel" onSubmit={startSession}>
              <div className="panel-head"><h2>بدء جلسة جرد جديدة</h2></div>
              <div className="panel-body stack-sm">
                <InlineError error={startError} />
                <Field label="نوع الجرد" required>
                  <select className="select" value={starting.type} onChange={e => setStarting({ ...starting, type: e.target.value })} disabled={startBusy}>
                    <option value="FULL">جرد كامل — المصاغ المتاح + الكسر + الخالص</option>
                    <option value="SCRAP">جرد الكسر فقط (بوزن الحاويات)</option>
                    <option value="PURE">جرد الخالص 24 فقط</option>
                  </select>
                </Field>
                <Field label="ملاحظات (اختياري)">
                  <input className="input" value={starting.notes} onChange={e => setStarting({ ...starting, notes: e.target.value })} maxLength={300} disabled={startBusy} placeholder="مثال: جرد نهاية الشهر" />
                </Field>
                <button className="btn btn-primary" disabled={startBusy}>{startBusy ? 'جارٍ بدء الجلسة…' : 'بدء الجرد وقفل العمليات'}</button>
              </div>
            </form>
          ) : null}

          <section className="panel">
            <div className="panel-head"><h2>جلسات الجرد ({rows.length})</h2></div>
            <div className="panel-body flush list-panel">
              {list.loading && !list.data ? <LoadingState /> : list.error && !list.data ? <ErrorState error={list.error} onRetry={list.reload} /> : rows.length === 0 ? (
                <EmptyState icon="▤" title="لا توجد جلسات جرد" hint={canManage ? 'ابدأ جلسة جرد جديدة من الأعلى.' : 'ستظهر الجلسات هنا بعد بدئها.'} />
              ) : rows.map(row => (
                <button key={row.id} type="button" className={`list-row ${selectedId === row.id ? 'is-active' : ''}`} onClick={() => setSelectedId(row.id)}>
                  <span className="list-row-title"><span className="code-chip">{row.number}</span><StatusPill status={row.status} /></span>
                  <span className="list-row-meta">
                    <span>{TYPE_LABELS[row.type] || row.type}</span>
                    <span className="ltr">{row.totalItems} قطعة · {row.pending} متبقٍ · {row.differences} فرق</span>
                  </span>
                  <span className="list-row-meta"><span className="ltr">{fmtDateTime(row.startedAt)}</span></span>
                </button>
              ))}
            </div>
          </section>
        </div>
        <div>
          {selectedId ? (
            <StocktakeSession key={selectedId} sessionId={selectedId} actor={actor} canManage={canManage} onChanged={refreshList} />
          ) : (
            <EmptyState icon="▤" title="اختر جلسة جرد لعرض تفاصيلها" hint="أو ابدأ جلسة جديدة إن لم توجد جلسة مفتوحة." />
          )}
        </div>
      </div>

      <section className="panel" style={{ marginTop: 16 }}>
        <div className="panel-head">
          <h2>سجل الإغلاقات</h2>
          <button className="btn btn-ghost btn-sm" onClick={closings.reload} disabled={closings.loading}>تحديث</button>
        </div>
        <div className="panel-body flush">
          {closings.loading && !closings.data ? <LoadingState /> : closings.error && !closings.data ? <ErrorState error={closings.error} onRetry={closings.reload} /> : !closings.data || closings.data.length === 0 ? (
            <EmptyState icon="▤" title="لا توجد إغلاقات بعد" hint="أغلق يوم العمل لتظهر اللقطة هنا." />
          ) : (
            <div className="table-scroll">
              <table className="table table-compact">
                <thead><tr><th>يوم العمل</th><th className="num">المراجعة</th><th className="num">المتاح مع الكسر (غ)</th><th className="num">الخالص 24 (غ)</th><th className="num">مبيعات اليوم</th><th>بواسطة</th><th>الوقت</th></tr></thead>
                <tbody>
                  {closings.data.map(row => (
                    <tr key={row.id}>
                      <td className="ltr">{row.businessDate}</td>
                      <td className="num">{row.revision}</td>
                      <td className="num">{fmtWeight(row.summary?.totalWithScrapMg)}</td>
                      <td className="num">{fmtWeight(row.summary?.pure24Mg)}</td>
                      <td className="num">{fmtIqd(row.summary?.todaySales?.totalIqd || 0)} <span className="cell-sub">({row.summary?.todaySales?.count || 0})</span></td>
                      <td>{row.createdBy}</td>
                      <td className="ltr nowrap">{fmtDateTime(row.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      <section className="panel" style={{ marginTop: 16 }}>
        <div className="panel-head"><h2>تقرير الجرد</h2></div>
        <div className="panel-body"><StocktakeReport actor={actor} /></div>
      </section>

      {closing ? (
        <DailyCloseModal onClose={() => setClosing(false)} onDone={async () => { setClosing(false); await closings.reload() }} />
      ) : null}
    </div>
  )
}

// Daily closing — a documented snapshot of the day. It never locks selling and
// it never edits a balance; the snapshot is written through the backend's
// idempotent daily-close call.
function DailyCloseModal({ onClose, onDone }) {
  const toast = useToast()
  const [notes, setNotes] = useState('')
  const [checked, setChecked] = useState(false)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const state = useAsync(() => ipc('scrap', 'state'), [])

  async function submit(event) {
    event.preventDefault()
    setError(null)
    if (!checked) { setError({ message: 'أكد مراجعة الحركات والمسودات قبل الإغلاق' }); return }
    setBusy(true)
    try {
      const res = await ipc('reports', 'dailyClose', { notes })
      toast.success(`أُغلق يوم العمل ${res.businessDate} (مراجعة ${res.revision})`)
      onDone(res)
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  return (
    <Modal open title="مراجعة وإغلاق اليوم" subtitle="إغلاق اليوم إجراء توثيقي: يحفظ لقطة من أرصدة اليوم دون قفل المبيعات أو تعديل الأرصدة."
      onClose={() => !busy && onClose()} busy={busy}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>إلغاء</button>
          <button className="btn btn-primary" onClick={submit} disabled={busy}>{busy ? 'جارٍ الإغلاق…' : 'تأكيد الإغلاق'}</button>
        </>
      }>
      <form className="stack-sm" onSubmit={submit}>
        <InlineError error={error} />
        <div className="preview-box">
          <strong>الرصيد الحالي</strong>
          <div className="row" style={{ gap: 18 }}>
            <span>رصيد الكسر: <span className="ltr">{fmtWeight(state.data?.scrapMg)}</span> غ</span>
            <span>الخالص عيار 24: <span className="ltr">{fmtWeight(state.data?.pure24Mg)}</span> غ</span>
          </div>
        </div>
        <label className="checkbox">
          <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} disabled={busy} />
          تمت مراجعة الحركات والمسودات
        </label>
        <Field label="ملاحظات الإغلاق (اختياري)">
          <textarea className="textarea" value={notes} onChange={e => setNotes(e.target.value)} maxLength={300} disabled={busy} placeholder="مثال: تمت مطابقة الصندوق والقطع" />
        </Field>
      </form>
    </Modal>
  )
}

function StocktakeSession({ sessionId, actor, canManage, onChanged }) {
  const toast = useToast()
  const [state, setState] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState('items')
  const [barcode, setBarcode] = useState('')
  const [actualText, setActualText] = useState('')
  const [actualOtherText, setActualOtherText] = useState('0')
  const [scanResult, setScanResult] = useState(null)
  const [containerCode, setContainerCode] = useState('')
  const [containerText, setContainerText] = useState('')
  const [pureText, setPureText] = useState('')
  const [resolveTarget, setResolveTarget] = useState(null)
  const [resolveReason, setResolveReason] = useState('')
  const [activeDiffOnly, setActiveDiffOnly] = useState(false)
  const barcodeRef = useRef(null)
  const containers = useAsync(() => ipc('scrap', 'state'), [])

  const load = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) setLoading(true)
    setLoadError(null)
    try { setState(await ipc('stocktake', 'get', { sessionId })) } catch (e) { setLoadError(e) } finally { setLoading(false) }
  }, [sessionId])

  useEffect(() => { load() }, [load])
  useEffect(() => { if (state?.session?.status === 'ACTIVE') setTimeout(() => barcodeRef.current?.focus(), 50) }, [state?.session?.status])

  async function act(fn, successMessage) {
    setError(null); setBusy(true)
    try {
      const res = await fn()
      if (res && res.state) setState(res.state)
      else if (res && res.session) setState(res)
      if (successMessage) toast.success(successMessage)
      await onChanged?.()
      return res
    } catch (e) { setError(e); toast.error(e.message); return null } finally { setBusy(false) }
  }

  async function scan(event) {
    event?.preventDefault(); setError(null); setScanResult(null)
    const code = barcode.trim()
    if (!code) { setError({ message: 'امسح باركود القطعة أو اكتبه' }); return }
    setBusy(true)
    try {
      const res = await ipc('stocktake', 'scan', { sessionId, barcode: code, actualText: actualText || undefined, actualOtherText: actualOtherText || undefined })
      setState(res.state)
      setScanResult(res.scan)
      setBarcode(''); setActualText(''); setActualOtherText('0')
      if (res.scan.result === 'MATCH') toast.success(`مطابقة: ${res.scan.itemCode}`)
      else if (res.scan.result === 'DIFF') toast.warn(`فرق وزن في ${res.scan.itemCode}: ${fmtWeight(res.scan.diffNetMg)} غ`)
      else if (res.scan.result === 'DUPLICATE') toast.warn(res.scan.message)
      else toast.error(res.scan.message)
      await onChanged?.()
    } catch (e) { setError(e) } finally { setBusy(false); setTimeout(() => barcodeRef.current?.focus(), 30) }
  }

  async function transition(action, message, confirmText) {
    if (confirmText && !window.confirm(confirmText)) return
    setError(null); setBusy(true)
    try {
      const next = await ipc('stocktake', action, { sessionId })
      setState(next)
      toast.success(message)
      await onChanged?.()
    } catch (e) { setError(e); toast.error(e.message) } finally { setBusy(false) }
  }

  async function weighContainer(event) {
    event.preventDefault(); setError(null)
    if (!containerCode.trim()) { setError({ message: 'اختر حاوية الكسر' }); return }
    if (!containerText) { setError({ message: 'أدخل وزن محتوى الحاوية الفعلي' }); return }
    setBusy(true)
    try {
      const res = await ipc('stocktake', 'weighContainer', { sessionId, code: containerCode.trim(), actualNetText: containerText })
      setState(res.state); setContainerText(''); setContainerCode('')
      if (res.matchStatus === 'MATCH') toast.success('وزن الكسر مطابق')
      else toast.warn(`فرق وزن الكسر: ${fmtWeight(res.differenceMg)} غ`)
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  async function weighPure(event) {
    event.preventDefault(); setError(null)
    if (pureText === '') { setError({ message: 'أدخل وزن الخالص الفعلي (يمكن أن يكون صفراً)' }); return }
    setBusy(true)
    try {
      const res = await ipc('stocktake', 'weighPure', { sessionId, actualText: pureText })
      setState(res.state); setPureText('')
      if (res.matchStatus === 'MATCH') toast.success('وزن الخالص مطابق')
      else toast.warn(`فرق وزن الخالص: ${fmtWeight(res.differenceMg)} غ`)
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  async function submitResolve(event) {
    event?.preventDefault(); setError(null)
    if (!resolveReason.trim()) { setError({ message: 'اكتب كيفية معالجة الفرق (إلزامي)' }); return }
    setBusy(true)
    try {
      await ipc('stocktake', 'resolve', { differenceId: resolveTarget.id, reason: resolveReason.trim() })
      toast.success('سُجّلت معالجة الفرق')
      setResolveTarget(null); setResolveReason('')
      await load({ quiet: true })
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  if (loading && !state) return <LoadingState label="جارٍ تحميل جلسة الجرد…" />
  if (loadError && !state) return <ErrorState error={loadError} onRetry={() => load()} />
  if (!state) return null

  const s = state.session
  const sum = state.summary
  const canScan = canManage && s.status === 'ACTIVE'
  const scrapBucket = state.buckets.find(b => b.bucket === 'SCRAP')
  const pureBucket = state.buckets.find(b => b.bucket === 'PURE24')
  const scrapWeighed = state.containers.length > 0 && scrapBucket && scrapBucket.matchStatus !== 'PENDING'
  const pureWeighed = pureBucket && pureBucket.matchStatus !== 'PENDING'
  const activeContainers = (containers.data?.containers || []).filter(c => c.active)
  const weighedIds = new Set(state.containers.map(c => c.containerId))
  const availableContainers = activeContainers.filter(c => !weighedIds.has(c.id))
  const items = activeDiffOnly ? state.items.filter(item => item.matchStatus !== 'MATCH') : state.items
  const itemLabel = (itemId) => {
    const item = state.items.find(row => row.itemId === itemId)
    return item ? `${item.itemCode} — ${item.categoryName}` : '—'
  }

  return (
    <div className="stack">
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2 className="row" style={{ gap: 8 }}><span className="code-chip">{s.number}</span><StatusPill status={s.status} />{s.open ? <span className="pill pill-warn">العمليات مقفلة</span> : null}</h2>
            <div className="panel-sub">{TYPE_LABELS[s.type] || s.type} · بدأت <span className="ltr">{fmtDateTime(s.startedAt)}</span>{s.completedAt ? <> · انتهت <span className="ltr">{fmtDateTime(s.completedAt)}</span></> : null}{s.notes ? ` · ${s.notes}` : ''}</div>
          </div>
          <div className="row">
            <button className="btn btn-ghost btn-sm" onClick={() => load({ quiet: true })} disabled={busy}>تحديث</button>
            {canManage && s.status === 'ACTIVE' ? <button className="btn btn-secondary btn-sm" onClick={() => transition('pause', 'أُوقفت الجلسة مؤقتاً')} disabled={busy}>إيقاف مؤقت</button> : null}
            {canManage && s.status === 'PAUSED' ? <button className="btn btn-secondary btn-sm" onClick={() => transition('resume', 'استُئنفت الجلسة')} disabled={busy}>استئناف</button> : null}
            {canManage && ['ACTIVE', 'PAUSED'].includes(s.status) ? <button className="btn btn-secondary btn-sm" onClick={() => transition('review', 'نُقلت الجلسة للمراجعة')} disabled={busy}>للمراجعة</button> : null}
            {canManage && s.open ? (
              <>
                <button className="btn btn-primary btn-sm" onClick={() => transition('complete', 'اكتملت الجلسة', 'إكمال الجلسة؟ ستُفتح العمليات المخزنية وتبقى الفروق بحاجة إلى توثيق معالجة.')} disabled={busy}>إكمال الجلسة</button>
                <button className="btn btn-danger btn-sm" onClick={() => transition('cancel', 'أُلغيت الجلسة', 'إلغاء الجلسة؟ سيُلغى الجرد دون فروق.')} disabled={busy}>إلغاء الجلسة</button>
              </>
            ) : null}
          </div>
        </div>
        <div className="panel-body stack-sm">
          <InlineError error={error} />
          <div className="detail-grid">
            <div className="detail-box"><span>القطع المتوقعة</span><strong className="ltr">{sum.total}</strong><span className="muted" style={{ fontSize: 12 }}>صافي متوقع <span className="ltr">{fmtWeight(sum.expectedNetMg)}</span> غ</span></div>
            <div className="detail-box"><span>الممسوحة</span><strong className="ltr">{sum.counted} / {sum.total}</strong><span className="muted" style={{ fontSize: 12 }}>{sum.pending} متبقية</span></div>
            <div className="detail-box"><span>مطابقة</span><strong className="ltr diff-ok">{sum.matched}</strong><span className="muted" style={{ fontSize: 12 }}>{sum.duplicates || sum.duplicateScans} مسح مكرر · {sum.unexpectedScans} غير متوقع</span></div>
            <div className="detail-box"><span>فروق</span><strong className={`ltr ${sum.differences ? 'diff-bad' : ''}`}>{sum.differences}</strong><span className="muted" style={{ fontSize: 12 }}>{sum.openDifferences} بلا معالجة موثقة</span></div>
            <div className="detail-box"><span>صافي فرق الوزن</span><strong className="ltr">{fmtWeight(sum.diffNetMg)} غ</strong><span className="muted" style={{ fontSize: 12 }}>فعلي الممسوح <span className="ltr">{fmtWeight(sum.actualNetMgCounted)}</span> غ</span></div>
          </div>
          {s.open ? <div className="muted" style={{ fontSize: 12.5 }}>أثناء فتح الجلسة تُرفض الاستلامات والبيع والكسر والصهر والتسديد والإرجاع وتصحيح الوزن وعكس العمليات. الجرد نفسه لا يغيّر أي رصيد.</div> : null}
        </div>
      </section>

      {canScan ? (
        <section className="panel">
          <div className="panel-head"><h2>مسح القطع</h2><span className="muted">أدخل الوزن الفعلي ثم امسح الباركود — يُسجَّل الوزن الفعلي للقطعة الممسوحة</span></div>
          <form className="panel-body stack-sm" onSubmit={scan}>
            <div className="form-grid" style={{ gridTemplateColumns: '2fr 1fr 1fr auto', alignItems: 'end' }}>
              <Field label="الباركود أو الرمز" required>
                <input ref={barcodeRef} className="input ltr" dir="ltr" value={barcode} onChange={e => setBarcode(e.target.value)} placeholder="امسح الباركود…" autoComplete="off" disabled={busy} />
              </Field>
              <Field label="الوزن الفعلي الإجمالي (غ)" required>
                <WeightInput value={actualText} onChange={setActualText} disabled={busy} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); scan() } }} />
              </Field>
              <Field label="غير الذهب (غ)">
                <WeightInput value={actualOtherText} onChange={setActualOtherText} disabled={busy} allowZero />
              </Field>
              <button className="btn btn-primary" style={{ height: 42 }} disabled={busy || !barcode.trim() || !actualText}>{busy ? '…' : 'تسجيل المسح'}</button>
            </div>
            {scanResult ? (
              <div className={`scan-result tone-${scanResult.result === 'MATCH' ? 'ok' : scanResult.result === 'DIFF' ? 'warn' : 'bad'}`} role="status">
                <StatusPill status={scanResult.result} />
                <span>
                  {scanResult.itemCode ? <b className="ltr">{scanResult.itemCode}</b> : null}
                  {scanResult.result === 'MATCH' ? ' — الوزن مطابق للمتوقع' : null}
                  {scanResult.result === 'DIFF' ? <> — متوقع <span className="ltr">{fmtWeight(scanResult.expectedNetMg)}</span> غ · فعلي <span className="ltr">{fmtWeight(scanResult.actualNetMg)}</span> غ · الفرق <span className="ltr">{fmtWeight(scanResult.diffNetMg)}</span> غ</> : null}
                  {scanResult.message ? ` ${scanResult.message}` : ''}
                </span>
              </div>
            ) : null}
            <div className="kbd-row"><kbd>Enter</kbd> في حقل الوزن يسجّل المسح · الباركود المكرر لا يُحتسب مرتين · الباركود المجهول يُسجَّل كفرق للمراجعة.</div>
          </form>
        </section>
      ) : null}

      {canScan && (scrapBucket || pureBucket) ? (
        <div className="grid-2">
          {scrapBucket ? (
            <form className="panel" onSubmit={weighContainer}>
              <div className="panel-head"><h2>وزن الكسر</h2><span className="muted">متوقع <b className="ltr">{fmtWeight(scrapBucket.expectedMg)}</b> غ</span></div>
              <div className="panel-body stack-sm">
                {(state.scrapByKarat || []).length ? (
                  <div className="preview-box">
                    <strong>الرصيد المتوقع حسب العيار</strong>
                    <span className="muted">{state.scrapByKarat.map(row => `عيار ${row.karat}: ${fmtWeight(row.mg)} غ`).join(' · ')}</span>
                  </div>
                ) : null}
                {scrapWeighed ? (
                  <div className="preview-box">
                    <strong>تم وزن الكسر: <span className="ltr">{fmtWeight(scrapBucket.actualMg)}</span> غ</strong>
                    <span className={scrapBucket.matchStatus === 'MATCH' ? 'diff-ok' : 'diff-bad'}>{scrapBucket.matchStatus === 'MATCH' ? 'مطابق للمتوقع' : `الفرق ${fmtWeight(scrapBucket.actualMg - scrapBucket.expectedMg)} غ — مسجّل للمراجعة`}</span>
                    <span className="muted" style={{ fontSize: 12 }}>الحاويات الموزونة: {state.containers.map(c => <span key={c.id} className="code-chip" style={{ marginInlineEnd: 4 }}>{c.containerId ? (activeContainers.find(x => x.id === c.containerId)?.code || fmtWeight(c.actualNetMg)) : '—'}</span>)}</span>
                  </div>
                ) : (
                  <>
                    <div className="form-grid">
                      <Field label="الحاوية" required>
                        <select className="select" value={containerCode} onChange={e => setContainerCode(e.target.value)} disabled={busy}>
                          <option value="">اختر الحاوية…</option>
                          {availableContainers.map(c => <option key={c.id} value={c.code}>{c.code}</option>)}
                        </select>
                      </Field>
                      <Field label="وزن محتوى الحاوية الفعلي (غ)" required>
                        <WeightInput value={containerText} onChange={setContainerText} disabled={busy} allowZero />
                      </Field>
                    </div>
                    {activeContainers.length === 0 ? <div className="inline-error" role="alert"><span>!</span><span>لا توجد حاويات كسر نشطة. أضف حاوية من شاشة الكسر والخالص أولاً.</span></div> : null}
                    <div className="row">
                      <button className="btn btn-primary" disabled={busy || !containerCode || containerText === ''}>تسجيل وزن الكسر ({fmtWeight(scrapBucket.expectedMg)} غ متوقع)</button>
                      <span className="muted" style={{ fontSize: 12 }}>تُوزن الحاوية مرة واحدة؛ إذا اختلف الوزن يُسجَّل فرق كسر.</span>
                    </div>
                  </>
                )}
              </div>
            </form>
          ) : null}
          {pureBucket ? (
            <form className="panel" onSubmit={weighPure}>
              <div className="panel-head"><h2>وزن الخالص 24</h2><span className="muted">متوقع <b className="ltr">{fmtWeight(pureBucket.expectedMg)}</b> غ</span></div>
              <div className="panel-body stack-sm">
                {pureWeighed ? (
                  <div className="preview-box">
                    <strong>تم وزن الخالص: <span className="ltr">{fmtWeight(pureBucket.actualMg)}</span> غ</strong>
                    <span className={pureBucket.matchStatus === 'MATCH' ? 'diff-ok' : 'diff-bad'}>{pureBucket.matchStatus === 'MATCH' ? 'مطابق للمتوقع' : `الفرق ${fmtWeight(pureBucket.actualMg - pureBucket.expectedMg)} غ — مسجّل للمراجعة`}</span>
                  </div>
                ) : (
                  <>
                    <Field label="وزن الخالص الفعلي (غ)" required hint="يمكن إدخال صفر إذا لم يوجد خالص">
                      <WeightInput value={pureText} onChange={setPureText} disabled={busy} allowZero />
                    </Field>
                    <div className="row">
                      <button className="btn btn-primary" disabled={busy || pureText === ''}>تسجيل وزن الخالص</button>
                      <span className="muted" style={{ fontSize: 12 }}>يُسجَّل مرة واحدة في الجلسة؛ أي فرق يبقى للمراجعة.</span>
                    </div>
                  </>
                )}
              </div>
            </form>
          ) : null}
        </div>
      ) : null}

      <section className="panel">
        <div className="panel-head" style={{ paddingBottom: 0, borderBottom: 0 }}>
          <Tabs
            active={tab}
            onChange={setTab}
            tabs={[
              { id: 'items', label: 'القطع', badge: state.items.length },
              { id: 'diffs', label: 'الفروق', badge: state.differences.length },
              { id: 'scans', label: 'سجل المسح', badge: state.scans.length },
            ]}
          />
        </div>
        <div className="panel-body flush">
          {tab === 'items' ? (
            state.items.length === 0 ? <EmptyState title={s.type === 'PURE' ? 'لا تشمل هذه الجلسة قطع مصاغ' : 'لا توجد قطع متاحة في لقطة الجرد'} hint={s.type === 'PURE' ? 'جرد الخالص يعتمد على وزن الخالص فقط.' : 'ستظهر القطع المتاحة عند بدء الجلسة.'} /> : (
              <>
                <div className="row-between" style={{ padding: '10px 16px' }}>
                  <span className="muted">{items.length} من {state.items.length} قطعة</span>
                  <label className="checkbox" style={{ fontSize: 12 }}><input type="checkbox" checked={activeDiffOnly} onChange={e => setActiveDiffOnly(e.target.checked)} /> إظهار غير المطابق فقط</label>
                </div>
                <div className="table-scroll" style={{ maxHeight: 460 }}>
                  <table className="table table-compact">
                    <thead><tr><th>الرمز</th><th>الصنف</th><th>العيار</th><th className="num">متوقع إجمالي (غ)</th><th className="num">متوقع صافي (غ)</th><th className="num">فعلي إجمالي (غ)</th><th className="num">فعلي صافي (غ)</th><th className="num">الفرق (غ)</th><th>النتيجة</th></tr></thead>
                    <tbody>
                      {items.map(item => (
                        <tr key={item.id}>
                          <td><span className="code-chip">{item.itemCode}</span></td>
                          <td>{item.categoryName}</td>
                          <td>{item.karat}</td>
                          <td className="num">{fmtWeight(item.expectedGrossMg)}</td>
                          <td className="num">{fmtWeight(item.expectedNetMg)}</td>
                          <td className="num">{item.actualGrossMg === null ? '—' : fmtWeight(item.actualGrossMg)}</td>
                          <td className="num">{item.actualGrossMg === null ? '—' : fmtWeight(item.actualGrossMg - item.actualOtherMg)}</td>
                          <td className={`num ${item.diffNetMg ? 'diff-bad' : ''}`}>{item.diffNetMg === null ? '—' : (item.diffNetMg > 0 ? '+' : '') + fmtWeight(item.diffNetMg)}</td>
                          <td><StatusPill status={item.matchStatus} tone={item.matchStatus === 'MATCH' ? 'success' : item.matchStatus === 'DIFF' ? 'error' : 'warn'}>{MATCH_LABELS[item.matchStatus] || item.matchStatus}</StatusPill></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )
          ) : null}

          {tab === 'diffs' ? (
            state.differences.length === 0 ? <EmptyState icon="✓" title="لا توجد فروق" hint="كل ما سُجّل في الجلسة مطابق أو لم تُسجَّل مسوحات بعد." /> : (
              <div className="table-scroll">
                <table className="table table-compact">
                  <thead><tr><th>النوع</th><th>القطعة/المصدر</th><th className="num">متوقع (غ)</th><th className="num">فعلي (غ)</th><th>الحالة</th><th>المعالجة</th><th></th></tr></thead>
                  <tbody>
                    {state.differences.map(diff => (
                      <tr key={diff.id}>
                        <td>{DIFF_LABELS[diff.differenceType] || diff.differenceType}</td>
                        <td>{diff.itemId && diff.differenceType !== 'UNKNOWN_BARCODE' ? itemLabel(diff.itemId) : diff.details?.barcode || (diff.details?.containerCode ? `حاوية ${diff.details.containerCode}` : diff.differenceType === 'PURE_DIFF' ? 'الخالص 24' : '—')}
                          {diff.differenceType === 'SCRAP_DIFF' ? <span className="muted"> (كسر)</span> : null}</td>
                        <td className="num">{diff.expectedWeightMg === null || diff.expectedWeightMg === undefined ? '—' : fmtWeight(diff.expectedWeightMg)}</td>
                        <td className="num">{diff.actualWeightMg === null || diff.actualWeightMg === undefined ? '—' : fmtWeight(diff.actualWeightMg)}</td>
                        <td>{diff.status === 'RESOLVED' ? <StatusPill status="ok" tone="success">تمت المعالجة</StatusPill> : <StatusPill tone="error">مفتوح</StatusPill>}</td>
                        <td className="cell-sub">
                          {diff.status === 'RESOLVED' ? <>{diff.reason || '—'} · <span className="ltr">{fmtDateTime(diff.resolutions[0]?.resolvedAt)}</span></> : s.open ? <span className="muted">أكمل الجلسة أولاً</span> : canManage ? <button className="btn btn-secondary btn-sm" onClick={() => { setResolveTarget(diff); setResolveReason('') }}>توثيق المعالجة</button> : <span className="muted">بانتظار المالك</span>}
                        </td>
                        <td></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : null}

          {tab === 'scans' ? (
            state.scans.length === 0 ? <EmptyState title="لا توجد مسوحات" /> : (
              <div className="table-scroll" style={{ maxHeight: 420 }}>
                <table className="table table-compact">
                  <thead><tr><th>الوقت</th><th>الباركود</th><th>القطعة</th><th className="num">فعلي إجمالي (غ)</th><th className="num">فعلي غير ذهب (غ)</th><th>النتيجة</th></tr></thead>
                  <tbody>
                    {[...state.scans].reverse().map(scanRow => (
                      <tr key={scanRow.id}>
                        <td className="ltr nowrap">{fmtDateTime(scanRow.scannedAt)}</td>
                        <td><span className="code-chip">{scanRow.barcodeRaw}</span></td>
                        <td>{scanRow.itemId ? state.items.find(i => i.itemId === scanRow.itemId)?.itemCode || '—' : '—'}</td>
                        <td className="num">{scanRow.actualGrossMg === null ? '—' : fmtWeight(scanRow.actualGrossMg)}</td>
                        <td className="num">{scanRow.actualOtherMg === null ? '—' : fmtWeight(scanRow.actualOtherMg)}</td>
                        <td><StatusPill status={scanRow.result} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : null}
        </div>
      </section>

      <Modal
        open={Boolean(resolveTarget)}
        title="توثيق معالجة الفرق"
        subtitle="الجرد لا يعدّل الأرصدة. أي تصحيح للوزن يُعتمد لاحقاً من بطاقة القطعة (تصحيح وزن مخوّل) بسبب مستقل وتدقيق."
        onClose={() => !busy && setResolveTarget(null)}
        busy={busy}
        footer={<><button className="btn btn-secondary" onClick={() => setResolveTarget(null)} disabled={busy}>إلغاء</button><button className="btn btn-primary" onClick={submitResolve} disabled={busy || !resolveReason.trim()}>{busy ? 'جارٍ الحفظ…' : 'حفظ المعالجة'}</button></>}
      >
        {resolveTarget ? (
          <>
            <div className="preview-box">
              <strong>{DIFF_LABELS[resolveTarget.differenceType] || resolveTarget.differenceType}</strong>
              <span>متوقع: <span className="ltr">{resolveTarget.expectedWeightMg === null ? '—' : fmtWeight(resolveTarget.expectedWeightMg)}</span> غ · فعلي: <span className="ltr">{resolveTarget.actualWeightMg === null ? '—' : fmtWeight(resolveTarget.actualWeightMg)}</span> غ</span>
            </div>
            <InlineError error={error} />
            <Field label="كيفية المعالجة" required>
              <textarea className="textarea" value={resolveReason} onChange={e => setResolveReason(e.target.value)} maxLength={300} disabled={busy} data-autofocus placeholder="مثال: خطأ قراءة ميزان — صُحّح الوزن لاحقاً بعملية تصحيح وزن" />
            </Field>
          </>
        ) : null}
      </Modal>
    </div>
  )
}
