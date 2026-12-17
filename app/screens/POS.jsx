'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ipc, fmtWeight, fmtIqd, newKey, isPrivate, cleanIqdInput } from '../lib/api'
import { PageHeader, EmptyState, InlineError, Modal, PriceInput, useToast } from '../lib/ui'
import Icon from '../lib/icons'

import Scan from '../components/Scan'

const DRAFT_KEY = 'siyagha.pos.draft'

// MOB-04: an attempt whose confirmation may not have arrived. Kept in module
// memory only — never in phone storage (MOB-05) — so it survives returning to
// the login screen within the same session and is resolved from the computer
// right after re-entry. Nothing is auto-posted on reconnect.
let pendingAttempt = null

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function loadDraft(actorId) {
  if(typeof location==='undefined'||location.protocol==='https:')return null
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (parsed && parsed.actorId===actorId && Array.isArray(parsed.lines)) return parsed
  } catch { /* ignore */ }
  return null
}

export default function POS({ actor, params, navigate, embedded }) {
  const toast = useToast()
  const restored = useRef(loadDraft(actor.id)).current
  const [lines, setLines] = useState(restored?.lines || [])
  const [manual,setManual]=useState(false)
  const [mobile,setMobile]=useState(false)
  useEffect(()=>setMobile(location.protocol==='https:'),[])
  const [barcode, setBarcode] = useState('')
  const [results, setResults] = useState([])
  const [lookupError, setLookupError] = useState(null)
  const [scanning, setScanning] = useState(false)
  const [focusKey, setFocusKey] = useState(restored?.focusKey || null)
  const [reviewMode, setReviewMode] = useState(Boolean(restored?.reviewMode))
  const [reviewOpen, setReviewOpen] = useState(false)
  const [error, setError] = useState(null)
  const [stocktakeOpen, setStocktakeOpen] = useState(false)
  // idle → posting → verifying → pending. posting/verifying lock the whole
  // screen; pending keeps the cart as a read-only draft until the computer
  // confirms, and the same idempotency key is reused for every retry.
  const [phase, setPhase] = useState('idle')
  const [online, setOnline] = useState(true)
  const [resetToken, setResetToken] = useState(0)
  useEffect(() => {
    const update = () => setOnline(navigator.onLine)
    update()
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update) }
  }, [])
  const busy = phase === 'posting' || phase === 'verifying'
  const editLock = busy || phase === 'pending'
  const scanRef = useRef(null)
  const priceRefs = useRef(new Map())
  const keyRef = useRef(restored?.key || newKey())
  const handledParam = useRef(false)

  const resetKey = useCallback(() => { keyRef.current = newKey() }, [])

  useEffect(() => {
    try {
      if (location.protocol==='https:')return
      if (lines.length) sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ actorId:actor.id, lines, focusKey, reviewMode, key: keyRef.current }))
      else sessionStorage.removeItem(DRAFT_KEY)
    } catch { /* ignore */ }
  }, [lines, focusKey, reviewMode])

  useEffect(() => { scanRef.current?.focus() }, [])

  useEffect(() => {
    if (!focusKey) return
    const target = priceRefs.current.get(focusKey)
    if (target) {
      target.focus()
      target.select?.()
    }
    setFocusKey(null)
  }, [focusKey])

  const focusScan = useCallback(() => { setTimeout(() => scanRef.current?.focus(), 0) }, [])

  const addItem = useCallback(item => {
    setLookupError(null)
    setManual(false)
    setResults([])
    setBarcode('')
    setLines(prev => {
      if (prev.some(line => line.item.itemId === item.itemId)) {
        toast.warn(`القطعة ${item.itemCode || item.code} مضافة إلى البيع بالفعل`)
        setFocusKey(prev.find(line => line.item.itemId === item.itemId)?.uid || null)
        resetKey()
        return prev
      }
      if (!item.available) {
        toast.error(`القطعة ${item.itemCode || item.code} غير متاحة للبيع (${item.status === 'SOLD' ? 'مباعة' : 'غير متاحة'})`)
        return prev
      }
      const uid = newKey()
      setFocusKey(uid)
      resetKey()
      return [...prev, { uid, item, finalIqd: '' }]
    })
  }, [resetKey, toast])

  const lookup = useCallback(async raw => {
    const code = String(raw || '').trim()
    if (!code) return
    setScanning(true)
    setLookupError(null)
    setResults([])
    try {
      const item = await ipc('barcode', 'resolve', { barcode: code })
      addItem(item)
    } catch (e) {
      if (e.code === 'NOT_FOUND' && location.protocol!=='https:') {
        try {
          const found = await ipc('inventory', 'list', { search: code, status: 'AVAILABLE', pageSize: 8 })
          if (found.rows.length === 1) addItem(found.rows[0])
          else if (found.rows.length > 1) { setManual(true); setResults(found.rows); setLookupError({ message: `لا يوجد باركود مطابق تماماً. اختر القطعة من النتائج.` }) }
          else { setLookupError({ message: `لم يُعثر على قطعة بالباركود أو البحث: ${code}` }); setBarcode('') }
        } catch (inner) { setLookupError(inner) }
      } else setLookupError(e)
    } finally {
      setScanning(false)
    }
  }, [addItem, focusScan])

  useEffect(() => {
    if (params?.barcode && !handledParam.current) {
      handledParam.current = true
      lookup(params.barcode)
    }
  }, [params, lookup])

  // An open stocktake session freezes inventory postings on the server
  // (services/sales.cjs → assertNoStocktake). The check is best-effort: roles
  // without a stocktake permission simply never get the notice.
  useEffect(() => {
    let cancelled = false
    ipc('stocktake', 'list')
      .then(rows => {
        if (cancelled) return
        const open = Array.isArray(rows) && rows.some(row => row.open || ['ACTIVE', 'PAUSED', 'REVIEW'].includes(row.status))
        setStocktakeOpen(open)
      })
      .catch(() => { /* الجرد غير متاح لهذا الدور */ })
    return () => { cancelled = true }
  }, [])

  // MOB-04: an attempt whose confirmation was lost before leaving the selling
  // screen is resolved from the computer right after re-entry. The pending key
  // lives in memory only, so a reload clears it — nothing is auto-posted.
  useEffect(() => {
    if (!pendingAttempt) return
    const key = pendingAttempt.key
    setPhase('verifying')
    ipc('sales', 'status', { key })
      .then(res => {
        if (pendingAttempt?.key !== key) return
        if (res.found) succeedSale(res.sale)
        else { pendingAttempt = null; setPhase('idle') }
      })
      .catch(() => setPhase('pending'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function setPrice(uid, value) {
    setLines(prev => prev.map(line => line.uid === uid ? { ...line, finalIqd: value } : line))
    resetKey()
  }

  function removeLine(uid) {
    setLines(prev => prev.filter(line => line.uid !== uid))
    resetKey()
    setResetToken(token => token + 1)
  }

  function clearAll() {
    setLines([]); setFocusKey(null); resetKey()
    sessionStorage.removeItem(DRAFT_KEY)
    setResetToken(token => token + 1)
    focusScan()
  }

  const totalIqd = lines.reduce((sum, line) => sum + (Number(line.finalIqd) || 0), 0)
  const totalWeightMg = lines.reduce((sum, line) => sum + Number(line.item.netMg || 0), 0)
  const pricedCount = lines.filter(line => Number(line.finalIqd) > 0).length
  const allPriced = lines.length > 0 && pricedCount === lines.length
  const missingPriceCount = lines.length - pricedCount

  // Weight per karat — the prototype only lists a karat that is not the whole set.
  const karatGroups = []
  for (const line of lines) {
    const karat = line.item?.karat
    const weight = Number(line.item?.netMg || 0)
    const group = karatGroups.find(entry => entry.karat === karat)
    if (group) { group.count += 1; group.weightMg += weight }
    else karatGroups.push({ karat, count: 1, weightMg: weight })
  }
  karatGroups.sort((a, b) => (a.karat || 0) - (b.karat || 0))

  // Why the sale cannot be committed yet — same order as the V0.7 prototype.
  function commitReason() {
    if (!online) return 'لا اتصال بحاسوب المحل · السلة مسودة مؤقتة'
    if (stocktakeOpen) return 'البيع متوقف أثناء الجرد'
    if (isPrivate()) return 'أظهر الأرصدة لإتمام البيع'
    if (lines.some(line => line.item && line.item.available === false)) return 'أزل القطع غير المتاحة'
    if (missingPriceCount > 0) return `بانتظار السعر · ${missingPriceCount} قطعة`
    if (lines.length > 0 && !Number.isSafeInteger(totalIqd)) return 'تحقق من المبالغ'
    return ''
  }

  const reason = commitReason()

  function validationMessage() {
    if (!lines.length) return 'أضف قطعة واحدة على الأقل قبل إتمام البيع.'
    const missing = lines.find(line => !(Number(line.finalIqd) > 0))
    if (missing) return `أدخل سعراً نهائياً صحيحاً للقطعة ${missing.item.itemCode || missing.item.code}.`
    return null
  }

  function succeedSale(res) {
    setLines([]); setFocusKey(null); setReviewOpen(false)
    sessionStorage.removeItem(DRAFT_KEY)
    keyRef.current = newKey()
    pendingAttempt = null
    setPhase('idle')
    setResetToken(token => token + 1)
    toast.success(`تم اعتماد البيع ${res.number} بمبلغ ${fmtIqd(res.totalIqd)}`)
    focusScan()
  }

  // MOB-04: the response was lost — ask the computer by the same key before any
  // retry. found → the original sale is returned, never a duplicate; not found
  // after the attempts → the cart stays as a pending draft for a manual retry.
  async function verifyPending() {
    const key = keyRef.current
    for (let attempt = 0; attempt < 4; attempt++) {
      if (keyRef.current !== key) { setPhase('idle'); return }
      try {
        const res = await ipc('sales', 'status', { key })
        if (keyRef.current !== key) { setPhase('idle'); return }
        if (res.found) { succeedSale(res.sale); return }
        if (!navigator.onLine) break
        await sleep(2000)
      } catch { break }
    }
    setPhase('pending')
  }

  async function postSale() {
    setError(null)
    const problem = validationMessage()
    if (problem) { setError({ message: problem }); setReviewOpen(false); return }
    setPhase('posting')
    const key = keyRef.current
    const payload = lines.map(line => ({ itemId: line.item.itemId, finalIqd: Number(line.finalIqd), version: line.item.version }))
    pendingAttempt = { key }
    try {
      const res = await ipc('sales', 'post', { key, lines: payload })
      succeedSale(res)
    } catch (e) {
      setReviewOpen(false)
      if (e?.retryable) {
        toast.info('لم يصل التأكيد. جارٍ التحقق من نتيجة البيع…')
        await verifyPending()
      } else {
        pendingAttempt = null
        setPhase('idle')
        setError(e)
        toast.error(e.message)
      }
    }
  }

  function requestPost() {
    setError(null)
    if (phase === 'pending') {
      if (navigator.onLine) postSale()
      else setError({ message: 'لا اتصال بحاسوب المحل. تحقق من الشبكة ثم أعد المحاولة.' })
      return
    }
    const problem = commitReason() || validationMessage()
    if (problem) { setError({ message: problem }); return }
    postSale()
  }

  function onScanKey(event) {
    if (event.key === 'Enter') {
      // Scanner suffix: only resolve the item; never post a sale from this Enter.
      event.preventDefault()
      lookup(barcode)
    } else if (event.key === 'Escape') {
      setBarcode(''); setLookupError(null); setResults([])
    }
  }

  function onPriceKey(event, line) {
    if (event.key === 'Enter') {
      event.preventDefault()
      if (Number(line.finalIqd) > 0) focusScan()
    } else if (event.key === 'Escape') {
      event.preventDefault(); focusScan()
    }
  }

  // Ctrl+Enter posts the sale from anywhere on the screen (F2 opens POS, Ctrl+Enter approves).
  useEffect(() => {
    function onKey(event) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key !== 'Enter') return
      if (busy || reviewOpen || manual) return
      event.preventDefault()
      requestPost()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  return (
    <div>
      {embedded ? null : (
        <PageHeader
          title="نقطة البيع"
          subtitle="امسح الباركود أو ابحث، ثم أدخل السعر النهائي لكل قطعة بالدينار. البيع متعدد القطع ويُعتمد مرة واحدة."
          actions={
            <>
              <label className="checkbox">
                <input type="checkbox" checked={reviewMode} onChange={e => setReviewMode(e.target.checked)} />
                مراجعة قبل الاعتماد
              </label>
              {lines.length ? <button className="btn btn-ghost btn-sm" onClick={clearAll} disabled={editLock}>إفراغ السلة</button> : null}
            </>
          }
        />
      )}

      <div className="pos7">
        <div className="pos-left">
          <form className="panel sale-scan" onSubmit={event=>{event.preventDefault();if(!editLock&&!scanning)lookup(barcode)}}>
            <label className="scan-box">
              <Icon name="scan"/>
              <input ref={scanRef} value={barcode} onChange={event=>setBarcode(event.target.value)}
                onKeyDown={event=>{if(event.key==='Escape')onScanKey(event)}}
                placeholder="امسح الباركود أو اكتب الرمز" aria-label="باركود القطعة"
                autoComplete="off" spellCheck={false} dir="ltr" disabled={editLock}/>
              <kbd>Enter</kbd>
            </label>
            <button className="btn btn-primary" type="submit" disabled={editLock||scanning}>إضافة</button>
            <button className="btn btn-secondary" type="button" disabled={editLock||scanning}
              onClick={async()=>{
                setManual(true);setLookupError(null);setResults([])
                if(location.protocol==='https:')return
                try{setResults((await ipc('inventory','list',{status:'AVAILABLE',pageSize:40})).rows)}
                catch(e){setLookupError(e)}
              }}><Icon name="box"/> اختيار يدوي</button>
            {mobile && <Scan disabled={editLock} onCode={lookup} resetToken={resetToken}/>}
          </form>
          {lookupError && !manual && <InlineError error={lookupError}/>}
          <section className="panel sale-list">
            {lines.length>0 ? <>
              <div className="sale-row sale-titles"><span>القطعة</span><span>العيار</span><span>الصافي (غ)</span><span>السعر النهائي (د.ع)</span><span/></div>
              {[...lines].reverse().map(line=>{
                const item=line.item
                const code=item.barcode||item.itemCode||item.code
                return <div className="sale-row sale-item" key={line.uid}>
                  <div className="item-code"><strong>{item.categoryName}</strong><bdi className="code">{code}</bdi></div>
                  <span><small>عيار </small>{item.karat}</span>
                  <bdi className="num">{fmtWeight(item.netMg)}<small> غ</small></bdi>
                  <label className="price-cell">
                    <input aria-label={'سعر '+item.categoryName+' '+code+' بالدينار'} dir="ltr" inputMode="numeric"
                      autoComplete="off" placeholder="أدخل السعر" disabled={editLock} value={line.finalIqd}
                      ref={node=>{if(node)priceRefs.current.set(line.uid,node);else priceRefs.current.delete(line.uid)}}
                      onChange={event=>setPrice(line.uid,cleanIqdInput(event.target.value))}
                      onKeyDown={event=>onPriceKey(event,line)}/>
                    <span>د.ع</span>
                  </label>
                  <button type="button" className="icon-btn sale-remove" aria-label={'إزالة القطعة '+code} disabled={editLock} onClick={()=>removeLine(line.uid)}><Icon name="close"/></button>
                </div>
              })}
            </> : <div className="sale-empty"><Icon name="scan"/><h2>جاهز لمسح القطعة الأولى</h2><p>أدخل السعر ثم اضغط <kbd>Enter</kbd> لمسح القطعة التالية.</p></div>}
          </section>
        </div>
        <aside className="pos-summary stack">
          <section className="panel" id="saleSummary" aria-live="polite">
            <div className="sale-total">
              <div className="between">
                <span>{missingPriceCount ? 'مجموع القطع المسعّرة' : 'المبلغ الإجمالي'}</span>
                <span>{lines.length} قطعة</span>
              </div>
              <strong className="measure"><bdi className="num">{fmtIqd(Number.isSafeInteger(totalIqd) ? totalIqd : 0, false)}</bdi> د.ع</strong>
            </div>
            <div className="bill-inner">
              <div className="sale-weight" style={{ justifyContent: 'space-between' }}>
                <strong>صافي الوزن</strong>
                <span className="num ltr">{fmtWeight(totalWeightMg)} غ</span>
              </div>
              {karatGroups.filter(group => group.count !== lines.length).map(group => (
                <div key={group.karat} className="sale-grade">
                  <span>عيار {group.karat} · {group.count} قطعة</span>
                  <span className="num ltr">{fmtWeight(group.weightMg)} غ</span>
                </div>
              ))}
              {reason ? <div className="price-note">{reason}</div> : null}
              {phase === 'pending' ? <div className="price-note">لم يصل تأكيد الحاسوب عن آخر محاولة. تحقّق من الشبكة ثم أعد المحاولة — لن يتكرر البيع.</div> : null}
              {error ? <InlineError error={error} /> : null}
              <button type="button" className="btn btn-primary finish-sale" onClick={requestPost}
                disabled={phase === 'posting' || phase === 'verifying' || !allPriced || Boolean(reason)}>
                <Icon name="check" />
                {phase === 'posting' ? 'جارٍ اعتماد البيع…' : phase === 'verifying' ? 'جارٍ التحقق…' : phase === 'pending' ? 'إعادة محاولة الاعتماد' : 'إتمام البيع'}
                <kbd>Ctrl + Enter</kbd>
              </button>
              {lines.length ? (
                <div className="row-between">
                  <button type="button" className="btn btn-ghost" onClick={() => setReviewOpen(true)} disabled={editLock || !allPriced || Boolean(reason)}>
                    <Icon name="file" /> مراجعة البيع
                  </button>
                  <button type="button" className="btn btn-ghost" style={{ color: 'var(--error)' }} onClick={clearAll} disabled={editLock}>
                    <Icon name="trash" /> تفريغ السلة
                  </button>
                </div>
              ) : null}
            </div>
          </section>
        </aside>
      </div>

      <Modal open={manual} title="اختيار قطعة" onClose={()=>{setManual(false);focusScan()}}>
        <form className="row" onSubmit={event=>{event.preventDefault();lookup(barcode)}}>
          <input className="input" aria-label="ابحث بالرمز" placeholder="ابحث بالرمز" value={barcode} onChange={event=>setBarcode(event.target.value)}/>
          <button className="btn btn-primary" disabled={scanning}>بحث</button>
        </form>
        {lookupError && <InlineError error={lookupError}/>}
        {results.map(item=><button key={item.itemId} type="button" className="btn btn-secondary" onClick={()=>addItem(item)}>
          {item.categoryName} · {item.itemCode} · عيار {item.karat} · {fmtWeight(item.netMg)} غ
        </button>)}
      </Modal>
      <Modal
        open={reviewOpen}
        title="مراجعة البيع قبل الاعتماد"
        subtitle="تأكد من القطع والأسعار النهائية. الاعتماد نهائي ويُسجَّل باسمك."
        onClose={() => setReviewOpen(false)}
        busy={busy}
        size="lg"
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setReviewOpen(false)} disabled={busy}>رجوع للتعديل</button>
            <button type="button" className="btn btn-primary" onClick={postSale} disabled={busy}>{busy ? 'جارٍ الاعتماد…' : 'اعتماد البيع'}</button>
          </>
        }
      >
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>الرمز</th><th>الصنف</th><th>العيار</th><th className="num">الصافي (غ)</th><th className="num">السعر النهائي</th></tr></thead>
            <tbody>
              {lines.map(line => (
                <tr key={line.uid}>
                  <td><span className="code-chip">{line.item.itemCode || line.item.code}</span></td>
                  <td>{line.item.categoryName}</td>
                  <td>{line.item.karat}</td>
                  <td className="num">{fmtWeight(line.item.netMg)}</td>
                  <td className="num">{fmtIqd(line.finalIqd)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot><tr><td colSpan={4}>الإجمالي ({lines.length} قطعة)</td><td className="num">{fmtIqd(totalIqd)}</td></tr></tfoot>
          </table>
        </div>
      </Modal>
    </div>
  )
}
