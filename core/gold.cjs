'use strict'
const assert = require('node:assert/strict')
const { AppError } = require('./errors.cjs')

// Parse a gram weight with at most three decimals into integer milligrams.
// Uses string/BigInt maths only: never floating point for weights.
function mg(text) {
  const found = /^([0-9]{1,9})(?:\.([0-9]{1,3}))?$/.exec(String(text).trim())
  assert(found, 'الوزن بالغرام حتى ثلاث منازل عشرية')
  const value = BigInt(found[1]) * 1000n + BigInt((found[2] || '').padEnd(3, '0'))
  assert(value <= 9_000_000_000_000n, 'الوزن أكبر من الحد المسموح')
  return Number(value)
}

function weights(text, field = 'weight', { allowZero = false } = {}) {
  try {
    const value = mg(text)
    if (!allowZero && value <= 0) throw Error('zero')
    return value
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('INVALID_INPUT', allowZero ? 'أدخل وزناً صحيحاً بثلاث منازل عشرية كحد أقصى' : 'أدخل وزناً موجباً بثلاث منازل عشرية كحد أقصى', { field })
  }
}

// Format integer milligrams for display/export: trims trailing zeros only.
function grams(weight) {
  const n = BigInt(weight)
  const sign = n < 0n ? '-' : ''
  const abs = n < 0n ? -n : n
  const whole = abs / 1000n
  const frac = (abs % 1000n).toString().padStart(3, '0')
  return sign + whole.toString() + ('.' + frac).replace(/\.?0+$/, '')
}

// Round half-up to the nearest milligram using exact integer arithmetic.
function roundHalfUp(num, den) {
  return (num + den / 2n) / den
}

// Batch-level conversion 21 -> 24 (WGT-005): sum of 21 net weights is
// multiplied by 21/24 and rounded once, half-up, to the nearest milligram.
function convert21to24(total21Mg) {
  const num = BigInt(total21Mg) * 21n
  const den = 24n
  const rounded = roundHalfUp(num, den)
  return {
    sourceNetMg: Number(total21Mg),
    sourceNum: 21,
    sourceDen: 24,
    roundedUnits: Number(rounded),
    diffNum: Number(rounded * den - num),
    diffDen: 24,
  }
}

// Convert a weight in a given karat to pure 24k milligrams (rounded half-up once).
function toPure24Mg(weightMg, karat) {
  const k = Number(karat)
  if (![18, 21, 22, 24].includes(k)) throw new AppError('INVALID_INPUT', 'عيار غير مدعوم', { field: 'karat' })
  const n = BigInt(Math.trunc(Number(weightMg)))
  if (k === 24) return Number(n)
  const num = n * BigInt(k)
  return Number(roundHalfUp(num, 24n))
}

// Convert a weight in any karat (1..24) to pure 24k milligrams, rounded
// half-up once. Scrap carries a karat per piece, so the expected pure output
// of a melt follows from the declared karat of the scrap that entered it.
function pure24FromKarat(weightMg, karat) {
  const k = Number(karat)
  if (!Number.isInteger(k) || k < 1 || k > 24) throw new AppError('INVALID_INPUT', 'عيار غير مدعوم', { field: 'karat' })
  const n = BigInt(Math.trunc(Number(weightMg)))
  if (k === 24) return Number(n)
  return Number(roundHalfUp(n * BigInt(k), 24n))
}

// Distribute a rounded batch debt over its 21-karat lines using the largest
// remainder method so the sum of stored shares equals the batch debt exactly.
function allocateDebt(lines21, rounded24Mg) {
  const den = 24n
  const rows = lines21.map((line, index) => {
    const num = BigInt(line.netMg) * 21n
    return { index, netMg: line.netMg, floor: num / den, rem: num % den }
  })
  let remaining = BigInt(rounded24Mg) - rows.reduce((sum, row) => sum + row.floor, 0n)
  const order = [...rows].sort((a, b) => (a.rem === b.rem ? a.index - b.index : a.rem > b.rem ? -1 : 1))
  const shares = new Map(rows.map(row => [row.index, row.floor]))
  for (const row of order) {
    if (remaining <= 0n) break
    shares.set(row.index, shares.get(row.index) + 1n)
    remaining -= 1n
  }
  return rows.map(row => Number(shares.get(row.index)))
}

// Positive integer Iraqi dinar amount.
function iqd(value, field = 'amount', { allowZero = false } = {}) {
  let text
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new AppError('INVALID_INPUT', 'أدخل مبلغاً صحيحاً بالدينار العراقي', { field })
    text = String(value)
  } else text = String(value ?? '').trim()
  if (!/^[0-9]{1,15}$/.test(text)) throw new AppError('INVALID_INPUT', 'أدخل مبلغاً صحيحاً بالدينار العراقي دون كسور', { field })
  const n = Number(text)
  if (!Number.isSafeInteger(n) || n > 999_999_999_999_999) throw new AppError('INVALID_INPUT', 'المبلغ أكبر من الحد المسموح', { field })
  if (!allowZero && n <= 0) throw new AppError('INVALID_INPUT', 'أدخل مبلغاً أكبر من صفر', { field })
  if (allowZero && n < 0) throw new AppError('INVALID_INPUT', 'المبلغ لا يكون سالباً', { field })
  return n
}

function formatIqd(value) {
  return new Intl.NumberFormat('en-US').format(Number(value)) + ' د.ع'
}

// P0 compatibility helpers (used by the feasibility tests and old evidence).
function batch(lines) {
  assert(lines.length > 0 && lines.length <= 5000, 'عدد غير صالح')
  const seen = new Set()
  let w21 = 0n, w24 = 0n
  for (const { code, k, gross, other } of lines) {
    assert(typeof code === 'string' && /^[A-Za-z0-9-]{1,32}$/.test(code) && !seen.has(code), 'باركود مكرر أو غير صالح')
    seen.add(code)
    assert(k === 21 || k === 24, 'العيار المطلوب 21 أو 24')
    const net = BigInt(mg(gross)) - BigInt(mg(other))
    assert(net > 0n, 'يجب أن يكون الصافي موجباً')
    if (k === 21) w21 += net
    else w24 += net
  }
  return { w21, w24, debt: (w21 * 21n + 12n) / 24n + w24 }
}

const fixture = [
  { code: 'GL000125', k: 21, gross: '1.204', other: '0.2' },
  { code: 'GL000126', k: 21, gross: '1.004', other: '0' },
  { code: '000127', k: 24, gross: '0.500', other: '0' },
]

module.exports = { mg, weights, grams, convert21to24, toPure24Mg, pure24FromKarat, allocateDebt, iqd, formatIqd, batch, fixture }
