'use strict'
const { AppError } = require('./errors.cjs')

const PRESETS = [
  { id: 'box_50x25', name: 'مستطيل للعلب', widthMm: 50, heightMm: 25, tailMm: 0, faceCount: 1, description: 'عنوان وتفاصيل ورمز على وجه واحد' },
  { id: 'small_40x20', name: 'مستطيل صغير', widthMm: 40, heightMm: 20, tailMm: 0, faceCount: 1, description: 'تفاصيل تحت الباركود' },
  { id: 'butterfly_56x13', name: 'فراشة', widthMm: 56, heightMm: 13, tailMm: 12, faceCount: 2, description: 'وجهان بعرض 22 مم ووصلة 12 مم' },
  { id: 'dumbbell_75x13', name: 'دمبل طويل', widthMm: 75, heightMm: 13, tailMm: 31, faceCount: 2, description: 'وجهان بعرض 22 مم ووصلة 31 مم' },
  { id: 'tail_72x10', name: 'ذيل طويل', widthMm: 72, heightMm: 10, tailMm: 28, faceCount: 2, description: 'وجهان متجاوران بعرض 22 مم وذيل 28 مم' },
]

// Legacy field model: kept so designs saved before the element designer keep
// printing exactly as they did.
const DEFAULT_FIELDS = {
  showShop: true,
  showCategory: true,
  showKarat: true,
  showWeight: true,
  showLogo: false,
  weightType: 'net',
  barcodeFace: 0,
  fontScale: 1,
  // V0.7 prototype: the piece details sit above the barcode ("top") or below it
  // ("bottom") on a single-face label.
  layout: 'top',
}

// ---------------------------------------------------------------------------
// Element model (docs/LABEL-DESIGNER.md).
//
// Every printed item is an element that moves on its own. Coordinates are in
// millimetres measured from the top-left corner of the label before folding:
// X grows to the right, Y downwards. The two faces, the connector strip and
// the fold line are geometry, not elements.
// ---------------------------------------------------------------------------

const ELEMENT_KEYS = ['logo', 'shop', 'barcode', 'code', 'category', 'karat', 'weight']

const ELEMENT_LABELS = {
  logo: 'شعار المحل',
  shop: 'اسم المحل',
  barcode: 'رمز Code 128',
  code: 'رقم الباركود',
  category: 'الصنف',
  karat: 'العيار',
  weight: 'الوزن',
}

const ROTATIONS = [0, 90, 180, 270]

// The barcode symbol and the logo carry no text, so their font size is 0.
const TEXT_FREE_KEYS = new Set(['barcode', 'logo'])
const ALIGNS = ['right', 'center', 'left']
const FONT_WEIGHTS = ['normal', 'bold']

const ELEMENT_DEFAULTS = {
  logo: { fontSize: 8, align: 'left', weight: 'normal', margin: 0, prefix: '', suffix: '', unit: '' },
  shop: { fontSize: 8, align: 'right', weight: 'normal', margin: 0, prefix: '', suffix: '', unit: '' },
  barcode: { fontSize: 0, align: 'center', weight: 'normal', margin: 1.5, prefix: '', suffix: '', unit: '' },
  code: { fontSize: 7, align: 'center', weight: 'normal', margin: 0, prefix: '', suffix: '', unit: '' },
  category: { fontSize: 7.4, align: 'right', weight: 'normal', margin: 0, prefix: '', suffix: '', unit: '' },
  karat: { fontSize: 7.4, align: 'right', weight: 'normal', margin: 0, prefix: 'عيار', suffix: '', unit: '' },
  weight: { fontSize: 8.6, align: 'right', weight: 'bold', margin: 0, weightType: 'net', prefix: 'صافي', suffix: '', unit: 'غ' },
}

// The word in front of the weight follows the net/gross choice unless the
// owner writes his own.
const WEIGHT_PREFIX = { net: 'صافي', gross: 'إجمالي' }

// Units offered next to the free unit field of the weight element.
const UNIT_SUGGESTIONS = ['غ', 'غرام', 'جرام', 'g', 'G', 'gm', 'كغ', 'kg']

// The wording around the value is short text.
const MAX_WORD = 24
const MAX_UNIT = 12

// The long-tail preset folds the strip: its connector sits at one end.
function neckAtEnd(baseTemplateId) {
  return String(baseTemplateId || '') === 'tail_72x10'
}

