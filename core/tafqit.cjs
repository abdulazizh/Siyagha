'use strict'

// تفقيط المبالغ — تحويل المبالغ إلى كلمات عربية كما تُكتب في فواتير
// الصياغلة: «مليونان وثمانمائة وخمسون ألف دينار عراقي». العملة الدينار
// العراقي (الفلس عند وجود كسور)، وتُستخدم في الفاتورة المطبوعة وفي
// قوالب Word وHTML المرفوعة عبر الرمز {{amount_words}}.

const ONES = ['', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة',
  'عشرة', 'أحد عشر', 'اثنا عشر', 'ثلاثة عشر', 'أربعة عشر', 'خمسة عشر', 'ستة عشر', 'سبعة عشر', 'ثمانية عشر', 'تسعة عشر']
const TENS = ['', '', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون']
const HUNDREDS = ['', 'مائة', 'مائتان', 'ثلاثمائة', 'أربعمائة', 'خمسمائة', 'ستمائة', 'سبعمائة', 'ثمانمائة', 'تسعمائة']
const SCALES = [
  { value: 1e9, one: 'مليار', two: 'ملياران', few: 'مليارات', many: 'مليار' },
  { value: 1e6, one: 'مليون', two: 'مليونان', few: 'ملايين', many: 'مليون' },
  { value: 1e3, one: 'ألف', two: 'ألفان', few: 'آلاف', many: 'ألف' },
]

// 1..999 → «ثمانمائة وخمسون»
function threeDigits(n) {
  const parts = []
  const h = Math.floor(n / 100)
  const rest = n % 100
  if (h) parts.push(HUNDREDS[h])
  if (rest) {
    if (rest < 20) parts.push(ONES[rest])
    else {
      const t = Math.floor(rest / 10)
      const o = rest % 10
      parts.push(o ? ONES[o] + ' و' + TENS[t] : TENS[t])
    }
  }
  return parts.join(' و')
}

function integerWords(n) {
  let rest = n
  const parts = []
  for (const scale of SCALES) {
    const count = Math.floor(rest / scale.value)
    if (!count) continue
    if (count === 1) parts.push(scale.one)
    else if (count === 2) parts.push(scale.two)
    else if (count <= 10) parts.push(threeDigits(count) + ' ' + scale.few)
    else parts.push(threeDigits(count) + ' ' + scale.many)
    rest %= scale.value
  }
  if (rest) parts.push(threeDigits(rest))
  return parts.join(' و')
}

// صيغة المعدود حسب آخر خانتين: دينار/ديناران/دنانير/ديناراً.
function countedForm(n, forms) {
  const lastTwo = n % 100
  if (lastTwo === 2) return forms.two
  if (lastTwo >= 3 && lastTwo <= 10) return forms.few
  if (lastTwo >= 11 && lastTwo <= 99) return forms.manyAcc
  return forms.one
}

const DINAR_FORMS = { one: 'دينار عراقي', two: 'ديناران عراقيان', few: 'دنانير عراقية', manyAcc: 'ديناراً عراقياً' }
const FILS_FORMS = { one: 'فلس', two: 'فلسان', few: 'فلوس', manyAcc: 'فلساً' }

// 1 → «دينار عراقي واحد»، 2 → «ديناران عراقيان» — العدد منصهر في الصيغة.
function amountWords(value) {
  if (value === null || value === undefined || String(value).trim() === '') return ''
  const total = Number(value)
  if (!Number.isFinite(total)) return ''
  const sign = total < 0 ? 'سالب ' : ''
  const abs = Math.abs(total)
  const dinars = Math.floor(abs)
  const fils = Math.round((abs - dinars) * 1000)
  const parts = []
  if (dinars === 0 && fils === 0) return 'صفر دينار عراقي'
  if (dinars === 1) parts.push('دينار عراقي واحد')
  else if (dinars === 2) parts.push('ديناران عراقيان')
  else if (dinars > 0) parts.push(integerWords(dinars) + ' ' + countedForm(dinars, DINAR_FORMS))
  if (fils === 1) parts.push('فلس واحد')
  else if (fils === 2) parts.push('فلسان')
  else if (fils > 0) parts.push(integerWords(fils) + ' ' + countedForm(fils, FILS_FORMS))
  return sign + parts.join(' و')
}

module.exports = { amountWords, integerWords, threeDigits }
