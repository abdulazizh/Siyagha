'use client'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ipc, fmtWeight, fmtDateTime, perm, STATUS_LABELS } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, Modal, StatusPill, Field, Tabs, useAsync, useToast } from '../lib/ui'
import Icon from '../lib/icons'

import { LabelPreview } from '../lib/labelpreview'
import LabelDesigner from './LabelDesigner'

const STATUS_OPTIONS = ['QUEUED', 'SENT', 'CONFIRMED', 'FAILED', 'UNKNOWN']


export default function Labels({ actor, params, navigate, embedded, mode }) {
  const toast = useToast()
  const canPrint = perm(actor, 'labels.print')
  const canManage = perm(actor, 'identity.manage')
  const canPickItems = perm(actor, 'inventory.view')
  const templates = useAsync(() => ipc('labels', 'templates'), [])
  const publicInfo = useAsync(() => ipc('settings', 'publicInfo'), [])
  const batches = useAsync(() => ipc('labels', 'batches', { limit: 50 }), [])

  const initialItemIds = useMemo(() => (Array.isArray(params?.itemIds) ? params.itemIds.map(String).filter(Boolean) : []), [params])
  const [tab, setTab] = useState(() => {
    if (initialItemIds.length) return 'batch'
    const wanted = params?.tab
    if (wanted === 'templates' || wanted === 'designer') return 'templates'
    if (wanted === 'batch' || wanted === 'center') return 'batch'
    return canPrint ? 'batch' : 'templates'
  })
  const canBatch = canPrint || canManage
  // "center" mode: the host screen (المخزون ← مركز الباركود) already shows the
  // page title and the tab strip, so the barcode centre renders only the print
  // area — the same shape as the V0.7 prototype's labels tab.
  const centerMode = mode === 'center'
  const activeTab = centerMode ? (canBatch ? 'batch' : 'templates') : tab

  const tabs = useMemo(() => {
    const list = []
    if (canBatch) list.push({ id: 'batch', label: 'طباعة ملصقات' })
    list.push({ id: 'templates', label: 'التصاميم' })
    if (canBatch) list.push({ id: 'batches', label: 'مهام الطباعة' })
    return list
  }, [canBatch])

  // ---- batch creation ----
  const [pickedIds, setPickedIds] = useState(initialItemIds)
  const [itemInfo, setItemInfo] = useState({})
  const [pickerSearch, setPickerSearch] = useState('')
  const [pickerResults, setPickerResults] = useState([])
  const [pickerBusy, setPickerBusy] = useState(false)
  const [copies, setCopies] = useState('1')
  const [templateId, setTemplateId] = useState('')
  const [batch, setBatch] = useState(null)
  const [creating, setCreating] = useState(false)
  const [printing, setPrinting] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const autoRef = useRef(false)

  const templateList = templates.data?.templates || []
  const shopName = publicInfo.data?.shopName || 'محل الصياغة'
  const logoDataUrl = publicInfo.data?.logoDataUrl || ''

  async function loadBatch(id) {
    try {
      const data = await ipc('labels', 'batch', { batchId: id })
      setBatch(data)
      return data
    } catch (e) { toast.error(e.message); return null }
  }

  async function createBatch(overrides = {}) {
    const ids = overrides.itemIds || pickedIds
    if (!ids.length) { toast.warn('اختر قطعة واحدة على الأقل للطباعة'); return }
    setCreating(true)
    try {
      const res = await ipc('labels', 'printBatch', {
        itemIds: ids, copies: Number(overrides.copies ?? copies) || 1, templateId: (overrides.templateId ?? templateId) || undefined,
      })
      const info = { ...itemInfo }
      for (const job of res.jobs || []) {
        info[job.itemId] = info[job.itemId] || { itemCode: job.itemCode, barcode: job.barcode, karat: job.payload?.karat, netMg: job.payload?.netMg, categoryName: job.payload?.categoryName }
      }
      setItemInfo(info)
      setBatch(null)
      await loadBatch(res.batchId)
      batches.reload()
      toast.success(`أُنشئت مهمة طباعة لـ ${res.jobs.length} قطعة (${res.jobs.length * (Number(overrides.copies ?? copies) || 1)} ملصق)`)
    } catch (e) { toast.error(e.message) } finally { setCreating(false) }
  }

  useEffect(() => {
    if (autoRef.current) return
    if (activeTab !== 'batch' || !params?.autoBatch || !initialItemIds.length || !canPrint) return
    autoRef.current = true
    createBatch({ itemIds: initialItemIds, copies: 1 })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, canPrint])

  async function searchItems() {
    if (!canPickItems) return
    setPickerBusy(true)
    try {
      const res = await ipc('inventory', 'list', { search: pickerSearch.trim() || undefined, status: 'AVAILABLE', page: 1, pageSize: 30 })
      setPickerResults(res.rows || [])
    } catch (e) { toast.error(e.message) } finally { setPickerBusy(false) }
  }

  function togglePick(row) {
    setPickedIds(prev => prev.includes(row.itemId) ? prev.filter(id => id !== row.itemId) : [...prev, row.itemId])
    setItemInfo(prev => ({ ...prev, [row.itemId]: { itemCode: row.itemCode, barcode: row.primaryBarcode || row.barcode, karat: row.karat, netMg: row.netMg, categoryName: row.categoryName } }))
  }

  async function printBatchById(id) {
    setPrinting(true)
    try {
      const res = await ipc('labels', 'print', { batchId: id })
      if (res.printed || res.preview) toast.info(res.message)
      else toast.error(res.message || 'لم تُرسل مهمة الطباعة')
      if (batch?.id === id) await loadBatch(id)
      if (modalBatch?.id === id) await loadBatch(id)
      batches.reload()
    } catch (e) { toast.error(e.message) } finally { setPrinting(false) }
  }

  async function confirmBatch(target) {
    if (!target || !target.jobs?.length) return
    setConfirming(true)
    try {
      const pending = target.jobs.filter(job => job.status !== 'CONFIRMED')
      for (const job of pending) await ipc('labels', 'jobStatus', { jobId: job.id, status: 'CONFIRMED' })
      toast.success('تم تأكيد خروج الملصقات من الطابعة')
      await loadBatch(target.id)
    } catch (e) { toast.error(e.message) } finally { setConfirming(false) }
  }

  // ---- batch details modal ----
  const [modalBatch, setModalBatch] = useState(null)
  async function openBatch(id) {
    const data = await loadBatch(id)
    if (data) setModalBatch(data)
  }
  useEffect(() => {
    if (activeTab === 'batches') batches.reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab])
  // keep the modal batch in sync after print/confirm
  useEffect(() => {
    if (modalBatch && batch && batch.id === modalBatch.id && modalBatch !== batch) setModalBatch(batch)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batch])

  const pickedCount = pickedIds.length
  const activeTemplate = templateList.find(t => t.isDefault) || templateList[0]

  return (
    <div>
      {embedded ? null : (
        <PageHeader
          title="الملصقات"
          subtitle="طباعة ملصقات القطع بالتصميم الافتراضي أو بتصميم مخصص. تصميم الملصق واعتماد الطباعة لا يغيّران المخزون إطلاقاً."
        />
      )}
      {centerMode ? null : <Tabs active={tab} onChange={setTab} tabs={tabs} />}

      {activeTab === 'batch' && canBatch ? (
        <div className="stack">
          <div className="grid-2">
            <section className="panel">
              <div className="panel-head">
                <div><h2>القطع المحددة ({pickedCount})</h2><div className="panel-sub">اختر القطع من المخزون المتاح أو وصلت محددة من شاشة المخزون/الاستلام</div></div>
                {pickedCount ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPickedIds([])} disabled={creating}>مسح التحديد</button> : null}
              </div>
              <div className="panel-body flush">
                {canPickItems ? (
                  <div className="panel-body stack-sm">
                    <div className="filter-bar" style={{ marginBottom: 0 }}>
                      <input className="input grow" placeholder="ابحث بالباركود أو رمز القطعة أو الصنف…" value={pickerSearch} onChange={e => setPickerSearch(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); searchItems() } }} />
                      <button type="button" className="btn btn-secondary" onClick={searchItems} disabled={pickerBusy}>{pickerBusy ? 'جارٍ البحث…' : 'بحث'}</button>
                    </div>
                    {pickerResults.length ? (
                      <div className="table-scroll" style={{ maxHeight: 240 }}>
                        <table className="table table-compact">
                          <thead><tr><th></th><th>القطعة</th><th>الصنف</th><th>العيار</th><th className="num">الصافي (غ)</th></tr></thead>
                          <tbody>
                            {pickerResults.map(row => {
                              const on = pickedIds.includes(row.itemId)
                              return (
                                <tr key={row.itemId}>
                                  <td><input type="checkbox" checked={on} onChange={() => togglePick(row)} aria-label={`تحديد ${row.itemCode}`} /></td>
                                  <td><span className="code-chip">{row.itemCode}</span></td>
                                  <td>{row.categoryName}</td>
                                  <td>{row.karat}</td>
                                  <td className="num">{fmtWeight(row.netMg)}</td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    ) : pickerSearch && !pickerBusy ? <div className="muted">اكتب ثم اضغط بحث لعرض القطع المتاحة.</div> : null}
                  </div>
                ) : null}
                {pickedCount === 0 ? (
                  <EmptyState icon="▤" title="لم تُحدد قطع" hint={canPickItems ? 'ابحث عن قطعة وأضفها، أو حدد قطعاً من شاشة المخزون ثم اختر طباعة الملصقات.' : 'ارجع إلى شاشة المخزون أو الاستلام وحدد القطع المطلوب طباعتها.'} />
                ) : (
                  <div className="table-scroll" style={{ maxHeight: 280 }}>
                    <table className="table table-compact">
                      <thead><tr><th>#</th><th>القطعة</th><th>الباركود</th><th>الصنف</th><th className="num">الصافي (غ)</th><th></th></tr></thead>
                      <tbody>
                        {pickedIds.map((id, index) => {
                          const info = itemInfo[id]
                          return (
                            <tr key={id}>
                              <td>{index + 1}</td>
                              <td>{info ? <span className="code-chip">{info.itemCode}</span> : <span className="mono-sm ltr">{id.slice(0, 10)}…</span>}</td>
                              <td className="ltr">{info?.barcode || '—'}</td>
                              <td>{info?.categoryName || '—'}</td>
                              <td className="num">{info ? fmtWeight(info.netMg) : '—'}</td>
                              <td><button type="button" className="link-btn" onClick={() => setPickedIds(prev => prev.filter(x => x !== id))}>إزالة</button></td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </section>

            <section className="panel">
              <div className="panel-head"><h2>إعدادات مهمة الطباعة</h2></div>
              <div className="panel-body stack-sm">
                <Field label="قالب الملصق" hint={activeTemplate ? `الافتراضي: ${activeTemplate.name} (${activeTemplate.widthMm}×${activeTemplate.heightMm} مم)` : undefined}>
                  <select className="select" value={templateId} onChange={e => setTemplateId(e.target.value)} disabled={creating}>
                    <option value="">القالب الافتراضي{activeTemplate ? ` — ${activeTemplate.name}` : ''}</option>
                    {templateList.map(t => <option key={t.id} value={t.id}>{t.name} — {t.widthMm}×{t.heightMm} مم{t.faceCount === 2 ? ' (وجهان)' : ''}</option>)}
                  </select>
                </Field>
                <Field label="عدد النسخ لكل قطعة" hint="من 1 إلى 20 نسخة">
                  <input className="input ltr" dir="ltr" inputMode="numeric" value={copies} onChange={e => setCopies(e.target.value.replace(/[^\d]/g, '').slice(0, 2))} disabled={creating} style={{ maxWidth: 120 }} />
                </Field>
                <div className="row">
                  <button type="button" className="btn btn-primary" onClick={() => createBatch()} disabled={creating || !pickedCount}>
                    {creating ? 'جارٍ تجهيز الملصقات…' : 'تجهيز مهمة الطباعة'}
                  </button>
                  {batch ? <button type="button" className="btn btn-secondary" onClick={() => printBatchById(batch.id)} disabled={printing}>{printing ? 'جارٍ الطباعة…' : <><Icon name="print" /> طباعة</>}</button> : null}
                  {batch ? <button type="button" className="btn btn-ghost" onClick={() => confirmBatch(batch)} disabled={confirming || printing}>{confirming ? 'جارٍ التأكيد…' : 'تأكيد خروج الملصق'}</button> : null}
                </div>
                <div className="auth-foot">الطباعة تُرسل إلى طابعة الملصقات الافتراضية في النظام. بعد خروج الملصق اضغط «تأكيد خروج الملصق» لتسجيل الحالة «مؤكدة».</div>
              </div>
            </section>
          </div>

          {batch ? (
            <section className="panel">
              <div className="panel-head">
                <div>
                  <h2>مهمة الطباعة الحالية</h2>
                  <div className="panel-sub ltr">{fmtDateTime(batch.createdAt)} · {batch.jobs?.length || 0} قطعة · القالب: {batch.templateId} (إصدار {batch.templateVersion})</div>
                </div>
                <StatusPill status={batch.jobs?.some(j => j.status === 'CONFIRMED') ? 'CONFIRMED' : batch.jobs?.[0]?.status || 'QUEUED'} />
              </div>
              <div className="panel-body stack-sm">
                <div className="label-preview-stage">
                  {batch.jobs?.[0] ? <LabelPreview layout={batch.jobs[0].payload?.layout} payload={batch.jobs[0].payload} shopName={shopName} logoDataUrl={logoDataUrl} /> : null}
                  <span className="muted">معاينة أول ملصق في المهمة (للطباعة الفعلية يُستخدم مولّد الباركود Code128 في البرنامج)</span>
                </div>
                <div className="batch-jobs">
                  {(batch.jobs || []).map(job => (
                    <div key={job.id} className="preview-box">
                      <div className="row">
                        <span className="code-chip">{job.payload?.itemCode || job.itemId.slice(0, 8)}</span>
                        <span className="ltr">{job.barcode}</span>
                        <span className="muted">{job.payload?.categoryName} · عيار {job.payload?.karat} · {fmtWeight(job.payload?.netMg)} غ</span>
                      </div>
                      <div className="row">
                        <span className="muted">النسخ: {job.copies}</span>
                        <StatusPill status={job.status}>{STATUS_LABELS[job.status] || job.status}</StatusPill>
                        {job.errorCode ? <span className="muted mono-sm">{job.errorCode}</span> : null}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      {activeTab === 'templates' ? (
        <LabelDesigner actor={actor} navigate={navigate} embedded />
      ) : null}

      {activeTab === 'batches' && canBatch ? (
        <section className="panel">
          <div className="panel-head">
            <h2>مهام الطباعة السابقة</h2>
            <button type="button" className="btn btn-ghost btn-sm" onClick={batches.reload} disabled={batches.loading}>تحديث</button>
          </div>
          <div className="panel-body flush">
            {batches.loading && !batches.data ? <LoadingState /> : batches.error && !batches.data ? <ErrorState error={batches.error} onRetry={batches.reload} /> : (batches.data || []).length === 0 ? (
              <EmptyState icon="▤" title="لا توجد مهام طباعة بعد" hint="جهّز مهمة طباعة من تبويب «طباعة ملصقات»." />
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>التاريخ</th><th>القالب</th><th className="num">القطع</th><th>بواسطة</th><th></th></tr></thead>
                  <tbody>
                    {(batches.data || []).map(row => (
                      <tr key={row.id}>
                        <td className="nowrap ltr">{fmtDateTime(row.createdAt)}</td>
                        <td className="mono-sm">{row.templateId} <span className="muted">v{row.templateVersion}</span></td>
                        <td className="num">{row.jobCount}</td>
                        <td>{row.createdByName || '—'}</td>
                        <td><button type="button" className="btn btn-secondary btn-sm" onClick={() => openBatch(row.id)}>عرض</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      ) : null}

      <Modal open={Boolean(modalBatch)} title="تفاصيل مهمة الطباعة" subtitle={modalBatch ? `${fmtDateTime(modalBatch.createdAt)} · ${modalBatch.jobs?.length || 0} قطعة` : ''} onClose={() => setModalBatch(null)} size="lg"
        footer={modalBatch ? (
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setModalBatch(null)} disabled={printing || confirming}>إغلاق</button>
            {canPrint ? <button type="button" className="btn btn-secondary" onClick={() => printBatchById(modalBatch.id)} disabled={printing || confirming}>{printing ? 'جارٍ الطباعة…' : <><Icon name="print" /> إعادة الطباعة</>}</button> : null}
            {canPrint ? <button type="button" className="btn btn-primary" onClick={() => confirmBatch(modalBatch)} disabled={printing || confirming || modalBatch.jobs?.every(j => j.status === 'CONFIRMED')}>{confirming ? 'جارٍ التأكيد…' : 'تأكيد خروج الملصق'}</button> : null}
          </>
        ) : null}>
        {modalBatch ? (
          <div className="stack-sm">
            <div className="label-preview-stage">
              {modalBatch.jobs?.[0] ? <LabelPreview layout={modalBatch.jobs[0].payload?.layout} payload={modalBatch.jobs[0].payload} shopName={shopName} logoDataUrl={logoDataUrl} /> : null}
            </div>
            <div className="batch-jobs">
              {(modalBatch.jobs || []).map(job => (
                <div key={job.id} className="preview-box">
                  <div className="row">
                    <span className="code-chip">{job.payload?.itemCode}</span>
                    <span className="ltr">{job.barcode}</span>
                    <span className="muted">{job.payload?.categoryName} · عيار {job.payload?.karat} · {fmtWeight(job.payload?.netMg)} غ · نسخ {job.copies}</span>
                  </div>
                  <div className="row">
                    <span className="muted">{job.confirmedAt ? `أُكدت ${fmtDateTime(job.confirmedAt)}` : job.sentAt ? `أُرسلت ${fmtDateTime(job.sentAt)}` : '—'}</span>
                    <StatusPill status={job.status}>{STATUS_LABELS[job.status] || job.status}</StatusPill>
                    {job.errorCode ? <span className="muted mono-sm">{job.errorCode}</span> : null}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </Modal>

    </div>
  )
}


// ---------------------------------------------------------------------------
// «مركز الباركود» — the V0.7 prototype labels() tab, embedded inside the
// inventory page: the printable list on the right of a split and the label
// preview with the two print actions on the left.
// ---------------------------------------------------------------------------
export function InventoryLabelCenter({ actor, navigate }) {
  const toast = useToast()
  const [selected, setSelected] = useState([])
  const [templateId, setTemplateId] = useState('')
  const [batchId, setBatchId] = useState(null)
  const [busy, setBusy] = useState(false)

  const items = useAsync(() => ipc('inventory', 'list', { status: 'AVAILABLE', page: 1, pageSize: 200 }), [])
  const templates = useAsync(() => ipc('labels', 'templates'), [])
  const publicInfo = useAsync(() => ipc('settings', 'publicInfo'), [])

  const canPrint = perm(actor, 'labels.print')
  const isOwner = perm(actor, 'settings.manage') || perm(actor, 'identity.manage')
  const rows = items.data?.rows || []
  const templateList = templates.data?.templates || []
  const defaultTemplate = templateList.find(t => t.isDefault) || templateList[0]
  const activeTemplate = templateList.find(t => t.id === templateId) || defaultTemplate
  const shopName = publicInfo.data?.shopName || 'محل الصياغة'
  const logoDataUrl = publicInfo.data?.logoDataUrl || ''

  function toggle(id) {
    setSelected(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])
  }
  function selectUnprinted() {
    setSelected(rows.filter(row => !row.printed).map(row => row.itemId))
  }

  const previewRow = rows.find(row => selected.includes(row.itemId)) || rows[0]
  const payload = previewRow ? {
    shopName, logoDataUrl, barcode: previewRow.primaryBarcode || previewRow.itemCode, itemCode: previewRow.itemCode,
    categoryName: previewRow.categoryName, karat: previewRow.karat,
    net: fmtWeight(previewRow.netMg), gross: fmtWeight(previewRow.grossMg), other: fmtWeight(previewRow.otherMg),
    netMg: previewRow.netMg, grossMg: previewRow.grossMg, otherMg: previewRow.otherMg,
  } : null

  async function printSelected() {
    if (!selected.length || !canPrint) return
    setBusy(true)
    try {
      const res = await ipc('labels', 'printBatch', { itemIds: selected, copies: 1, templateId: activeTemplate?.id })
      setBatchId(res.batchId)
      const print = await ipc('labels', 'print', { batchId: res.batchId })
      if (print?.printed || print?.preview) toast.info(print.message || 'أُرسلت الملصقات إلى الطابعة')
      else toast.error(print?.message || 'لم تُرسل مهمة الطباعة')
    } catch (e) { toast.error(e.message) } finally { setBusy(false) }
  }

  async function confirmSelected() {
    if (!selected.length || !canPrint) return
    setBusy(true)
    try {
      let id = batchId
      if (!id) {
        const res = await ipc('labels', 'printBatch', { itemIds: selected, copies: 1, templateId: activeTemplate?.id })
        id = res.batchId
        setBatchId(id)
      }
      const data = await ipc('labels', 'batch', { batchId: id })
      for (const job of (data.jobs || []).filter(job => job.status !== 'CONFIRMED')) {
        await ipc('labels', 'jobStatus', { jobId: job.id, status: 'CONFIRMED' })
      }
      toast.success('تم تأكيد طباعة الملصقات المحددة')
      await items.reload()
    } catch (e) { toast.error(e.message) } finally { setBusy(false) }
  }

  return (
    <div className="split inventory-split">
      <section className="panel">
        <div className="sectionhead between">
          <h2>قائمة الملصقات</h2>
          <button type="button" className="btn btn-ghost" onClick={selectUnprinted}>تحديد غير المطبوعة</button>
        </div>
        {items.loading && !items.data ? <LoadingState /> : items.error && !items.data ? <ErrorState error={items.error} onRetry={items.reload} /> :
         !rows.length ? <EmptyState title="لا توجد قطع متاحة" hint="استلم ذهباً أولاً لتظهر القطع هنا." /> :
          <div className="table-wrap">
            <table className="table inventory-table">
              <thead><tr>{['تحديد','الباركود','الصنف','الصافي','حالة الطباعة'].map(title => <th scope="col" key={title}>{title}</th>)}</tr></thead>
              <tbody>
                {rows.map(row => (
                  <tr key={row.itemId} className="clickrow" onClick={() => toggle(row.itemId)}>
                    <td><input type="checkbox" className="check" checked={selected.includes(row.itemId)} onChange={() => toggle(row.itemId)} onClick={event => event.stopPropagation()} aria-label={'تحديد ' + row.itemCode} /></td>
                    <td><span className="code">{row.primaryBarcode || row.itemCode}</span></td>
                    <td>{row.categoryName}</td>
                    <td><bdi className="num">{fmtWeight(row.netMg)}</bdi></td>
                    <td><span className={'status ' + (row.printed ? 'positive' : 'muted')}>{row.printed ? 'مطبوعة' : 'بانتظار الطباعة'}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
      </section>

      <section className="panel pad stack">
        <h2>معاينة الملصق</h2>
        <div className="stack">
          {isOwner ? (
            <Field label="قالب هذه الطباعة">
              <select className="select" value={templateId} onChange={e => setTemplateId(e.target.value)}>
                <option value="">المحفوظ · {defaultTemplate ? defaultTemplate.name : 'الافتراضي'}</option>
                {templateList.filter(t => t.id !== defaultTemplate?.id).map(t => (
                  <option key={t.id} value={t.id}>{t.name} · {t.widthMm} × {t.heightMm}</option>
                ))}
              </select>
            </Field>
          ) : null}
          <div className="between">
            <span className="muted small"><bdi>{activeTemplate?.widthMm || 50} × {activeTemplate?.heightMm || 25}</bdi> مم</span>
            <button type="button" className="btn btn-ghost" onClick={() => navigate('labels', { tab: 'templates' })}><Icon name="edit"/> تصميم الملصق</button>
          </div>
        </div>

        <div className="label-preview-stage">
          {payload && activeTemplate ? <LabelPreview layout={activeTemplate.layoutSpec} payload={payload} shopName={shopName} logoDataUrl={logoDataUrl} /> : null}
          <span className="muted">معاينة أول ملصق محدد (للطباعة الفعلية يُستخدم مولّد الباركود Code128 في البرنامج)</span>
        </div>

        <button type="button" className="btn btn-primary" onClick={printSelected} disabled={busy || !selected.length || !canPrint}><Icon name="print"/> معاينة وطباعة المحدد</button>
        <button type="button" className="btn btn-secondary" onClick={confirmSelected} disabled={busy || !selected.length || !canPrint}><Icon name="check"/> تأكيد طباعة المحدد</button>
      </section>
    </div>
  )
}