// Face geometry: face1 / connector / face2.
function faceRects(geometry = {}) {
  const width = Number(geometry.widthMm) || 0
  const height = Number(geometry.heightMm) || 0
  const tail = Number(geometry.tailMm) || 0
  const faceCount = Number(geometry.faceCount) || 1
  if (faceCount !== 2 || tail <= 0) {
    return { faces: [{ key: 'face1', x: 0, y: 0, w: width, h: height }], connector: null }
  }
  const faceW = (width - tail) / 2
  if (neckAtEnd(geometry.baseTemplateId)) {
    return {
      faces: [
        { key: 'face1', x: 0, y: 0, w: faceW, h: height },
        { key: 'face2', x: faceW, y: 0, w: faceW, h: height },
      ],
      connector: { key: 'connector', x: width - tail, y: 0, w: tail, h: height },
    }
  }
  return {
    faces: [
      { key: 'face1', x: 0, y: 0, w: faceW, h: height },
      { key: 'face2', x: faceW + tail, y: 0, w: faceW, h: height },
    ],
    connector: { key: 'connector', x: faceW, y: 0, w: tail, h: height },
  }
}

function faceWidth(template) {
  if (template.faceCount === 1) return template.widthMm
  return (template.widthMm - template.tailMm) / 2
}

// The bounding box of an element after rotation (the rotation is around the
// element centre, so 90/270 swap the sides).
function elementBox(element) {
  const w = Number(element.w) || 0
  const h = Number(element.h) || 0
  const rotation = Number(element.rotation) || 0
  const x = Number(element.x) || 0
  const y = Number(element.y) || 0
  if (rotation === 90 || rotation === 270) {
    const cx = x + w / 2
    const cy = y + h / 2
    return { x: cx - h / 2, y: cy - w / 2, w: h, h: w }
  }
  return { x, y, w, h }
}

function overlaps(a, b, tolerance = 0.05) {
  return a.x < b.x + b.w - tolerance && b.x < a.x + a.w - tolerance
        && a.y < b.y + b.h - tolerance && b.y < a.y + a.h - tolerance
}

function contains(outer, inner, tolerance = 0.05) {
  return inner.x >= outer.x - tolerance && inner.y >= outer.y - tolerance
      && inner.x + inner.w <= outer.x + outer.w + tolerance
      && inner.y + inner.h <= outer.y + outer.h + tolerance
}

// Default element layout for a geometry: one face keeps the barcode, the other
// keeps the piece details (the V0.7 prototype split tag).
function defaultElements(geometry = {}) {
  const rects = faceRects(geometry)
  const single = rects.faces.length === 1
  const codeFace = rects.faces[0]
  const detailFace = rects.faces[1] || rects.faces[0]
  // A split face is short: the default type shrinks with the face so the
  // four text lines still fit between the fold lines.
  const faceH = Number(detailFace.h) || 1
  const scale = Math.max(0.55, Math.min(1, faceH / 13))
  const round2 = value => Math.round(value * 2) / 2
  const singleScale = Math.max(0.55, Math.min(1, (Number(codeFace.h) || 25) / 25))
  const fonts = single
    ? {
      shop: round2(8 * singleScale), category: round2(7.4 * singleScale), karat: round2(7.4 * singleScale),
      weight: round2(8.6 * singleScale), code: round2(7 * singleScale),
    }
    : {
      shop: round2(6.5 * scale), category: round2(6 * scale), karat: round2(6 * scale),
      weight: round2(7 * scale), code: round2(6 * scale),
    }
  const elements = {}
  if (single) {
    const logoW = 0.16
    Object.assign(elements, {
      logo: { ...inFace(codeFace, 0, 0, logoW, 0.16), visible: false },
      shop: { ...inFace(codeFace, logoW + 0.02, 0, 1 - logoW - 0.04, 0.16), visible: true },
      category: { ...inFace(codeFace, 0.02, 0.26, 0.96, 0.14), visible: true },
      karat: { ...inFace(codeFace, 0.02, 0.40, 0.96, 0.14), visible: true },
      weight: { ...inFace(codeFace, 0.02, 0.54, 0.96, 0.16), visible: true },
      barcode: { ...inFace(codeFace, 0.02, 0.70, 0.96, 0.16), visible: true },
      code: { ...inFace(codeFace, 0.02, 0.86, 0.96, 0.14), visible: true },
    })
  } else {
    Object.assign(elements, {
      logo: { ...inFace(detailFace, 0.06, 0.02, 0.2, 0.16), visible: false },
      shop: { ...inFace(detailFace, 0.28, 0.02, 0.66, 0.22), visible: true },
      category: { ...inFace(detailFace, 0.06, 0.26, 0.88, 0.22), visible: true },
      karat: { ...inFace(detailFace, 0.06, 0.48, 0.88, 0.22), visible: true },
      weight: { ...inFace(detailFace, 0.06, 0.70, 0.88, 0.26), visible: true },
      barcode: { ...inFace(codeFace, 0.06, 0.28, 0.88, 0.42), visible: true },
      code: { ...inFace(codeFace, 0.06, 0.76, 0.88, 0.22), visible: true },
    })
  }
  const list = []
  for (const key of ELEMENT_KEYS) {
    const base = elements[key] || { x: 0, y: 0, w: 1, h: 1 }
    list.push({
      key,
      visible: base.visible !== false,
      x: base.x, y: base.y, w: base.w, h: base.h,
      rotation: 0,
      fontSize: fonts[key] !== undefined ? fonts[key] : ELEMENT_DEFAULTS[key].fontSize,
      align: ELEMENT_DEFAULTS[key].align,
      weight: ELEMENT_DEFAULTS[key].weight,
      margin: ELEMENT_DEFAULTS[key].margin,
      weightType: ELEMENT_DEFAULTS[key].weightType || 'net',
      prefix: ELEMENT_DEFAULTS[key].prefix,
      suffix: ELEMENT_DEFAULTS[key].suffix,
      unit: ELEMENT_DEFAULTS[key].unit,
    })
  }
  return list
}

