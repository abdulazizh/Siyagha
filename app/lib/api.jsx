'use client'
import {browser} from './browser'

export class ApiError extends Error {
  constructor(error) {
    super((error && error.message) || 'حدث خطأ غير متوقع')
    this.code = (error && error.code) || 'INTERNAL_ERROR'
    this.field = error && error.field
    this.retryable = Boolean(error && error.retryable)
    this.details = error && error.details
  }
}

export function bridge() {
  if (typeof window === 'undefined') return null
  return window.siyagha || browser
}

// Calls an explicit preload function and unwraps the {ok, data} envelope.
export async function call(fn) {
  const api = bridge()
  if (!api) throw new ApiError({ code: 'NO_BRIDGE', message: 'تعذّر الاتصال بخدمة صياغة المحلية.' })
  const res = await fn()
  if (res && res.ok) return res.data
  const error = new ApiError(res && res.error)
  if (error.code === 'AUTH_REQUIRED' && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('siyagha:auth-required', { detail: error.details || null }))
  }
  throw error
}

// Calls a single allowlisted bridge function, e.g. ipc('inventory', 'list', {page: 1}).
export function ipc(group, fn, input) {
  return call(() => {
    const api = bridge()
    if (!api || !api[group] || typeof api[group][fn] !== 'function') {
      throw new ApiError({ code: 'NO_BRIDGE', message: 'هذه الوظيفة غير متاحة في هذه النسخة.' })
    }
    return api[group][fn](input || {})
  })
}

export function newKey() {
  try {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
  } catch { /* ignore */ }
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes)
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256)
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

// ---- formatting (integer milligrams in, trimmed grams out) ----

// Privacy mode hides holdings on screen without touching permissions or the
// stored values. The prototype masks every number the same way.
const MASK = '•••'
let privacyOn = false
export function setPrivacy(on) { privacyOn = Boolean(on) }
export function isPrivate() { return privacyOn }

export function fmtWeight(mg, empty = '0') {
  if (privacyOn) return MASK
  if (mg === null || mg === undefined || Number.isNaN(Number(mg))) return empty
  const value = Math.round(Number(mg))
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  const whole = Math.floor(abs / 1000)
  const frac = String(abs % 1000).padStart(3, '0').replace(/0+$/, '')
  return sign + whole + (frac ? '.' + frac : '')
}

export function normalizeDigits(value) {
  return String(value ?? '')
    .replace(/[\u0660-\u0669]/g, ch => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, ch => String(ch.charCodeAt(0) - 0x06f0))
}

export function cleanIqdInput(value) {
  return normalizeDigits(value).replace(/[^0-9]/g, '').slice(0, 12)
}

export function fmtIqd(value, withUnit = true) {
  if (privacyOn) return MASK
  if (value === null || value === undefined || value === '') return withUnit ? '0 د.ع' : '0'
  const n = Number(value)
  if (Number.isNaN(n)) return String(value)
  const text = n.toLocaleString('en-US')
  return withUnit ? text + ' د.ع' : text
}

export function fmtDateTime(iso) {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso)
  const y = date.getFullYear(), m = String(date.getMonth() + 1).padStart(2, '0'), d = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0'), mm = String(date.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${d} ${hh}:${mm}`
}

export function fmtDate(iso) {
  if (!iso) return '—'
  if (typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}/.test(iso)) return iso.slice(0, 10)
  return fmtDateTime(iso).slice(0, 10)
}

export function fmtBytes(n) {
  const value = Number(n) || 0
  if (value < 1024) return value + ' B'
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
  return (value / 1024 / 1024).toFixed(2) + ' MB'
}

export function cx(...parts) {
  return parts.filter(Boolean).join(' ')
}

export const STATUS_LABELS = {
  AVAILABLE: 'متاحة', SOLD: 'مباعة', RETURNED: 'معادة للمورد', VOID: 'ملغاة', REVIEW: 'قيد المراجعة', MISSING: 'مفقودة',
  DRAFT: 'مسودة', POSTED: 'معتمدة', DISCARDED: 'ملغاة', REVERSED: 'معكوسة',
  ACTIVE: 'نشطة', PAUSED: 'موقوفة مؤقتاً', COMPLETED: 'مكتملة', CANCELLED: 'ملغاة',
  QUEUED: 'بالانتظار', SENT: 'أُرسلت', CONFIRMED: 'مؤكدة', FAILED: 'فشلت', UNKNOWN: 'غير معروفة',
  VERIFIED: 'سليمة', RESTORED: 'مستعادة',
  SALE: 'بيع', RECEIPT: 'استلام', OPENING_ITEMS: 'مخزون افتتاحي', OPENING_SUPPLIER: 'رصيد افتتاحي لمورد',
  SCRAP: 'إدخال كسر', PURE_RECEIPT: 'إدخال خالص 24', MELT: 'صهر', SETTLEMENT: 'تسديد مورد',
  SUPPLIER_RETURN: 'إرجاع بضاعة للمورد', REVERSAL: 'عكس عملية', ADJUSTMENT: 'تصحيح مخزون',
}

export const KARATS = [21, 24]

export function perm(actor, code) {
  return Boolean(actor && Array.isArray(actor.permissions) && actor.permissions.includes(code))
}

export function anyPerm(actor, ...codes) {
  return codes.some(code => perm(actor, code))
}

// Builds a printable query-safe value for <input dir="ltr">
export function onlyDigits(text) {
  return String(text ?? '').replace(/[^\d]/g, '')
}
