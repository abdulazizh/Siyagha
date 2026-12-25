'use client'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ipc, fmtWeight, fmtIqd, fmtDateTime, perm, newKey } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, Modal, Field, WeightInput, InlineError, Tabs, useAsync, useToast } from '../lib/ui'
import Icon from '../lib/icons'
import Receiving from './Receiving'
import { InventoryLabelCenter } from './Labels'
import { BarcodePreview } from '../lib/labelpreview'

// ---------------------------------------------------------------------------
// V0.7 prototype parity (siyagha-prototype-v0.7.html → inventory()).
// ---------------------------------------------------------------------------

// Karat filter options come from the settings-managed karat list (catalog).

// statusnames in the prototype.
const STATUS_TEXT = {
  AVAILABLE: 'متوفرة', SOLD: 'مباعة', REVIEW: 'قيد المراجعة', RETURNED: 'معادة للمورد', MISSING: 'مفقودة', VOID: 'ملغاة',
}
// The prototype filter row labels the held status "غير متاحة".
const STATUS_OPTIONS = [
  { value: 'AVAILABLE', label: 'متوفرة' },
  { value: 'SOLD', label: 'مباعة' },
  { value: 'REVIEW', label: 'غير متاحة' },
  { value: 'RETURNED', label: 'معادة للمورد' },
  { value: 'MISSING', label: 'مفقودة' },
  { value: 'VOID', label: 'ملغاة' },
]

const MOVEMENT_LABELS = {
  RECEIPT: 'استلام', OPENING: 'رصيد افتتاحي', SALE: 'بيع', SUPPLIER_RETURN: 'إرجاع للمورد', ADJUSTMENT: 'تصحيح بيانات القطعة', ITEM_VOIDED: 'إلغاء قيد قطعة',
  REVERSAL_SALE: 'عكس بيع', REVERSAL_RECEIPT: 'عكس استلام', PURE_RECEIPT: 'إدخال خالص', MELT: 'صهر', SCRAP: 'كسر',
}

function statusTone(status) {
  if (status === 'AVAILABLE') return 'positive'
  if (status === 'MISSING') return 'negative'
  return 'muted'
}