function inFace(face, fx, fy, fw, fh) {
  return {
    x: Math.round((face.x + fx * face.w) * 100) / 100,
    y: Math.round((face.y + fy * face.h) * 100) / 100,
    w: Math.round((fw * face.w) * 100) / 100,
    h: Math.round((fh * face.h) * 100) / 100,
  }
}

// Coerce and validate the element list of a design.
function normalizeElements(input, geometry = {}) {
  const fallback = defaultElements(geometry)
  const byKey = new Map()
  for (const item of Array.isArray(input) ? input : []) {
    if (item && item.key) byKey.set(String(item.key), item)
  }
  const out = []
  for (const key of ELEMENT_KEYS) {
    const raw = byKey.get(key) || {}
    const def = fallback.find(item => item.key === key)
    const base = ELEMENT_DEFAULTS[key]
    const num = (value, fallbackValue, min, max, label) => {
      const n = Number(value)
      if (!Number.isFinite(n)) return fallbackValue
      if (n < min || n > max) throw new AppError('INVALID_INPUT', label + ' خارج المدى المسموح (' + min + '–' + max + ')', { field: 'elements' })
      return Math.round(n * 1000) / 1000
    }
    const rotation = Number(raw.rotation ?? 0)
    if (!ROTATIONS.includes(rotation)) throw new AppError('INVALID_INPUT', 'دوران العنصر يجب أن يكون 0 أو 90 أو 180 أو 270', { field: 'elements' })
    const align = String(raw.align ?? base.align)
    if (!ALIGNS.includes(align)) throw new AppError('INVALID_INPUT', 'محاذاة العنصر غير صالحة', { field: 'elements' })
    const weight = String(raw.weight ?? base.weight)
    if (!FONT_WEIGHTS.includes(weight)) throw new AppError('INVALID_INPUT', 'سماكة خط العنصر غير صالحة', { field: 'elements' })
    const word = (value, fallbackValue, max, label) => {
      const rawText = value === undefined || value === null ? fallbackValue : String(value)
      const trimmed = rawText.replace(/[\r\n\t]+/g, ' ').trim()
      if (trimmed.length > max) throw new AppError('INVALID_INPUT', label + ' يتجاوز ' + max + ' محرفاً', { field: 'elements' })
      return trimmed
    }
    out.push({
      key,
      visible: raw.visible === undefined ? base.visible : Boolean(raw.visible),
      x: num(raw.x, def.x, -200, 400, 'إحداثي X للعنصر «' + ELEMENT_LABELS[key] + '»'),
      y: num(raw.y, def.y, -200, 400, 'إحداثي Y للعنصر «' + ELEMENT_LABELS[key] + '»'),
      w: num(raw.w, def.w, 0.5, 300, 'عرض العنصر «' + ELEMENT_LABELS[key] + '»'),
      h: num(raw.h, def.h, 0.5, 300, 'ارتفاع العنصر «' + ELEMENT_LABELS[key] + '»'),
      rotation,
      fontSize: num(raw.fontSize, def.fontSize, TEXT_FREE_KEYS.has(key) ? 0 : 3, 24, 'حجم خط العنصر «' + ELEMENT_LABELS[key] + '»'),
      align,
      weight,
      margin: num(raw.margin, base.margin, 0, 6, 'هامش الرمز في العنصر «' + ELEMENT_LABELS[key] + '»'),
      weightType: raw.weightType === 'gross' ? 'gross' : 'net',
      prefix: word(raw.prefix, base.prefix, MAX_WORD, 'النص قبل قيمة العنصر «' + ELEMENT_LABELS[key] + '»'),
      suffix: word(raw.suffix, base.suffix, MAX_WORD, 'النص بعد قيمة العنصر «' + ELEMENT_LABELS[key] + '»'),
      unit: word(raw.unit, base.unit, MAX_UNIT, 'وحدة قياس العنصر «' + ELEMENT_LABELS[key] + '»'),
    })
  }
  return out
}

