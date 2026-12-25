'use strict'
const { fail } = require('./errors.cjs')
const { grams, formatIqd } = require('./gold.cjs')
const { amountWords } = require('./tafqit.cjs')

// Customer-invoice templates. The owner designs the invoice in the designer
// screen (a spec is stored as JSON) or uploads a ready HTML file with
// {{tokens}}; both render to the same printable RTL document the browser
// prints (or saves as PDF) from the shop computer.

// Papers the invoice may print on. roll80 is the thermal receipt roll.
const PAPERS = {
  a4: { id: 'a4', label: 'A4', widthMm: 210, heightMm: 297 },
  a5: { id: 'a5', label: 'A5', widthMm: 148, heightMm: 210 },
  roll80: { id: 'roll80', label: 'رول حراري 80مم', widthMm: 80, heightMm: 297 },
}

const DEFAULT_TITLE = 'فاتورة بيع'
const DEFAULT_FOOTER = 'شكراً لتعاملكم معنا'
const MAX_HTML = 512 * 1024

// The tokens an uploaded HTML template may use. Rendered values are escaped;
// {{logo}}, {{items}}, {{totals}} and {{karat_summary}} inject trusted markup
// generated here from the sale data.
const TOKENS = [
  { token: '{{shop}}', desc: 'اسم المحل' },
  { token: '{{logo}}', desc: 'شعار المحل (إن وُجد)' },
  { token: '{{title}}', desc: 'عنوان الفاتورة' },
  { token: '{{number}}', desc: 'رقم البيع' },
  { token: '{{date}}', desc: 'تاريخ البيع' },
  { token: '{{time}}', desc: 'وقت البيع' },
  { token: '{{seller}}', desc: 'اسم البائع' },
  { token: '{{customer}}', desc: 'اسم الزبون' },
  { token: '{{customer_code}}', desc: 'رمز الزبون' },
  { token: '{{customer_phone}}', desc: 'هاتف الزبون' },
  { token: '{{items}}', desc: 'جدول القطع المباعة' },
  { token: '{{totals}}', desc: 'صندوق الإجماليات (القطع والوزن والمبلغ)' },
  { token: '{{karat_summary}}', desc: 'ملخص الأوزان حسب العيار' },
  { token: '{{count}}', desc: 'عدد القطع' },
  { token: '{{total}}', desc: 'المبلغ الإجمالي' },
  { token: '{{total_weight}}', desc: 'صافي الوزن الكلي' },
  { token: '{{amount_words}}', desc: 'المبلغ كتابةً (تفقيط)' },
  { token: '{{notes}}', desc: 'ملاحظات البيع' },
  { token: '{{footer}}', desc: 'نص التذييل' },
]
const TOKEN_RE = /\{\{\s*(shop|logo|title|number|date|time|seller|customer|customer_code|customer_phone|items|totals|karat_summary|count|total|total_weight|amount_words|notes|footer)\s*\}\}/g
const ANY_TOKEN_RE = /\{\{\s*[a-z_]+\s*\}\}/

