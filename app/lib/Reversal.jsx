'use client'
import { useEffect, useRef, useState } from 'react'
import { ipc, newKey } from './api'
import { ConfirmDialog, Field, InlineError, useToast } from './ui'

// Owner-only reversal: password re-authentication + mandatory reason + idempotency key.
export default function ReversalModal({ open, operation, onClose, onDone }) {
  const toast = useToast()
  const [reason, setReason] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const keyRef = useRef(newKey())

  useEffect(() => {
    if (open) { setReason(''); setPassword(''); setError(null); keyRef.current = newKey() }
  }, [open, operation?.id])

  async function submit() {
    if (!operation) return
    setError(null)
    if (!reason.trim()) { setError({ message: 'اكتب سبب عكس العملية (إلزامي)' }); return }
    if (!password) { setError({ message: 'أدخل كلمة مرورك للتأكيد' }); return }
    setBusy(true)
    try {
      const res = await ipc('operations', 'reverse', {
        operationId: operation.id, reason: reason.trim(), reauthPassword: password, key: keyRef.current,
      })
      toast.success(res.reversedCount ? `تم عكس العملية ${operation.number} (${res.reversedCount} قطعة)` : `تم عكس العملية ${operation.number}`)
      onDone?.(res)
      onClose?.()
    } catch (e) { setError(e); keyRef.current = newKey() } finally { setBusy(false) }
  }

  return (
    <ConfirmDialog
      open={open}
      title={`عكس العملية ${operation?.number || ''}`}
      confirmLabel="عكس العملية"
      tone="danger"
      busy={busy}
      onClose={onClose}
      onConfirm={submit}
    >
      <p className="confirm-message">
        يُسجَّل قيد عكسي كامل بدل تعديل الأصل: {operation?.typeLabel || operation?.type || 'العملية'}{operation?.totalLabel ? ` — ${operation.totalLabel}` : ''}.
        لا يمكن التراجع عن العكس، وتُرفض العملية تلقائياً إذا كانت هناك عمليات لاحقة تعتمد عليها.
      </p>
      {error ? <InlineError error={error} /> : null}
      <Field label="سبب العكس" required>
        <textarea className="textarea" value={reason} onChange={e => setReason(e.target.value)} maxLength={300} placeholder="مثال: سعر خاطئ على القطعة" disabled={busy} data-autofocus />
      </Field>
      <Field label="كلمة مرور المالك للتأكيد" required>
        <input className="input ltr" dir="ltr" type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" disabled={busy} />
      </Field>
    </ConfirmDialog>
  )
}