// Bounds of every element against the label, the faces and the barcode quiet
// zone. Returns a list of problems; an empty list means the design is valid.
function checkElementBounds(elements = [], geometry = {}) {
  const problems = []
  const rects = faceRects(geometry)
  const label = { x: 0, y: 0, w: Number(geometry.widthMm) || 0, h: Number(geometry.heightMm) || 0 }
  const barcode = elements.find(el => el.key === 'barcode' && el.visible !== false)
  // The Code 128 quiet zone sits at the two ends of the symbol, so the
  // protected strip is horizontal: the human-readable number below the
  // bars stays outside it.
  const protectedZone = barcode
    ? {
      x: Number(barcode.x) - Number(barcode.margin || 0),
      y: Number(barcode.y),
      w: Number(barcode.w) + 2 * Number(barcode.margin || 0),
      h: Number(barcode.h),
    }
    : null
  for (const element of elements) {
    if (element.visible === false) continue
    const box = elementBox(element)
    const name = ELEMENT_LABELS[element.key] || element.key
    if (!contains(label, box)) {
      problems.push({ key: element.key, code: 'OUT_OF_LABEL', message: 'العنصر «' + name + '» خارج حدود الملصق' })
      continue
    }
    const inFace = rects.faces.some(face => contains(face, box))
    if (!inFace) {
      problems.push({ key: element.key, code: 'OUT_OF_FACE', message: 'العنصر «' + name + '» يقع على الوصلة أو منطقة الطي أو خارج الوجه' })
      continue
    }
    if (protectedZone && element.key !== 'barcode' && overlaps(box, protectedZone)) {
      problems.push({ key: element.key, code: 'OVER_BARCODE', message: 'العنصر «' + name + '» يتداخل مع هامش رمز الباركود' })
    }
  }
  return problems
}

// Approximate text width in millimetres. The server has no font metrics, so
// the width is estimated from the glyph classes; the designer measures the
// real width in the browser.
function textWidthMm(text, fontSizePt, bold, mono) {
  const em = Number(fontSizePt) * 0.3528
  if (!em) return 0
  let units = 0
  for (const ch of String(text)) {
    const code = ch.codePointAt(0)
    if (code >= 0x0600 && code <= 0x06ff) units += 0.52
    else if (ch === ' ') units += 0.28
    else if (ch >= '0' && ch <= '9') units += mono ? 0.6 : 0.55
    else if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) units += mono ? 0.6 : 0.55
    else units += 0.33
  }
  return units * em * (bold ? 1.05 : 1)
}

function textLines(text, widthMm, fontSizePt, bold, mono) {
  const words = String(text || '').split(/\s+/).filter(Boolean)
  if (!words.length) return 0
  const space = textWidthMm(' ', fontSizePt, bold, mono)
  let lines = 1
  let current = 0
  for (const word of words) {
    const w = textWidthMm(word, fontSizePt, bold, mono)
    if (current > 0 && current + space + w > Number(widthMm) + 0.05) { lines += 1; current = w }
    else current += (current ? space : 0) + w
  }
  return lines
}

// The value an element prints, without the wording around it.
function elementValue(element, payload = {}) {
  switch (element.key) {
    case 'shop': return String(payload.shopName || '')
    case 'category': return String(payload.categoryName || '')
    case 'karat': return payload.karat === null || payload.karat === undefined ? '' : String(payload.karat)
    case 'weight': {
      const value = element.weightType === 'gross' ? payload.gross : payload.net
      return value === null || value === undefined ? '' : String(value)
    }
    case 'code': return String(payload.barcode || '')
    default: return ''
  }
}

// The text an element prints for a given piece: the wording the owner chose
// around the value (prefix before it, unit and suffix after it). The default
// wording reproduces the classic label: «عيار 21» and «صافي 5.000 غ».
function elementText(element, payload = {}) {
  const prefix = String(element.prefix ?? '').trim()
  const suffix = String(element.suffix ?? '').trim()
  const unit = String(element.unit ?? '').trim()
  const value = elementValue(element, payload)
  let text = ''
  if (prefix) text += prefix + (value || unit ? ' ' : '')
  if (value) text += value
  if (unit) text += (value ? ' ' : '') + unit
  // The suffix sticks to the value: «21k» not «21 k».
  if (suffix) text += suffix
  return text
}

