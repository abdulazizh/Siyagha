'use client'

import { useEffect, useRef } from 'react'
import JsBarcode from 'jsbarcode'

// Barcode label rendering shared by the print screen, the barcode centre and
// the designer.
//
// The V0.7 prototype and the element plan (docs/LABEL-DESIGNER.md) put every
// item on the label as an element placed in millimetres from the top-left
// corner of the label before folding. The preview draws those elements on the
// same grid the printer uses (5 px per millimetre) and can show the guides —
// the two faces, the connector and the fold lines — that are never printed.

import { faceRects, ELEMENT_LABELS, elementText } from './labelelements'

export const PX_PER_MM = 5

export const DEFAULT_FIELDS = {
  showShop: true, showCategory: true, showKarat: true, showWeight: true, showLogo: false,
  weightType: 'net', barcodeFace: 0, fontScale: 1, layout: 'top',
}

export const SAMPLE = {
  shopName: 'محل الصياغة', categoryName: 'خاتم', karat: 21, net: '4.25', gross: '4.5', other: '0.25',
  netMg: 4250, grossMg: 4500, otherMg: 250, barcode: 'SG0000123',
}

// The prototype's tagPresets keys, used for the preview shape.
export const SHAPE_BY_PRESET = {
  box_50x25: 'box',
  small_40x20: 'miniBox',
  butterfly_56x13: 'butterfly',
  dumbbell_75x13: 'dumbbell',
  tail_72x10: 'tail',
}

export function ptPx(pt, scale) { return Number((pt * scale * 0.3528 * PX_PER_MM).toFixed(2)) }

// Real Code 128 SVG — the same symbology JsBarcode prints in the main process
// — so the on-screen preview can be scanned by the phone camera as well.
// preserveAspectRatio="none" lets the bars fill the whole barcode element box
// (Code 128 only needs uniform bars; stretching 1D bars keeps them readable).
export function BarcodePreview({ code, heightPx, fill }) {
  const svgRef = useRef(null)
  const text = String(code || 'SG0000000')
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    try {
      JsBarcode(svg, text, {
        format: 'CODE128',
        width: 2,
        height: 52,
        margin: 22,
        displayValue: false,
        background: '#ffffff',
        lineColor: '#142E33',
      })
      svg.setAttribute('preserveAspectRatio', 'none')
      svg.style.width = '100%'
      svg.style.height = '100%'
      svg.style.display = 'block'
    } catch {
      svg.innerHTML = ''
    }
  }, [text])
  const style = fill
    ? { width: '100%', height: '100%', display: 'block' }
    : { width: '100%', height: heightPx, display: 'block', flex: '1 1 auto', minHeight: '4mm' }
  return <svg ref={svgRef} style={style} aria-hidden="true" />
}

// One element of the label.
function ElementView({ element, payload, scale, selectedKey, onSelect, onPointerDown }) {
  const px = value => value * PX_PER_MM * scale
  const rotation = Number(element.rotation) || 0
  const align = element.align === 'center' ? 'center' : element.align === 'left' ? 'left' : 'right'
  // The element box is RTL for Arabic text, so the flex axis is mirrored:
  // flex-start is the right edge there.
  const rtl = element.key !== 'code'
  const justify = align === 'center'
    ? 'center'
    : rtl
      ? (align === 'left' ? 'flex-end' : 'flex-start')
      : (align === 'left' ? 'flex-start' : 'flex-end')
  const base = {
    position: 'absolute',
    left: px(element.x), top: px(element.y), width: px(element.w), height: px(element.h),
    transform: rotation ? `rotate(${rotation}deg)` : undefined,
    transformOrigin: 'center center',
    justifyContent: justify,
  }
  const selected = selectedKey === element.key
  const shell = {
    ...base,
    display: 'flex', alignItems: 'center', overflow: 'hidden', lineHeight: 1.2,
    cursor: onPointerDown ? 'grab' : 'default',
    outline: selected ? '1px solid var(--focus)' : 'none',
    outlineOffset: selected ? '1px' : undefined,
  }
  const handlePointerDown = onPointerDown ? event => onPointerDown(event, element) : undefined

  if (element.key === 'barcode') {
    return (
      <div className="lp-el lp-barcode" style={shell} onPointerDown={handlePointerDown} data-element={element.key}>
        <BarcodePreview code={payload.barcode} fill />
      </div>
    )
  }
  if (element.key === 'logo') {
    const src = payload.logoDataUrl || ''
    return (
      <div className="lp-el lp-logo" style={shell} onPointerDown={handlePointerDown} data-element={element.key}>
        {src ? <img src={src} alt="" style={{ width: '100%', height: '100%', objectFit: 'contain' }} /> : null}
      </div>
    )
  }
  const text = elementText(element, payload)
  const mono = element.key === 'code'
  return (
    <div
      className={`lp-el lp-text lp-${element.key}${mono ? ' lp-mono' : ''}`}
      style={{
        ...shell,
        fontSize: ptPx(element.fontSize, scale),
        fontWeight: element.weight === 'bold' ? 700 : 400,
        textAlign: align,
        direction: mono ? 'ltr' : 'rtl',
      }}
      onPointerDown={handlePointerDown}
      data-element={element.key}
    >
      {text}
    </div>
  )
}

