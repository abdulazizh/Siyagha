'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ipc, fmtWeight, fmtIqd, fmtDateTime, newKey, cleanIqdInput } from '../lib/api'
import { applyTheme } from './Settings'

// Exact SVG icon set from prototype/siyagha-mobile-pos.html (24x24 stroked paths).
const M_PATHS = {
  gem: 'M3 8l4-5h10l4 5-9 13zM3 8h18M7 3l5 18 5-18',
  home: 'm3 10 9-7 9 7v10h-6v-6H9v6H3z',
  scan: 'M3 8V3h5m8 0h5v5m0 8v5h-5m-8 0H3v-5M7 8v8m3-8v8m4-8v8m3-8v8',
  history: 'M5 3h14v18l-3-2-4 2-4-2-3 2zM8 8h8m-8 4h8m-8 4h5',
  moon: 'M20 15a9 9 0 0 1-11-11 9 9 0 1 0 11 11z',
  sun: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2',
  user: 'M5 21v-2a7 7 0 0 1 14 0v2',
  back: 'm10 5 7 7-7 7M3 12h14',
  plus: 'M12 5v14M5 12h14',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6m4-6v6',
  check: 'm4 12 5 5L20 6',
  chev: 'm15 6-6 6 6 6',
  close: 'm6 6 12 12M18 6 6 18',
  bag: 'M5 8h14l2 13H3zM8 8V6a4 4 0 0 1 8 0v2',
  ring: 'm8 7 1-4h6l1 4',
  logout: 'M14 4h6v16h-6M10 8l-4 4 4 4M16 12H6',
  lock: 'M7 10V7a5 5 0 0 1 10 0v3M5 10h14v11H5z',
  download: 'M12 4v11m0 0-4-4m4 4 4-4M5 20h14',
}

function MIcon({ name }) {
  const d = M_PATHS[name] || M_PATHS.gem
  return (
    <svg className="m-ico" viewBox="0 0 24 24" aria-hidden="true">
      {name === 'sun' ? <circle cx="12" cy="12" r="4" /> : null}
      {name === 'user' ? <circle cx="12" cy="8" r="3" /> : null}
      {name === 'ring' ? <circle cx="12" cy="14" r="7" /> : null}
      <path d={d} />
    </svg>
  )
}

function MBrand({ shopName }) {
  return (
    <div className="m-brand">
      <div className="m-mark"><MIcon name="gem" /></div>
      <div style={{ minWidth: 0 }}>
        <strong>{shopName || 'صياغة'}</strong>
        <small>SIYAGHA</small>
      </div>
    </div>
  )
}

function fmtTime(iso) {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Baghdad',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date)
  } catch {
    return fmtDateTime(iso).slice(11, 16) || '—'
  }
}

// MOB-04: an attempt whose confirmation may not have arrived stays strictly in
// JS module memory (never in localStorage/sessionStorage — MOB-05).
let pendingAttempt = null

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// Mobile Login & Lock Screens
// ---------------------------------------------------------------------------
export function MobileLogin({ status, onAuthed }) {
  const [form, setForm] = useState({ username: status?.pairedUsername || '', password: '' })
  const [install,setInstall]=useState(null)
  const [standalone,setStandalone]=useState(false)
  useEffect(()=>{
    const isAndroidApp = navigator.userAgent.includes('SiyaghaAndroid')
    setStandalone(isAndroidApp || window.matchMedia('(display-mode: standalone)').matches)
    if (isAndroidApp) return undefined
    if(window.siyaghaInstall)setInstall(window.siyaghaInstall)
    const ready=e=>{e.preventDefault();setInstall(e)}
    const installed=()=>setStandalone(true)
    window.addEventListener('beforeinstallprompt',ready)
    window.addEventListener('appinstalled',installed)
    return ()=>{window.removeEventListener('beforeinstallprompt',ready);window.removeEventListener('appinstalled',installed)}
  },[])
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  async function submit(event) {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const session = await ipc('auth', 'login', { username: form.username.trim(), password: form.password })
      onAuthed(session)
    } catch (e) {
      setError(e)
      setForm(prev => ({ ...prev, password: '' }))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="m-pwa">
      <div className="m-shell">
        <main className="m-main">
          <div className="m-login">
            <MBrand shopName="صياغة" />
            <div className="m-card">
              <h1>تسجيل الدخول</h1>
              <p className="m-muted" style={{ margin: '4px 0 16px' }}>
                {status?.shopName || 'محل الصياغة'} · هاتف البائع
              </p>
              {error ? <div className="m-alert is-error" role="alert">{error.message}</div> : null}
              <form onSubmit={submit}>
                <label htmlFor="m-username">اسم المستخدم</label>
                <input
                  id="m-username"
                  readOnly={Boolean(status?.pairedUsername)}
                  value={form.username}
                  onChange={e => setForm({ ...form, username: e.target.value })}
                  autoComplete="username"
                  autoFocus={!status?.pairedUsername}
                  maxLength={32}
                  required
                />
                <label htmlFor="m-password">كلمة المرور</label>
                <input
                  id="m-password"
                  type="password"
                  value={form.password}
                  onChange={e => setForm({ ...form, password: e.target.value })}
                  autoComplete="current-password"
                  required
                />
                <button className="m-primary" type="submit" disabled={busy || !form.username.trim() || !form.password}>
                  {busy ? 'جارٍ التحقق…' : 'دخول'}
                </button>
              </form>
              {!standalone ? (
                install ? (
                  <button
                    className="m-secondary m-installbtn"
                    type="button"
                    onClick={async () => {
                      setInstall(null)
                      delete window.siyaghaInstall
                      await install.prompt()
                    }}
                  >
                    <MIcon name="download" />
                    تثبيت التطبيق
                  </button>
                ) : (
                  <p className="m-muted m-installhint">
                    للتثبيت، افتح قائمة Chrome ⋮ ثم اختر «إضافة إلى الشاشة الرئيسية».
                  </p>
                )
              ) : null}
            </div>
            <p className="m-muted" style={{ textAlign: 'center' }}>
              بعد 5 محاولات خاطئة يُقفل الحساب مؤقتاً 5 دقائق
            </p>
          </div>
        </main>
      </div>
    </div>
  )
}