// Does the element box hold the text of this piece?
function elementFits(element, payload = {}) {
  if (element.key === 'barcode' || element.key === 'logo') return { fits: true, lines: 0 }
  const text = elementText(element, payload)
  if (!text) return { fits: true, lines: 0 }
  const mono = element.key === 'code'
  const bold = element.weight === 'bold'
  const lines = textLines(text, element.w, element.fontSize, bold, mono)
  const lineMm = Number(element.fontSize) * 0.3528 * 1.25
  return { fits: lines * lineMm <= Number(element.h) + 0.05, lines, lineMm }
}

function normalize(input = {}) {
  const preset = PRESETS.find(p => p.id === input.baseTemplateId) || PRESETS[0]
  const widthMm = Number(input.widthMm ?? preset.widthMm)
  const heightMm = Number(input.heightMm ?? preset.heightMm)
  const tailMm = Number(input.tailMm ?? preset.tailMm)
  const faceCount = Number(input.faceCount ?? preset.faceCount)
  const name = String(input.name ?? preset.name).trim()
  const fields = { ...DEFAULT_FIELDS, ...(input.fields || {}) }
  if (!name || name.length > 60) throw new AppError('INVALID_INPUT', 'اسم التصميم مطلوب (60 محرفاً كحد أقصى)', { field: 'name' })
  const bad = (message, field) => { throw new AppError('INVALID_INPUT', message, { field }) }
  if (!Number.isFinite(widthMm) || widthMm < 20 || widthMm > 120) bad('عرض الملصق بين 20 و120 مم', 'widthMm')
  if (!Number.isFinite(heightMm) || heightMm < 8 || heightMm > 70) bad('ارتفاع الملصق بين 8 و70 مم', 'heightMm')
  if (![1, 2].includes(faceCount)) bad('عدد الأوجه غير صالح', 'faceCount')
  if (!Number.isFinite(tailMm) || tailMm < 0 || (faceCount === 1 && tailMm !== 0) || (faceCount === 2 && tailMm > widthMm - 30))
    bad('قياس الوصلة أو الذيل غير صالح', 'tailMm')
  const face = faceCount === 1 ? widthMm : (widthMm - tailMm) / 2
  if (face < 15) bad('عرض الوجه أقل من 15 مم؛ اختر رولاً أعرض', 'widthMm')
  if (!['net', 'gross'].includes(fields.weightType)) bad('نوع الوزن غير صالح', 'weightType')
  if (![0, 1].includes(Number(fields.barcodeFace))) bad('وجه الباركود غير صالح', 'barcodeFace')
  const scale = Number(fields.fontScale)
  if (!Number.isFinite(scale) || scale < 0.6 || scale > 1.5) bad('حجم الخط يجب أن يكون بين 0.6 و1.5', 'fontScale')
  const geometry = { baseTemplateId: preset.id, widthMm, heightMm, tailMm, faceCount }
  const elements = normalizeElements(input.elements, geometry)
  const problems = checkElementBounds(elements, geometry)
  if (problems.length) {
    throw new AppError('INVALID_INPUT', problems[0].message, { field: 'elements', details: { problems } })
  }
  const normalized = {
    baseTemplateId: preset.id,
    name,
    widthMm: Math.round(widthMm * 100) / 100,
    heightMm: Math.round(heightMm * 100) / 100,
    tailMm: Math.round(tailMm * 100) / 100,
    faceCount,
    fields: {
      showShop: Boolean(fields.showShop),
      showCategory: Boolean(fields.showCategory),
      showKarat: Boolean(fields.showKarat),
      showWeight: Boolean(fields.showWeight),
      showLogo: Boolean(fields.showLogo),
      weightType: fields.weightType,
      barcodeFace: Number(fields.barcodeFace),
      fontScale: Math.round(scale * 100) / 100,
      layout: fields.layout === 'bottom' ? 'bottom' : 'top',
    },
    elements,
  }
  return normalized
}

module.exports = {
  PRESETS, DEFAULT_FIELDS, faceWidth, normalize,
  ELEMENT_KEYS, ELEMENT_LABELS, ELEMENT_DEFAULTS, ROTATIONS, ALIGNS, FONT_WEIGHTS,
  faceRects, elementBox, defaultElements, normalizeElements, checkElementBounds,
  elementText, elementValue, elementFits, textWidthMm, textLines, neckAtEnd,
  WEIGHT_PREFIX, UNIT_SUGGESTIONS, MAX_WORD, MAX_UNIT,
}
