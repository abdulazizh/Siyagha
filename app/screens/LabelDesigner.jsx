'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ipc, fmtWeight, perm } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, Field, InlineError, ConfirmDialog, useAsync, useToast } from '../lib/ui'
import Icon from '../lib/icons'
import { LabelPreview, PX_PER_MM, SAMPLE } from '../lib/labelpreview'
import {
  ELEMENT_KEYS, ELEMENT_LABELS, ALIGN_LABELS, ROTATION_LABELS, FONT_WEIGHT_LABELS,
  CHECKBOX_LABELS, VISIBLE_ELEMENT_KEYS, defaultElements, designProblems, elementText,
  faceRects, normalizeElements, UNIT_SUGGESTIONS, WEIGHT_PREFIX,
} from '../lib/labelelements'

// ---------------------------------------------------------------------------
// «تصميم ملصق الباركود» — the V0.7 prototype labelDesigner() plus the element
// designer of docs/LABEL-DESIGNER.md: every item on the label is an element
// that moves on its own, placed in millimetres from the top-left corner of
// the label before folding, with rotation, alignment guides, zoom, undo/redo
// and a bounds check that blocks an invalid design.
// ---------------------------------------------------------------------------

// tagPresets in the prototype.
const TAG_PRESETS = [
  { id: 'box_50x25', model: 'box', name: 'مستطيل للعلب', widthMm: 50, heightMm: 25, tailMm: 0, faceCount: 1, fontPt: 8, layout: 'top', logo: true, hint: 'مساحة للاسم والشعار وبيانات القطعة.' },
  { id: 'small_40x20', model: 'miniBox', name: 'مستطيل صغير', widthMm: 40, heightMm: 20, tailMm: 0, faceCount: 1, fontPt: 7, layout: 'bottom', logo: true, hint: 'للعلب الصغيرة وأكياس الحفظ.' },
  { id: 'butterfly_56x13', model: 'butterfly', name: 'فراشة', widthMm: 56, heightMm: 13, tailMm: 12, faceCount: 2, fontPt: 7, layout: 'top', logo: true, hint: 'للخواتم والحلق. وجه للرمز وآخر للبيانات.' },
  { id: 'dumbbell_75x13', model: 'dumbbell', name: 'دمبل طويل', widthMm: 75, heightMm: 13, tailMm: 31, faceCount: 2, fontPt: 7, layout: 'top', logo: true, hint: 'للأساور والقطع التي تحتاج وصلة أطول.' },
  { id: 'tail_72x10', model: 'tail', name: 'ذيل طويل', widthMm: 72, heightMm: 10, tailMm: 28, faceCount: 2, fontPt: 6, layout: 'top', logo: false, hint: 'للسلاسل والخواتم. يلتف الذيل حول القطعة ويُطوى الوجهان.' },
]

// templateIcon(id) copied verbatim from the prototype.
function PresetIcon({ id }) {
  const rect = (x, y, w, h, r = 3) => '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="' + r + '"/>'
  const bars = (x, y, w, h) => '<g stroke="none" fill="currentColor" transform="translate(' + x + ' ' + y + ') scale(' + (w / 32) + ' ' + (h / 14) + ')">' + [0, 3, 6, 8, 12, 15, 18, 22, 24, 27, 30].map((a, i) => rect(a, 0, i % 3 ? 1 : 2, 14, 0)).join('') + '</g>'
  const lines = (x, y, w) => '<path d="M' + x + ' ' + y + 'h' + w + ' M' + (x + 3) + ' ' + (y + 5) + 'h' + (w - 6) + '" stroke-linecap="round"/>'
  const x = id === 'dumbbell' ? 28 : 36
  let body
  if (id === 'box') body = rect(19, 3, 74, 38) + bars(28, 17, 56, 14) + lines(41, 8, 30)
  else if (id === 'miniBox') body = rect(26, 7, 60, 30) + bars(33, 12, 46, 11) + lines(44, 27, 24)
  else if (id === 'tail') body = '<path d="M7 10h56q3 0 3 3v6h38v6H66v6q0 3-3 3H7q-3 0-3-3V13q0-3 3-3Z"/><path d="M35 11v22" stroke-dasharray="2 2"/>' + bars(8, 15, 23, 13) + lines(40, 19, 21)
  else body = '<path d="M' + (x + 3) + ' 19H' + (109 - x) + 'v6H' + (x + 3) + 'Z"/>' + rect(3, 9, x, 26, id === 'butterfly' ? 7 : 3) + rect(109 - x, 9, x, 26, id === 'butterfly' ? 7 : 3) + bars(7, 15, x - 8, 14) + lines(114 - x, 19, x - 10)
  return (
    <svg className="preset-icon" viewBox="0 0 112 44" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: body }} />
  )
}

