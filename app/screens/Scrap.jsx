'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ipc, fmtWeight, perm, newKey, fmtDateTime } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, Modal, Field, WeightInput, InlineError, useAsync, useToast, Metric } from '../lib/ui'
import Icon from '../lib/icons'

const SOURCE_LABELS = { OPENING: 'رصيد افتتاحي', PURCHASE: 'شراء خالص', EXTERNAL: 'إدخال خارجي' }
const DEFAULT_KARAT = 21

// Rounded like the service does (half-up on integers) so the hint matches the
// number the server will accept.
function expectedPureMg(inputMg, karat) {
  if (!inputMg) return 0
  const n = BigInt(Math.round(inputMg))
  const k = BigInt(Number(karat))
  return Number((n * k + 12n) / 24n)
}

export default function Scrap({ actor }) {
  const state = useAsync(() => ipc('scrap', 'state'), [])
  const report = useAsync(() => ipc('reports', 'generate', { report: 'scrap' }), [])
  const catalog = useAsync(() => ipc('settings', 'catalog'), [])
  const canScrap = perm(actor, 'scrap.record')
  const canPure = perm(actor, 'adjustment.post')
  const canMelt = perm(actor, 'melt.post')
  const canContainer = perm(actor, 'stocktake.manage') || perm(actor, 'settings.manage')
  const isOwner = perm(actor, 'settings.manage')
  const [dialog, setDialog] = useState(null)

  const data = state.data
  const rows = report.data?.rows || []
  const melts = report.data?.melts || []

  const karats = useMemo(() => {
    const list = (catalog.data?.karats || []).filter(k => k.active).map(k => Number(k.karat))
    return list.length ? list : [DEFAULT_KARAT, 24]
  }, [catalog.data])

  // The prototype lists one row per metal movement with the change in the
  // scrap bucket, the change in the pure-24 bucket and the melt loss.
  const history = useMemo(() => {
    const map = new Map()
    for (const row of rows) {
      if (!map.has(row.number)) {
        map.set(row.number, { number: row.number, businessDate: row.businessDate, typeLabel: row.typeLabel, scrapMg: 0, pureMg: 0, lossMg: 0, karats: [] })
      }
      const entry = map.get(row.number)
      if (row.bucketLabel === 'الكسر') {
        entry.scrapMg += Number(row.deltaMg) || 0
        if (row.karat && !entry.karats.includes(row.karat)) entry.karats.push(row.karat)
      } else entry.pureMg += Number(row.deltaMg) || 0
    }
    for (const melt of melts) {
      const entry = map.get(melt.number)
      if (entry) entry.lossMg = Number(melt.lossMg) || 0
    }
    return [...map.values()].reverse()
  }, [rows, melts])

  if (state.loading && !data) return <LoadingState label="جارٍ تحميل أرصدة الكسر والخالص…" />
  if (state.error && !data) return <ErrorState error={state.error} onRetry={state.reload} />
  if (!data) return null

  const closeAndReload = async () => { setDialog(null); await Promise.all([state.reload(), report.reload()]) }
  const scrapByKarat = data.scrapByKarat || []

  return (
    <div>
      <PageHeader
        title="الكسر والخالص"
        subtitle="الكسر يُسجَّل بوزن وعيار لكل قطعة (العيار 21 هو الشائع)، والصهر يحسب الناتج المتوقع من العيار ثم يحوّل الكسر إلى خالص عيار 24 مع توثيق الفاقد الزائد."
        actions={
          <>
            {canScrap ? <button className="btn btn-primary" onClick={() => setDialog('scrap')}><Icon name="plus" /> إضافة كسر</button> : null}
            {canMelt ? <button className="btn btn-secondary" onClick={() => setDialog('melt')} disabled={!data.scrapMg}><Icon name="gem" /> صهر الكسر</button> : null}
            {canPure ? <button className="btn btn-secondary" onClick={() => setDialog('pure')}><Icon name="plus" /> إدخال الخالص 24</button> : null}
            <button className="btn btn-secondary" onClick={() => setDialog('convert')}><Icon name="swap" /> تحويل العيار</button>
            {canContainer ? <button className="btn btn-secondary" onClick={() => setDialog('containers')}><Icon name="box" /> حاويات الكسر</button> : null}
          </>
        }
      />

      {isOwner ? (
        <div className="metric-row" style={{ marginBottom: 16 }}>
          <Metric label="رصيد الكسر" value={fmtWeight(data.scrapMg)} tone="accent" big sub="مجموع الكسر غير المصهور" />
          <Metric label="الخالص عيار 24" value={fmtWeight(data.pure24Mg)} big sub="مستقل عن المصاغ والكسر — يُستخدم للتسديد" />
          <Metric label="الموجود مع الخالص" value={fmtWeight(data.scrapMg + data.pure24Mg)} sub="الكسر والخالص معاً — لا يشمل المصاغ المتاح للبيع" />
        </div>
      ) : null}

      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head"><h2>رصيد الكسر حسب العيار</h2></div>
        <div className="panel-body">
          {scrapByKarat.length === 0 ? (
            <span className="muted">لا يوجد كسر مسجّل حتى الآن.</span>
          ) : (
            <div className="row wrap" style={{ gap: 18 }}>
              {scrapByKarat.map(row => (
                <div key={row.karat} className="between" style={{ minWidth: 180 }}>
                  <span className="muted">عيار {row.karat}</span>
                  <bdi className="num">{fmtWeight(row.mg)} غ</bdi>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>حركة الكسر والخالص</h2></div>
        <div className="panel-body flush">
          {report.loading && !report.data ? <LoadingState /> : report.error && !report.data ? (
            <div className="panel-body"><span className="muted">سجل حركة الكسر والخالص متاح للمالك.</span></div>
          ) : history.length === 0 ? (
            <EmptyState icon="▤" title="لا توجد حركات كسر أو خالص" hint="كل إدخال كسر أو صهر أو إدخال خالص يظهر هنا." />
          ) : (
            <div className="table-scroll">
              <table className="table table-compact">
                <thead><tr><th>الحركة</th><th>التاريخ</th><th>العيار</th><th className="num">تغيّر الكسر (غ)</th><th className="num">تغيّر الخالص (غ)</th><th className="num">الفاقد (غ)</th></tr></thead>
                <tbody>
                  {history.map(row => (
                    <tr key={row.number}>
                      <td><span className="code-chip">{row.number}</span> <span className="cell-sub">{row.typeLabel}</span></td>
                      <td className="ltr nowrap">{row.businessDate}</td>
                      <td>{row.karats.length ? row.karats.map(k => <span key={k} className="pill pill-gold">عيار {k}</span>) : '—'}</td>
                      <td className="num">{row.scrapMg ? fmtWeight(row.scrapMg) : '—'}</td>
                      <td className="num">{row.pureMg ? fmtWeight(row.pureMg) : '—'}</td>
                      <td className="num">{row.lossMg ? <span className="diff-bad">{fmtWeight(row.lossMg)}</span> : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {dialog === 'scrap' ? (
        <Modal open title="إضافة كسر" subtitle="وزن وعيار لكل قطعة — العيار 21 هو الشائع في الكسر." onClose={() => setDialog(null)} size="lg">
          <ScrapEntry state={data} karats={karats} onDone={closeAndReload} />
        </Modal>
      ) : null}
      {dialog === 'melt' ? (
        <Modal open title="صهر الكسر" subtitle="يُحسب الناتج المتوقع من عيار الكسر، ويُلزم سبب فقط للفاقد الزائد عن فاقد العيار." onClose={() => setDialog(null)} size="lg">
          <MeltEntry state={data} karats={karats} onDone={closeAndReload} />
        </Modal>
      ) : null}
      {dialog === 'pure' ? (
        <Modal open title="إدخال الخالص 24" subtitle="رصيد مستقل عيار 24 يُستخدم في تسديد الموردين." onClose={() => setDialog(null)} size="lg">
          <PureEntry state={data} onDone={closeAndReload} />
        </Modal>
      ) : null}
      {dialog === 'containers' ? (
        <Modal open title="حاويات الكسر" subtitle="الحاويات المسجّلة تُوزن عند جرد الكسر." onClose={() => setDialog(null)} size="lg">
          <Containers state={data} onDone={closeAndReload} />
        </Modal>
      ) : null}
      {dialog === 'convert' ? <ConvertDialog state={data} onClose={() => setDialog(null)} /> : null}
    </div>
  )
}

// Karat conversion preview. It computes the equivalent weight and the loss for
// a given source weight and never changes a balance: the owner converts by
// posting a pure-24 entry and a melt, each with its own audit trail.
function ConvertDialog({ state, onClose }) {
  const [source, setSource] = useState('')
  const [from, setFrom] = useState('24')
  const sourceMg = Math.round((Number(source) || 0) * 1000)
  const to = from === '24' ? '21' : '24'
  const producedMg = from === '24' ? Math.round((sourceMg * 21) / 24) : Math.round((sourceMg * 24) / 21)
  const lossMg = from === '24' ? sourceMg - producedMg : 0
  const extraMg = from === '24' ? 0 : producedMg - sourceMg

  return (
    <Modal open title="تحويل العيار" subtitle="معاينة حسابية فقط — لا تغيّر الأرصدة ولا تُنشئ حركة." onClose={onClose}
      footer={<button className="btn btn-secondary" onClick={onClose}>إغلاق</button>}>
      <div className="form-grid">
        <Field label="الوزن المصدر (غ)" required hint="وزن الذهب الخالص قبل التحويل">
          <WeightInput value={source} onChange={setSource} placeholder="0.000" />
        </Field>
        <Field label="العيار المصدر" required>
          <select className="select" value={from} onChange={e => setFrom(e.target.value)}>
            <option value="24">عيار 24</option>
            <option value="21">عيار 21</option>
          </select>
        </Field>
      </div>
      <div className="preview-box" style={{ marginTop: 12 }}>
        <strong>نتيجة المعاينة</strong>
        <div className="row" style={{ gap: 18 }}>
          <span>يعادل عيار {to}: <span className="ltr">{fmtWeight(producedMg)}</span> غ</span>
          {from === '24' ? <span>الفاقد: <span className="ltr diff-bad">{fmtWeight(lossMg)}</span> غ</span> : <span>الذهب الإضافي المطلوب: <span className="ltr diff-bad">{fmtWeight(extraMg)}</span> غ</span>}
        </div>
        <span className="muted">رصيد الخالص 24 الحالي: <span className="ltr">{fmtWeight(state.pure24Mg)}</span> غ · رصيد الكسر: <span className="ltr">{fmtWeight(state.scrapMg)}</span> غ</span>
      </div>
      <p className="muted" style={{ marginTop: 10, fontSize: 12.5 }}>
        التحويل لا يعتمد هنا: يُنفَّذ بإدخال خالص عيار 24 ثم صهر الكسر، وكل خطوة تُسجَّل برقم عملية وسجل تدقيق خاص بها.
      </p>
    </Modal>
  )
}

function ScrapEntry({ state, karats, onDone }) {
  const toast = useToast()
  const [rows, setRows] = useState([{ weight: '', karat: DEFAULT_KARAT }])
  const [notes, setNotes] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const keyRef = useRef(newKey())

  const totals = useMemo(() => {
    const map = new Map()
    let total = 0
    for (const row of rows) {
      const mg = Number(row.weight) > 0 ? Math.round(Number(row.weight) * 1000) : 0
      if (!mg) continue
      total += mg
      map.set(row.karat, (map.get(row.karat) || 0) + mg)
    }
    return { total, byKarat: [...map.entries()].map(([karat, mg]) => ({ karat, mg })) }
  }, [rows])

  const balanceByKarat = useMemo(() => {
    const map = new Map((state.scrapByKarat || []).map(row => [row.karat, row.mg]))
    return map
  }, [state.scrapByKarat])

  const validRows = rows.filter(row => Number(row.weight) > 0).length

  function setRow(index, patch) { setRows(prev => prev.map((row, i) => i === index ? { ...row, ...patch } : row)); keyRef.current = newKey() }
  function addRow() { setRows(prev => [...prev, { weight: '', karat: prev.length ? prev[prev.length - 1].karat : DEFAULT_KARAT }]) }
  function removeRow(index) { setRows(prev => prev.length === 1 ? [{ weight: '', karat: DEFAULT_KARAT }] : prev.filter((_, i) => i !== index)); keyRef.current = newKey() }

  async function submit(event) {
    event.preventDefault(); setError(null)
    const lines = rows
      .filter(row => String(row.weight).trim())
      .map(row => ({ weightText: String(row.weight).trim(), karat: Number(row.karat) }))
    if (!lines.length || !lines.some(line => Number(line.weightText) > 0)) { setError({ message: 'أدخل وزناً واحداً على الأقل للكسر' }); return }
    setBusy(true)
    try {
      const res = await ipc('scrap', 'post', { lines, notes, key: keyRef.current })
      toast.success(`سُجّل الكسر ${res.number}: ${fmtWeight(res.totalMg)} غ — رصيد الكسر الآن ${fmtWeight(res.afterMg)} غ`)
      setRows([{ weight: '', karat: DEFAULT_KARAT }]); setNotes(''); keyRef.current = newKey()
      await onDone()
    } catch (e) { setError(e); keyRef.current = newKey() } finally { setBusy(false) }
  }

  return (
    <div className="split-list">
      <form className="panel" onSubmit={submit}>
        <div className="panel-head">
          <div>
            <h2>تسجيل إدخال كسر</h2>
            <div className="panel-sub">لكل قطعة وزنها وعيارها. تُجمع الأوزان في قيد واحد ويظهر الرصيد لكل عيار على حدة.</div>
          </div>
          <span className="muted">الرصيد الحالي: <b className="ltr">{fmtWeight(state.scrapMg)}</b> غ</span>
        </div>
        <div className="panel-body stack-sm">
          <InlineError error={error} />
          <div className="stack-sm">
            {rows.map((row, index) => (
              <div key={index} className="row" style={{ gap: 10 }}>
                <span className="muted" style={{ width: 48 }}>قطعة {index + 1}</span>
                <div className="grow">
                  <WeightInput value={row.weight} onChange={v => setRow(index, { weight: v })} placeholder="0.000" disabled={busy} ariaLabel={`وزن القطعة ${index + 1}`} />
                </div>
                <select className="select" style={{ width: 120 }} value={row.karat} onChange={e => setRow(index, { karat: Number(e.target.value) })} disabled={busy} ariaLabel={`عيار القطعة ${index + 1}`}>
                  {karats.map(karat => <option key={karat} value={karat}>عيار {karat}</option>)}
                </select>
                <button type="button" className="icon-btn" onClick={() => removeRow(index)} disabled={busy || rows.length === 1} aria-label="حذف القطعة">×</button>
              </div>
            ))}
          </div>
          <div className="row">
            <button type="button" className="btn btn-secondary btn-sm" onClick={addRow} disabled={busy || rows.length >= 200}>+ قطعة أخرى</button>
            <span className="muted" style={{ marginInlineStart: 'auto' }}>{validRows} قطعة · الإجمالي <b className="ltr">{fmtWeight(totals.total)}</b> غ</span>
          </div>
          {totals.byKarat.length ? (
            <div className="preview-box">
              <strong>الإجمالي حسب العيار</strong>
              <div className="row wrap" style={{ gap: 16 }}>
                {totals.byKarat.map(row => (
                  <span key={row.karat}>عيار {row.karat}: <b className="ltr">{fmtWeight(row.mg)}</b> غ</span>
                ))}
              </div>
            </div>
          ) : null}
          <Field label="ملاحظات (اختياري)">
            <input className="input" value={notes} onChange={e => setNotes(e.target.value)} maxLength={300} disabled={busy} placeholder="مثال: كسر من ورشة الصياغة" />
          </Field>
          <div className="row">
            <button className="btn btn-primary" disabled={busy || !validRows}>{busy ? 'جارٍ الاعتماد…' : 'اعتماد إدخال الكسر'}</button>
            <span className="muted" style={{ fontSize: 12 }}>الرصيد بعد الاعتماد: <span className="ltr">{fmtWeight(state.scrapMg + totals.total)}</span> غ</span>
          </div>
        </div>
      </form>
      <aside className="panel">
        <div className="panel-head"><h2>كيف يعمل الكسر؟</h2></div>
        <div className="panel-body stack-sm">
          <div className="preview-box">
            <strong>لكل قطعة عيار</strong>
            <span className="muted">الكسر ليس وزناً بلا عيار: لكل قطعة عيارها (21 غالباً)، ويُحفظ الرصيد لكل عيار على حدة ويُصهر كل عيار على حدة.</span>
          </div>
          <div className="preview-box">
            <strong>رصيدك الآن</strong>
            <span className="muted">
              {balanceByKarat.size === 0
                ? 'لا يوجد رصيد كسر مسجّل.'
                : [...balanceByKarat.entries()].map(([karat, mg]) => `عيار ${karat}: ${fmtWeight(mg)} غ`).join(' · ')}
            </span>
          </div>
          <div className="preview-box">
            <strong>منع التكرار</strong>
            <span className="muted">كل اعتماد يحمل مفتاح عملية فريداً؛ إعادة الإرسال تستعيد النتيجة نفسها دون مضاعفة الرصيد.</span>
          </div>
          <div className="preview-box">
            <strong>العكس للمالك فقط</strong>
            <span className="muted">يمكن عكس إدخال الكسر من سجل العمليات ما لم يكن قد استُهلك بالصهر، مع سبب موثّق.</span>
          </div>
        </div>
      </aside>
    </div>
  )
}

function PureEntry({ state, onDone }) {
  const toast = useToast()
  const [sourceType, setSourceType] = useState('PURCHASE')
  const [sourceReference, setSourceReference] = useState('')
  const [weightText, setWeightText] = useState('')
  const [notes, setNotes] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const keyRef = useRef(newKey())
  const weightMg = Number(weightText) > 0 ? Math.round(Number(weightText) * 1000) : 0

  async function submit(event) {
    event.preventDefault(); setError(null)
    if (!weightMg) { setError({ message: 'أدخل وزن الخالص عيار 24 بالغرام' }); return }
    if (sourceType !== 'OPENING' && !sourceReference.trim()) { setError({ message: 'اكتب مرجع المصدر (رقم الوصل أو الجهة)' }); return }
    setBusy(true)
    try {
      const res = await ipc('pure', 'post', { sourceType, sourceReference: sourceReference.trim(), weightText, notes, key: keyRef.current })
      toast.success(`أُدخل الخالص ${res.number}: ${fmtWeight(res.weightMg)} غ — الرصيد الآن ${fmtWeight(res.afterMg)} غ`)
      setWeightText(''); setSourceReference(''); setNotes(''); keyRef.current = newKey()
      await onDone()
    } catch (e) { setError(e); keyRef.current = newKey() } finally { setBusy(false) }
  }

  return (
    <div className="split-list">
      <form className="panel" onSubmit={submit}>
        <div className="panel-head">
          <div>
            <h2>إدخال خالص عيار 24</h2>
            <div className="panel-sub">رصيد الخالص منفصل عن المصاغ والكسر، ويزداد بالصهر وبالإدخال المباشر وينقص بالتسديد من الخالص.</div>
          </div>
          <span className="muted">الرصيد الحالي: <b className="ltr">{fmtWeight(state.pure24Mg)}</b> غ</span>
        </div>
        <div className="panel-body stack-sm">
          <InlineError error={error} />
          <div className="form-grid">
            <Field label="مصدر الخالص" required>
              <select className="select" value={sourceType} onChange={e => setSourceType(e.target.value)} disabled={busy}>
                <option value="PURCHASE">شراء خالص</option>
                <option value="EXTERNAL">إدخال خارجي</option>
                <option value="OPENING">رصيد افتتاحي</option>
              </select>
            </Field>
            <Field label={sourceType === 'OPENING' ? 'المرجع (يُسجَّل «رصيد افتتاحي» تلقائياً)' : 'مرجع المصدر'} required={sourceType !== 'OPENING'}>
              <input className="input" value={sourceReference} onChange={e => setSourceReference(e.target.value)} maxLength={200} disabled={busy || sourceType === 'OPENING'} placeholder="مثال: وصل شراء 152 أو اسم الجهة" />
            </Field>
            <Field label="الوزن (غرام)" required>
              <WeightInput value={weightText} onChange={v => { setWeightText(v); keyRef.current = newKey() }} disabled={busy} autoFocus />
            </Field>
            <Field label="ملاحظات (اختياري)">
              <input className="input" value={notes} onChange={e => setNotes(e.target.value)} maxLength={300} disabled={busy} />
            </Field>
          </div>
          <div className="row">
            <button className="btn btn-primary" disabled={busy || !weightMg}>{busy ? 'جارٍ الاعتماد…' : 'اعتماد إدخال الخالص'}</button>
            <span className="muted" style={{ fontSize: 12 }}>الرصيد بعد الاعتماد: <span className="ltr">{fmtWeight(state.pure24Mg + weightMg)}</span> غ</span>
          </div>
        </div>
      </form>
      <aside className="panel">
        <div className="panel-head"><h2>مصادر الخالص 24</h2></div>
        <div className="panel-body stack-sm">
          {(Object.entries(SOURCE_LABELS)).map(([key, label]) => (
            <div className="timeline-row" key={key}>
              <span className="pill pill-gold">{label}</span>
              <span className="muted">{key === 'OPENING' ? 'رصيد بداية التثبيت دون مورد أو دين' : key === 'PURCHASE' ? 'شراء خالص موثّق بوصل' : 'إدخال خارجي بمرجع واضح'}</span>
            </div>
          ))}
          <div className="preview-box">
            <strong>التسديد من الخالص</strong>
            <span className="muted">عند تسديد مورد من شاشة الموردين يُخصم الوزن من الخالص ومن دين المورد معاً، ولا يُسمح بتسديد يتجاوز الرصيد أو الدين.</span>
          </div>
        </div>
      </aside>
    </div>
  )
}

function MeltEntry({ state, karats, onDone }) {
  const toast = useToast()
  const [karat, setKarat] = useState(DEFAULT_KARAT)
  const [inputText, setInputText] = useState('')
  const [outputText, setOutputText] = useState('')
  const [reason, setReason] = useState('')
  const [notes, setNotes] = useState('')
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const keyRef = useRef(newKey())

  const balances = useMemo(() => {
    const map = new Map((state.scrapByKarat || []).map(row => [row.karat, row.mg]))
    return map
  }, [state.scrapByKarat])

  const meltKarats = useMemo(() => {
    const withBalance = [...balances.keys()].sort((a, b) => a - b)
    return withBalance.length ? withBalance : karats
  }, [balances, karats])

  const inputMg = Number(inputText) > 0 ? Math.round(Number(inputText) * 1000) : 0
  const expectedOutputMg = expectedPureMg(inputMg, karat)
  const expectedLossMg = inputMg - expectedOutputMg

  useEffect(() => { keyRef.current = newKey() }, [inputText, outputText, reason, karat])

  useEffect(() => {
    if (!(Number(inputText) > 0) && !(Number(outputText) > 0)) { setPreview(null); return undefined }
    let cancel = false
    const timer = setTimeout(async () => {
      try {
        const res = await ipc('melting', 'preview', { inputText, outputText, reason, karat })
        if (!cancel) { setPreview(res); setError(null) }
      } catch (e) { if (!cancel) { setPreview(null); setError(e) } }
    }, 200)
    return () => { cancel = true; clearTimeout(timer) }
  }, [inputText, outputText, reason, karat])

  async function submit(event) {
    event.preventDefault(); setError(null)
    if (!(Number(inputText) > 0)) { setError({ message: 'أدخل وزن الكسر المدخل' }); return }
    if (!(Number(outputText) > 0)) { setError({ message: 'أدخل وزن الخالص الناتج (أكبر من صفر)' }); return }
    if (preview && !preview.valid) { setError({ message: preview.errors[0]?.message || 'المدخلات غير صالحة' }); return }
    setBusy(true)
    try {
      const res = await ipc('melting', 'post', { inputText, outputText, reason, karat, notes, key: keyRef.current })
      toast.success(`اعتُمد الصهر ${res.number}: كسر عيار ${res.karat} ${fmtWeight(res.inputMg)} ← خالص ${fmtWeight(res.outputMg)} غ · الفقد ${fmtWeight(res.lossMg)} غ`)
      setInputText(''); setOutputText(''); setReason(''); setNotes(''); keyRef.current = newKey(); setPreview(null)
      await onDone()
    } catch (e) { setError(e); keyRef.current = newKey() } finally { setBusy(false) }
  }

  const extraLossMg = preview?.extraLossMg ?? (Number(outputText) > 0 ? Math.max(0, (inputMg - Math.round(Number(outputText) * 1000)) - expectedLossMg) : 0)
  const needReason = extraLossMg > 0
  const availableMg = balances.get(Number(karat)) ?? 0

  return (
    <div className="split-list">
      <form className="panel" onSubmit={submit}>
        <div className="panel-head">
          <div>
            <h2>اعتماد عملية صهر</h2>
            <div className="panel-sub">يُختار عيار الكسر الداخل، فيُحسب الناتج المتوقع منه. الفاقد المتوقع من العيار لا يحتاج سبباً، والفاقد الزائد يحتاج سبباً.</div>
          </div>
          <span className="muted">الكسر <b className="ltr">{fmtWeight(state.scrapMg)}</b> غ · الخالص <b className="ltr">{fmtWeight(state.pure24Mg)}</b> غ</span>
        </div>
        <div className="panel-body stack-sm">
          <InlineError error={error} />
          <div className="form-grid">
            <Field label="عيار الكسر الداخل" required hint={availableMg ? `المتاح من هذا العيار: ${fmtWeight(availableMg)} غ` : 'لا يوجد رصيد لهذا العيار'}>
              <select className="select" value={karat} onChange={e => setKarat(Number(e.target.value))} disabled={busy}>
                {meltKarats.map(k => <option key={k} value={k}>عيار {k}</option>)}
              </select>
            </Field>
            <Field label="وزن الكسر المدخل (غ)" required>
              <WeightInput value={inputText} onChange={setInputText} disabled={busy} autoFocus />
            </Field>
            <Field label="وزن الخالص الناتج 24 (غ)" required hint={inputMg ? `الناتج المتوقع من عيار ${karat}: ${fmtWeight(expectedOutputMg)} غ` : 'أدخل وزن الكسر أولاً'}>
              <WeightInput value={outputText} onChange={setOutputText} disabled={busy} />
            </Field>
            <Field label="سبب الفاقد" required={needReason} className={needReason ? 'span-2' : ''} hint={needReason ? `إلزامي للفاقد الزائد على فاقد العيار (${fmtWeight(extraLossMg)} غ)` : `فاقد العيار المتوقع ${fmtWeight(expectedLossMg)} غ — يُسجَّل تلقائياً بلا سبب`}>
              <input className="input" value={reason} onChange={e => setReason(e.target.value)} maxLength={300} disabled={busy} placeholder={needReason ? 'مثال: شوائب وتبخّر إضافي أثناء الصهر' : `فقد عيار ${karat}`} />
            </Field>
            <Field label="ملاحظات (اختياري)">
              <input className="input" value={notes} onChange={e => setNotes(e.target.value)} maxLength={300} disabled={busy} />
            </Field>
          </div>
          {preview ? (
            <div className="preview-box">
              <strong>الأثر قبل الاعتماد</strong>
              {preview.errors?.length ? (
                <div className="inline-error" role="alert"><span>!</span><div>{preview.errors.map((e, i) => <div key={i}>{e.message}</div>)}</div></div>
              ) : <span className="diff-ok">المدخلات صالحة للاعتماد</span>}
              <div className="detail-grid">
                <div className="detail-box"><span>الكسر عيار {karat} بعد الصهر</span><strong className="ltr">{fmtWeight(preview.scrapAfterMg)} غ</strong><span className="muted" style={{ fontSize: 12 }}>قبل: <span className="ltr">{fmtWeight(preview.scrapBeforeMg)}</span> غ</span></div>
                <div className="detail-box"><span>الخالص 24 بعد الصهر</span><strong className="ltr">{fmtWeight(preview.pureAfterMg)} غ</strong><span className="muted" style={{ fontSize: 12 }}>قبل: <span className="ltr">{fmtWeight(preview.pureBeforeMg)}</span> غ</span></div>
                <div className="detail-box"><span>الناتج المتوقع</span><strong className="ltr">{fmtWeight(preview.expectedOutputMg)} غ</strong><span className="muted" style={{ fontSize: 12 }}>فاقد العيار: <span className="ltr">{fmtWeight(preview.expectedLossMg)}</span> غ</span></div>
                <div className="detail-box"><span>الفقد</span><strong className={`ltr ${preview.lossMg > 0 ? 'diff-bad' : 'diff-ok'}`}>{fmtWeight(preview.lossMg)} غ</strong><span className="muted" style={{ fontSize: 12 }}>مدخل <span className="ltr">{fmtWeight(preview.inputMg)}</span> ← ناتج <span className="ltr">{fmtWeight(preview.outputMg)}</span></span></div>
              </div>
            </div>
          ) : null}
          <div className="row">
            <button className="btn btn-primary" disabled={busy || (preview && !preview.valid)}>{busy ? 'جارٍ الاعتماد…' : 'اعتماد الصهر'}</button>
            <span className="muted" style={{ fontSize: 12 }}>الفاقد المتوقع من العيار: <span className="ltr">{fmtWeight(expectedLossMg)}</span> غ</span>
          </div>
        </div>
      </form>
      <aside className="panel">
        <div className="panel-head"><h2>قواعد الصهر</h2></div>
        <div className="panel-body stack-sm">
          <div className="preview-box"><strong>الناتج من العيار</strong><span className="muted">كسر عيار 21 لا ينتج أكثر من 21/24 من وزنه ذهباً خالصاً. تجاوز ذلك يعني أن العيار المُدخل غير صحيح.</span></div>
          <div className="preview-box"><strong>الرصيد لكل عيار</strong><span className="muted">يُصهر رصيد العيار المختار فقط، ولا يُخصم من عيار آخر.</span></div>
          <div className="preview-box"><strong>الفاقد موثّق</strong><span className="muted">فاقد العيار (شوائب) يُسجَّل تلقائياً، وأي فاقد زائد يحتاج سبباً ويُحفظ مع تفاصيل الصهر في قاعدة البيانات.</span></div>
          <div className="preview-box"><strong>الوجهة دائماً خالص 24</strong><span className="muted">لا يوزّع الناتج على المصاغ أو الكسر؛ يبقى في الخالص 24 حتى يُستخدم في التسديد.</span></div>
        </div>
      </aside>
    </div>
  )
}

function Containers({ state, onDone }) {
  const toast = useToast()
  const [code, setCode] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  async function submit(event) {
    event.preventDefault(); setError(null)
    const clean = code.trim().toUpperCase()
    if (!/^[A-Z0-9-]{2,24}$/.test(clean)) { setError({ message: 'رمز الحاوية: أحرف لاتينية وأرقام و - فقط (2 إلى 24)' }); return }
    setBusy(true)
    try {
      await ipc('scrap', 'addContainer', { code: clean })
      toast.success(`أُضيفت الحاوية ${clean}`)
      setCode(''); await onDone()
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  return (
    <div className="split-list">
      <form className="panel" onSubmit={submit}>
        <div className="panel-head"><h2>إضافة حاوية كسر</h2><span className="muted">{state.containers.filter(c => c.active).length} حاوية نشطة</span></div>
        <div className="panel-body stack-sm">
          <InlineError error={error} />
          <Field label="رمز الحاوية" required hint="أحرف لاتينية كبيرة وأرقام وشرطة، مثال: BAG-1 أو SCRAP-A">
            <input className="input ltr" dir="ltr" value={code} onChange={e => setCode(e.target.value.toUpperCase())} maxLength={24} disabled={busy} placeholder="BAG-1" />
          </Field>
          <div className="row">
            <button className="btn btn-primary" disabled={busy || !code.trim()}>{busy ? 'جارٍ الإضافة…' : 'إضافة الحاوية'}</button>
            <span className="muted" style={{ fontSize: 12 }}>تُستخدم الحاويات عند جرد الكسر لوزن محتوى كل حاوية ومقارنته بالرصيد.</span>
          </div>
        </div>
      </form>
      <section className="panel">
        <div className="panel-head"><h2>الحاويات</h2></div>
        <div className="panel-body flush">
          {state.containers.length === 0 ? <EmptyState icon="◇" title="لا توجد حاويات" hint="أضف حاوية أولاً لتظهر هنا." /> : (
            <table className="table table-compact">
              <thead><tr><th>الرمز</th><th>الحالة</th><th>تاريخ الإضافة</th></tr></thead>
              <tbody>
                {state.containers.map(c => (
                  <tr key={c.id}><td><span className="code-chip">{c.code}</span></td><td>{c.active ? <span className="pill pill-success">نشطة</span> : <span className="pill pill-muted">معطّلة</span>}</td><td className="ltr">{fmtDateTime(c.createdAt)}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  )
}