function clean(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function isHexColor(value) {
  return /^#[0-9a-fA-F]{6}$/.test(String(value || ''))
}

// Validates a designer spec against the defaults; unknown fields fall back so
// a saved template never breaks when the designer gains new options.
function normalizeSpec(input = {}) {
  const scale = Number(input.fontScale)
  const margin = Number(input.marginMm)
  return {
    name: clean(input.name, 60) || 'قالب فاتورة',
    paper: PAPERS[input.paper] ? input.paper : 'a5',
    accent: isHexColor(input.accent) ? String(input.accent).toLowerCase() : '#8a6a2e',
    title: clean(input.title, 40) || DEFAULT_TITLE,
    fontScale: Number.isFinite(scale) ? Math.min(1.3, Math.max(0.8, scale)) : 1,
    marginMm: Number.isFinite(margin) ? Math.min(18, Math.max(4, Math.round(margin))) : null,
    showLogo: input.showLogo !== false,
    showShopName: input.showShopName !== false,
    showSeller: input.showSeller !== false,
    showCustomer: input.showCustomer !== false,
    showWeights: input.showWeights !== false,
    showKaratSummary: input.showKaratSummary !== false,
    showAmountWords: input.showAmountWords === true,
    showNotes: input.showNotes !== false,
    showSignature: input.showSignature !== false,
    showFooter: input.showFooter !== false,
    footerText: clean(input.footerText, 160) || DEFAULT_FOOTER,
  }
}

// إعدادات مسبقة جاهزة يبدأ منها المالك من المصمم.
const PRESETS = {
  classic: { name: 'قالب كلاسيكي ذهبي', paper: 'a5', accent: '#8a6a2e', title: 'فاتورة بيع', fontScale: 1 },
  minimal: { name: 'قالب بسيط نظيف', paper: 'a5', accent: '#31475a', title: 'فاتورة بيع', fontScale: 1, showLogo: false, showKaratSummary: false, showSignature: false, footerText: 'الأثمن درعكم — أمانة وثقة' },
  official: { name: 'فاتورة رسمية A4', paper: 'a4', accent: '#1f4e46', title: 'فاتورة بيع مصاغ', fontScale: 1.15, showAmountWords: true, marginMm: 14 },
  thermal: { name: 'رول حراري مدمج', paper: 'roll80', accent: '#222222', title: 'فاتورة', fontScale: 1.15, showLogo: false, showKaratSummary: false, showNotes: false, showSignature: false, showFooter: false },
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))
}

function safeLogo(value) {
  const text = String(value || '')
  return /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+\/=]+$/.test(text) ? text : ''
}

// ---------------------------------------------------------------------------
// Designed templates: the spec compiles to one HTML document.
// ---------------------------------------------------------------------------

function itemsHtml(data, spec) {
  const weights = spec.showWeights
  const head = ['<th class="inv-num">#</th><th>الرمز</th><th>الصنف</th><th>العيار</th>',
    weights ? '<th class="inv-num">الإجمالي (غ)</th><th class="inv-num">غير الذهب (غ)</th><th class="inv-num">الصافي (غ)</th>' : '',
    '<th class="inv-num">السعر النهائي</th>'].join('')
  const rows = data.items.map((item, index) => [
    `<tr>`,
    `<td class="inv-num">${index + 1}</td>`,
    `<td class="inv-mono">${escapeHtml(item.itemCode || item.barcode || '')}</td>`,
    `<td>${escapeHtml(item.categoryName || '')}</td>`,
    `<td class="inv-num">${escapeHtml(item.karat ?? '')}</td>`,
    weights ? `<td class="inv-num">${escapeHtml(grams(item.grossMg))}</td><td class="inv-num">${escapeHtml(grams(item.otherMg))}</td><td class="inv-num">${escapeHtml(grams(item.netMg))}</td>` : '',
    `<td class="inv-num inv-price">${escapeHtml(formatIqd(item.finalIqd))}</td>`,
    `</tr>`,
  ].join('')).join('')
  return `<table class="inv-items"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`
}

function karatSummaryHtml(data) {
  const rows = Object.entries(data.byKarat || {})
    .filter(([, bucket]) => bucket && (bucket.count > 0 || bucket.weightMg > 0))
    .map(([karat, bucket]) => `<span>عيار ${escapeHtml(karat)} · ${escapeHtml(bucket.count)} قطعة · ${escapeHtml(grams(bucket.weightMg))} غ</span>`)
  return rows.length ? `<div class="inv-karat">${rows.join('')}</div>` : ''
}

function totalsHtml(data) {
  return `<div class="inv-totals">
    <div><span>عدد القطع</span><b>${escapeHtml(data.count)}</b></div>
    <div><span>صافي الوزن</span><b>${escapeHtml(grams(data.totalWeightMg))} غ</b></div>
    <div class="inv-amount"><span>المبلغ الإجمالي</span><b>${escapeHtml(formatIqd(data.totalIqd))}</b></div>
  </div>`
}

