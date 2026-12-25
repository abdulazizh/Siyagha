'use strict'
const { DOMParser, XMLSerializer } = require('@xmldom/xmldom')
const { open, addLogo } = require('./word.cjs')
const { grams, formatIqd } = require('../core/gold.cjs')
const { amountWords } = require('../core/tafqit.cjs')

// فاتورة الزبون بصيغة Word: ملف ‎.docx‎ يرفعه المالك ويتضمن رموز {{...}}
// تُستبدل ببيانات البيع، تماماً كقوالب HTML. المستند الناتج يُنزَّل ويُفتح
// في Word على حاسوب المحل.
//
// الرموز العددية تُستبدل أينما وردت داخل الفقرة (حتى لو قسّمها Word على
// أكثر من run)، ورموز الجداول تستبدل فقرتها كاملة:
//   {{items}} جدول القطع · {{totals}} صندوق الإجماليات · {{karat_summary}}
//   ملخص الأوزان حسب العيار.

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]))
const xml = s => new DOMParser().parseFromString(s, 'application/xml')
const DOC_PARTS = /^word\/(document|footer\d+|header\d+)\.xml$/

const TOKEN_RE = /\{\{\s*(shop|logo|title|number|date|time|seller|customer|customer_code|customer_phone|items|totals|karat_summary|count|total|total_weight|amount_words|notes|footer)\s*\}\}/g
const ANY_INVOICE_TOKEN_RE = /\{\{\s*(shop|logo|title|number|date|time|seller|customer|customer_code|customer_phone|items|totals|karat_summary|count|total|total_weight|amount_words|notes|footer)\s*\}\}/

function hasInvoiceToken(text) {
  return ANY_INVOICE_TOKEN_RE.test(String(text || ''))
}

function cellXml(text, { bold = false, shade = null, numeric = false } = {}) {
  const runPr = bold ? '<w:rPr><w:b/></w:rPr>' : ''
  return `<w:tc><w:tcPr>${shade ? `<w:shd w:val="clear" w:fill="${shade}"/>` : ''}</w:tcPr>` +
    `<w:p><w:pPr><w:bidi/>${numeric ? '<w:jc w:val="left"/>' : ''}</w:pPr>` +
    `<w:r>${runPr}<w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p></w:tc>`
}

// جدول القطع المباعة — نفس أعمدة فاتورة HTML.
function itemsTableXml(data) {
  const header = ['#', 'الرمز', 'الصنف', 'العيار', 'الإجمالي (غ)', 'غير الذهب (غ)', 'الصافي (غ)', 'السعر النهائي']
  const rows = (data.items || []).map((item, index) => [
    String(index + 1), item.itemCode || item.barcode || '', item.categoryName || '',
    String(item.karat ?? ''), grams(item.grossMg), grams(item.otherMg), grams(item.netMg), formatIqd(item.finalIqd),
  ])
  const trs = [header, ...rows].map((row, ri) =>
    '<w:tr>' + row.map((value, ci) => cellXml(value, { bold: ri === 0, shade: ri === 0 ? 'EFE7D2' : null, numeric: ci !== 2 })).join('') + '</w:tr>')
  return `<w:tbl xmlns:w="${W}"><w:tblPr><w:bidiVisual/><w:tblW w:w="5000" w:type="pct"/>` +
    '<w:tblBorders>' +
    ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(side => `<w:${side} w:val="single" w:sz="4" w:color="B9AC8C"/>`).join('') +
    '</w:tblBorders></w:tblPr>' + trs.join('') + '</w:tbl>'
}

// صندوق الإجماليات: عدد القطع · صافي الوزن · المبلغ الإجمالي.
function totalsTableXml(data) {
  const rows = [
    ['عدد القطع', String(data.count ?? '')],
    ['صافي الوزن', `${grams(data.totalWeightMg)} غ`],
    ['المبلغ الإجمالي', formatIqd(data.totalIqd)],
  ]
  const trs = rows.map(([label, value], ri) =>
    '<w:tr>' + cellXml(label, { bold: ri === 2, shade: ri === 2 ? 'EFE7D2' : null }) + cellXml(value, { bold: true, shade: ri === 2 ? 'EFE7D2' : null, numeric: true }) + '</w:tr>')
  return `<w:tbl xmlns:w="${W}"><w:tblPr><w:bidiVisual/><w:tblW w:w="5000" w:type="pct"/></w:tblPr>` + trs.join('') + '</w:tbl>'
}

