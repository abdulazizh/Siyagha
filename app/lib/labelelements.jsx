'use client'

// Browser-side mirror of the label element model. The authoritative
// implementation lives in core/labels.cjs (the server uses it to validate
// every saved design); this file re-exports it so the designer and the
// preview share one source of truth with the service.

import L from '../../core/labels.cjs'

export const ELEMENT_KEYS = L.ELEMENT_KEYS
export const ELEMENT_LABELS = L.ELEMENT_LABELS
export const ROTATIONS = L.ROTATIONS
export const ALIGNS = L.ALIGNS
export const FONT_WEIGHTS = L.FONT_WEIGHTS

export const ALIGN_LABELS = { right: 'يمين', center: 'وسط', left: 'يسار' }
export const ROTATION_LABELS = { 0: '0°', 90: '90°', 180: '180°', 270: '270°' }
export const FONT_WEIGHT_LABELS = { normal: 'عادي', bold: 'عريض' }

// The plan keeps the five prototype check boxes as the visibility switches of
// the matching elements; the barcode symbol and its number are always printed.
export const VISIBLE_ELEMENT_KEYS = ['shop', 'logo', 'category', 'karat', 'weight']
export const CHECKBOX_LABELS = {
  showShop: 'اسم المحل',
  showLogo: 'الشعار',
  showCategory: 'الصنف',
  showKarat: 'العيار',
  showWeight: 'الوزن',
}

export const UNIT_SUGGESTIONS = L.UNIT_SUGGESTIONS
export const WEIGHT_PREFIX = L.WEIGHT_PREFIX

export const faceRects = L.faceRects
export const elementBox = L.elementBox
export const defaultElements = L.defaultElements
export const checkElementBounds = L.checkElementBounds
export const elementText = L.elementText
export const textWidthMm = L.textWidthMm
export const neckAtEnd = L.neckAtEnd

export function normalizeElements(input, geometry) {
  try {
    return L.normalizeElements(input, geometry)
  } catch {
    return defaultElements(geometry)
  }
}

// Real text metrics in the browser: the canvas measures the actual glyphs of
// the shop font, the service can only estimate them.
let measureContext
function ctx() {
  if (measureContext !== undefined) return measureContext
  if (typeof document === 'undefined') { measureContext = null; return null }
  measureContext = document.createElement('canvas').getContext('2d')
  return measureContext
}

export function measureTextMm(text, fontSizePt, bold, mono) {
  const context = ctx()
  if (!context) return textWidthMm(text, fontSizePt, bold, mono)
  const px = Number(fontSizePt) * (96 / 72)
  context.font = (bold ? '700 ' : '400 ') + px + 'px ' + (mono ? '"IBM Plex Mono", Consolas, monospace' : '"Noto Sans Arabic", Tahoma, sans-serif')
  const widthPx = context.measureText(String(text || '')).width
  return (widthPx / 96) * 25.4
}

// Does the element box hold the text of this piece?
export function elementFits(element, payload = {}) {
  if (element.key === 'barcode' || element.key === 'logo') return { fits: true, lines: 0 }
  const text = elementText(element, payload)
  if (!text) return { fits: true, lines: 0 }
  const mono = element.key === 'code'
  const bold = element.weight === 'bold'
  const widthMm = measureTextMm(text, element.fontSize, bold, mono)
  const lineMm = Number(element.fontSize) * 0.3528 * 1.25
  const lines = Math.max(1, Math.ceil(widthMm / Math.max(0.2, Number(element.w) - 0.2)))
  return { fits: lines * lineMm <= Number(element.h) + 0.05, lines, lineMm, widthMm }
}

// The problems of a design: out of the label, over the fold, over the barcode
// quiet zone, or a text that does not fit the element box.
export function designProblems(elements, geometry, payload) {
  const problems = checkElementBounds(elements, geometry).map(problem => ({ ...problem }))
  for (const element of elements) {
    if (element.visible === false) continue
    if (element.key === 'barcode' || element.key === 'logo') continue
    const fit = elementFits(element, payload)
    if (!fit.fits) {
      problems.push({
        key: element.key,
        code: 'TEXT_OVERFLOW',
        message: 'نص العنصر «' + (ELEMENT_LABELS[element.key] || element.key) + '» أطول من مساحته',
      })
    }
  }
  return problems
}
