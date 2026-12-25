'use strict'
const { barcode } = require('./files.cjs')
const { elementText } = require('../core/labels.cjs')
const { normalizeReportSpec } = require('../core/reportTemplate.cjs')

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))
}

// Builds the printable HTML for a batch of label jobs. Each job renders `copies`
// labels using the layout snapshot stored with the batch.
//
// Two models are supported:
//  - the element model (docs/LABEL-DESIGNER.md): every item is an element
//    placed in millimetres from the top-left corner of the label;
//  - the legacy field model, kept so designs saved before the element
//    designer keep printing exactly as they did.
function safeLogo(value) {
  const text = String(value || '')
  return /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+\/=]+$/.test(text) ? text : ''
}

// One element of the label, positioned in millimetres and rotated around its
// own centre.
function elementHtml(element, payload, svg, logo) {
  const rotation = Number(element.rotation) || 0
  const align = element.align === 'center' ? 'center' : element.align === 'left' ? 'left' : 'right'
  // The label is RTL, so the flex axis is mirrored: flex-start is the right
  // edge there. The barcode number keeps the LTR axis.
  const rtl = element.key !== 'code'
  const justify = align === 'center'
    ? 'center'
    : rtl
      ? (align === 'left' ? 'flex-end' : 'flex-start')
      : (align === 'left' ? 'flex-start' : 'flex-end')
  const style = [
    `left:${Number(element.x)}mm`,
    `top:${Number(element.y)}mm`,
    `width:${Number(element.w)}mm`,
    `height:${Number(element.h)}mm`,
    `justify-content:${justify}`,
    rotation ? `transform:rotate(${rotation}deg)` : '',
  ].filter(Boolean).join(';')
  if (element.key === 'barcode') return `<div class="el barcode" style="${style}">${svg}</div>`
  if (element.key === 'logo') {
    return `<div class="el logo" style="${style}">${logo ? `<img src="${logo}" alt="">` : ''}</div>`
  }
  const font = Number(element.fontSize) || 0
  const bold = element.weight === 'bold' ? ';font-weight:700' : ''
  const text = escapeHtml(elementText(element, payload))
  return `<div class="el txt ${element.key}" style="${style};font-size:${font}pt;text-align:${align}${bold}">${text}</div>`
}