// Quick wording presets: the owner writes the label the way he wants it
// («صافي 5.000 غ» · «wt: 5.000 g» · «21K»).
const NAMING_PRESETS = {
  weight: [
    { id: 'net', label: 'صافي 5.000 غ', patch: { prefix: 'صافي', suffix: '', unit: 'غ', weightType: 'net' } },
    { id: 'gross', label: 'إجمالي 5.000 غ', patch: { prefix: 'إجمالي', suffix: '', unit: 'غ', weightType: 'gross' } },
    { id: 'wt', label: 'wt: 5.000 g', patch: { prefix: 'wt:', suffix: '', unit: 'g' } },
    { id: 'gold', label: 'gold 5.000 g', patch: { prefix: 'gold', suffix: '', unit: 'g' } },
  ],
  karat: [
    { id: 'ar', label: 'عيار 21', patch: { prefix: 'عيار', suffix: '' } },
    { id: 'k-up', label: '21K', patch: { prefix: '', suffix: 'K' } },
    { id: 'k-low', label: '21k', patch: { prefix: '', suffix: 'k' } },
  ],
}

function presetName(form, preset) {
  const changed = Number(form.widthMm) !== preset.widthMm || Number(form.heightMm) !== preset.heightMm || Number(form.tailMm) !== preset.tailMm
  return preset.name + (changed ? ' معدّل' : '')
}

function geometryOf(form) {
  return {
    baseTemplateId: form.baseTemplateId,
    widthMm: Number(form.widthMm),
    heightMm: Number(form.heightMm),
    tailMm: Number(form.tailMm),
    faceCount: Number(form.faceCount),
  }
}

function formOfPreset(preset) {
  const geometry = {
    baseTemplateId: preset.id,
    widthMm: preset.widthMm,
    heightMm: preset.heightMm,
    tailMm: preset.tailMm,
    faceCount: preset.faceCount,
  }
  return {
    id: null,
    version: null,
    baseTemplateId: preset.id,
    name: preset.name,
    widthMm: preset.widthMm,
    heightMm: preset.heightMm,
    tailMm: preset.tailMm,
    faceCount: preset.faceCount,
    elements: defaultElements(geometry),
    fields: {
      showShop: true, showCategory: true, showKarat: true, showWeight: true, showLogo: preset.logo,
      weightType: 'net', barcodeFace: 0, fontScale: 1, layout: preset.layout,
    },
  }
}

function formOfTemplate(template) {
  const spec = template.layoutSpec || {}
  const fields = spec.fields || {}
  const preset = TAG_PRESETS.find(p => p.id === (template.baseTemplateId || spec.baseTemplateId)) || TAG_PRESETS[0]
  const geometry = {
    baseTemplateId: template.baseTemplateId || spec.baseTemplateId || preset.id,
    widthMm: Number(template.widthMm) || preset.widthMm,
    heightMm: Number(template.heightMm) || preset.heightMm,
    tailMm: Number(template.tailMm) || 0,
    faceCount: Number(template.faceCount) || preset.faceCount,
  }
  // Designs saved before the wording fields existed get the default wording.
  const elements = Array.isArray(spec.elements) && spec.elements.length
    ? normalizeElements(spec.elements, geometry)
    : defaultElements(geometry)
  return {
    id: template.id,
    version: template.version,
    baseTemplateId: geometry.baseTemplateId,
    name: template.name,
    widthMm: geometry.widthMm,
    heightMm: geometry.heightMm,
    tailMm: geometry.tailMm,
    faceCount: geometry.faceCount,
    elements,
    fields: {
      showShop: true, showCategory: true, showKarat: true, showWeight: true, showLogo: false,
      weightType: 'net', barcodeFace: 0, fontScale: 1, layout: 'top',
      ...fields,
    },
  }
}

