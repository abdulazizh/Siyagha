'use client'
import { useEffect, useRef, useState } from 'react'
import { ipc, perm } from './api'
import { Modal, LoadingState, InlineError, useAsync, useToast } from './ui'
import Icon from './icons'

// Paper widths for the preview iframe (96dpi ≈ 3.78 px/mm).
const PAPER_PX = { a4: { w: 794, h: 1123 }, a5: { w: 559, h: 794 }, roll80: { w: 302, h: 1123 } }

// «طباعة فاتورة الزبون» — picks the invoice template from the menu, shows a
// live preview of this sale and opens the print dialog (the browser saves the
// invoice as PDF or sends it to the printer). Word templates have no on-screen
// page: the same button downloads the rendered .docx instead. Sellers may
// print their own sales; only the owner sees the default/design links.
export default function InvoicePrintModal({ open, saleId, saleNumber, actor, navigate, onClose }) {
  const toast = useToast()
  const templates = useAsync(() => (open ? ipc('invoices', 'list') : Promise.resolve(null)), [open])
  const list = (templates.data || []).filter(t => t.active)
  const [templateId, setTemplateId] = useState('')
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [scale, setScale] = useState(1)
  const boxRef = useRef(null)
  const canManage = perm(actor, 'identity.manage')

  // Reset when a new sale is opened.
  useEffect(() => {
    if (open) { setTemplateId(''); setPreview(null); setError(null) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, saleId])

  // Start from the default template once the list arrives.
  useEffect(() => {
    if (!open || !list.length || templateId) return
    const def = list.find(t => t.isDefault) || list[0]
    setTemplateId(def.id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, templates.data])

  // Live preview of this sale with the chosen template.
  useEffect(() => {
    if (!open || !saleId || !templateId) return
    let cancelled = false
    setBusy(true)
    ipc('invoices', 'render', { saleId, templateId, preview: true })
      .then(res => { if (!cancelled) { setPreview(res); setError(null) } })
      .catch(e => { if (!cancelled) setError(e) })
      .finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true }
  }, [open, saleId, templateId])

  // Fit the paper into the preview box.
  useEffect(() => {
    if (!preview) return
    const paper = PAPER_PX[preview.paper] || PAPER_PX.a5
    const boxWidth = boxRef.current?.clientWidth || 560
    setScale(Math.min(1.55, Math.max(0.3, (boxWidth - 12) / paper.w)))
  }, [preview])

  const selected = list.find(t => t.id === templateId)
  const isDefaultSelected = Boolean(selected && selected.isDefault)
  const isDocx = Boolean(selected && selected.kind === 'DOCX')
  const paper = preview && !preview.docx ? (PAPER_PX[preview.paper] || PAPER_PX.a5) : PAPER_PX.a5

  async function doPrint() {
    setError(null)
    setBusy(true)
    try {
      const res = await ipc('invoices', 'render', { saleId, templateId })
      if (res.download) toast.success(`نُزّلت الفاتورة ${res.number || ''} بصيغة Word — افتحها واطبعها من برنامج Word.`)
      else toast.success(`فُتح حوار الطباعة للفاتورة ${res.number} — اختر الطابعة أو «حفظ كملف PDF».`)
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  async function makeDefault() {
    try {
      await ipc('invoices', 'setDefault', { id: templateId })
      toast.success('صار هذا القالب هو الافتراضي لفواتير الزبائن')
      await templates.reload()
    } catch (e) { toast.error(e.message) }
  }

  return (
    <Modal
      open={open}
      title={`فاتورة البيع ${preview?.number || saleNumber || ''}`}
      subtitle="اختر القالب من القائمة ثم اطبع الفاتورة للزبون أو احفظها PDF."
      onClose={onClose}
      size="lg"
      footer={(
        <>
          {canManage && !isDefaultSelected ? (
            <button type="button" className="btn btn-ghost" onClick={makeDefault} disabled={busy}>اجعله الافتراضي</button>
          ) : null}
          {canManage && navigate ? (
            <button type="button" className="btn btn-ghost" onClick={() => { onClose(); navigate('settings', { tab: 'invoices' }) }}>
              <Icon name="edit" className="icon-sm" /> تصميم الفواتير
            </button>
          ) : null}
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>إغلاق</button>
          <button type="button" className="btn btn-primary" onClick={doPrint} disabled={busy || !templateId}>
            <Icon name="print" className="icon-sm" /> {busy ? 'جارٍ التجهيز…' : isDocx ? 'تنزيل فاتورة Word' : 'طباعة الفاتورة'}
          </button>
        </>
      )}
    >
      {templates.loading && !templates.data ? <LoadingState /> : templates.error ? <InlineError error={templates.error} /> : !list.length ? (
        <InlineError error={{ message: 'لا توجد قوالب فواتير. اطلب من المالك إنشاء قالب من قسم «فواتير الزبائن» في الإعدادات.' }} />
      ) : (
        <>
          <div className="row" style={{ gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <label className="field" style={{ flex: '1 1 260px', minWidth: 220 }}>
              <span className="muted small">القالب</span>
              <select className="select" value={templateId} onChange={e => setTemplateId(e.target.value)} disabled={busy}>
                {list.map(t => (
                  <option key={t.id} value={t.id}>
                    {t.name}{t.isDefault ? ' ★' : ''} · {t.kind === 'DESIGN' ? 'تصميم' : t.kind === 'DOCX' ? 'Word' : 'مرفوع'}
                  </option>
                ))}
              </select>
            </label>
            {preview && !preview.docx ? <span className="muted small">ورق: {preview.paper === 'a4' ? 'A4' : preview.paper === 'a5' ? 'A5' : preview.paper === 'roll80' ? 'رول 80مم' : 'مخصص'}</span> : null}
          </div>
          <InlineError error={error} />
          {preview && preview.docx ? (
            <div className="panel pad" style={{ marginTop: 10, textAlign: 'center' }}>
              <Icon name="file" style={{ fontSize: 34, opacity: .55 }} />
              <h3 style={{ margin: '8px 0 4px' }}>قالب Word</h3>
              <p className="muted" style={{ margin: 0 }}>
                تُجهَّز هذه الفاتورة ملف ‎.docx‎ يُفتح في برنامج Word ببيانات هذا البيع
                {preview.number ? ` (فاتورة ${preview.number})` : ''}. اضغط «تنزيل فاتورة Word» ثم افتح الملف واطبعه أو احفظه PDF من داخل Word.
              </p>
            </div>
          ) : (
          <div ref={boxRef} className="panel pad" style={{ marginTop: 10, background: 'var(--bg-inset, #eef1ef)', overflow: 'auto', maxHeight: '58vh' }}>
            {preview ? (
              <div style={{ width: paper.w * scale, height: paper.h * scale, margin: '0 auto', boxShadow: '0 2px 10px rgba(0,0,0,.18)', background: '#fff' }}>
                <iframe
                  srcDoc={preview.html}
                  sandbox="allow-same-origin"
                  title="معاينة الفاتورة"
                  style={{ width: paper.w, height: paper.h, border: 0, transform: `scale(${scale})`, transformOrigin: 'top right', background: '#fff' }}
                />
              </div>
            ) : <LoadingState label="جارٍ تجهيز المعاينة…" />}
          </div>
          )}
        </>
      )}
    </Modal>
  )
}