function labelsHtml(jobs) {
  if (!jobs.length) return '<!doctype html><html lang="ar" dir="rtl"><body>لا توجد ملصقات</body></html>'
  const first = jobs[0].payload
  const layout = first.layout || {}
  const width = Number(layout.widthMm) || 50
  const height = Number(layout.heightMm) || 25
  const tail = Number(layout.tailMm) || 0
  const faceCount = Number(layout.faceCount) || 1
  const fields = layout.fields || {}
  const fontScale = Number(fields.fontScale ?? layout.fontScale) || 1
  const showShop = fields.showShop ?? fields.shopName ?? true
  const showCategory = fields.showCategory ?? true
  const showKarat = fields.showKarat ?? true
  const showWeight = fields.showWeight ?? fields.weightNet ?? true
  const showLogo = Boolean(fields.showLogo)
  const weightType = fields.weightType === 'gross' ? 'gross' : 'net'
  // V0.7 prototype splitTagHtml(): a two-face label is two faces side by
  // side (each (width - gap) / 2 wide) with the connector strip between
  // them; the long-tail preset keeps the strip at one end.
  const split = faceCount === 2 && tail > 0
  const faceWidth = split ? (width - tail) / 2 : width
  const neckAtEnd = split && String(layout.baseTemplateId || '') === 'tail_72x10'
  const barcodeOnSecondFace = split && Number(fields.barcodeFace) === 1
  const parts = []
  for (const job of jobs) {
    const p = job.payload
    const code = p.barcode
    const jobLayout = p.layout || layout
    const jobFields = jobLayout.fields || fields
    const jobFontScale = Number(jobFields.fontScale ?? fontScale) || 1
    let svg = ''
    try { svg = barcode(code) } catch { svg = '' }
    const copies = Math.max(1, Number(job.copies) || 1)

    // ---- element model ----
    if (Array.isArray(jobLayout.elements) && jobLayout.elements.length) {
      const logo = safeLogo(p.logoDataUrl)
      const body = jobLayout.elements
        .filter(element => element.visible !== false)
        .map(element => elementHtml(element, p, svg, logo))
        .join('')
      for (let i = 0; i < copies; i++) {
        parts.push(`<div class="label elements" style="width:${width}mm;height:${height}mm">${body}</div>`)
      }
      continue
    }

    // ---- legacy field model ----
    const logo = jobFields.showLogo ? safeLogo(p.logoDataUrl) : ''
    const primaryWeight = weightType === 'gross' ? p.gross : p.net
    const weightBlock = showWeight ? `<b class="ltr">${escapeHtml(primaryWeight)} غ</b>` : ''
    const categoryLine = [showCategory ? escapeHtml(p.categoryName) : '', showKarat ? `عيار ${escapeHtml(p.karat)}` : ''].filter(Boolean).join(' · ')
    const secondaryLine = showWeight
      ? (weightType === 'net'
        ? `الإجمالي ${escapeHtml(p.gross)} غ${Number(p.otherMg) > 0 ? ` · غير الذهب ${escapeHtml(p.other)} غ` : ''}`
        : `الصافي ${escapeHtml(p.net)} غ${Number(p.otherMg) > 0 ? ` · غير الذهب ${escapeHtml(p.other)} غ` : ''}`)
      : ''
    const barcodeBlock = svg ? `<div class="bc">${svg}</div><div class="code ltr">${escapeHtml(code)}</div>` : `<div class="code ltr">${escapeHtml(code)}</div>`
    // V0.7 prototype: on a single-face label the piece details sit above the
    // barcode by default, or below it when the design sets layout=bottom.
    const detailsBelow = faceCount === 1 && jobFields.layout === 'bottom'
    const detailsBlock = `
          ${categoryLine || weightBlock ? `<div class="row" style="font-size:${(7.4 * jobFontScale).toFixed(2)}pt">${categoryLine ? `<span>${categoryLine}</span>` : ''}${weightBlock ? `<b class="ltr" style="font-size:${(8.6 * jobFontScale).toFixed(2)}pt;font-weight:700">${escapeHtml(primaryWeight)} غ</b>` : ''}</div>` : ''}
          ${secondaryLine ? `<div class="small ltr" style="font-size:${(6.4 * jobFontScale).toFixed(2)}pt">${secondaryLine}</div>` : ''}`
    for (let i = 0; i < copies; i++) {
      const logoNode = logo ? `<img class="logo" src="${logo}" alt="">` : ''
      const shopNode = showShop && p.shopName ? `<div class="shop" style="font-size:${(8 * jobFontScale).toFixed(2)}pt">${escapeHtml(p.shopName)}</div>` : ''
      const codeFace = `<div class="face code">${barcodeBlock}</div>`
      const detailsFace = `<div class="face details">${logoNode}${shopNode}${detailsBlock}</div>`
      const singleFace = `<div class="face main" style="height:${height}mm;font-size:${(7.2 * jobFontScale).toFixed(2)}pt">
          ${logoNode}
          ${shopNode}
          ${detailsBelow ? '' : detailsBlock}
          ${barcodeBlock}
          ${detailsBelow ? detailsBlock : ''}
        </div>`
      const neck = `<div class="neck"></div>`
      const faces = barcodeOnSecondFace ? [detailsFace, codeFace] : [codeFace, detailsFace]
      const body = split
        ? (neckAtEnd ? `${faces[0]}${faces[1]}${neck}` : `${faces[0]}${neck}${faces[1]}`)
        : singleFace
      parts.push(`<div class="label${split ? ' multi' : ''}"${split ? ' dir="ltr"' : ''} style="width:${width}mm;height:${height}mm;${split ? `--face:${faceWidth}mm;--gap:${tail}mm` : ''}">${body}</div>`)
    }
  }
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>
    @page{margin:0}
    *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    html,body{margin:0;padding:0;background:#fff;color:#000;font-family:"Noto Sans Arabic","Segoe UI",Tahoma,sans-serif}
    .label{page-break-after:always;break-after:page;overflow:hidden;padding:1mm 1.4mm;display:flex;flex-direction:column;line-height:1.2}
    .face{flex:0 0 auto;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;overflow:hidden;gap:.3mm}
    .logo{max-width:38%;max-height:22%;object-fit:contain;display:block}
    .shop{font-weight:700;line-height:1.2}
    .row{display:flex;gap:1.2mm;align-items:baseline;flex-wrap:nowrap;line-height:1.25}
    .small{line-height:1.2;color:#222}
    .ltr{direction:ltr;unicode-bidi:isolate;font-variant-numeric:tabular-nums}
    .bc{width:90%;display:flex;justify-content:center}
    .bc svg{width:100%;height:auto;max-height:${Math.max(5, height * 0.42).toFixed(1)}mm;display:block}
    .code{font-family:"IBM Plex Mono",Consolas,monospace;letter-spacing:.4px;font-weight:700;line-height:1.2}
    .tail{border-top:0.2mm dashed #999;gap:.3mm}
    .label.multi{flex-direction:row;align-items:center;padding:0}
    .label.multi .face{flex:0 0 var(--face);height:100%;padding:.35mm .6mm;gap:.15mm}
    .label.multi .neck{flex:0 0 var(--gap);height:3mm;background:#fff}
    .label.elements{position:relative;display:block;padding:0}
    .label .el{position:absolute;box-sizing:border-box;display:flex;align-items:center;overflow:hidden;line-height:1.2;transform-origin:center center}
    .label .el.barcode svg{width:100%;height:100%;display:block}
    .label .el.logo img{width:100%;height:100%;object-fit:contain;display:block}
    .label .el.code{font-family:"IBM Plex Mono",Consolas,monospace;letter-spacing:.4px;font-weight:700;direction:ltr;unicode-bidi:isolate}
  </style></head><body>${parts.join('')}</body></html>`
}

// Printable report page (RTL) used by the PDF export and print of every
// report. Each report may carry its own design template (a spec saved by the
// owner — see core/reportTemplate.cjs): paper size and orientation, accent
// colour, which sections print (logo, cards, summary, totals row, stamp,
// footer) and an optional title override. Without a spec the improved default
// design prints.
//
// The report may bring three extras that make the printed page clearer:
//  - meta.logoDataUrl: the shop logo, shown in the header;
//  - report.cards: the few figures the shop reads first (opening, movement,
//    closing), printed as boxes above the table;
//  - report.totalsRow: one extra row under the table (the totals of the period).
function reportHtml(report = {}, meta = {}, specInput = null) {
  const spec = normalizeReportSpec(specInput || {})
  const columns = Array.isArray(report.columns) ? report.columns : []
  const rows = Array.isArray(report.rows) ? report.rows : []
  const summary = Array.isArray(report.summary) ? report.summary : []
  const cards = Array.isArray(report.cards) ? report.cards : []
  const title = spec.title || String(report.title || 'تقرير')
  const shopName = spec.showShopName ? String(meta.shopName || 'محل الصياغة') : ''
  const logo = spec.showLogo ? safeLogo(meta.logoDataUrl) : ''
  const generated = meta.generatedAt ? new Date(meta.generatedAt) : new Date()
  const dateLabel = report.meta && report.meta.businessDate ? String(report.meta.businessDate) : ''
  const stamp = Number.isNaN(generated.getTime()) ? '' : generated.toISOString().slice(0, 19).replace('T', ' ')
  const page = spec.paper === 'a5' ? 'A5' : 'A4'
  const orient = spec.orientation === 'landscape' ? ' landscape' : ''
  const logoHtml = logo ? `<img class="logo" src="${logo}" alt="">` : ''
  const head = `<header>
    <div class="head-main">${logoHtml}<div><h1>${escapeHtml(title)}</h1><div class="meta">${escapeHtml(shopName)}${dateLabel ? ' · ' + escapeHtml(dateLabel) : ''}</div></div></div>
    ${spec.showStamp && stamp ? `<div class="meta">${escapeHtml(stamp)}</div>` : ''}
  </header>`
  const cardsHtml = spec.showCards && cards.length
    ? `<div class="cards">${cards.map(card => `<div class="card"><span>${escapeHtml(String(card.label ?? ''))}</span><strong>${escapeHtml(String(card.value ?? ''))}</strong>${card.sub !== undefined && card.sub !== null && card.sub !== '' ? `<small>${escapeHtml(String(card.sub))}</small>` : ''}</div>`).join('')}</div>`
    : ''
  // A report that prints its figures as boxes lists the remaining facts
  // instead of repeating the whole summary.
  const facts = Array.isArray(report.facts) && report.facts.length ? report.facts : summary
  const summaryHtml = spec.showSummary && facts.length
    ? `<div class="summary">${facts.map(line => `<span>${escapeHtml(String(line))}</span>`).join('')}</div>`
    : ''
  const cellClass = col => [col.numeric ? 'num' : '', col.mono ? 'mono' : ''].filter(Boolean).join(' ')
  const bodyRows = rows.map(row => `<tr>${columns.map(col => `<td class="${cellClass(col)}">${escapeHtml(String(row[col.key] ?? ''))}</td>`).join('')}</tr>`).join('')
  const totalsRow = spec.showTotalsRow && report.totalsRow
    ? `<tr class="totals">${columns.map(col => `<td class="${cellClass(col)}">${escapeHtml(String(report.totalsRow[col.key] ?? ''))}</td>`).join('')}</tr>`
    : ''
  const table = rows.length
    ? `<table><thead><tr>${columns.map(col => `<th class="${cellClass(col)}">${escapeHtml(col.label)}</th>`).join('')}</tr></thead>
      <tbody>${bodyRows}${totalsRow}</tbody></table>`
    : `<div class="empty">لا توجد بيانات لعرضها في هذا التقرير</div>`
  const foot = spec.showFooter
    ? `<footer>${escapeHtml(spec.footerText || [shopName, title].filter(Boolean).join(' · '))}</footer>`
    : ''
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>
    @page{size:${page}${orient};margin:${spec.paper === 'a5' ? '9mm' : '12mm'}}
    *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    body{font-family:"Noto Sans Arabic","Segoe UI",Tahoma,sans-serif;color:#182826;font-size:${(10 * spec.fontScale).toFixed(2)}pt;margin:0}
    header{display:flex;justify-content:space-between;align-items:center;border-bottom:2.2pt solid ${spec.accent};padding-bottom:2.6mm;margin-bottom:4mm;gap:6mm}
    .head-main{display:flex;align-items:center;gap:4mm}
    .logo{width:15mm;height:15mm;object-fit:contain;flex:none}
    h1{font-size:15pt;margin:0;color:${spec.accent}}
    .meta{font-size:8.5pt;color:#5f7370;text-align:left;direction:ltr;margin-top:.6mm}
    .cards{display:flex;gap:2.6mm;margin:0 0 4mm;flex-wrap:wrap}
    .card{flex:1 1 28mm;border:.7pt solid ${spec.accent}55;border-top:2.2pt solid ${spec.accent};border-radius:1.6mm;background:#FAFCFB;padding:2.2mm 2.8mm;display:flex;flex-direction:column;gap:.5mm}
    .card span{font-size:8.3pt;color:#5f7370;font-weight:700}
    .card strong{font-size:11.5pt;line-height:1.3;color:#182826}
    .card small{font-size:8.6pt;color:#5f7370}
    .summary{display:flex;flex-wrap:wrap;gap:1.6mm 5mm;padding:2.4mm 3mm;background:#F2F6F4;border-radius:1.6mm;margin-bottom:4mm;font-size:8.8pt;font-weight:600;color:#3D5453}
    table{width:100%;border-collapse:collapse;font-size:9.1pt}
    th{background:${spec.accent};color:#fff;padding:1.8mm 2mm;text-align:right;font-weight:700}
    td{padding:1.5mm 2mm;border-bottom:.4pt solid #DCE5E2;text-align:right}
    tr:nth-child(even) td{background:#F4F7F6}
    tr.totals td{background:#EAF1EF!important;font-weight:700;border-top:1.1pt solid ${spec.accent};border-bottom:none}
    .num{direction:ltr;unicode-bidi:isolate;text-align:right;font-variant-numeric:tabular-nums}
    .mono{font-family:"IBM Plex Mono",Consolas,monospace;direction:ltr;unicode-bidi:isolate}
    .empty{padding:10mm;text-align:center;color:#5f7370}
    footer{margin-top:4.5mm;border-top:.5pt solid #DCE5E2;padding-top:1.8mm;font-size:8pt;text-align:center;color:#5f7370}
    thead{display:table-header-group}
    tr{page-break-inside:avoid}
  </style></head><body>${head}${cardsHtml}${summaryHtml}${table}${foot}</body></html>`
}

// Printable item card (A6, RTL): the piece barcode the shop scans, the three
// weights and the card facts, laid out for the counter printer. Used by the
// item card screen's direct print button.
function itemCardHtml(card = {}, meta = {}) {
  const title = 'بطاقة قطعة'
  const shopName = String(meta.shopName || 'محل الصياغة')
  const logo = safeLogo(meta.logoDataUrl)
  const code = String(card.itemCode || '')
  const barcodeValue = String(card.barcode || code)
  let bars = ''
  try { bars = barcode(barcodeValue) } catch { bars = '' }
  const barcodeBox = bars
    ? `<div class="bc">${bars}</div><div class="code ltr">${escapeHtml(barcodeValue)}</div>`
    : `<div class="code ltr">${escapeHtml(barcodeValue)}</div>`
  const stamp = meta.generatedAt ? new Date(meta.generatedAt) : new Date()
  const stampLabel = Number.isNaN(stamp.getTime()) ? '' : stamp.toISOString().slice(0, 16).replace('T', ' ')
  const weights = [
    { label: 'الوزن الإجمالي', value: `${escapeHtml(card.gross ?? '')} غ` },
    { label: 'غير الذهب', value: `${escapeHtml(card.other ?? '')} غ` },
    { label: 'صافي الذهب', value: `${escapeHtml(card.net ?? '')} غ` },
  ]
  const facts = [
    ['الصنف', card.categoryName || '—'],
    ['العيار', card.karat || '—'],
    ['الرمز الداخلي', code || '—'],
    ['الحالة', card.statusLabel || '—'],
    ['بلد المنشأ', card.countryName || '—'],
    ['المورد', card.supplierName || 'مخزون افتتاحي'],
    ['تاريخ التسجيل', card.registeredLabel || '—'],
  ]
  const notes = card.notes ? `<div class="notes">ملاحظات: ${escapeHtml(card.notes)}</div>` : ''
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>
    @page{size:A6 portrait;margin:7mm}
    *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    body{font-family:"Noto Sans Arabic","Segoe UI",Tahoma,sans-serif;color:#142E33;font-size:10pt;margin:0}
    header{display:flex;align-items:center;gap:3mm;border-bottom:1.2pt solid #142E33;padding-bottom:2.5mm;margin-bottom:3mm}
    .logo{width:13mm;height:13mm;object-fit:contain;flex:none}
    .shop{font-weight:700;font-size:11.5pt}
    h1{margin:0;font-size:10pt;font-weight:400;color:#617574}
    .bcwrap{border:.8pt solid #C9D6D3;border-radius:2mm;padding:3mm 3mm 2mm;margin-bottom:3mm;text-align:center;background:#fff}
    .bc svg{width:88%;height:auto;max-height:24mm;display:block;margin:0 auto}
    .code{font-family:"IBM Plex Mono",Consolas,monospace;letter-spacing:.4px;font-weight:700;font-size:12pt;margin-top:1.5mm}
    .bc-type{font-size:8pt;color:#617574;margin-top:.6mm}
    .weights{display:flex;gap:2.5mm;margin-bottom:3mm}
    .weights>div{flex:1;border:.6pt solid #C9D6D3;border-radius:2mm;background:#F7FAF9;padding:2mm 2.5mm;text-align:center}
    .weights span{display:block;font-size:8pt;color:#617574;font-weight:700}
    .weights b{font-size:11.5pt}
    table{width:100%;border-collapse:collapse;font-size:9.5pt}
    td{padding:1.5mm 2mm;border-bottom:.4pt solid #DCE5E2}
    td.k{color:#617574;width:34mm}
    td.v{font-weight:600}
    .notes{margin-top:3mm;font-size:9pt;border:.4pt dashed #cfc7b2;border-radius:2mm;padding:2mm 2.5mm;color:#3D5453}
    footer{margin-top:4mm;border-top:.5pt solid #DCE5E2;padding-top:1.6mm;display:flex;justify-content:space-between;font-size:8pt;color:#617574}
    .ltr{direction:ltr;unicode-bidi:isolate}
  </style></head><body>
    <header>${logo ? `<img class="logo" src="${logo}" alt="">` : ''}<div><div class="shop">${escapeHtml(shopName)}</div><h1>${title}</h1></div></header>
    <div class="bcwrap">${barcodeBox}<div class="bc-type">${escapeHtml(card.barcodeType || 'باركود داخلي')}</div></div>
    <div class="weights">${weights.map(w => `<div><span>${w.label}</span><b class="ltr">${w.value}</b></div>`).join('')}</div>
    <table><tbody>${facts.map(([k, v]) => `<tr><td class="k">${escapeHtml(k)}</td><td class="v">${escapeHtml(String(v))}</td></tr>`).join('')}</tbody></table>
    ${notes}
    <footer><span>${escapeHtml(shopName)}</span><span class="ltr">${escapeHtml(stampLabel)}</span></footer>
  </body></html>`
}

module.exports = { labelsHtml, reportHtml, itemCardHtml, escapeHtml }