export function MobileLock({ session, onUnlocked, onLogout }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const name = session.actor?.displayName || session.actor?.username || ''

  async function submit(event) {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const next = await ipc('auth', 'unlock', { password })
      setPassword('')
      onUnlocked(next)
    } catch (e) {
      setError(e)
      setPassword('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="m-pwa">
      <div className="m-shell">
        <main className="m-main">
          <div className="m-login">
            <MBrand shopName={session.shopName || 'صياغة'} />
            <div className="m-card">
              <h1>الجلسة مقفلة</h1>
              <p className="m-muted" style={{ margin: '5px 0 18px' }}>
                {name} · أدخل كلمة المرور للمتابعة
              </p>
              {error ? <div className="m-alert is-error" role="alert">{error.message}</div> : null}
              <form onSubmit={submit}>
                <label htmlFor="m-unlock-pass">كلمة المرور</label>
                <input
                  id="m-unlock-pass"
                  type="password"
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  autoComplete="current-password"
                  autoFocus
                  required
                />
                <div className="m-stack">
                  <button className="m-primary" type="submit" disabled={busy || !password}>
                    <MIcon name="lock" />
                    {busy ? 'جارٍ الفتح…' : 'متابعة العمل'}
                  </button>
                  <button className="m-secondary" type="button" onClick={onLogout} disabled={busy}>
                    <MIcon name="logout" />
                    تسجيل الخروج
                  </button>
                </div>
              </form>
            </div>
          </div>
        </main>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Camera Scanner inside prototype .m-scanview frame
// ---------------------------------------------------------------------------
function getNativeScanner() {
  if (typeof window === 'undefined') return null
  const api = window.SiyaghaAndroid
  return api && typeof api.startBarcodeScanner === 'function' ? api : null
}

function nativeScannerMessage(message) {
  try { getNativeScanner()?.showScannerMessage?.(message || '') } catch { /* ignore */ }
}

function MobileScanner({ active, onCode, disabled, resetToken, onToggle, onClosed }) {
  const videoRef = useRef(null)
  const onCodeRef = useRef(onCode)
  const onClosedRef = useRef(onClosed)
  const lastCodeRef = useRef(null)
  const [camError, setCamError] = useState('')
  const [streaming, setStreaming] = useState(false)

  onCodeRef.current = onCode
  onClosedRef.current = onClosed

  useEffect(() => {
    lastCodeRef.current = null
  }, [resetToken])

  // Android app: native CameraX scanner. It focuses on the label window, does
  // the decode natively (much faster than JS) and reports codes through the bridge.
  useEffect(() => {
    if (!active || disabled) {
      setStreaming(false)
      return undefined
    }
    const native = getNativeScanner()
    if (!native) return undefined
    let stopped = false
    setCamError('')
    const deliver = raw => {
      if (stopped) return
      const text = String(raw || '').trim()
      if (!text || text === lastCodeRef.current) return
      lastCodeRef.current = text
      onCodeRef.current(text)
    }
    const onBarcode = code => deliver(code)
    const onScanClosed = () => {
      if (stopped) return
      setStreaming(false)
      onClosedRef.current?.()
    }
    const onScanError = message => {
      if (stopped) return
      setStreaming(false)
      setCamError(message || 'تعذّر فتح الكاميرا. امنح إذن الكاميرا أو أدخل الباركود يدوياً.')
      onClosedRef.current?.()
    }
    window.__siyaghaNativeBarcode = onBarcode
    window.__siyaghaNativeScanClosed = onScanClosed
    window.__siyaghaNativeScannerError = onScanError
    setStreaming(true)
    try {
      native.startBarcodeScanner()
    } catch {
      onScanError('تعذّر فتح الكاميرا. امنح إذن الكاميرا أو أدخل الباركود يدوياً.')
    }
    return () => {
      stopped = true
      setStreaming(false)
      if (window.__siyaghaNativeBarcode === onBarcode) delete window.__siyaghaNativeBarcode
      if (window.__siyaghaNativeScanClosed === onScanClosed) delete window.__siyaghaNativeScanClosed
      if (window.__siyaghaNativeScannerError === onScanError) delete window.__siyaghaNativeScannerError
      try { native.stopBarcodeScanner() } catch { /* ignore */ }
    }
  }, [active, disabled])

  // Browser / PWA fallback: ZXing JS reader with barcode hints, a larger video
  // stream and continuous autofocus where the browser supports it.
  useEffect(() => {
    if (getNativeScanner()) return undefined
    if (!active || disabled) {
      setStreaming(false)
      return undefined
    }
    let stopped = false
    let controls = null
    const element = videoRef.current
    setCamError('')

    async function run() {
      try {
        const { BrowserMultiFormatReader } = await import('@zxing/browser')
        const { BarcodeFormat, DecodeHintType } = await import('@zxing/library')
        if (stopped) return
        const hints = new Map()
        hints.set(DecodeHintType.POSSIBLE_FORMATS, [
          BarcodeFormat.CODE_128,
          BarcodeFormat.EAN_13,
          BarcodeFormat.EAN_8,
          BarcodeFormat.UPC_A,
          BarcodeFormat.UPC_E,
          BarcodeFormat.CODE_39,
          BarcodeFormat.CODE_93,
          BarcodeFormat.ITF,
          BarcodeFormat.QR_CODE,
          BarcodeFormat.DATA_MATRIX,
        ])
        hints.set(DecodeHintType.TRY_HARDER, false)
        const reader = new BrowserMultiFormatReader(hints, {
          delayBetweenScanAttempts: 60,
          delayBetweenScanSuccess: 120,
        })
        controls = await reader.decodeFromConstraints(
          {
            audio: false,
            video: {
              facingMode: { ideal: 'environment' },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
          },
          element,
          result => {
            if (!result || stopped) return
            const text = result.getText()
            if (!text || text === lastCodeRef.current) return
            lastCodeRef.current = text
            onCodeRef.current(text)
          },
        )
        if (stopped) {
          try { controls?.stop() } catch { /* ignore */ }
          try { element?.srcObject?.getTracks().forEach(t => t.stop()) } catch { /* ignore */ }
          return
        }
        const track = element?.srcObject?.getVideoTracks?.()[0]
        if (track) {
          try {
            await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] })
          } catch { /* focus mode not supported */ }
        }
        if (!stopped) setStreaming(true)
      } catch {
        if (!stopped) {
          setStreaming(false)
          setCamError('تعذّر فتح الكاميرا. امنح إذن الكاميرا أو أدخل الباركود يدوياً.')
        }
      }
    }

    run()
    return () => {
      stopped = true
      setStreaming(false)
      try { controls?.stop() } catch { /* ignore */ }
      try { element?.srcObject?.getTracks().forEach(t => t.stop()) } catch { /* ignore */ }
    }
  }, [active, disabled])

  const nativeScanner = Boolean(getNativeScanner())
  return (
    <>
      {nativeScanner ? (
        active && !disabled ? (
          <div className="m-scanwait" aria-live="polite">
            <MIcon name="scan" />
            <span>جارٍ فتح الكاميرا…</span>
          </div>
        ) : (
          <div className="m-card m-scanoff">
            <MIcon name="scan" />
            <div>
              <strong>الكاميرا متوقفة</strong>
              <p className="m-muted">اضغط «مسح بالكاميرا» لفتح الكاميرا ومسح ملصق القطعة.</p>
            </div>
          </div>
        )
      ) : (
        <div className="m-scanview">
          {active && !disabled ? (
            <video ref={videoRef} className="m-scanvideo" autoPlay playsInline muted />
          ) : null}
          <div className="m-target">
            <div className="m-barcode" />
            {active && !disabled ? <div className="m-beam" /> : null}
            <span className="m-mono" style={{ fontSize: 11 }}>
              {streaming
                ? 'الكاميرا نشطة · امسح الملصق'
                : active && !disabled
                  ? 'جارٍ تشغيل الكاميرا…'
                  : 'الكاميرا متوقفة'}
            </span>
          </div>
        </div>
      )}
      {camError ? <div className="m-alert is-error" role="alert">{camError}</div> : null}
      <button type="button" className="m-primary" disabled={disabled} onClick={onToggle}>
        <MIcon name="scan" />
        {active ? 'إيقاف الكاميرا' : 'مسح بالكاميرا'}
      </button>
    </>
  )
}

// ---------------------------------------------------------------------------
// Main Mobile Seller PWA Shell
// ---------------------------------------------------------------------------
export default function MobileSeller({ session, onSession, onRefresh }) {
  const actor = session.actor
  const sellerName = actor?.displayName || actor?.username || 'البائع'
  const businessDate = session.businessDate || ''

  const [theme, setTheme] = useState(() => {
    try {
      const saved = localStorage.getItem('siyagha-theme')
      return saved === 'dark' ? 'dark' : 'light'
    } catch {
      return 'light'
    }
  })

  const [page, setPage] = useState('home') // home | scan | sale | history
  const [cart, setCart] = useState([])
  const [editingUid, setEditingUid] = useState(null)
  const [focusKey, setFocusKey] = useState(null)
  const [barcode, setBarcode] = useState('')
  const [scanBusy, setScanBusy] = useState(false)
  const [scanError, setScanError] = useState('')
  const [cameraActive, setCameraActive] = useState(true)
  const [resetToken, setResetToken] = useState(0)

  const [sales, setSales] = useState([])
  const [salesLoading, setSalesLoading] = useState(true)
  const [salesError, setSalesError] = useState('')
  const [historyScope, setHistoryScope] = useState('today') // today | all

  const [phase, setPhase] = useState('idle') // idle | posting | verifying | pending
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine))
  const [postError, setPostError] = useState('')

  const [toastMsg, setToastMsg] = useState('')
  const toastTimerRef = useRef(null)

  const [sheet, setSheet] = useState(null) // null | { type: 'account' | 'review' | 'success' | 'detail', sale?, loading? }

  const keyRef = useRef(newKey())
  const pageRef = useRef('home')
  const sheetRef = useRef(null)
  const mainRef = useRef(null)
  const priceRefs = useRef(new Map())
  const busy = phase === 'posting' || phase === 'verifying'
  const editLock = busy || phase === 'pending'
  const androidPrice = Boolean(getNativeScanner())
  const keypadLine = androidPrice && page === 'sale' && !sheet && !editLock && cart.find(line => line.uid === editingUid)

  useEffect(() => {
    if (!keypadLine) return undefined
    const scroll = () => priceRefs.current.get(editingUid)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    const frame = requestAnimationFrame(scroll)
    const timer = setTimeout(scroll, 180)
    return () => { cancelAnimationFrame(frame); clearTimeout(timer) }
  }, [editingUid, Boolean(keypadLine)])

  useEffect(() => { pageRef.current = page }, [page])
  useEffect(() => { sheetRef.current = sheet }, [sheet])

  useEffect(() => {
    mainRef.current?.scrollTo?.({ top: 0 })
  }, [page])

  // Android back on the phone (PWA in Chrome or the native WebView) should
  // return to the previous seller screen instead of leaving the app. One extra
  // history entry sits above the base home entry, so the stack never grows.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    pageRef.current = 'home'
    try {
      window.history.replaceState({ ...(window.history.state || {}), mPage: 'home' }, '')
    } catch { /* ignore */ }
    const onPop = event => {
      const next = ['sale', 'history', 'scan'].includes(event.state?.mPage) ? event.state.mPage : 'home'
      pageRef.current = next
      if (next === 'home' && sheetRef.current?.type === 'success') {
        setPage('home')
        return
      }
      sheetRef.current = null
      setSheet(null)
      setPage(next)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const showToast = useCallback(msg => {
    if (!msg) return
    setToastMsg(msg)
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => setToastMsg(''), 3000)
  }, [])

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
  }, [])

  useEffect(() => {
    const update = () => setOnline(navigator.onLine)
    update()
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])

  const loadSales = useCallback(async () => {
    setSalesLoading(true)
    setSalesError('')
    try {
      const list = await ipc('sales', 'list', { limit: 100 })
      setSales(Array.isArray(list) ? list : [])
    } catch (e) {
      setSalesError(e.message || 'تعذّر تحميل سجل المبيعات')
    } finally {
      setSalesLoading(false)
    }
  }, [])

  useEffect(() => {
    loadSales()
  }, [loadSales])

  // Focus newly added price input ONCE without re-selecting during typing.
  useEffect(() => {
    if (!focusKey) return
    const target = priceRefs.current.get(focusKey)
    if (target) {
      target.focus()
      target.select?.()
      try { target.scrollIntoView({ block: 'center', behavior: 'smooth' }) } catch { /* ignore */ }
    }
    setFocusKey(null)
  }, [focusKey])

  const resetKey = useCallback(() => {
    keyRef.current = newKey()
  }, [])

  const pushPage = useCallback(next => {
    if (pageRef.current === next) return
    pageRef.current = next
    try { window.history.pushState({ ...(window.history.state || {}), mPage: next }, '') } catch { /* ignore */ }
    setPage(next)
  }, [])

  const replacePage = useCallback(next => {
    pageRef.current = next
    try { window.history.replaceState({ ...(window.history.state || {}), mPage: next }, '') } catch { /* ignore */ }
    setPage(next)
  }, [])

  const goHome = useCallback(() => {
    if (pageRef.current === 'home') return
    try {
      if (window.history.state?.mPage && window.history.state.mPage !== 'home') {
        window.history.back()
        return
      }
    } catch { /* ignore */ }
    replacePage('home')
  }, [replacePage])

  // Bottom tabs swap places on the single extra history entry above home.
  const openTab = useCallback(next => {
    if (pageRef.current === next) return
    if (pageRef.current === 'home') pushPage(next)
    else replacePage(next)
  }, [pushPage, replacePage])

  const succeedSale = useCallback(res => {
    setCart([])
    setEditingUid(null)
    setFocusKey(null)
    setPostError('')
    keyRef.current = newKey()
    pendingAttempt = null
    setPhase('idle')
    setResetToken(t => t + 1)
    pageRef.current = 'home'
    sheetRef.current = { type: 'success', sale: res }
    setPage('home')
    setSheet({ type: 'success', sale: res })
    try {
      if (window.history.state?.mPage && window.history.state.mPage !== 'home') {
        window.history.back()
      } else {
        window.history.replaceState({ ...(window.history.state || {}), mPage: 'home' }, '')
      }
    } catch { /* ignore */ }
    loadSales()
  }, [loadSales])

  // MOB-04: recover a pending attempt on mount if confirmation was lost.
  useEffect(() => {
    if (!pendingAttempt) return
    const key = pendingAttempt.key
    setPhase('verifying')
    ipc('sales', 'status', { key })
      .then(res => {
        if (pendingAttempt?.key !== key) return
        if (res.found) succeedSale(res.sale)
        else {
          pendingAttempt = null
          setPhase('idle')
        }
      })
      .catch(() => setPhase('pending'))
  }, [succeedSale])

  const toggleTheme = useCallback(() => {
    const next = theme === 'light' ? 'dark' : 'light'
    setTheme(next)
    applyTheme(next)
    try { localStorage.setItem('siyagha-theme', next) } catch { /* ignore */ }
  }, [theme])

  // Native Android shell: match status/navigation bars to the chosen theme.
  useEffect(() => {
    try { window.SiyaghaAndroid?.setTheme?.(theme) } catch { /* ignore */ }
  }, [theme])

  const handleScanCode = useCallback(async raw => {
    const code = String(raw || '').trim()
    if (!code || editLock || scanBusy) return
    setScanBusy(true)
    setScanError('')
    if (getNativeScanner()) nativeScannerMessage('جارٍ التحقق من الباركود…')
    try {
      const item = await ipc('barcode', 'resolve', { barcode: code })
      if (cart.some(line => line.item.itemId === item.itemId)) {
        showToast('القطعة مضافة بالفعل')
        setFocusKey(cart.find(line => line.item.itemId === item.itemId)?.uid || null)
        replacePage('sale')
        return
      }
      if (!item.available) {
        const msg = item.status === 'SOLD' ? 'تم بيع هذه القطعة مسبقاً' : 'القطعة غير متاحة للبيع حالياً'
        setScanError(msg)
        showToast(msg)
        if (getNativeScanner()) nativeScannerMessage(msg)
        return
      }
      const uid = newKey()
      setCart(prev => [...prev, { uid, item, finalIqd: '' }])
      resetKey()
      setBarcode('')
      setResetToken(t => t + 1)
      setFocusKey(uid)
      replacePage('sale')
      showToast('تمت إضافة القطعة')
    } catch (e) {
      const msg = e.message || 'تعذّر قراءة الباركود'
      setScanError(msg)
      showToast(msg)
      if (getNativeScanner()) nativeScannerMessage(msg)
    } finally {
      setScanBusy(false)
    }
  }, [cart, editLock, resetKey, replacePage, scanBusy, showToast])

  function updatePrice(uid, rawValue) {
    const clean = cleanIqdInput(rawValue)
    setCart(prev => prev.map(line => (line.uid === uid ? { ...line, finalIqd: clean } : line)))
    setPostError('')
    resetKey()
  }

  function priceKey(key) {
    const field = priceRefs.current.get(editingUid)
    if (!field || !keypadLine || field !== document.activeElement) return
    if (key === 'تم') { field.blur(); return }
    const value = keypadLine.finalIqd
    const start = field.selectionStart ?? value.length
    const end = field.selectionEnd ?? start
    const from = key === '⌫' && start === end ? Math.max(0, start - 1) : start
    const digits = key === '⌫' ? '' : key
    const next = key === 'مسح' ? '' : value.slice(0, from) + digits + value.slice(end)
    if (next.length > 12) { showToast('الحد الأقصى للسعر ١٢ رقمًا'); return }
    updatePrice(editingUid, next)
    const caret = key === 'مسح' ? 0 : from + digits.length
    requestAnimationFrame(() => {
      if (field === document.activeElement && field.value === next) field.setSelectionRange(caret, caret)
    })
  }

  function removeLine(uid) {
    setCart(prev => prev.filter(line => line.uid !== uid))
    setPostError('')
    resetKey()
    setResetToken(t => t + 1)
  }

  const totalIqd = cart.reduce((sum, line) => sum + (Number(line.finalIqd) || 0), 0)
  const totalWeightMg = cart.reduce((sum, line) => sum + Number(line.item.netMg || 0), 0)
  const allPriced = cart.length > 0 && cart.every(line => Number.isSafeInteger(Number(line.finalIqd)) && Number(line.finalIqd) > 0)
  const missingPrices = cart.filter(line => !(Number(line.finalIqd) > 0)).length

  async function verifyPending() {
    const key = keyRef.current
    for (let attempt = 0; attempt < 4; attempt++) {
      if (keyRef.current !== key) { setPhase('idle'); return }
      try {
        const res = await ipc('sales', 'status', { key })
        if (keyRef.current !== key) { setPhase('idle'); return }
        if (res.found) { succeedSale(res.sale); return }
        if (!navigator.onLine) break
        await sleep(2000)
      } catch {
        break
      }
    }
    setPhase('pending')
  }

  async function postSale() {
    if (!allPriced || busy) return
    setPostError('')
    setPhase('posting')
    const key = keyRef.current
    const payload = cart.map(line => ({
      itemId: line.item.itemId,
      finalIqd: Number(line.finalIqd),
      version: line.item.version,
    }))
    pendingAttempt = { key }
    try {
      const res = await ipc('sales', 'post', { key, lines: payload })
      succeedSale(res)
    } catch (e) {
      setSheet(null)
      if (e?.retryable) {
        showToast('لم يصل التأكيد. جارٍ التحقق من نتيجة البيع…')
        await verifyPending()
      } else {
        pendingAttempt = null
        setPhase('idle')
        setPostError(e.message || 'تعذّر اعتماد البيع')
        showToast(e.message || 'تعذّر اعتماد البيع')
      }
    }
  }

  function handleCheckoutPress() {
    setPostError('')
    if (phase === 'pending') {
      if (!navigator.onLine) {
        setPostError('لا اتصال بحاسوب المحل. تحقق من الشبكة ثم أعد المحاولة.')
        return
      }
      postSale()
      return
    }
    if (!online) {
      setPostError('لا اتصال بحاسوب المحل · السلة مسودة مؤقتة')
      return
    }
    if (!allPriced) {
      setPostError('أدخل سعر بيع صحيحاً لكل قطعة')
      return
    }
    setSheet({ type: 'review' })
  }

  async function openSaleDetail(sale) {
    setSheet({ type: 'detail', sale, loading: !sale.items?.length })
    try {
      const full = await ipc('sales', 'get', { id: sale.id || sale.saleId || sale.operationId })
      setSheet({ type: 'detail', sale: full, loading: false })
    } catch {
      setSheet(prev => (prev?.type === 'detail' ? { ...prev, loading: false } : prev))
    }
  }

  async function doLock() {
    try {
      const next = await ipc('auth', 'lock')
      setSheet(null)
      onSession(next)
    } catch (e) {
      showToast(e.message)
      onRefresh()
    }
  }

  async function doLogout() {
    if (cart.length > 0) {
      setSheet(null)
      showToast('أكمل البيع الحالي أو أزل القطع قبل الخروج')
      return
    }
    try {
      const next = await ipc('auth', 'logout')
      setSheet(null)
      onSession(next)
    } catch (e) {
      showToast(e.message)
      onRefresh()
    }
  }

  // Computed seller stats
  const todaySales = useMemo(
    () => sales.filter(s => (!businessDate || s.businessDate === businessDate) && !s.reversed),
    [sales, businessDate],
  )
  const todayTotalIqd = todaySales.reduce((sum, s) => sum + Number(s.totalIqd || 0), 0)
  const todayWeightMg = todaySales.reduce((sum, s) => sum + Number(s.totalWeightMg || 0), 0)
  const todayPieces = todaySales.reduce((sum, s) => sum + Number(s.count || s.items?.length || 0), 0)

  const shownHistory = useMemo(
    () => (historyScope === 'today' ? sales.filter(s => !businessDate || s.businessDate === businessDate) : sales),
    [sales, historyScope, businessDate],
  )
  const activeShownHistory = useMemo(() => shownHistory.filter(s => !s.reversed), [shownHistory])
  const historyTotalIqd = activeShownHistory.reduce((sum, s) => sum + Number(s.totalIqd || 0), 0)
  const historyWeightMg = activeShownHistory.reduce((sum, s) => sum + Number(s.totalWeightMg || 0), 0)
  const historyPieces = activeShownHistory.reduce((sum, s) => sum + Number(s.count || s.items?.length || 0), 0)

  function renderSaleRow(s) {
    const itemCount = s.count || s.items?.length || 0
    return (
      <button key={s.id || s.number} type="button" className="m-listrow" onClick={() => openSaleDetail(s)}>
        <div className="m-listmain">
          <div className="m-listtop">
            <h3>
              بيع <bdi className="m-mono">#{s.number}</bdi>
              {s.reversed ? <span className="m-muted" style={{ marginInlineStart: 6 }}>(معكوسة)</span> : null}
            </h3>
            <span className="m-rval">
              <b><bdi className="m-mono">{fmtIqd(s.totalIqd, false)}</bdi> <span className="m-unit">د.ع</span></b>
            </span>
          </div>
          <span className="m-listmeta">
            <bdi className="m-mono">{fmtTime(s.postedAt || s.createdAt)}</bdi> · {itemCount} قطعة ·{' '}
            <bdi className="m-mono">{fmtWeight(s.totalWeightMg)}</bdi> <span className="m-unit">غم</span>
          </span>
        </div>
        <MIcon name="chev" />
      </button>
    )
  }

  return (
    <div className="m-pwa">
      <div className="m-shell">
        <header className="m-top">
          <MBrand shopName={session.shopName || 'صياغة'} />
          <div className="m-actions">
            <button
              type="button"
              className="m-iconbtn"
              onClick={toggleTheme}
              aria-label="تبديل المظهر"
              title={theme === 'dark' ? 'المظهر الفاتح' : 'المظهر الداكن'}
            >
              <MIcon name={theme === 'light' ? 'moon' : 'sun'} />
            </button>
            <button
              type="button"
              className="m-iconbtn"
              onClick={() => setSheet({ type: 'account' })}
              aria-label="الحساب"
            >
              <MIcon name="user" />
            </button>
          </div>
        </header>

        <main className="m-main" ref={mainRef}>
          {page === 'home' ? (
            <>
              <section className="m-hero">
                <div className="m-row">
                  <span className="m-muted">إجمالي مبيعات اليوم</span>
                  <span className={`m-hero-status ${online ? '' : 'is-offline'}`}>
                    <i className="m-dot" />
                    {online ? 'متصل بالمحل' : 'غير متصل'}
                  </span>
                </div>
                <div className="m-amount">
                  <bdi className="m-mono">{fmtIqd(todayTotalIqd, false)}</bdi>{' '}
                  <span className="m-unit">د.ع</span>
                </div>
                <div className="m-herofoot">
                  <div>
                    <span className="m-muted">الوزن المباع</span>
                    <b><bdi className="m-mono">{fmtWeight(todayWeightMg)}</bdi> <span className="m-unit">غم</span></b>
                  </div>
                  <div>
                    <span className="m-muted">القطع المباعة</span>
                    <b className="m-mono">{todayPieces}</b>
                  </div>
                </div>
              </section>

              <button
                type="button"
                className="m-primary m-new"
                onClick={() => {
                  if (cart.length) pushPage('sale')
                  else { setCameraActive(true); pushPage('scan') }
                }}
              >
                <MIcon name="scan" />
                {cart.length ? `متابعة البيع (${cart.length})` : 'بيع جديد'}
              </button>
            </>
          ) : null}

          {page === 'scan' ? (
            <>
              <div className="m-intro">
                <div className="m-introw">
                  <button
                    type="button"
                    className="m-iconbtn"
                    onClick={() => {
                      if (cart.length) replacePage('sale')
                      else goHome()
                    }}
                    aria-label="رجوع"
                  >
                    <MIcon name="back" />
                  </button>
                  <div>
                    <h1>مسح الباركود</h1>
                  </div>
                </div>
              </div>

              <div className="m-stack">
                <MobileScanner
                  active={cameraActive}
                  disabled={editLock}
                  resetToken={resetToken}
                  onCode={handleScanCode}
                  onClosed={() => setCameraActive(false)}
                  onToggle={() => { setScanError(''); setCameraActive(v => !v) }}
                />

                {scanError ? <div className="m-alert is-error" role="alert">{scanError}</div> : null}

                <form
                  onSubmit={e => {
                    e.preventDefault()
                    handleScanCode(barcode)
                  }}
                >
                  <label htmlFor="m-code" className="m-muted">أو أدخل الباركود يدوياً</label>
                  <input
                    id="m-code"
                    className="m-scaninput"
                    value={barcode}
                    onChange={e => setBarcode(e.target.value)}
                    placeholder="أدخل رمز الباركود"
                    autoComplete="off"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    enterKeyHint="go"
                    spellCheck={false}
                    disabled={editLock || scanBusy}
                  />
                  <button className="m-secondary" type="submit" disabled={editLock || scanBusy || !barcode.trim()}>
                    {scanBusy ? 'جارٍ البحث…' : 'إضافة الباركود'}
                  </button>
                </form>

                {cart.length ? (
                  <button type="button" className="m-secondary" onClick={() => replacePage('sale')}>
                    <MIcon name="back" />
                    العودة إلى البيع ({cart.length})
                  </button>
                ) : null}
              </div>
            </>
          ) : null}

          {page === 'sale' ? (
            <>
              <div className="m-intro">
                <h1>البيع</h1>
                <span className="m-badge">{cart.length} قطعة</span>
              </div>

              {cart.length ? (
                cart.map((line, index) => {
                  const item = line.item
                  const code = item.barcode || item.itemCode || item.code
                  const isEditing = editingUid === line.uid
                  const displayVal = isEditing
                    ? line.finalIqd
                    : line.finalIqd
                      ? fmtIqd(line.finalIqd, false)
                      : ''
                  return (
                    <article key={line.uid} className="m-card m-saleitem">
                      <div className="m-row">
                        <div className="m-itemtitle">
                          <span className="m-itemicon">
                            <MIcon name={item.categoryName === 'خاتم' ? 'ring' : 'gem'} />
                          </span>
                          <div>
                            <h2>{item.categoryName} · عيار {item.karat}</h2>
                            <span className="m-muted m-mono">{code}</span>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="m-remove"
                          disabled={editLock}
                          onClick={() => removeLine(line.uid)}
                          aria-label={`إزالة ${code}`}
                        >
                          <MIcon name="trash" />
                        </button>
                      </div>

                      <label htmlFor={`m-price-${index}`} className="m-price-label">
                        سعر بيع القطعة
                      </label>
                      <div className="m-price">
                        <span className="m-unit">د.ع</span>
                        <input
                          id={`m-price-${index}`}
                          ref={node => {
                            if (node) priceRefs.current.set(line.uid, node)
                            else priceRefs.current.delete(line.uid)
                          }}
                          inputMode={androidPrice ? 'none' : 'numeric'}
                          enterKeyHint="done"
                          autoComplete="off"
                          placeholder="0"
                          disabled={editLock}
                          value={displayVal}
                          aria-label={`سعر بيع ${item.categoryName} ${code}`}
                          onFocus={() => setEditingUid(line.uid)}
                          onBlur={() => setEditingUid(cur => (cur === line.uid ? null : cur))}
                          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
                          onChange={e => updatePrice(line.uid, e.target.value)}
                        />
                      </div>

                      <div className="m-itemfacts">
                        <span>
                          <span className="m-muted">الصافي</span>{' '}
                          <b><bdi className="m-mono">{fmtWeight(item.netMg)}</bdi> <span className="m-unit">غم</span></b>
                        </span>
                        <span>
                          <span className="m-muted">الإجمالي</span>{' '}
                          <b><bdi className="m-mono">{fmtWeight(item.grossMg)}</bdi> <span className="m-unit">غم</span></b>
                        </span>
                        {Number(item.otherMg) > 0 ? (
                          <span>
                            <span className="m-muted">الأحجار والأجزاء</span>{' '}
                            <b><bdi className="m-mono">{fmtWeight(item.otherMg)}</bdi> <span className="m-unit">غم</span></b>
                          </span>
                        ) : null}
                        {!item.available ? (
                          <span className="m-itemwarn">غير متاحة للبيع</span>
                        ) : null}
                      </div>
                    </article>
                  )
                })
              ) : (
                <div className="m-card m-empty">
                  <MIcon name="scan" />
                  <h2>لم تُضف قطع بعد</h2>
                  <p>امسح باركود القطعة لبدء البيع.</p>
                </div>
              )}

              <div style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="m-secondary"
                  disabled={editLock}
                  onClick={() => { setScanError(''); setCameraActive(true); replacePage('scan') }}
                >
                  <MIcon name="plus" />
                  {cart.length ? 'مسح قطعة أخرى' : 'مسح قطعة للبيع'}
                </button>
              </div>
            </>
          ) : null}

          {page === 'history' ? (
            <>
              <div className="m-intro">
                <h1>مبيعاتي</h1>
                <div className="m-segment" role="group" aria-label="نطاق المبيعات">
                  <button
                    type="button"
                    className={historyScope === 'today' ? 'is-active' : ''}
                    aria-pressed={historyScope === 'today'}
                    onClick={() => setHistoryScope('today')}
                  >
                    اليوم
                  </button>
                  <button
                    type="button"
                    className={historyScope === 'all' ? 'is-active' : ''}
                    aria-pressed={historyScope === 'all'}
                    onClick={() => setHistoryScope('all')}
                  >
                    الكل
                  </button>
                </div>
              </div>

              <div className="m-card">
                <div className="m-muted">إجمالي المبيعات ({historyScope === 'today' ? 'اليوم' : 'الأخيرة'})</div>
                <div style={{ fontSize: 28, fontWeight: 700, margin: '6px 0' }}>
                  <bdi className="m-mono">{fmtIqd(historyTotalIqd, false)}</bdi>{' '}
                  <span className="m-unit">د.ع</span>
                </div>
                <div className="m-stats2">
                  <div>
                    <span className="m-muted">القطع المباعة</span>
                    <b className="m-mono">{historyPieces}</b>
                  </div>
                  <div>
                    <span className="m-muted">الوزن المباع</span>
                    <b><bdi className="m-mono">{fmtWeight(historyWeightMg)}</bdi> <span className="m-unit">غم</span></b>
                  </div>
                </div>
              </div>

              <section className="m-section">
                <div className="m-sectionhead">
                  <h2>المبيعات</h2>
                  <button type="button" className="m-link" onClick={loadSales}>تحديث</button>
                </div>
                {salesLoading && !sales.length ? (
                  <div className="m-card m-muted">جارٍ التحميل…</div>
                ) : salesError ? (
                  <div className="m-alert is-error">{salesError}</div>
                ) : shownHistory.length ? (
                  <div className="m-card m-list">
                    {shownHistory.map(renderSaleRow)}
                  </div>
                ) : (
                  <div className="m-card m-empty">
                    <MIcon name="history" />
                    <p>لا توجد مبيعات مسجّلة</p>
                  </div>
                )}
              </section>
            </>
          ) : null}
        </main>

        {keypadLine ? (
          <div className="m-price-pad" role="group" aria-label="لوحة إدخال السعر" dir="ltr">
            {['1','2','3','⌫','4','5','6','مسح','7','8','9','تم','00','0','000'].map(key => (
              <button key={key} type="button"
                className={key==='تم'?'done':key==='مسح'||key==='⌫'?'edit':key.length>1?'zeros':''}
                aria-label={key==='⌫'?'حذف رقم':key==='00'?'صفران':key==='000'?'ثلاثة أصفار':key}
                onMouseDown={event=>event.preventDefault()}
                onClick={()=>priceKey(key)}>{key}</button>
            ))}
          </div>
        ) : page === 'sale' ? (
          <div className="m-checkout">
            {!online ? (
              <div className="m-alert is-error" style={{ marginTop: 0 }}>
                لا اتصال بحاسوب المحل · السلة مسودة مؤقتة ولن يُعتمد البيع تلقائياً
              </div>
            ) : null}
            {phase === 'pending' ? (
              <div className="m-alert" style={{ marginTop: 0 }}>
                لم يصل تأكيد الحاسوب. أعد المحاولة بنفس المفتاح — لن يتكرر البيع.
              </div>
            ) : null}
            {postError ? (
              <div className="m-alert is-error" style={{ marginTop: 0 }} role="alert">{postError}</div>
            ) : null}

            <div className="m-row">
              <div>
                <span className="m-muted">
                  {missingPrices && cart.length ? `بانتظار السعر · ${missingPrices} قطعة` : 'إجمالي البيع'}
                </span>
                <div className="m-total">
                  <bdi className="m-mono">{fmtIqd(Number.isSafeInteger(totalIqd) ? totalIqd : 0, false)}</bdi>{' '}
                  <span className="m-unit">د.ع</span>
                </div>
              </div>
              <div style={{ textAlign: 'left' }}>
                <div className="m-muted">الوزن الإجمالي</div>
                <b><bdi className="m-mono">{fmtWeight(totalWeightMg)}</bdi> <span className="m-unit">غم</span></b>
              </div>
            </div>

            <button
              type="button"
              className="m-primary"
              onClick={handleCheckoutPress}
              disabled={busy || (!online && phase !== 'pending') || (phase !== 'pending' && !allPriced)}
            >
              <MIcon name="check" />
              {phase === 'posting'
                ? 'جارٍ اعتماد البيع…'
                : phase === 'verifying'
                  ? 'جارٍ التحقق…'
                  : phase === 'pending'
                    ? 'إعادة محاولة الاعتماد'
                    : 'إتمام البيع'}
            </button>
          </div>
        ) : null}

        {page !== 'scan' && !keypadLine ? (
          <nav className="m-nav" aria-label="التنقل">
            <button type="button" className={page === 'home' ? 'is-active' : ''} aria-current={page === 'home' ? 'page' : undefined} onClick={goHome}>
              <MIcon name="home" />
              الرئيسية
            </button>
            <button
              type="button"
              className={page === 'sale' ? 'm-sell-tab is-active' : 'm-sell-tab'}
              aria-label={
                cart.length
                  ? `متابعة البيع (${cart.length} قطعة)`
                  : 'بدء البيع ومسح الباركود'
              }
              onClick={() => {
                if (cart.length) openTab('sale')
                else { setScanError(''); setCameraActive(true); openTab('scan') }
              }}
            >
              <span className="m-scanicon">
                <MIcon name="scan" />
                {cart.length ? <span className="m-cart-badge" aria-hidden="true">{cart.length}</span> : null}
              </span>
              البيع
            </button>
            <button type="button" className={page === 'history' ? 'is-active' : ''} aria-current={page === 'history' ? 'page' : undefined} onClick={() => openTab('history')}>
              <MIcon name="history" />
              مبيعاتي
            </button>
          </nav>
        ) : null}

        {toastMsg ? (
          <div className="m-toast" role="status">{toastMsg}</div>
        ) : null}

        {sheet ? (
          <div
            className="m-modalback"
            onClick={e => {
              if (e.target === e.currentTarget && !busy) setSheet(null)
            }}
          >
            <section className="m-sheet" role="dialog" aria-modal="true">
              <div className="m-handle" />

              {sheet.type === 'account' ? (
                <>
                  <h1>حساب البائع</h1>
                  <p className="m-muted" style={{ marginTop: 4 }}>
                    {sellerName} · {session.shopName || 'محل الصياغة'} · {businessDate}
                  </p>
                  <div className="m-stack">
                    <button type="button" className="m-secondary" onClick={doLock}>
                      <MIcon name="lock" />
                      قفل الشاشة
                    </button>
                    {typeof window !== 'undefined' && typeof window.SiyaghaAndroid?.openPairing === 'function' ? (
                      <button
                        type="button"
                        className="m-secondary"
                        onClick={() => { setSheet(null); window.SiyaghaAndroid.openPairing() }}
                      >
                        <MIcon name="scan" />
                        تبديل الربط (مسح QR)
                      </button>
                    ) : null}
                    <button type="button" className="m-dangerbtn" onClick={doLogout}>
                      <MIcon name="logout" />
                      تسجيل الخروج
                    </button>
                    <button type="button" className="m-secondary" onClick={() => setSheet(null)}>
                      إغلاق
                    </button>
                  </div>
                </>
              ) : null}

              {sheet.type === 'review' ? (
                <>
                  <h1>تأكيد البيع</h1>
                  <p className="m-muted" style={{ marginTop: 4 }}>راجع الإجمالي قبل إتمام البيع.</p>
                  <div className="m-card m-section" style={{ marginTop: 14 }}>
                    <div className="m-row">
                      <span>القطع</span>
                      <b className="m-mono">{cart.length}</b>
                    </div>
                    <div className="m-row" style={{ marginTop: 8 }}>
                      <span>الوزن الإجمالي</span>
                      <b><bdi className="m-mono">{fmtWeight(totalWeightMg)}</bdi> <span className="m-unit">غم</span></b>
                    </div>
                    <div className="m-row" style={{ borderTop: '1px solid var(--m-line)', paddingTop: 12, marginTop: 12 }}>
                      <span>سعر البيع</span>
                      <b style={{ fontSize: 21 }}>
                        <bdi className="m-mono">{fmtIqd(totalIqd, false)}</bdi> <span className="m-unit">د.ع</span>
                      </b>
                    </div>
                  </div>
                  <div className="m-stack">
                    <button type="button" className="m-primary" disabled={busy} onClick={postSale}>
                      <MIcon name="check" />
                      {busy ? 'جارٍ الاعتماد…' : 'تأكيد وتسجيل البيع'}
                    </button>
                    <button type="button" className="m-secondary" disabled={busy} onClick={() => setSheet(null)}>
                      العودة للتعديل
                    </button>
                  </div>
                </>
              ) : null}

              {sheet.type === 'success' && sheet.sale ? (
                <>
                  <div className="m-success">
                    <div className="m-check"><MIcon name="check" /></div>
                    <h1>تم تسجيل البيع</h1>
                    <p className="m-muted">
                      بيع <bdi className="m-mono">#{sheet.sale.number}</bdi> · {sheet.sale.count || sheet.sale.items?.length || 0} قطعة
                    </p>
                    <b style={{ fontSize: 26 }}>
                      <bdi className="m-mono">{fmtIqd(sheet.sale.totalIqd, false)}</bdi> <span className="m-unit">د.ع</span>
                    </b>
                  </div>
                  <div className="m-stack">
                    <button
                      type="button"
                      className="m-primary"
                      onClick={() => {
                        setSheet(null)
                        sheetRef.current = null
                        setScanError('')
                        setCameraActive(true)
                        pushPage('scan')
                      }}
                    >
                      <MIcon name="scan" />
                      بيع جديد
                    </button>
                    <button
                      type="button"
                      className="m-secondary"
                      onClick={() => openSaleDetail(sheet.sale)}
                    >
                      عرض تفاصيل البيع
                    </button>
                    <button
                      type="button"
                      className="m-secondary"
                      onClick={() => { setSheet(null); sheetRef.current = null; goHome() }}
                    >
                      الرئيسية
                    </button>
                  </div>
                </>
              ) : null}

              {sheet.type === 'detail' && sheet.sale ? (
                <>
                  <div className="m-row">
                    <h1>بيع <bdi className="m-mono">#{sheet.sale.number}</bdi></h1>
                    <span className="m-badge">{sheet.sale.reversed ? 'معكوسة' : 'مكتملة'}</span>
                  </div>
                  <p className="m-muted" style={{ marginTop: 4 }}>
                    <bdi className="m-mono">{fmtTime(sheet.sale.postedAt || sheet.sale.createdAt)}</bdi> · {sheet.sale.sellerName || sellerName}
                  </p>
                  <div className="m-section m-card m-list" style={{ marginTop: 14 }}>
                    {(sheet.sale.items || []).map((item, idx) => (
                      <div key={item.operationItemId || item.itemId || idx} className="m-listrow">
                        <div className="m-listmain">
                          <div className="m-listtop">
                            <h3>{item.categoryName} · عيار {item.karat}</h3>
                            <span className="m-rval">
                              <b><bdi className="m-mono">{fmtIqd(item.finalIqd, false)}</bdi> <span className="m-unit">د.ع</span></b>
                            </span>
                          </div>
                          <span className="m-listmeta">
                            <bdi className="m-mono">{item.barcode || item.itemCode}</bdi> ·{' '}
                            <bdi className="m-mono">{fmtWeight(item.netMg)}</bdi> <span className="m-unit">غم</span>
                          </span>
                        </div>
                      </div>
                    ))}
                    {sheet.loading ? <div className="m-listrow m-muted">جارٍ تحميل التفاصيل…</div> : null}
                  </div>
                  <div className="m-row m-section" style={{ marginTop: 16 }}>
                    <h2>الإجمالي</h2>
                    <b style={{ fontSize: 20 }}>
                      <bdi className="m-mono">{fmtIqd(sheet.sale.totalIqd, false)}</bdi> <span className="m-unit">د.ع</span>
                    </b>
                  </div>
                  <div className="m-stack">
                    <button type="button" className="m-secondary" onClick={() => setSheet(null)}>
                      إغلاق
                    </button>
                  </div>
                </>
              ) : null}
            </section>
          </div>
        ) : null}
      </div>
    </div>
  )
}