// ملخص الأوزان حسب العيار — سطر لكل عيار.
function karatSummaryXml(data) {
  const entries = Object.entries(data.byKarat || {})
    .filter(([, bucket]) => bucket && (bucket.count > 0 || bucket.weightMg > 0))
  return entries.map(([karat, bucket]) =>
    `<w:p xmlns:w="${W}"><w:pPr><w:bidi/></w:pPr><w:r><w:t xml:space="preserve">عيار ${esc(karat)} · ${esc(bucket.count)} قطعة · ${esc(grams(bucket.weightMg))} غ</w:t></w:r></w:p>`).join('')
}

function tokenValues(data) {
  const customer = data.customer
  return {
    shop: data.shopName || '',
    logo: '',
    title: 'فاتورة بيع',
    number: data.number || '',
    date: data.date || '',
    time: data.time || '',
    seller: data.sellerName || '',
    customer: customer ? customer.name : 'زبون نقدي',
    customer_code: customer ? (customer.code || '') : '',
    customer_phone: customer ? (customer.phone || '') : '',
    items: '',
    totals: '',
    karat_summary: '',
    count: String(data.count ?? ''),
    total: formatIqd(data.totalIqd),
    total_weight: grams(data.totalWeightMg),
    amount_words: amountWords(data.totalIqd),
    notes: data.notes || '',
    footer: 'شكراً لتعاملكم معنا',
  }
}

// نص جميع فقرات المستند (وثائقه وتذييلاته) — للتحقق من الرموز عند الرفع.
async function extractText(bytes) {
  const zip = await open(bytes)
  const parts = []
  for (const name of Object.keys(zip.files).filter(n => DOC_PARTS.test(n))) {
    const doc = xml(await zip.file(name).async('string'))
    parts.push(Array.from(doc.getElementsByTagNameNS(W, 't')).map(t => t.textContent).join(' '))
  }
  return parts.join('\n')
}

// يستبدل الرموز العددية داخل فقرة واحدة حتى لو قُسّم الرمز على عدة runs.
function fillScalarTokens(p, values, doc, zip, name, logoData) {
  const runs = Array.from(p.getElementsByTagNameNS(W, 't'))
  if (!runs.length) return
  let pos = 0
  const offsets = runs.map(r => { const o = pos; pos += r.textContent.length; return o })
  const text = runs.map(r => r.textContent).join('')
  if (!text.includes('{{')) return
  for (const m of [...text.matchAll(TOKEN_RE)].reverse()) {
    const start = m.index
    const end = start + m[0].length
    const value = values[m[1]] ?? ''
    runs.forEach((r, i) => {
      const s = offsets[i]
      const v = r.textContent
      if (s >= end || s + v.length <= start) return
      const head = v.slice(0, Math.max(0, start - s))
      const tail = v.slice(Math.min(v.length, Math.max(0, end - s)))
      r.textContent = (s <= start) ? head + value + tail : head + tail
      if (/^\s|\s$/.test(r.textContent)) r.setAttribute('xml:space', 'preserve')
    })
    if (m[1] === 'logo' && logoData) {
      try { addLogo(zip, name, doc, p, logoData) } catch { /* الشعار اختياري */ }
    }
  }
}

// يبني فاتورة Word من القالب المرفوع وبيانات البيع.
async function renderInvoiceDocx(bytes, data) {
  const zip = await open(bytes)
  const values = tokenValues(data)
  const logoData = String(data.logoDataUrl || '')
  for (const name of Object.keys(zip.files).filter(n => DOC_PARTS.test(n))) {
    const doc = xml(await zip.file(name).async('string'))
    const body = doc.getElementsByTagNameNS(W, 'body')[0]
    for (const p of Array.from(doc.getElementsByTagNameNS(W, 'p'))) {
      const runs = Array.from(p.getElementsByTagNameNS(W, 't'))
      const text = runs.map(r => r.textContent).join('').trim()
      const inBody = body && p.parentNode === body
      if (inBody && text === '{{items}}') { body.replaceChild(doc.importNode(xml(itemsTableXml(data)).documentElement, true), p); continue }
      if (inBody && text === '{{totals}}') { body.replaceChild(doc.importNode(xml(totalsTableXml(data)).documentElement, true), p); continue }
      if (inBody && text === '{{karat_summary}}') {
        const block = karatSummaryXml(data) || `<w:p xmlns:w="${W}"/>`
        const frag = doc.createDocumentFragment()
        for (const node of Array.from(xml(`<w:root xmlns:w="${W}">${block}</w:root>`).documentElement.childNodes)) frag.appendChild(doc.importNode(node, true))
        body.replaceChild(frag, p)
        continue
      }
      fillScalarTokens(p, values, doc, zip, name, logoData)
    }
    zip.file(name, new XMLSerializer().serializeToString(doc))
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

module.exports = { renderInvoiceDocx, extractText, hasInvoiceToken, TOKEN_RE }
