'use client'
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react'
import { cx, fmtWeight, cleanIqdInput, normalizeDigits } from './api'
import Icon from './icons'

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------
const ToastContext = createContext(null)
export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([])
  const remove = useCallback(id => setToasts(list => list.filter(t => t.id !== id)), [])
  const push = useCallback((tone, message, options = {}) => {
    const id = Math.random().toString(36).slice(2) + Date.now()
    setToasts(list => [...list.slice(-3), { id, tone, message, action: options.action || null }])
    const ttl = options.sticky ? 0 : tone === 'error' ? 8000 : 4500
    if (ttl) setTimeout(() => remove(id), ttl)
    return id
  }, [remove])
  const api = useRef(null)
  if (!api.current) {
    api.current = {
      info: (message, options) => push('info', message, options),
      success: (message, options) => push('success', message, options),
      error: (message, options) => push('error', message, options),
      warn: (message, options) => push('warn', message, options),
      dismiss: remove,
    }
  }
  return (
    <ToastContext.Provider value={api.current}>
      {children}
      <div className="toast-stack" role="status" aria-live="polite">
        {toasts.map(t => (
          <div key={t.id} className={cx('toast', 'toast-' + t.tone)}>
            <span className="toast-icon" aria-hidden="true">{t.tone === 'success' ? '✓' : t.tone === 'error' ? '!' : t.tone === 'warn' ? '⚠' : 'ℹ'}</span>
            <span className="toast-msg">{t.message}</span>
            {t.action ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => { t.action.onClick(); remove(t.id) }}>{t.action.label}</button> : null}
            <button type="button" className="toast-close" aria-label="إغلاق الإشعار" onClick={() => remove(t.id)}>×</button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}
export function useToast() { return useContext(ToastContext) }

// ---------------------------------------------------------------------------
// Error / loading / empty
// ---------------------------------------------------------------------------
export function errorText(error) {
  if (!error) return ''
  return error.message || 'حدث خطأ غير متوقع'
}

export function LoadingState({ label = 'جارٍ التحميل…' }) {
  return <div className="state-box" role="status"><span className="spinner" aria-hidden="true" /><span>{label}</span></div>
}

export function EmptyState({ title, hint, action, icon = '◇' }) {
  return (
    <div className="state-box state-empty">
      <span className="state-icon" aria-hidden="true">{icon}</span>
      <strong>{title}</strong>
      {hint ? <span className="muted">{hint}</span> : null}
      {action || null}
    </div>
  )
}

export function ErrorState({ error, onRetry }) {
  return (
    <div className="state-box state-error" role="alert">
      <span className="state-icon" aria-hidden="true">!</span>
      <strong>{errorText(error)}</strong>
      {error && error.code ? <span className="muted mono-sm">{error.code}</span> : null}
      {onRetry ? <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>إعادة المحاولة</button> : null}
    </div>
  )
}

export function StatusPill({ status, children, tone }) {
  const toneClass = tone || statusTone(status)
  return <span className={cx('pill', 'pill-' + toneClass)}>{children || status || '—'}</span>
}
function statusTone(status) {
  switch (status) {
    case 'AVAILABLE': case 'POSTED': case 'MATCH': case 'VERIFIED': case 'COMPLETED': case 'CONFIRMED': case 'active': case 'ok': return 'success'
    case 'DRAFT': case 'QUEUED': case 'PENDING': case 'PAUSED': case 'SENT': case 'REVIEW': case 'partial': return 'warn'
    case 'SOLD': case 'RETURNED': case 'VOID': case 'DISCARDED': case 'REVERSED': case 'CANCELLED': case 'FAILED': case 'DIFF': case 'error': return 'muted'
    case 'MISSING': case 'UNKNOWN': case 'UNEXPECTED': case 'DUPLICATE': return 'error'
    default: return 'muted'
  }
}

// ---------------------------------------------------------------------------
// Modal + ConfirmDialog
// ---------------------------------------------------------------------------
export function Modal({ open, title, subtitle, onClose, children, footer, size = 'md', busy = false, variant = '' }) {
  const titleId = useId()
  const boxRef = useRef(null)
  // Keep the latest handlers in refs: `onClose`/`busy` are usually inline arrow
  // functions that change identity on every render. Depending on them would
  // re-run the effect on each keystroke and steal the focus back from the
  // field being typed into.
  const onCloseRef = useRef(onClose)
  const busyRef = useRef(busy)
  onCloseRef.current = onClose
  busyRef.current = busy
  useEffect(() => {
    if (!open) return undefined
    const previous = document.activeElement
    const onKey = event => {
      if (event.key === 'Escape') { event.stopPropagation(); if (!busyRef.current) onCloseRef.current?.() }
      if (event.key === 'Tab' && boxRef.current) {
        const focusables = boxRef.current.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
        if (!focusables.length) return
        const first = focusables[0], last = focusables[focusables.length - 1]
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
      }
    }
    document.addEventListener('keydown', onKey, true)
    const timer = setTimeout(() => {
      const root = boxRef.current
      const target = root?.querySelector('[data-autofocus]')
        || root?.querySelector('[autofocus]')
        || root?.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled])')
        || root?.querySelector('button.btn-primary')
      target?.focus?.()
    }, 30)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('keydown', onKey, true)
      previous?.focus?.()
    }
  }, [open])
  if (!open) return null
  return (
    <div className={cx('modal-backdrop', variant && 'modal-backdrop-' + variant)} onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose?.() }}>
      <div ref={boxRef} className={cx('modal', 'modal-' + size, variant && 'modal-' + variant)} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="modal-head">
          <div>
            <h2 id={titleId}>{title}</h2>
            {subtitle ? <p className="muted">{subtitle}</p> : null}
          </div>
          <button type="button" className="icon-btn" aria-label="إغلاق" onClick={onClose} disabled={busy}>
            {variant === 'drawer' ? <Icon name="close" size={19} /> : '×'}
          </button>
        </header>
        <div className="modal-body">{children}</div>
        {footer ? <footer className="modal-foot">{footer}</footer> : null}
      </div>
    </div>
  )
}