export default function LabelDesigner({ actor, navigate, embedded }) {
  const toast = useToast()
  const templates = useAsync(() => ipc('labels', 'templates'), [])
  const publicInfo = useAsync(() => ipc('settings', 'publicInfo'), [])
  const canViewInventory = perm(actor, 'inventory.view')
  const pieces = useAsync(
    () => (canViewInventory ? ipc('inventory', 'list', { status: 'AVAILABLE', page: 1, pageSize: 20 }) : Promise.resolve(null)),
    [canViewInventory],
  )

  const canManage = perm(actor, 'identity.manage')
  const canPrint = perm(actor, 'labels.print')
  const templateList = templates.data?.templates || []
  const defaultTemplate = templateList.find(t => t.isDefault) || templateList[0]

  const [form, setForm] = useState(null)
  const [selectedKey, setSelectedKey] = useState('shop')
  const [zoom, setZoom] = useState(1.5)
  const [history, setHistory] = useState([])
  const [future, setFuture] = useState([])
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(null)
  const [printing, setPrinting] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const [sampleId, setSampleId] = useState('')
  const [snapLine, setSnapLine] = useState(null)
  const canvasRef = useRef(null)
  const dragRef = useRef(null)

  // The prototype opens on the saved design (labelSpec()).
  useEffect(() => {
    if (form) return
    setForm(defaultTemplate ? formOfTemplate(defaultTemplate) : formOfPreset(TAG_PRESETS[0]))
  }, [defaultTemplate, form])

  const preset = TAG_PRESETS.find(p => p.id === form?.baseTemplateId) || TAG_PRESETS[0]
  const geometry = useMemo(() => (form ? geometryOf(form) : null), [form])
  const shopName = publicInfo.data?.shopName || 'محل الصياغة'
  const logoDataUrl = publicInfo.data?.logoDataUrl || ''

  const pieceRows = pieces.data?.rows || []
  const sampleRow = pieceRows.find(row => row.itemId === sampleId) || pieceRows[0] || null
  const samplePayload = useMemo(() => (sampleRow ? {
    barcode: sampleRow.primaryBarcode || sampleRow.itemCode,
    itemCode: sampleRow.itemCode,
    categoryName: sampleRow.categoryName,
    karat: sampleRow.karat,
    net: fmtWeight(sampleRow.netMg),
    gross: fmtWeight(sampleRow.grossMg),
    other: fmtWeight(sampleRow.otherMg),
    netMg: sampleRow.netMg,
    grossMg: sampleRow.grossMg,
    otherMg: sampleRow.otherMg,
  } : { ...SAMPLE }), [sampleRow])

  const problems = useMemo(
    () => (form ? designProblems(form.elements, geometry, samplePayload) : []),
    [form, geometry, samplePayload],
  )
  const canSave = Boolean(form) && problems.length === 0 && canManage

  // ---- history (LBL-004: undo and redo restore the positions exactly) ----
  function pushHistory(previous) {
    setHistory(prev => [...prev.slice(-49), previous])
    setFuture([])
  }
  function update(mutator, record = true) {
    setForm(prev => {
      if (!prev) return prev
      const next = mutator(prev)
      if (record && next !== prev) pushHistory(prev)
      setSaveError(null)
      return next
    })
  }
  function undo() {
    if (!history.length) return
    const previous = history[history.length - 1]
    setHistory(history.slice(0, -1))
    setFuture([form, ...future].slice(0, 50))
    setForm(previous)
    setSaveError(null)
  }
  function redo() {
    if (!future.length) return
    const next = future[0]
    setFuture(future.slice(1))
    setHistory([...history, form].slice(-50))
    setForm(next)
    setSaveError(null)
  }

  function patchElement(key, changes) {
    update(prev => ({
      ...prev,
      elements: prev.elements.map(element => (element.key === key ? { ...element, ...changes } : element)),
    }))
  }

  // Switching between the net and the gross weight moves the default word
  // with it, unless the owner wrote his own word.
  function patchWeightType(type) {
    const prefix = selected && (selected.prefix === 'صافي' || selected.prefix === 'إجمالي')
      ? WEIGHT_PREFIX[type]
      : undefined
    patchElement('weight', prefix === undefined ? { weightType: type } : { weightType: type, prefix })
  }

  function setElementVisible(key, visible) {
    update(prev => ({
      ...prev,
      elements: prev.elements.map(element => (element.key === key ? { ...element, visible } : element)),
      fields: { ...prev.fields, ['show' + key.charAt(0).toUpperCase() + key.slice(1)]: visible },
    }))
  }

  // The prototype's check boxes drive the matching element.
  const CHECKBOX_TO_ELEMENT = { showShop: 'shop', showLogo: 'logo', showCategory: 'category', showKarat: 'karat', showWeight: 'weight' }
  function toggleCheckbox(field, visible) {
    const key = CHECKBOX_TO_ELEMENT[field]
    if (!key) return
    update(prev => ({
      ...prev,
      elements: prev.elements.map(element => (element.key === key ? { ...element, visible } : element)),
      fields: { ...prev.fields, [field]: visible },
    }))
  }

  function applyPreset(next) {
    const fresh = formOfPreset(next)
    update(() => fresh)
    setSelectedKey('shop')
  }

  function restoreSaved() {
    if (!defaultTemplate) return
    update(() => formOfTemplate(defaultTemplate))
    toast.info('استُعيد التصميم المحفوظ')
  }

  // ---- dragging (the plan: drag with the mouse or type X and Y) ----
  function onElementPointerDown(event, element) {
    if (!canManage) return
    event.preventDefault()
    event.stopPropagation()
    const rect = canvasRef.current?.getBoundingClientRect()
    if (!rect) return
    const scale = PX_PER_MM * zoom
    dragRef.current = {
      key: element.key,
      offsetX: (event.clientX - rect.left) / scale - element.x,
      offsetY: (event.clientY - rect.top) / scale - element.y,
      start: form,
      moved: false,
    }
    setSelectedKey(element.key)
  }

  function onCanvasPointerMove(event) {
    const drag = dragRef.current
    if (!drag || !form) return
    const rect = canvasRef.current?.getBoundingClientRect()
    if (!rect) return
    const scale = PX_PER_MM * zoom
    const element = form.elements.find(item => item.key === drag.key)
    if (!element) return
    let x = (event.clientX - rect.left) / scale - drag.offsetX
    let y = (event.clientY - rect.top) / scale - drag.offsetY
    x = Math.round(x * 2) / 2
    y = Math.round(y * 2) / 2
    // Alignment guides: the element snaps to the label edges and centre.
    const guides = { x: null, y: null }
    const half = element.w / 2
    const centre = geometry.widthMm / 2
    const targetsX = [
      { value: 0, guide: 0 },
      { value: geometry.widthMm - element.w, guide: geometry.widthMm },
      { value: centre - half, guide: centre },
    ]
    for (const target of targetsX) {
      if (Math.abs(x - target.value) <= 0.6) { x = target.value; guides.x = target.guide; break }
    }
    const halfH = element.h / 2
    const targetsY = [
      { value: 0, guide: 0 },
      { value: geometry.heightMm - element.h, guide: geometry.heightMm },
      { value: geometry.heightMm / 2 - halfH, guide: geometry.heightMm / 2 },
    ]
    for (const target of targetsY) {
      if (Math.abs(y - target.value) <= 0.6) { y = target.value; guides.y = target.guide; break }
    }
    setSnapLine(guides.x === null && guides.y === null ? null : guides)
    setForm(prev => ({
      ...prev,
      elements: prev.elements.map(item => (item.key === drag.key ? { ...item, x, y } : item)),
    }))
    drag.moved = true
  }

  function onCanvasPointerUp() {
    const drag = dragRef.current
    dragRef.current = null
    setSnapLine(null)
    if (drag && drag.moved) pushHistory(drag.start)
  }

  async function save(event) {
    event?.preventDefault()
    if (!form || !canSave) return
    setSaving(true)
    setSaveError(null)
    try {
      const payload = {
        id: form.id || undefined,
        version: form.version || undefined,
        baseTemplateId: form.baseTemplateId,
        name: String(form.name || preset.name).trim(),
        widthMm: Number(form.widthMm),
        heightMm: Number(form.heightMm),
        tailMm: Number(form.tailMm),
        faceCount: Number(form.faceCount),
        fields: { ...form.fields },
        elements: form.elements,
      }
      const saved = await ipc('labels', 'saveTemplate', payload)
      toast.success('حُفظ التصميم «' + saved.name + '»')
      await templates.reload()
      setForm(formOfTemplate(saved))
    } catch (e) { setSaveError(e) } finally { setSaving(false) }
  }

  async function printSample() {
    if (!form || problems.length || !canPrint) return
    if (!sampleRow) { toast.warn('لا توجد قطع متاحة لطباعة عيّنة'); return }
    setPrinting(true)
    try {
      let templateId = form.id
      if (!templateId) {
        const saved = await ipc('labels', 'saveTemplate', {
          baseTemplateId: form.baseTemplateId,
          name: String(form.name || preset.name).trim(),
          widthMm: Number(form.widthMm), heightMm: Number(form.heightMm),
          tailMm: Number(form.tailMm), faceCount: Number(form.faceCount),
          fields: { ...form.fields }, elements: form.elements,
        })
        templateId = saved.id
        await templates.reload()
        setForm(formOfTemplate(saved))
      }
      const batch = await ipc('labels', 'printBatch', { itemIds: [sampleRow.itemId], copies: 1, templateId })
      const result = await ipc('labels', 'print', { batchId: batch.batchId })
      if (result?.printed || result?.preview) toast.info(result.message || 'أُرسلت عيّنة الملصق إلى الطابعة')
      else toast.error(result?.message || 'لم تُرسل مهمة الطباعة')
    } catch (e) { toast.error(e.message) } finally { setPrinting(false) }
  }

  async function makeDefault(template) {
    try {
      await ipc('labels', 'setDefault', { id: template.id })
      toast.success('«' + template.name + '» هو التصميم الافتراضي الآن')
      await templates.reload()
    } catch (e) { toast.error(e.message) }
  }

  async function doDelete() {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await ipc('labels', 'deleteTemplate', { id: deleteTarget.id })
      toast.success('حُذف التصميم')
      setDeleteTarget(null)
      await templates.reload()
    } catch (e) { toast.error(e.message) } finally { setDeleting(false) }
  }

  if (templates.loading && !templates.data) return <LoadingState />
  if (templates.error && !templates.data) return <ErrorState error={templates.error} onRetry={templates.reload} />
  if (!form || !geometry) return <LoadingState />

  const selected = form.elements.find(element => element.key === selectedKey) || form.elements[0]
  const rects = faceRects(geometry)
  const faceWidth = rects.faces.length === 2 ? (geometry.widthMm - geometry.tailMm) / 2 : geometry.widthMm
  const statusText = problems.length
    ? problems[0].message
    : 'العرض ' + geometry.widthMm + ' مم · الارتفاع ' + geometry.heightMm + ' مم' + (rects.faces.length === 2 ? ' · كل وجه ' + faceWidth + ' مم' : '')

  return (
    <div className="tag-designer-v07">
      {!embedded ? (
        <PageHeader title="تصميم ملصق الباركود"
          actions={<button type="button" className="btn btn-ghost" onClick={() => navigate('settings')}>كل الإعدادات</button>} />
      ) : null}

      <div className="tag-choice" role="group" aria-label="القوالب الجاهزة">
        {TAG_PRESETS.map(item => (
          <button key={item.id} type="button" className="preset-tile" aria-pressed={form.baseTemplateId === item.id}
            onClick={() => applyPreset(item)} disabled={!canManage}>
            <PresetIcon id={item.model} />
            <strong>{item.name}</strong>
            <span><bdi>{item.widthMm} × {item.heightMm}</bdi> مم</span>
          </button>
        ))}
      </div>

      <form className="custom-grid tag-builder" onSubmit={save}>
        <section className="panel pad stack">
          <div className="between">
            <h2>المقاس والمحتوى</h2>
            <button type="button" className="btn btn-ghost" onClick={restoreSaved} disabled={!canManage}><Icon name="return" /> استعادة المحفوظ</button>
          </div>
          <InlineError error={saveError} />
          {!canManage ? <div className="preview-box"><strong>وضع العرض فقط</strong><span className="muted">تعديل التصاميم وحفظها متاح للمالك فقط (صلاحية إدارة الهوية).</span></div> : null}

          <div className="grid2">
            <Field label="العرض الكلي (مم)" required>
              <input className="input ltr" dir="ltr" type="number" min={rects.faces.length === 2 ? 45 : 30} max={rects.faces.length === 2 ? 120 : 100} step="1" value={form.widthMm}
                onChange={e => update(prev => ({ ...prev, widthMm: e.target.value }))} disabled={!canManage || saving} />
            </Field>
            <Field label="الارتفاع (مم)" required>
              <input className="input ltr" dir="ltr" type="number" min={rects.faces.length === 2 ? 9 : 15} max={rects.faces.length === 2 ? 40 : 70} step="1" value={form.heightMm}
                onChange={e => update(prev => ({ ...prev, heightMm: e.target.value }))} disabled={!canManage || saving} />
            </Field>
            {rects.faces.length === 2 ? (
              <Field label={preset.model === 'tail' ? 'طول الذيل (مم)' : 'طول الوصلة (مم)'} required>
                <input className="input ltr" dir="ltr" type="number" min="3" max="76" step="1" value={form.tailMm}
                  onChange={e => update(prev => ({ ...prev, tailMm: e.target.value }))} disabled={!canManage || saving} />
              </Field>
            ) : null}
            <Field label="اسم التصميم" required>
              <input className="input" value={form.name} onChange={e => update(prev => ({ ...prev, name: e.target.value }))} maxLength={60} disabled={!canManage || saving} />
            </Field>
          </div>

          <div className="tag-fields">
            {Object.entries(CHECKBOX_LABELS).map(([field, label]) => (
              <label key={field}>
                <input type="checkbox" className="check" checked={Boolean(form.fields[field])}
                  onChange={e => toggleCheckbox(field, e.target.checked)} disabled={!canManage || saving} /> {label}
              </label>
            ))}
          </div>

          <div className="element-list">
            <h3>العناصر</h3>
            {ELEMENT_KEYS.map(key => {
              const element = form.elements.find(item => item.key === key)
              if (!element) return null
              const locked = key === 'barcode' || key === 'code'
              return (
                <button
                  key={key}
                  type="button"
                  className={'element-row' + (selectedKey === key ? ' is-active' : '')}
                  onClick={() => setSelectedKey(key)}
                  disabled={!canManage}
                >
                  <span className="element-name">{ELEMENT_LABELS[key]}</span>
                  <span className="element-pos ltr">X {element.x} · Y {element.y}</span>
                  {!locked ? (
                    <span
                      className="element-eye"
                      role="checkbox"
                      aria-checked={element.visible !== false}
                      aria-label={'إظهار ' + ELEMENT_LABELS[key]}
                      onClick={event => { event.stopPropagation(); setElementVisible(key, element.visible === false) }}
                    >{element.visible !== false ? '●' : '○'}</span>
                  ) : null}
                </button>
              )
            })}
          </div>

          {selected ? (
            <div className="element-props">
              <h3>خصائص «{ELEMENT_LABELS[selected.key]}»</h3>
              <div className="grid2">
                <Field label="X (مم)" required>
                  <input className="input ltr" dir="ltr" type="number" step="0.5" value={selected.x}
                    onChange={e => patchElement(selected.key, { x: e.target.value })} disabled={!canManage || saving} />
                </Field>
                <Field label="Y (مم)" required>
                  <input className="input ltr" dir="ltr" type="number" step="0.5" value={selected.y}
                    onChange={e => patchElement(selected.key, { y: e.target.value })} disabled={!canManage || saving} />
                </Field>
                <Field label="العرض (مم)" required>
                  <input className="input ltr" dir="ltr" type="number" step="0.5" min="0.5" value={selected.w}
                    onChange={e => patchElement(selected.key, { w: e.target.value })} disabled={!canManage || saving} />
                </Field>
                <Field label="الارتفاع (مم)" required>
                  <input className="input ltr" dir="ltr" type="number" step="0.5" min="0.5" value={selected.h}
                    onChange={e => patchElement(selected.key, { h: e.target.value })} disabled={!canManage || saving} />
                </Field>
                {selected.key !== 'barcode' && selected.key !== 'logo' ? (
                  <>
                    <Field label="حجم الخط (نقطة)" required>
                      <input className="input ltr" dir="ltr" type="number" step="0.5" min="3" max="24" value={selected.fontSize}
                        onChange={e => patchElement(selected.key, { fontSize: e.target.value })} disabled={!canManage || saving} />
                    </Field>
                    <Field label="المحاذاة">
                      <select className="select" value={selected.align} onChange={e => patchElement(selected.key, { align: e.target.value })} disabled={!canManage || saving}>
                        {Object.entries(ALIGN_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                      </select>
                    </Field>
                    <Field label="سماكة الخط">
                      <select className="select" value={selected.weight} onChange={e => patchElement(selected.key, { weight: e.target.value })} disabled={!canManage || saving}>
                        {Object.entries(FONT_WEIGHT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                      </select>
                    </Field>
                  </>
                ) : null}
                {selected.key === 'weight' ? (
                  <Field label="نوع الوزن">
                    <select className="select" value={selected.weightType} onChange={e => patchWeightType(e.target.value)} disabled={!canManage || saving}>
                      <option value="net">صافي</option>
                      <option value="gross">إجمالي</option>
                    </select>
                  </Field>
                ) : null}
                {selected.key === 'barcode' ? (
                  <Field label="هامش الرمز (مم)" hint="الهامش الصامت اللازم لقراءة الرمز">
                    <input className="input ltr" dir="ltr" type="number" step="0.5" min="0" max="6" value={selected.margin}
                      onChange={e => patchElement(selected.key, { margin: e.target.value })} disabled={!canManage || saving} />
                  </Field>
                ) : null}
                <Field label="الدوران" hint="0° أو 90° أو 180° أو 270°">
                  <select className="select" value={Number(selected.rotation)} onChange={e => patchElement(selected.key, { rotation: Number(e.target.value) })} disabled={!canManage || saving}>
                    {Object.entries(ROTATION_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </Field>
              </div>

              {selected.key !== 'barcode' && selected.key !== 'logo' ? (
                <div className="element-naming">
                  <h4>المسمّى والوحدة</h4>
                  <div className="grid2">
                    <Field label="نص قبل القيمة" hint="مثال: صافي · wt: · عيار · الصنف">
                      <input className="input" value={selected.prefix || ''} maxLength={24}
                        onChange={e => patchElement(selected.key, { prefix: e.target.value })} disabled={!canManage || saving} />
                    </Field>
                    <Field label="نص بعد القيمة" hint="مثال: k · K · جم">
                      <input className="input" value={selected.suffix || ''} maxLength={24}
                        onChange={e => patchElement(selected.key, { suffix: e.target.value })} disabled={!canManage || saving} />
                    </Field>
                    {selected.key === 'weight' ? (
                      <Field label="وحدة القياس" hint="غ · غرام · g · kg">
                        <input className="input" value={selected.unit || ''} maxLength={12} list="unit-suggestions"
                          onChange={e => patchElement(selected.key, { unit: e.target.value })} disabled={!canManage || saving} />
                        <datalist id="unit-suggestions">
                          {UNIT_SUGGESTIONS.map(unit => <option key={unit} value={unit} />)}
                        </datalist>
                      </Field>
                    ) : null}
                  </div>
                  {NAMING_PRESETS[selected.key] ? (
                    <div className="chip-row">
                      {NAMING_PRESETS[selected.key].map(preset => (
                        <button key={preset.id} type="button" className="chip" disabled={!canManage || saving}
                          onClick={() => patchElement(selected.key, preset.patch)}>{preset.label}</button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="row">
            <button type="button" className="btn btn-secondary btn-sm" onClick={undo} disabled={!canManage || !history.length}>
              <Icon name="return" /> تراجع
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={redo} disabled={!canManage || !future.length}>
              <Icon name="swap" /> إعادة
            </button>
            <button className="btn btn-primary" disabled={!canSave || saving}>{saving ? 'جارٍ الحفظ…' : 'حفظ التصميم'}</button>
          </div>
          {problems.length ? (
            <div className="notice error">
              <strong>التصميم غير صالح:</strong>
              <ul>{problems.map(problem => <li key={problem.key + problem.code}>{problem.message}</li>)}</ul>
            </div>
          ) : null}
        </section>

        <section className="panel pad stack">
          <div className="between">
            <h2 id="tagTitle">{presetName(form, preset)}</h2>
            <bdi className="muted">Code 128</bdi>
          </div>
          <div className="muted">{preset.hint}</div>

          <div className="tag-stage">
            <div className="canvas-wrap" ref={canvasRef} onPointerMove={onCanvasPointerMove} onPointerUp={onCanvasPointerUp} onPointerLeave={onCanvasPointerUp}>
              <LabelPreview
                layout={{ ...geometry, elements: form.elements, fields: form.fields }}
                payload={{ ...samplePayload, shopName, logoDataUrl }}
                shopName={shopName}
                logoDataUrl={logoDataUrl}
                scale={zoom}
                guides
                selectedKey={selectedKey}
                onElementPointerDown={onElementPointerDown}
              />
              {snapLine && snapLine.x !== null ? <div className="snap-guide snap-v" style={{ left: snapLine.x * PX_PER_MM * zoom }} /> : null}
              {snapLine && snapLine.y !== null ? <div className="snap-guide snap-h" style={{ top: snapLine.y * PX_PER_MM * zoom }} /> : null}
            </div>
          </div>

          <div className="row">
            <div className="zoom-box">
              <button type="button" className="icon-btn" aria-label="تصغير" onClick={() => setZoom(value => Math.max(0.5, Math.round((value - 0.25) * 100) / 100))} disabled={!canManage}>−</button>
              <span className="muted small ltr">{Math.round(zoom * 100)}%</span>
              <button type="button" className="icon-btn" aria-label="تكبير" onClick={() => setZoom(value => Math.min(3, Math.round((value + 0.25) * 100) / 100))} disabled={!canManage}>+</button>
            </div>
            {pieceRows.length ? (
              <label className="sample-picker">
                <span className="muted small">عيّنة</span>
                <select className="select" value={sampleId} onChange={e => setSampleId(e.target.value)}>
                  <option value="">{pieceRows[0].itemCode} · {pieceRows[0].categoryName}</option>
                  {pieceRows.slice(1).map(row => (
                    <option key={row.itemId} value={row.itemId}>{row.itemCode} · {row.categoryName} · {fmtWeight(row.netMg)} غ</option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>

          <div role="status" className={'muted small ' + (problems.length ? 'danger' : '')}>{statusText}</div>
          <button type="button" className="btn btn-secondary" onClick={printSample} disabled={problems.length > 0 || printing || !canPrint}>
            <Icon name="print" /> طباعة عيّنة
          </button>
          <small className="muted">طابق المقاس مع رول الطابعة واطبع بنسبة 100٪. الأدلة توضيحية ولا تُطبع.</small>
        </section>
      </form>

      <section className="panel" style={{ marginTop: 18 }}>
        <div className="panel-head"><h2>التصاميم المحفوظة ({templateList.length})</h2></div>
        <div className="panel-body">
          {templateList.length === 0 ? <EmptyState icon="▤" title="لا توجد تصاميم" hint="احفظ تصميماً من الأعلى." /> : (
            <div className="template-grid">
              {templateList.map(t => (
                <div key={t.id} role="button" tabIndex={0} className={'template-card ' + (form.id === t.id ? 'is-active' : '')}
                  onClick={() => { setForm(formOfTemplate(t)); setSaveError(null) }}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setForm(formOfTemplate(t)); setSaveError(null) } }}
                  aria-label={'تصميم ' + t.name}>
                  <strong>{t.name} {t.isDefault ? <span className="pill pill-gold">افتراضي</span> : null}</strong>
                  <span className="ltr">{t.widthMm}×{t.heightMm} مم{t.faceCount === 2 ? ' · وصلة ' + t.tailMm + ' مم' : ''} · إصدار {t.version}</span>
                  {canManage ? (
                    <div className="row" onClick={e => e.stopPropagation()}>
                      {!t.isDefault ? <button type="button" className="link-btn" onClick={() => makeDefault(t)}>تعيين افتراضياً</button> : null}
                      {!t.isDefault ? <button type="button" className="link-btn" style={{ color: 'var(--error)' }} onClick={() => setDeleteTarget(t)}>حذف</button> : null}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      <ConfirmDialog open={Boolean(deleteTarget)} title="حذف التصميم" tone="danger" confirmLabel="حذف التصميم"
        message={deleteTarget ? 'سيُخفى التصميم «' + deleteTarget.name + '» من قائمة التصاميم. التصاميم المستخدمة في مهام سابقة تبقى محفوظة داخل تلك المهام.' : ''}
        onClose={() => { if (!deleting) setDeleteTarget(null) }} onConfirm={doDelete} busy={deleting} />
    </div>
  )
}