function amountWordsHtml(data) {
  const words = amountWords(data.totalIqd)
  return words ? `<div class="inv-words">المبلغ كتابةً: <b>${escapeHtml(words)}</b></div>` : ''
}

function designedBody(data, spec) {
  const logo = spec.showLogo ? safeLogo(data.logoDataUrl) : ''
  const head = [
    `<header class="inv-head">`,
    logo ? `<img class="inv-logo" src="${logo}" alt="">` : '',
    `<div class="inv-id">`,
    spec.showShopName ? `<div class="inv-shop">${escapeHtml(data.shopName)}</div>` : '',
    `<h1>${escapeHtml(spec.title)}</h1>`,
    `<div class="inv-no">رقم الفاتورة: <bdi>${escapeHtml(data.number)}</bdi></div>`,
    `</div>`,
    `</header>`,
  ].join('')
  const meta = [
    `<div class="inv-meta">`,
    `<span>التاريخ: <bdi>${escapeHtml(data.date)}</bdi></span>`,
    data.time ? `<span>الوقت: <bdi>${escapeHtml(data.time)}</bdi></span>` : '',
    spec.showSeller ? `<span>البائع: ${escapeHtml(data.sellerName)}</span>` : '',
    `</div>`,
  ].join('')
  const customer = spec.showCustomer
    ? `<div class="inv-customer"><span>الزبون: <b>${escapeHtml(data.customer ? data.customer.name : 'زبون نقدي')}</b></span>${
        data.customer ? `<span class="inv-mono">${escapeHtml(data.customer.code || '')}</span>${data.customer.phone ? `<span dir="ltr">${escapeHtml(data.customer.phone)}</span>` : ''}` : ''
      }</div>`
    : ''
  const notes = spec.showNotes && data.notes ? `<div class="inv-notes">ملاحظات: ${escapeHtml(data.notes)}</div>` : ''
  const signature = spec.showSignature
    ? `<div class="inv-sign"><span>توقيع البائع</span><span>توقيع الزبون</span></div>`
    : ''
  const footer = spec.showFooter ? `<footer class="inv-foot">${escapeHtml(spec.footerText)}</footer>` : ''
  return [
    head, meta, customer,
    itemsHtml(data, spec),
    spec.showKaratSummary ? karatSummaryHtml(data) : '',
    totalsHtml(data),
    spec.showAmountWords ? amountWordsHtml(data) : '',
    notes, signature, footer,
  ].join('')
}