export function ConfirmDialog({ open, title, message, confirmLabel = 'تأكيد', tone = 'primary', onConfirm, onClose, busy = false, children, requireText = null, requirePassword = false }) {
  const [text, setText] = useState('')
  const [password, setPassword] = useState('')
  useEffect(() => { if (open) { setText(''); setPassword('') } }, [open])
  const blocked = (requireText && text.trim() !== requireText) || (requirePassword && !password)
  return (
    <Modal open={open} title={title} onClose={onClose} busy={busy} size="sm"
      footer={<>
        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>إلغاء</button>
        <button type="button" className={cx('btn', tone === 'danger' ? 'btn-danger' : 'btn-primary')} disabled={busy || blocked}
          onClick={() => onConfirm({ text: text.trim(), password })}>{busy ? 'جارٍ التنفيذ…' : confirmLabel}</button>
      </>}>
      {message ? <p className="confirm-message">{message}</p> : null}
      {children}
      {requireText ? (
        <Field label={`اكتب «${requireText}» للتأكيد`} required>
          <input className="input" value={text} onChange={e => setText(e.target.value)} autoComplete="off" data-autofocus />
        </Field>
      ) : null}
      {requirePassword ? (
        <Field label="كلمة مرورك للتأكيد" required>
          <input className="input" type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" data-autofocus={!requireText ? true : undefined} />
        </Field>
      ) : null}
    </Modal>
  )
}

// ---------------------------------------------------------------------------
// Form primitives
// ---------------------------------------------------------------------------
export function Field({ label, hint, error, required, children, className }) {
  return (
    <label className={cx('field', className)}>
      {label ? <span className="field-label">{label}{required ? <span className="req" aria-hidden="true"> *</span> : null}</span> : null}
      {children}
      {hint ? <span className="field-hint">{hint}</span> : null}
      {error ? <span className="field-error" role="alert">{error}</span> : null}
    </label>
  )
}