export default function Inventory({ actor, params, navigate }) {
  const toast = useToast()
  const [filters, setFilters] = useState({
    search: params?.search || '', karat: params?.karat || '', categoryId: params?.categoryId || '',
    status: params?.status || 'AVAILABLE', page: 1,
  })
  const [applied, setApplied] = useState(filters)
  const [cardId, setCardId] = useState(null)
  const catalog = useAsync(() => ipc('settings', 'catalog'), [])
  const karatOptions = (catalog.data?.karats || []).filter(k => k.active).map(k => k.karat)
  const list = useAsync(() => ipc('inventory', 'list', {
    search: applied.search || undefined, karat: applied.karat || undefined, categoryId: applied.categoryId || undefined,
    status: applied.status, page: applied.page, pageSize: 50,
  }), [applied])
  const searchRef = useRef(null)

  const canReceive = perm(actor, 'receipt.create') || perm(actor, 'receipt.post') || perm(actor, 'receipt.fee')
  const canAudit = perm(actor, 'audit.view') || perm(actor, 'stocktake.manage')
  const isOwner = perm(actor, 'settings.manage')

  // Same tabs, same order and same labels as the V0.7 prototype.
  const tabs = useMemo(() => {
    const next = [{ id: 'items', label: 'القطع الذهبية' }]
    if (canReceive) next.push({ id: 'receive', label: 'استلام ذهب' }, { id: 'batches', label: 'وجبات الاستلام' })
    if (canAudit) next.push({ id: 'labels', label: 'مركز الباركود' })
    if (isOwner) next.push({ id: 'import', label: 'المخزون الافتتاحي' })
    return next
  }, [canReceive, canAudit, isOwner])

  const requestedTab = params?.tab === 'receiving' ? 'receive' : params?.tab
  const activeTab = tabs.some(tab => tab.id === requestedTab) ? requestedTab : 'items'

  useEffect(() => {
    if (params?.search && searchRef.current) searchRef.current.focus()
  }, [])

  useEffect(()=>{
    const timer=setTimeout(()=>setApplied(prev=>prev.search===filters.search?prev:{...prev,search:filters.search,page:1}),180)
    return ()=>clearTimeout(timer)
  },[filters.search])

  function setFilter(key, value) {
    const next = { ...filters, [key]: value, page: 1 }
    setFilters(next)
    setApplied(next)
  }
  function goPage(page) { setApplied(prev => ({ ...prev, page })) }
  function goTab(tab) {
    navigate('inventory', {
      tab,
      search: applied.search || undefined,
      karat: applied.karat || undefined,
      categoryId: applied.categoryId || undefined,
      status: applied.status || undefined,
    })
  }

  const rows = list.data?.rows || []
  const totals = list.data?.totals
  const canPrint = perm(actor, 'labels.print')
  const canExport = perm(actor, 'reports.export')

  async function exportCsv() {
    try {
      const res = await ipc('reports', 'export', {
        type: 'inventory', format: 'csv', search: applied.search,
        status: applied.status || undefined,
        karat: applied.karat || undefined,
        categoryId: applied.categoryId || undefined,
      })
      if (!res || res.canceled) return
      toast.success('تم تصدير ' + (res.rows ?? 0) + ' قطعة إلى ' + (res.filePath || 'الملف'))
    } catch (e) {
      toast.error('تعذّر تصدير CSV: ' + (e?.message || 'خطأ غير متوقع'))
    }
  }

  return (
    <div className="inventory-v07">
      <PageHeader title="المخزون" actions={activeTab !== 'receive' && canReceive ?
        <button className="btn btn-primary" onClick={()=>goTab('receive')}><Icon name="plus"/> استلام ذهب</button> : null}/>
      <Tabs tabs={tabs} active={activeTab} onChange={goTab}/>

      {activeTab === 'items' ? (
        <section className="panel inventory-panel">
          <div className="toolbar inventory-toolbar">
            <input ref={searchRef} id="invSearch" className="input" placeholder="ابحث بالباركود أو الصنف أو المنشأ"
              value={filters.search} onChange={e=>setFilters({...filters,search:e.target.value})} aria-label="بحث المخزون"/>
            <select id="filterCategory" className="select" value={filters.categoryId} onChange={e=>setFilter('categoryId',e.target.value)} aria-label="الصنف">
              <option value="">كل الأصناف</option>
              {(catalog.data?.categories||[]).filter(c=>c.active).map(c=><option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <select id="filterK" className="select" value={filters.karat} onChange={e=>setFilter('karat',e.target.value)} aria-label="العيار">
              <option value="">كل العيارات</option>
              {karatOptions.map(karat=><option key={karat} value={karat}>{karat}</option>)}
            </select>
            <select id="filterStatus" className="select" value={filters.status} onChange={e=>setFilter('status',e.target.value)} aria-label="حالة القطعة">
              <option value="ALL">كل الحالات</option>
              {STATUS_OPTIONS.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
            {canExport ? <button className="btn btn-secondary" onClick={exportCsv}><Icon name="download"/> تصدير CSV</button> : null}
          </div>

          <div id="invResults">
            {isOwner && totals ? <div className="result-totals" aria-live="polite">
              <span>عدد القطع <bdi>{totals.count}</bdi></span>
              <span>صافي الوزن <span><bdi>{fmtWeight(totals.netMg)}</bdi> غ</span></span>
              {['ALL','AVAILABLE'].includes(applied.status) ? <span>بانتظار طباعة الملصق <bdi>{totals.awaitingPrint}</bdi></span> : null}
            </div> : null}

            {list.loading && !list.data ? <LoadingState/> : list.error && !list.data ? <ErrorState error={list.error} onRetry={list.reload}/> :
             !rows.length ? <EmptyState title="لا توجد قطع مطابقة" hint="غيّر الصنف أو العيار أو الحالة أو نص البحث"/> :
              <div className="table-wrap"><table className="table inventory-table">
                <thead><tr>{['الباركود','الصنف','العيار','الصافي (غ)','الإجمالي (غ)','الأحجار (غ)','المنشأ','الحالة'].map(title=><th scope="col" key={title}>{title}</th>)}</tr></thead>
                <tbody>{rows.map(row=><tr key={row.itemId} className="clickrow" tabIndex={0}
                    onClick={()=>setCardId(row.itemId)}
                    onKeyDown={event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();setCardId(row.itemId)}}}>
                  <td><span className="code">{row.primaryBarcode||row.itemCode}</span></td>
                  <td>{row.categoryName}</td><td><bdi>{row.karat}</bdi></td><td><bdi className="num inv-net">{fmtWeight(row.netMg)}</bdi></td>
                  <td><bdi>{fmtWeight(row.grossMg)}</bdi></td><td><bdi>{fmtWeight(row.otherMg)}</bdi></td>
                  <td>{row.countryName||'—'}</td>
                  <td><span className={`status ${statusTone(row.status)}`}>{STATUS_TEXT[row.status]||row.status}</span></td>
                </tr>)}</tbody>
              </table></div>}
          </div>

          {(applied.page>1||list.data?.hasNext) ? <div className="row inventory-pagination">
            <button className="btn btn-secondary btn-sm" disabled={applied.page<=1} onClick={()=>goPage(applied.page-1)}>السابق</button>
            <bdi>{applied.page}</bdi>
            <button className="btn btn-secondary btn-sm" disabled={!list.data?.hasNext} onClick={()=>goPage(applied.page+1)}>التالي</button>
          </div> : null}
        </section>
      ) : null}

      {activeTab === 'receive' ? <Receiving actor={actor} params={params} navigate={navigate} embedded/> : null}
      {activeTab === 'batches' ? <BatchesPanel navigate={navigate}/> : null}
      {activeTab === 'labels' ? <InventoryLabelCenter actor={actor} navigate={navigate}/> : null}
      {activeTab === 'import' ? <OpeningImportPanel navigate={navigate}/> : null}

      {cardId ? (
        <ItemCardModal
          itemId={cardId}
          actor={actor}
          catalog={catalog}
          onClose={() => setCardId(null)}
          onChanged={list.reload}
          onPrint={canPrint ? () => { setCardId(null); navigate('labels', { itemIds: [cardId] }) } : null}
          onSell={() => { setCardId(null); navigate('sales', { tab: 'pos', barcode: rows.find(row=>row.itemId===cardId)?.primaryBarcode || rows.find(row=>row.itemId===cardId)?.itemCode }) }}
        />
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Batches — «وجبات الاستلام» (prototype: db.draft banner + logTable).
// ---------------------------------------------------------------------------
function BatchesPanel({ navigate }) {
  const batches = useAsync(() => ipc('receiving','list'), [])
  const all = batches.data || []
  const drafts = all.filter(row => row.status === 'DRAFT')
  const posted = all.filter(row => row.status === 'POSTED')
  const openReceipt = id => navigate('inventory', { tab: 'receive', receiptId: id })
  return <section className="panel inventory-panel">
    {drafts.map(row=><div className="sectionhead between" key={row.id}>
      <span>مسودة غير معتمدة — {row.totals?.count||0} قطعة</span>
      <button className="btn btn-secondary" onClick={()=>openReceipt(row.id)}>متابعة</button>
    </div>)}
    {batches.loading && !batches.data ? <LoadingState/> : batches.error && !batches.data ?
      <ErrorState error={batches.error} onRetry={batches.reload}/> : !posted.length ?
      <EmptyState title="لا توجد حركات مسجّلة"/> :
      <div className="table-wrap"><table className="table inventory-table">
        <thead><tr>{['العملية','المرجع','التوقيت','العيار','القطع','الوزن أو المبلغ','الحالة'].map(title=><th scope="col" key={title}>{title}</th>)}</tr></thead>
        <tbody>{posted.map(row=><tr key={row.id} className="clickrow" tabIndex={0} onClick={()=>openReceipt(row.id)}
            onKeyDown={event=>{if(event.key==='Enter')openReceipt(row.id)}}>
          <td><span className="code">{row.dealType==='OPENING'?'رصيد افتتاحي':'استلام ذهب'}</span></td>
          <td><bdi>{row.number}</bdi></td><td>{fmtDateTime(row.postedAt||row.createdAt)}</td>
          <td>{[21,24].filter(k=>row.totals?.byKarat?.[k]?.count).join('، ')||'—'}</td>
          <td>{row.totals?.count||0}</td><td><bdi>{fmtWeight(row.totals?.netMg||0)}</bdi> غ</td>
          <td><span className={`status ${row.status==='POSTED'?'positive':'muted'}`}>{row.status==='POSTED'?'معتمدة':row.status}</span></td>
        </tr>)}</tbody>
      </table></div>}
  </section>
}

// ---------------------------------------------------------------------------
// Opening stock — owner only (prototype: «المخزون الافتتاحي»).
// ---------------------------------------------------------------------------
function OpeningImportPanel({ navigate }) {
  const toast = useToast()
  const [text, setText] = useState('')
  const [preview, setPreview] = useState(null)
  const [pick, setPick] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const catalog = useAsync(() => ipc('settings', 'catalog'), [])
  const categories = useMemo(() => (catalog.data?.categories || []).filter(c => c.active), [catalog.data])
  const karatOptions = (catalog.data?.karats || []).filter(k => k.active).map(k => k.karat)

  function parseRows(raw) {
    return String(raw || '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .map((line, index) => {
        const cells = (line.includes('\t') ? line.split('\t') : line.split(',')).map(cell => String(cell ?? '').trim())
        const [barcode = '', category = '', karat = '', gross = '', other = '', origin = ''] = cells
        return {
          lineNo: index + 1,
          externalBarcode: barcode || null,
          categoryName: category,
          karat: Number(karat),
          grossText: gross,
          otherText: other === '' ? '0' : other,
          origin,
        }
      })
  }

  function validate(rows) {
    const problems = []
    const checked = rows.map(row => {
      const issues = []
      const category = categories.find(item => item.name === row.categoryName) || null
      if (!row.categoryName) issues.push('الصنف مطلوب')
      else if (!category) issues.push('صنف غير معروف: ' + row.categoryName)
      if (!karatOptions.includes(row.karat)) issues.push('عيار غير مفعّل: ' + row.karat)
      const gross = Number(row.grossText)
      if (!row.grossText || Number.isNaN(gross) || gross <= 0) issues.push('الوزن الإجمالي مطلوب')
      const other = Number(row.otherText)
      if (Number.isNaN(other) || other < 0) issues.push('وزن الأحجار غير صالح')
      else if (!Number.isNaN(gross) && gross > 0 && other >= gross) issues.push('وزن الأحجار يجب أن يكون أقل من الوزن الإجمالي')
      if (row.externalBarcode && !/^[A-Za-z0-9._-]{1,48}$/.test(row.externalBarcode)) issues.push('الباركود الخارجي يحتوي محارف غير مسموحة')
      if (issues.length) problems.push({ lineNo: row.lineNo, message: issues.join('؛ ') })
      return { ...row, category, issues }
    })
    return { rows: checked, problems }
  }

  function previewRows() {
    setError(null)
    const rows = parseRows(text)
    if (!rows.length) { setPreview(null); setError({ message: 'أدخل صفاً واحداً على الأقل' }); return }
    const result = validate(rows)
    setPreview(result)
    if (result.problems.length) setError({ message: 'يوجد ' + result.problems.length + ' صف يحتاج تصحيحاً قبل الاعتماد' })
  }

  async function commitOpening() {
    setError(null)
    const rows = parseRows(text)
    if (!rows.length) { setError({ message: 'أدخل صفاً واحداً على الأقل' }); return }
    const result = validate(rows)
    setPreview(result)
    if (result.problems.length) { setError({ message: 'يوجد ' + result.problems.length + ' صف يحتاج تصحيحاً قبل الاعتماد' }); return }
    setBusy(true)
    let draft = null
    try {
      draft = await ipc('receiving', 'create', { dealType: 'OPENING', notes: 'مخزون افتتاحي' })
      for (const row of result.rows) {
        await ipc('receiving', 'addLine', {
          id: draft.id,
          categoryId: row.category.id,
          karat: row.karat,
          grossText: row.grossText,
          otherText: row.otherText,
          externalBarcode: row.externalBarcode || undefined,
          notes: row.origin ? 'المنشأ: ' + row.origin : undefined,
        })
      }
      toast.success('أُنشئت الوجبة الافتتاحية ' + draft.number + '. راجعها في «استلام ذهب» ثم اعتمدها.')
      setText(''); setPreview(null)
      navigate('inventory', { tab: 'receive', receiptId: draft.id })
    } catch (e) {
      const reason = e?.message || 'خطأ غير متوقع'
      setError({ message: draft ? 'أُنشئت الوجبة ' + draft.number + ' لكن تعذّر إكمال الأسطر: ' + reason : reason })
    } finally { setBusy(false) }
  }

  async function pickXlsx() {
    setError(null)
    setBusy(true)
    try {
      const res = await ipc('receiving', 'pickImport')
      if (!res || res.canceled) { setPick(null); return }
      setPick({ fileName: res.fileName, rows: res.rows || [], errors: res.errors || [] })
      if ((res.errors || []).length) setError({ message: 'الملف ' + res.fileName + ' يحتوي ' + res.errors.length + ' صف غير صالح' })
    } catch (e) {
      setError({ message: e?.message || 'تعذّرت قراءة الملف' })
    } finally { setBusy(false) }
  }

  return (
    <section className="panel inventory-panel">
      <div className="panel-body stack inventory-pad">
        <h2>إدخال مخزون افتتاحي</h2>
        <p className="muted">كل صف يمثل قطعة واحدة. يمكن لصق صفوف من Excel مفصولة بعلامات تبويب أو استخدام CSV بسيط. لا ينشئ الاستيراد ديناً على المورد.</p>
        <Field label="الترتيب: الباركود، الصنف، العيار، الوزن الإجمالي، الأحجار، المنشأ" hint="العيار 21 أو 24 فقط، والصنف يجب أن يطابق أحد أصناف المحل.">
          <textarea className="textarea" dir="ltr" rows={7} value={text} onChange={e => setText(e.target.value)} disabled={busy}
            placeholder={",خاتم,21,5.75,0,تركيا\n,سوار,21,12.5,0,العراق"} />
        </Field>
        <InlineError error={error} />
        <button type="button" className="btn btn-primary" onClick={previewRows} disabled={busy}>معاينة الصفوف</button>
        <div className="row">
          {preview?.rows.length>0 && !preview.problems.length && <button type="button" className="btn btn-secondary" onClick={commitOpening} disabled={busy}>متابعة إلى المراجعة</button>}
          <button type="button" className="btn btn-secondary" onClick={pickXlsx} disabled={busy}><Icon name="download"/> اختيار ملف XLSX</button>
        </div>

        {preview ? (
          preview.rows.length === 0 ? <EmptyState icon="▤" title="لا توجد صفوف" /> : (
            <div className="table-wrap">
              <table className="table table-compact">
                <thead>
                  <tr><th>السطر</th><th>الباركود</th><th>الصنف</th><th>العيار</th><th className="num">الإجمالي (غ)</th><th className="num">غير الذهب (غ)</th><th>المنشأ</th><th>الملاحظات</th></tr>
                </thead>
                <tbody>
                  {preview.rows.map(row => (
                    <tr key={row.lineNo}>
                      <td className="num">{row.lineNo}</td>
                      <td>{row.externalBarcode ? <span className="code">{row.externalBarcode}</span> : '—'}</td>
                      <td>{row.categoryName || '—'}</td>
                      <td>{row.karat}</td>
                      <td className="num">{row.grossText || '—'}</td>
                      <td className="num">{row.otherText}</td>
                      <td>{row.origin || '—'}</td>
                      <td className="cell-sub">{row.issues.length ? row.issues.join('؛ ') : 'سليم'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : null}

        {pick ? (
          <div className="stack-sm">
            <div className="row-between">
              <strong>{pick.fileName}</strong>
              <span className="muted">{pick.rows.length} صف صالح · {pick.errors.length} صف مرفوض</span>
            </div>
            {pick.errors.length ? (
              <div className="preview-box">
                {pick.errors.map(item => <div key={item.rowNo} className="cell-sub">سطر {item.rowNo}: {item.message}</div>)}
              </div>
            ) : null}
            {pick.rows.length ? (
              <div className="table-wrap">
                <table className="table table-compact">
                  <thead>
                    <tr><th>السطر</th><th>الباركود</th><th>العيار</th><th className="num">الإجمالي (غ)</th><th className="num">غير الذهب (غ)</th></tr>
                  </thead>
                  <tbody>
                    {pick.rows.map(row => (
                      <tr key={row.rowNo}>
                        <td className="num">{row.rowNo}</td>
                        <td>{row.externalBarcode ? <span className="code">{row.externalBarcode}</span> : '—'}</td>
                        <td>{row.karat}</td>
                        <td className="num">{row.grossText}</td>
                        <td className="num">{row.otherText}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Item card — prototype: pieceModal(id).
// ---------------------------------------------------------------------------
function ItemCardModal({ itemId, actor, catalog, onClose, onChanged, onPrint, onSell }) {
  const toast = useToast()
  const [action, setAction] = useState(null)
  const [form, setForm] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const keyRef = useRef(null)
  const card = useAsync(() => ipc('inventory', 'get', { itemId }), [itemId])
  const data = card.data
  const canAdjust = perm(actor, 'adjustment.post')
  const categories = (catalog.data?.categories || []).filter(c => c.active || c.id === data?.categoryId)
  const countries = (catalog.data?.countries || []).filter(c => c.active || c.id === data?.countryId)
  const karats = (catalog.data?.karats || []).filter(k => k.active || k.karat === data?.karat)

  // The barcode the shop scans: the internal scannable code first, then any
  // other active scannable barcode, and the item code as the last resort.
  const primaryBarcode = (data?.barcodes || []).find(bc => bc.active && bc.scannable && bc.type === 'INTERNAL')
    || (data?.barcodes || []).find(bc => bc.active && bc.scannable)
    || null
  const displayBarcode = primaryBarcode ? primaryBarcode.value : (data?.itemCode || '')

  // One click: the card (barcode + weights + facts) goes straight to the
  // printer dialog, without passing through the label centre.
  async function printCardNow() {
    setError(null)
    setBusy(true)
    try {
      const res = await ipc('inventory', 'printCard', { itemId })
      toast.success(`فُتح حوار الطباعة لبطاقة القطعة ${res.itemCode || ''} — اختر الطابعة أو «حفظ كملف PDF».`)
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  function startAction(next) {
    setError(null)
    setAction(next)
    keyRef.current = newKey()
    setForm({
      grossText: data.gross, otherText: data.other, karat: String(data.karat), categoryId: data.categoryId,
      countryId: data.countryId || '', notes: data.notes || '', version: data.version, reason: '',
    })
  }

  async function submitChange(event) {
    event.preventDefault()
    setError(null)
    if (!form.reason.trim()) { setError({ message: 'أدخل سبب التصحيح' }); return }
    const voiding = action === 'void'
    const request = voiding
      ? { version: form.version, reason: form.reason }
      : { ...form, karat: Number(form.karat) }
    setBusy(true)
    try {
      const result = await ipc('inventory', voiding ? 'voidItem' : 'adjust', { itemId, ...request, key: keyRef.current })
      toast.success((voiding ? 'أُلغي قيد القطعة ' : 'حُفظ تعديل القطعة ') + result.itemCode + ' بموجب العملية ' + result.number)
      await card.reload()
      onChanged?.()
      setAction(null)
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  const external = (data?.barcodes || []).find(bc => bc.type === 'EXTERNAL')
  const batchNumber = data?.history?.[0]?.operationNumber || '—'
  const facts = data ? [
    ['باركود المورد', external ? external.value : '—'],
    ['بلد المنشأ', data.countryName || '—'],
    ['المورد', data.supplierName || 'مخزون افتتاحي'],
    ['وجبة الاستلام', batchNumber],
    ['تاريخ التسجيل', fmtDateTime(data.createdAt)],
    ['ملاحظات', data.notes || '—'],
  ] : []

  return (
    <Modal
      open
      variant="drawer"
      title={data ? data.categoryName + ' · ' + data.karat + 'K' : 'بطاقة القطعة'}
      onClose={() => { if (!busy) onClose() }}
      size="md"
    >
      {card.loading && !data ? <LoadingState /> : card.error && !data ? <ErrorState error={card.error} onRetry={card.reload} /> : data ? (
        <>
          <div className="between">
            <span className="code">{data.itemCode}</span>
            <span className={`status ${statusTone(data.status)}`}>{STATUS_TEXT[data.status]||data.status}</span>
          </div>

          <div className="panel pad soft-card">
            <div className="muted small">وزن الذهب الصافي</div>
            <div className="num big">{fmtWeight(data.netMg)} <span className="unit">غ</span></div>
            <div className="between small">
              <span>الإجمالي {fmtWeight(data.grossMg)} غ</span>
              <span>الأحجار {fmtWeight(data.otherMg)} غ</span>
            </div>
          </div>

          {facts.map(([label, value]) => (
            <div className="between" key={label}><span className="muted">{label}</span><b>{value}</b></div>
          ))}

          <div className="rule" />

          <div className="row">
            <button type="button" className="btn btn-primary" onClick={onSell} disabled={busy || data.status !== 'AVAILABLE'}><Icon name="scan"/> إضافة للبيع</button>
            <button type="button" className="btn btn-secondary" onClick={printCardNow} disabled={busy}><Icon name="print"/> طباعة البطاقة</button>
            {onPrint && data.status !== 'VOID' && <button type="button" className="btn btn-secondary" onClick={onPrint} disabled={busy}><Icon name="print"/> معاينة الملصق</button>}
            {canAdjust && data.status === 'AVAILABLE' && <>
              <button type="button" className="btn btn-secondary" onClick={() => startAction('edit')} disabled={busy || !catalog.data}><Icon name="edit"/> تعديل القطعة</button>
              <button type="button" className="btn btn-danger" onClick={() => startAction('void')} disabled={busy}><Icon name="close"/> إلغاء القطعة</button>
            </>}
          </div>

          {action && (
            <form className="preview-box" onSubmit={submitChange}>
              <strong>{action === 'void' ? 'إلغاء قيد القطعة المدخلة بالخطأ' : 'تعديل بيانات القطعة'}</strong>
              <InlineError error={error} />
              {action === 'void' ? (
                <div className="notice">
                  ستُستبعد القطعة من المخزون المتاح ويُعطّل باركودها، وتبقى الحركة في سجل التدقيق.
                  {data.receiptDealType === 'GOLD' && ' تُخصم حصتها المسجّلة من دين الذهب، وتبقى أجور الوجبة الإجمالية كما هي.'}
                  {data.receiptDealType === 'CASH' && ' يوثّق الإجراء تصحيح المخزون، وتُراجع أي مبالغ مسدّدة مع المورد.'}
                </div>
              ) : (
                <div className="form-grid">
                  <Field label="الصنف">
                    <select className="select" value={form.categoryId} onChange={event => setForm({ ...form, categoryId: event.target.value })} disabled={busy}>
                      {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                  </Field>
                  <Field label="العيار" hint={data.receiptDealType === 'GOLD' ? 'العيار مرتبط بدين المورد.' : undefined}>
                    <select className="select" value={form.karat} onChange={event => setForm({ ...form, karat: event.target.value })} disabled={busy || data.receiptDealType === 'GOLD'}>
                      {karats.map(k => <option key={k.id} value={String(k.karat)}>{k.name}</option>)}
                    </select>
                  </Field>
                  <Field label="الإجمالي (غ)" required>
                    <WeightInput value={form.grossText} onChange={value => setForm({ ...form, grossText: value })} disabled={busy} />
                  </Field>
                  <Field label="غير الذهب (غ)">
                    <WeightInput value={form.otherText} onChange={value => setForm({ ...form, otherText: value })} disabled={busy} />
                  </Field>
                  <Field label="بلد المنشأ">
                    <select className="select" value={form.countryId} onChange={event => setForm({ ...form, countryId: event.target.value })} disabled={busy}>
                      <option value="">غير محدد</option>
                      {countries.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                  </Field>
                  <Field label="ملاحظات">
                    <input className="input" value={form.notes} onChange={event => setForm({ ...form, notes: event.target.value })} maxLength={200} disabled={busy} />
                  </Field>
                  {data.receiptDealType === 'GOLD' && <p className="muted small span-2">يُصحّح الوزن في المخزون. لتصحيح وزن الاستلام ودين المورد، ألغِ القيد وأعد تسجيل القطعة.</p>}
                </div>
              )}
              <Field label="سبب التصحيح" required>
                <input className="input" value={form.reason} onChange={event => setForm({ ...form, reason: event.target.value })} maxLength={300} required disabled={busy} />
              </Field>
              <div className="row">
                <button className={action === 'void' ? 'btn btn-danger' : 'btn btn-primary'} disabled={busy || !form.reason.trim()}>
                  {busy ? 'جارٍ الحفظ…' : action === 'void' ? 'تأكيد إلغاء القطعة' : 'حفظ التعديل'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => setAction(null)} disabled={busy}>تراجع</button>
              </div>
            </form>
          )}

          <h3>سجل القطعة</h3>
          {data.history.length === 0 ? <span className="muted small">لا توجد حركات بعد.</span> :
            data.history.map((h, index) => (
              <div className="between small" key={index}>
                <span>{MOVEMENT_LABELS[h.movementType] || h.movementType}</span>
                <span className="code">{h.operationNumber}</span>
              </div>
            ))}

          <details className="extra-details">
            <summary>تفاصيل الباركود والمبيعات</summary>
            {displayBarcode ? (
              <div className="preview-box" style={{ textAlign: 'center' }}>
                <div style={{ width: '100%', maxWidth: 260, height: 44, margin: '0 auto' }}>
                  <BarcodePreview code={displayBarcode} heightPx={44} />
                </div>
                <div className="code ltr" style={{ marginTop: 4, fontWeight: 700 }}>{displayBarcode}</div>
                <div className="muted small">{primaryBarcode ? (primaryBarcode.type === 'INTERNAL' ? 'باركود داخلي قابل للمسح' : 'باركود المورد') : 'الرمز الداخلي — لا يوجد باركود نشط'}</div>
              </div>
            ) : null}
            {data.debt ? (
              <div className="preview-box">
                <strong>حصة القطعة من الدين</strong>
                <div className="row" style={{ gap: 18 }}>
                  <span>المصدر: <span className="ltr">{fmtWeight(data.debt.sourceNetMg)}</span> غ عيار {data.debt.sourceKarat}</span>
                  <span>الدين بعيار 24: <span className="ltr">{fmtWeight(data.debt.debt24Mg)}</span> غ</span>
                  {data.debt.cashPaid ? <span className="muted">مدفوعة نقداً</span> : null}
                </div>
              </div>
            ) : null}
            <div className="table-wrap">
              <table className="table table-compact">
                <thead><tr><th>الباركود</th><th>النوع</th><th>قابل للمسح</th><th>الحالة</th><th>ملاحظة</th></tr></thead>
                <tbody>
                  {data.barcodes.map(bc => (
                    <tr key={bc.id}>
                      <td><span className="code">{bc.value}</span></td>
                      <td>{bc.type === 'INTERNAL' ? 'داخلي' : 'خارجي'}</td>
                      <td>{bc.scannable ? 'نعم' : 'لا'}</td>
                      <td>{bc.active ? 'نشط' : 'متقاعد'}</td>
                      <td className="cell-sub">{bc.reason === 'BARCODE_CONFLICT' ? 'تعارض أو تكرار باركود' : bc.reason === 'ITEM_VOIDED' ? 'أُلغي قيد القطعة' : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data.sales.length ? (
              <div className="table-wrap">
                <table className="table table-compact">
                  <thead><tr><th>البيع</th><th>التاريخ</th><th>البائع</th><th className="num">السعر النهائي</th><th>الحالة</th></tr></thead>
                  <tbody>
                    {data.sales.map((sale, index) => (
                      <tr key={index}>
                        <td><span className="code">{sale.number}</span></td>
                        <td className="ltr">{fmtDateTime(sale.postedAt)}</td>
                        <td>{sale.sellerName}</td>
                        <td className="num">{fmtIqd(sale.finalIqd)}</td>
                        <td>{sale.reversed ? 'معكوسة' : 'معتمدة'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </details>
        </>
      ) : null}
    </Modal>
  )
}