// The guides: the label bounds, the two faces, the connector strip and the
// fold line. They are shown in the designer and never printed.
function Guides({ geometry, scale }) {
  const px = value => value * PX_PER_MM * scale
  const rects = faceRects(geometry)
  return (
    <div className="lp-guides" aria-hidden="true">
      {rects.faces.map(face => (
        <div key={face.key} className="lp-face-guide" style={{ left: px(face.x), top: px(face.y), width: px(face.w), height: px(face.h) }} />
      ))}
      {rects.connector ? (
        <div className="lp-neck-guide" style={{ left: px(rects.connector.x), top: 0, width: px(rects.connector.w), height: px(rects.connector.h) }} />
      ) : null}
    </div>
  )
}

export function LabelPreview({ layout, payload, shopName, logoDataUrl, scale = 1, guides = false, selectedKey, onSelect, onElementPointerDown }) {
  const fields = { ...DEFAULT_FIELDS, ...((layout && layout.fields) || {}) }
  const width = Number(layout?.widthMm) || 50
  const height = Number(layout?.heightMm) || 25
  const tail = Number(layout?.tailMm) || 0
  const faceCount = Number(layout?.faceCount) || 1
  const fontScale = Number(fields.fontScale) || 1
  const p = { ...SAMPLE, ...(payload || {}) }
  if (!p.shopName) p.shopName = shopName
  if (!p.logoDataUrl) p.logoDataUrl = logoDataUrl || ''
  const elements = Array.isArray(layout?.elements) ? layout.elements : null
  const px = value => value * PX_PER_MM * scale

  if (elements && elements.length) {
    const geometry = { baseTemplateId: layout?.baseTemplateId, widthMm: width, heightMm: height, tailMm: tail, faceCount }
    return (
      <div
        className={`label-preview elements${guides ? ' with-guides' : ''}`}
        style={{ width: px(width), height: px(height), flex: '0 0 auto', position: 'relative' }}
      >
        {guides ? <Guides geometry={geometry} scale={scale} /> : null}
        {elements.map(element => (
          <ElementView
            key={element.key}
            element={element}
            payload={p}
            scale={scale}
            selectedKey={selectedKey}
            onSelect={onSelect}
            onPointerDown={onElementPointerDown}
          />
        ))}
      </div>
    )
  }

  // ---- legacy field model (designs saved before the element designer) ----
  const split = faceCount === 2 && tail > 0
  const faceW = (split ? (width - tail) / 2 : width) * PX_PER_MM
  const labelW = width * PX_PER_MM
  const labelH = height * PX_PER_MM
  const neckW = tail * PX_PER_MM
  const bcH = Math.max(5, (split ? (width - tail) / 2 : height) * 0.42) * PX_PER_MM
  const code = p.barcode
  const codeFirst = Number(fields.barcodeFace) !== 1
  const shape = SHAPE_BY_PRESET[layout?.baseTemplateId] || 'box'
  const neckAtEnd = split && shape === 'tail'
  const primary = fields.weightType === 'gross' ? p.gross : p.net
  const secondary = fields.weightType === 'gross'
    ? `الصافي ${p.net} غ${Number(p.otherMg) > 0 ? ` · غير الذهب ${p.other} غ` : ''}`
    : `الإجمالي ${p.gross} غ${Number(p.otherMg) > 0 ? ` · غير الذهب ${p.other} غ` : ''}`

  const barcodeBlock = (
    <>
      <div className="l-bc" style={{ width: '90%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', flex: '1 1 auto', minHeight: '4mm' }}>
        <BarcodePreview code={code} heightPx={bcH} />
      </div>
      <div className="l-code" style={{ fontSize: ptPx(7, fontScale) }}>{code}</div>
    </>
  )
  const detailsBelow = !split && fields.layout === 'bottom'
  const detailsBlock = (
    <>
      {(fields.showCategory || fields.showKarat || fields.showWeight) ? (
        <div className="l-row" style={{ fontSize: ptPx(7.4, fontScale) }}>
          {fields.showCategory || fields.showKarat ? (
            <span>{[fields.showCategory ? p.categoryName : '', fields.showKarat ? `عيار ${p.karat}` : ''].filter(Boolean).join(' · ')}</span>
          ) : null}
          {fields.showWeight ? <b style={{ fontSize: ptPx(8.6, fontScale), fontWeight: 700 }}>{primary} غ</b> : null}
        </div>
      ) : null}
      {fields.showWeight ? <div className="ltr" style={{ fontSize: ptPx(6.4, fontScale), color: '#222', direction: 'ltr' }}>{secondary}</div> : null}
    </>
  )
  const logoNode = fields.showLogo && p.logoDataUrl
    ? <img src={p.logoDataUrl} alt="" style={{ maxWidth: '38%', maxHeight: Math.max(10, labelH * 0.22), objectFit: 'contain', display: 'block' }} />
    : null
  const shopNode = fields.showShop && p.shopName ? <div className="l-shop" style={{ fontSize: ptPx(8, fontScale) }}>{p.shopName}</div> : null

  if (split) {
    const codeFace = (
      <div className="label-face code" style={{ width: faceW, height: labelH, flex: '0 0 auto' }}>
        {barcodeBlock}
      </div>
    )
    const detailsFace = (
      <div className="label-face details" style={{ width: faceW, height: labelH, flex: '0 0 auto' }}>
        {logoNode}
        {shopNode}
        {detailsBlock}
      </div>
    )
    const neck = <div className="neck" style={{ width: neckW, flex: '0 0 auto' }} aria-hidden="true" />
    const faces = codeFirst ? [codeFace, detailsFace] : [detailsFace, codeFace]
    return (
      <div className={`label-preview multi shape-${shape}`} style={{ width: labelW, height: labelH, flex: '0 0 auto' }} dir="ltr">
        {neckAtEnd ? <>{faces[0]}{faces[1]}{neck}</> : <>{faces[0]}{neck}{faces[1]}</>}
      </div>
    )
  }

  return (
    <div className="label-preview" style={{ width: labelW, height: labelH, flex: '0 0 auto' }} dir="rtl">
      <div className="label-face" style={{ height: labelH, flex: '0 0 auto', fontSize: ptPx(7.2, fontScale), gap: 1.5 }}>
        {logoNode}
        {shopNode}
        {detailsBelow ? null : detailsBlock}
        {barcodeBlock}
        {detailsBelow ? detailsBlock : null}
      </div>
    </div>
  )
}

export function TemplateShape({ t }) {
  const ratio = Math.min(1, 120 / Math.max(1, Number(t.widthMm) || 50))
  const w = Math.max(44, (Number(t.widthMm) || 50) * 1.7 * ratio + 18)
  const h = Math.max(14, (Number(t.heightMm) || 25) * 1.7 * ratio)
  const tailPct = t.faceCount === 2 && t.widthMm ? Math.min(70, Math.max(10, (Number(t.tailMm) || 0) / Number(t.widthMm) * 100)) : 0
  return (
    <div className="template-shape" aria-hidden="true">
      <div className="shape" style={{ width: w, height: h, flexDirection: 'row' }}>
        <span style={{ flex: 1, borderInlineEnd: t.faceCount === 2 ? '1px dashed var(--muted)' : 'none' }} />
        <span style={{ flex: 1, display: t.faceCount === 2 ? 'block' : 'none', borderInlineEnd: tailPct ? '1px dashed var(--muted)' : 'none' }} />
        {tailPct ? <span style={{ width: `${tailPct}%`, background: 'var(--surface-2)' }} /> : null}
      </div>
    </div>
  )
}