// Weight input with 3-decimal grams, LTR digits, unit separated.
export function WeightInput({ value, onChange, onKeyDown, placeholder = '0.000', disabled, inputRef, autoFocus, name, ariaLabel, allowZero = false, ...rest }) {
  return (
    <span className={cx('weight-input', disabled && 'is-disabled')} dir="rtl">
      <input ref={inputRef} name={name} className="input" dir="rtl" inputMode="decimal" autoComplete="off" spellCheck="false"
        placeholder={placeholder} value={value} disabled={disabled} aria-label={ariaLabel}
        data-autofocus={autoFocus ? '' : undefined}
        onChange={e => {
          const raw = normalizeDigits(e.target.value).replace(/[^\d.]/g, '')
          const parts = raw.split('.')
          const clean = parts[0].slice(0, 9) + (parts.length > 1 ? '.' + parts.slice(1).join('').slice(0, 3) : '')
          if (clean === '.' ) onChange('0.')
          else onChange(clean)
        }}
        onKeyDown={onKeyDown} autoFocus={autoFocus} {...rest} />
      <span className="weight-unit">غ</span>
    </span>
  )
}

export function PriceInput({ value, onChange, onKeyDown, inputRef, autoFocus, disabled, name, ariaLabel, placeholder = '0' }) {
  return (
    <span className={cx('weight-input price-input', disabled && 'is-disabled')} dir="rtl">
      <input ref={inputRef} name={name} className="input" dir="rtl" inputMode="numeric" autoComplete="off" placeholder={placeholder}
        value={value} disabled={disabled} aria-label={ariaLabel} autoFocus={autoFocus} data-autofocus={autoFocus ? '' : undefined}
        onChange={e => onChange(cleanIqdInput(e.target.value))}
        onKeyDown={onKeyDown} />
      <span className="weight-unit">د.ع</span>
    </span>
  )
}

export function Tabs({ tabs, active, onChange }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map(tab => (
        <button key={tab.id} type="button" role="tab" aria-selected={active === tab.id}
          className={cx('tab', active === tab.id && 'is-active')} onClick={() => onChange(tab.id)}>
          {tab.label}{tab.badge !== undefined && tab.badge !== null ? <span className="tab-badge">{tab.badge}</span> : null}
        </button>
      ))}
    </div>
  )
}

export function InlineError({ error }) {
  if (!error) return null
  return <div className="inline-error" role="alert"><span aria-hidden="true">!</span><span>{errorText(error)}</span></div>
}

// Small definition card used across supplier/scrap/stocktake summaries.
export function Metric({ label, value, unit = 'غ', sub, tone, ltr = true, big = false }) {
  return (
    <div className={cx('metric', tone && 'metric-' + tone, big && 'metric-big')}>
      <span className="metric-label">{label}</span>
      <span className={cx('metric-value', ltr && 'ltr')}>{value}{unit ? <small> {unit}</small> : null}</span>
      {sub ? <span className="metric-sub">{sub}</span> : null}
    </div>
  )
}

export function PageHeader({ title, subtitle, actions, children }) {
  return (
    <div className="page-head">
      <div className="page-head-text">
        <h1>{title}</h1>
        {subtitle ? <p className="muted">{subtitle}</p> : null}
      </div>
      {actions ? <div className="page-head-actions">{actions}</div> : null}
      {children}
    </div>
  )
}

export function useAsync(fn, deps, { immediate = true } = {}) {
  const [state, setState] = useState({ loading: immediate, data: null, error: null })
  const fnRef = useRef(fn); fnRef.current = fn
  const seq = useRef(0)
  const reload = useCallback(async () => {
    const id = ++seq.current
    setState(prev => ({ ...prev, loading: true, error: null }))
    try {
      const data = await fnRef.current()
      if (id === seq.current) setState({ loading: false, data, error: null })
      return data
    } catch (error) {
      if (id === seq.current) setState(prev => ({ loading: false, data: prev.data, error }))
      return null
    }
  }, [])
  useEffect(() => { if (immediate) reload() }, deps) // eslint-disable-line react-hooks/exhaustive-deps
  return { ...state, reload, setData: data => setState(prev => ({ ...prev, data })) }
}

export function weightLabel(mg) { return fmtWeight(mg) }