function designedHtml(data, spec) {
  const paper = PAPERS[spec.paper] || PAPERS.a5
  const page = spec.paper === 'a4' ? 'A4' : spec.paper === 'a5' ? 'A5' : '80mm 297mm'
  const margin = spec.marginMm ? `${spec.marginMm}mm` : (spec.paper === 'roll80' ? '4mm 3mm' : '10mm')
  const font = 10 * spec.fontScale
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${escapeHtml(spec.title)} ${escapeHtml(data.number)}</title><style>
    @page{size:${page};margin:${margin}}
    *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    html,body{margin:0;padding:0;background:#fff;color:#1c2321}
    body{font-family:"Noto Sans Arabic","Segoe UI",Tahoma,sans-serif;font-size:${font}pt;line-height:1.5}
    .inv{--accent:${spec.accent};max-width:100%;padding:0}
    .inv-head{display:flex;align-items:center;gap:4mm;border-bottom:1.4pt solid var(--accent);padding-bottom:2.5mm;margin-bottom:2.5mm}
    .inv-logo{width:14mm;height:14mm;object-fit:contain;flex:none}
    .inv-id{flex:1}
    .inv-shop{font-size:1.15em;font-weight:700;color:var(--accent)}
    h1{margin:0;font-size:1.5em;line-height:1.25}
    .inv-no{font-size:.85em;color:#5b6b67}
    .inv-meta{display:flex;flex-wrap:wrap;gap:1.5mm 5mm;color:#3c4a46;margin-bottom:2.5mm}
    .inv-customer{display:flex;flex-wrap:wrap;gap:1.5mm 5mm;align-items:baseline;background:#f7f4ee;border:0.6pt solid #e3dccb;border-radius:2mm;padding:1.6mm 3mm;margin-bottom:3mm}
    .inv-customer b{color:var(--accent)}
    .inv-items{width:100%;border-collapse:collapse;font-size:.92em;margin-bottom:2.5mm}
    .inv-items th{background:var(--accent);color:#fff;padding:1.6mm 2mm;text-align:right;font-weight:700}
    .inv-items td{padding:1.4mm 2mm;border-bottom:0.4pt solid #e4e0d5;text-align:right}
    .inv-items tr:nth-child(even) td{background:#faf8f3}
    .inv-num{direction:ltr;unicode-bidi:isolate;font-variant-numeric:tabular-nums}
    .inv-mono{font-family:"IBM Plex Mono",Consolas,monospace;direction:ltr;unicode-bidi:isolate}
    .inv-price{font-weight:700}
    .inv-karat{display:flex;flex-wrap:wrap;gap:1.5mm 5mm;font-size:.88em;color:#5b6b67;margin-bottom:2.5mm}
    .inv-totals{display:flex;gap:3mm;margin-bottom:3mm}
    .inv-totals>div{flex:1;border:0.6pt solid #e3dccb;border-radius:2mm;padding:1.8mm 3mm;display:flex;flex-direction:column;gap:.4mm}
    .inv-totals span{font-size:.8em;color:#5b6b67}
    .inv-totals b{font-size:1.15em}
    .inv-amount{background:var(--accent);border-color:var(--accent)}
    .inv-amount span{color:#f3ead7}
    .inv-amount b{color:#fff;font-size:1.3em}
    .inv-words{font-size:.9em;color:#3c4a46;background:#f7f4ee;border:0.6pt dashed #cfc7b2;border-radius:2mm;padding:1.6mm 3mm;margin-bottom:3mm}
    .inv-words b{color:var(--accent)}
    .inv-notes{font-size:.88em;color:#3c4a46;border:0.4pt dashed #cfc7b2;border-radius:2mm;padding:1.6mm 3mm;margin-bottom:3mm}
    .inv-sign{display:flex;justify-content:space-between;gap:8mm;margin:6mm 2mm 3mm;color:#5b6b67;font-size:.85em}
    .inv-sign span{border-top:0.5pt solid #9aa5a0;padding-top:1.2mm;flex:1;text-align:center;max-width:45mm}
    .inv-foot{margin-top:3mm;border-top:0.6pt solid var(--accent);padding-top:1.6mm;text-align:center;font-size:.82em;color:#5b6b67}
  </style></head><body><div class="inv">${designedBody(data, spec)}</div></body></html>`
}

// ---------------------------------------------------------------------------
// Uploaded templates: an HTML file whose {{tokens}} are filled from the sale.
// ---------------------------------------------------------------------------

// Removes active content from an owner-uploaded template. The print frame is
// sandboxed without scripts anyway; this is defence in depth.
function sanitizeUploadedHtml(html) {
  if (typeof html !== 'string' || !html.trim()) fail('INVALID_INPUT', 'ملف القالب فارغ أو غير صالح', { field: 'html' })
  if (Buffer.byteLength(html, 'utf8') > MAX_HTML) fail('INVALID_INPUT', 'الحد الأقصى لحجم قالب الفاتورة 512 كيلوبايت', { field: 'html' })
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<\/?(iframe|object|embed|link|meta)\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, '')
    .replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, '')
    .replace(/javascript\s*:/gi, '')
}

function hasKnownToken(html) {
  return ANY_TOKEN_RE.test(String(html || ''))
}

function tokenValues(data) {
  const customer = data.customer
  return {
    shop: escapeHtml(data.shopName),
    logo: safeLogo(data.logoDataUrl) ? `<img src="${safeLogo(data.logoDataUrl)}" alt="" style="max-height:18mm">` : '',
    title: escapeHtml(DEFAULT_TITLE),
    number: escapeHtml(data.number),
    date: escapeHtml(data.date),
    time: escapeHtml(data.time || ''),
    seller: escapeHtml(data.sellerName),
    customer: escapeHtml(customer ? customer.name : 'زبون نقدي'),
    customer_code: escapeHtml(customer ? (customer.code || '') : ''),
    customer_phone: escapeHtml(customer ? (customer.phone || '') : ''),
    items: itemsHtml(data, normalizeSpec({ showWeights: true })),
    totals: totalsHtml(data),
    karat_summary: karatSummaryHtml(data),
    count: escapeHtml(data.count),
    total: escapeHtml(formatIqd(data.totalIqd)),
    total_weight: escapeHtml(grams(data.totalWeightMg)),
    notes: escapeHtml(data.notes || ''),
    amount_words: escapeHtml(amountWords(data.totalIqd)),
    footer: escapeHtml(DEFAULT_FOOTER),
  }
}

function uploadedHtml(rawHtml, data) {
  const values = tokenValues(data)
  const filled = String(rawHtml).replace(TOKEN_RE, (match, key) => values[key] ?? '')
    .replace(/\{\{\s*[a-z_]+\s*\}\}/g, '')
  const shell = /<html[\s>]/i.test(filled)
    ? filled
    : `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${escapeHtml(data.number)}</title></head><body>${filled}</body></html>`
  return shell
}

// Renders a template (DESIGN spec or uploaded HTML) with sale data.
function renderInvoice(template, data) {
  if (!template) fail('INVALID_INPUT', 'قالب الفاتورة غير محدد')
  const spec = template.spec || {}
  if (template.kind === 'HTML' && spec.html) return uploadedHtml(spec.html, data)
  return designedHtml(data, normalizeSpec(spec))
}

// A realistic sample sale so the designer and the template preview always have
// something to show before any sale exists.
function sampleData(overrides = {}) {
  return {
    shopName: 'صياغة الأمانة',
    logoDataUrl: '',
    number: 'S-000123',
    date: '2026-12-21',
    time: '12:30',
    sellerName: 'المالك',
    customer: { name: 'أحمد كاظم', code: 'CUS-000001', phone: '07701112233' },
    items: [
      { itemCode: 'GL000125', barcode: 'GL000125', categoryName: 'خاتم', karat: 21, grossMg: 4200, otherMg: 350, netMg: 3850, finalIqd: 620000 },
      { itemCode: 'GL000126', barcode: 'GL000126', categoryName: 'أسوار', karat: 21, grossMg: 8150, otherMg: 0, netMg: 8150, finalIqd: 1250000 },
      { itemCode: 'GL000127', barcode: 'GL000127', categoryName: 'سبيكة', karat: 24, grossMg: 5000, otherMg: 0, netMg: 5000, finalIqd: 980000 },
    ],
    count: 3,
    totalIqd: 2850000,
    totalWeightMg: 17000,
    byKarat: { 21: { count: 2, weightMg: 12000 }, 24: { count: 1, weightMg: 5000 } },
    notes: 'أسعار القطع نهائية وتشمل الأجر.',
    currency: 'IQD',
    ...overrides,
  }
}

module.exports = { PAPERS, TOKENS, DEFAULT_TITLE, DEFAULT_FOOTER, MAX_HTML, PRESETS, normalizeSpec, sanitizeUploadedHtml, hasKnownToken, renderInvoice, sampleData, escapeHtml }
