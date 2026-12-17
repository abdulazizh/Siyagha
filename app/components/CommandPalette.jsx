'use client'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ipc, fmtWeight } from '../lib/api'

// Quick navigation + item lookup. Ctrl+K opens it from anywhere in the shell.
export default function CommandPalette({ open, onClose, routes, navigate, canSearchItems }) {
  const [query, setQuery] = useState('')
  const [items, setItems] = useState([])
  const [itemState, setItemState] = useState({ loading: false, error: null })
  const [active, setActive] = useState(0)
  const seq = useRef(0)
  const inputRef = useRef(null)

  useEffect(() => {
    if (!open) return
    setQuery(''); setItems([]); setActive(0); setItemState({ loading: false, error: null })
    const timer = setTimeout(() => inputRef.current?.focus(), 20)
    return () => clearTimeout(timer)
  }, [open])

  useEffect(() => {
    if (!open || !canSearchItems) return undefined
    const text = query.trim()
    if (text.length < 2) { setItems([]); setItemState({ loading: false, error: null }); return undefined }
    const id = ++seq.current
    setItemState({ loading: true, error: null })
    const timer = setTimeout(async () => {
      try {
        const res = await ipc('inventory', 'list', { search: text, status: 'AVAILABLE', page: 1, pageSize: 8 })
        if (id === seq.current) { setItems(res.rows || []); setItemState({ loading: false, error: null }) }
      } catch (e) {
        if (id === seq.current) { setItems([]); setItemState({ loading: false, error: e.message || 'تعذّر البحث' }) }
      }
    }, 220)
    return () => clearTimeout(timer)
  }, [open, query, canSearchItems])

  const matchedRoutes = useMemo(() => {
    const text = query.trim().toLowerCase()
    if (!text) return routes
    return routes.filter(route => [route.label, route.hint || '', ...(route.keywords || [])].join(' ').toLowerCase().includes(text))
  }, [routes, query])

  const entries = useMemo(() => {
    const list = matchedRoutes.map(route => ({ kind: 'route', key: 'route-' + route.id, route }))
    for (const item of items) list.push({ kind: 'item', key: 'item-' + item.itemId, item })
    return list
  }, [matchedRoutes, items])

  useEffect(() => { setActive(0) }, [query, items.length])
  if (!open) return null

  function choose(entry) {
    if (!entry) return
    if (entry.kind === 'route') navigate(entry.route.id, entry.route.params || undefined)
    else navigate('inventory', { search: entry.item.primaryBarcode || entry.item.itemCode, status: 'AVAILABLE' })
    onClose()
  }

  function onKeyDown(event) {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return }
    if (event.key === 'ArrowDown') { event.preventDefault(); setActive(index => entries.length ? (index + 1) % entries.length : 0); return }
    if (event.key === 'ArrowUp') { event.preventDefault(); setActive(index => entries.length ? (index - 1 + entries.length) % entries.length : 0); return }
    if (event.key === 'Enter') { event.preventDefault(); choose(entries[active]) }
  }

  const routeCount = matchedRoutes.length
  const text = query.trim()

  return (
    <div className="palette-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="البحث السريع والتنقل">
        <input ref={inputRef} className="palette-input" value={query} onChange={e => setQuery(e.target.value)} onKeyDown={onKeyDown}
          placeholder="ابحث عن شاشة أو قطعة بالباركود أو رمز القطعة…" aria-label="بحث سريع" autoComplete="off" spellCheck="false" />
        <div className="palette-results">
          {matchedRoutes.length ? (
            <>
              <div className="palette-group">الشاشات</div>
              {matchedRoutes.map((route, index) => (
                <button key={route.id} type="button" className={`palette-item ${active === index ? 'is-active' : ''}`}
                  onMouseEnter={() => setActive(index)} onClick={() => choose({ kind: 'route', route })}>
                  <span className="nav-icon" aria-hidden="true">{route.icon}</span>
                  <span className="palette-title">{route.label}</span>
                  <span className="palette-sub">{route.hint || ''}</span>
                </button>
              ))}
            </>
          ) : null}

          {canSearchItems && text.length >= 2 ? (
            <>
              <div className="palette-group">القطع المتاحة {itemState.loading ? '— جارٍ البحث…' : items.length ? `(${items.length})` : ''}</div>
              {itemState.error ? <div className="muted" style={{ padding: '6px 10px', fontSize: 12.5 }}>{itemState.error}</div> : null}
              {!itemState.loading && !itemState.error && items.length === 0 ? <div className="muted" style={{ padding: '6px 10px', fontSize: 12.5 }}>لا توجد قطع مطابقة</div> : null}
              {items.map((item, index) => {
                const flatIndex = routeCount + index
                return (
                  <button key={item.itemId} type="button" className={`palette-item ${active === flatIndex ? 'is-active' : ''}`}
                    onMouseEnter={() => setActive(flatIndex)} onClick={() => choose({ kind: 'item', item })}>
                    <span className="code-chip">{item.itemCode}</span>
                    <span className="palette-title">{item.categoryName} · عيار {item.karat}</span>
                    <span className="palette-sub ltr">{fmtWeight(item.netMg)} غ</span>
                  </button>
                )
              })}
            </>
          ) : null}

          {!entries.length && !(canSearchItems && text.length >= 2 && itemState.loading) ? (
            <div className="muted" style={{ padding: '16px 12px', fontSize: 13 }}>لا توجد نتائج. جرّب اسم شاشة أو ابدأ بكتابة باركود القطعة.</div>
          ) : null}
        </div>
        <div className="row-between" style={{ padding: '8px 14px', borderTop: '1px solid var(--border)', fontSize: 11.5 }}>
          <span className="muted">↑ ↓ للتنقل · Enter للفتح · Esc للإغلاق</span>
          <span className="muted">البحث في القطع يتطلب صلاحية عرض المخزون</span>
        </div>
      </div>
    </div>
  )
}
