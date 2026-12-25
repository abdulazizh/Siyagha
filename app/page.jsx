'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ipc, perm, anyPerm, setPrivacy } from './lib/api'
import { ToastProvider, LoadingState, ErrorState, EmptyState, Modal, Field, InlineError, useToast } from './lib/ui'
import Icon, { BrandMark } from './lib/icons'
import { SetupScreen, LoginScreen, LockScreen, InitialRestore } from './screens/Auth'
import Dashboard from './screens/Dashboard'
import Sales from './screens/Sales'
import Inventory from './screens/Inventory'
import Suppliers from './screens/Suppliers'
import Customers from './screens/Customers'
import Scrap from './screens/Scrap'
import Stocktake from './screens/Stocktake'
import Reports from './screens/Reports'
import Labels from './screens/Labels'
import Settings, { applyTheme } from './screens/Settings'
import MobileSeller, { MobileLogin, MobileLock } from './screens/MobileSeller'
import CommandPalette from './components/CommandPalette'

// Navigation mirrors the V0.7 prototype exactly: eight flat entries in the same
// order, with the same icons. Screens that the prototype reaches from inside a
// section (selling, receiving, labels, users, backup, operations) are opened
// from that section instead of holding their own menu slot.
const ROUTES = [
  { id: 'dashboard', label: 'الرئيسية', icon: 'home', allow: a => perm(a, 'dashboard.view'), shortcut: 'F1', keywords: ['لوحة', 'ملخص', 'اليومية', 'دفتر'] },
  { id: 'sales', label: 'المبيعات', icon: 'scan', allow: a => anyPerm(a, 'sales.create', 'sales.viewAllPrices', 'sales.viewOwn'), shortcut: 'F2', keywords: ['بيع', 'نقطة البيع', 'فاتورة', 'مبيعاتي', 'باركود'] },
  { id: 'inventory', label: 'المخزون', icon: 'box', allow: a => perm(a, 'inventory.view'), shortcut: 'F4', keywords: ['مصاغ', 'قطع', 'متاح', 'استلام', 'وجبة'] },
  { id: 'scrap', label: 'الكسر والخالص', icon: 'gem', allow: a => anyPerm(a, 'scrap.record', 'melt.post', 'adjustment.post', 'stocktake.manage', 'settings.manage'), keywords: ['كسر', 'صهر', 'خالص', 'سبيكة', 'حاويات'] },
  { id: 'suppliers', label: 'الموردون', icon: 'users', allow: a => anyPerm(a, 'suppliers.view', 'suppliers.manage', 'supplier.return', 'settlement.post'), shortcut: 'F6', keywords: ['حساب', 'دين', 'تسديد', 'إرجاع', 'كشف'] },
  { id: 'customers', label: 'الزبائن', icon: 'user', allow: a => anyPerm(a, 'customers.view', 'customers.manage', 'sales.create'), keywords: ['زبون', 'زبائن', 'عميل', 'هاتف', 'مشتريات', 'سجل'] },
  { id: 'stocktake', label: 'الجرد', icon: 'audit', allow: a => anyPerm(a, 'stocktake.manage', 'dashboard.view'), shortcut: 'F8', keywords: ['جرد', 'مخزون', 'فروق', 'تسوية'] },
  { id: 'reports', label: 'التقارير', icon: 'file', allow: a => anyPerm(a, 'reports.view', 'audit.view'), keywords: ['تقرير', 'تصدير', 'إغلاق', 'عمليات', 'تدقيق'] },
  { id: 'settings', label: 'الإعدادات', icon: 'settings', allow: a => anyPerm(a, 'settings.manage', 'access.manage', 'backup.manage', 'labels.print'), keywords: ['إعدادات', 'محل', 'شعار', 'أصناف', 'مظهر', 'قفل', 'مستخدمون', 'نسخ', 'ليبل', 'فواتير', 'قوالب'] },
]

// Reachable from inside a section rather than from the menu.
const SUB_ROUTES = [
  { id: 'labels', label: 'الملصقات', icon: 'tag', allow: a => anyPerm(a, 'labels.print', 'inventory.view', 'identity.manage', 'receipt.post'), shortcut: 'F7', keywords: ['ملصق', 'باركود', 'طباعة', 'تصميم'] },
]

function allowedRoutesFor(actor) {
  const all = [...ROUTES, ...SUB_ROUTES]
  if (actor?.roleCodes?.includes('seller') && actor.roleCodes.length === 1) {
    return all.filter(route => route.id === 'sales' && route.allow(actor))
  }
  return all.filter(route => {
    try { return Boolean(actor) && route.allow(actor) } catch { return false }
  })
}

// ---------------------------------------------------------------------------
// Authenticated shell
// ---------------------------------------------------------------------------
function AppShell({ session, onSession, onRefresh }) {
  const toast = useToast()
  const actor = session.actor
  const [identity, setIdentity] = useState(null)
  const shopName = identity?.shopName || session.shopName || 'محل الصياغة'
  const [theme, setTheme] = useState('light')
  const [privacy, setPrivacyOn] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [nav, setNav] = useState({ route: null, params: null, nonce: 0 })
  const [passwordModal, setPasswordModal] = useState(null)
  const [busyAction, setBusyAction] = useState(null)
  const contentRef = useRef(null)
  const navRef = useRef(nav)
  navRef.current = nav

  useEffect(() => {
    let active = true
    ipc('settings', 'publicInfo').then(saved => {
      if (active) setIdentity(current => current ?? saved)
    }).catch(() => { /* The session provides the shop name if loading fails. */ })
    return () => { active = false }
  }, [])

  const routes = useMemo(() => allowedRoutesFor(actor), [actor])
  // الملصقات تبقى أداةً تُفتح من شاشاتها؛ أما «الفواتير» فقِسم داخل الإعدادات
  // (تصميم الفاتورة ورفع قوالب HTML/Word) لا تظهر في القائمة الجانبية.
  const navRoutes = useMemo(() => routes.filter(r => r.id !== 'labels'), [routes])
  const routeMap = useMemo(() => new Map(routes.map(r => [r.id, r])), [routes])
  const currentRoute = nav.route && routeMap.has(nav.route) ? nav.route : (navRoutes[0]?.id || null)
  const currentParams = nav.params

  const navigate = useCallback((route, params) => {
    if (!routeMap.has(route)) {
      const fallback = navRoutes[0]?.id
      if (!fallback) return
      route = fallback; params = undefined
    }
    setNav(prev => ({ route, params, nonce: prev.nonce + 1 }))
    setDrawer(false)
    try { contentRef.current?.scrollTo?.({ top: 0 }) } catch { /* ignore */ }
  }, [routeMap, navRoutes])

  const go = useCallback((route, params) => { navigate(route, params) }, [navigate])

  useEffect(() => {
    if (nav.nonce > 0) onRefresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nav.nonce])

  const toggleCollapsed = () => {
    setCollapsed(prev => {
      const next = !prev
      try { localStorage.setItem('siyagha-sidebar-collapsed', next ? '1' : '0') } catch { /* ignore */ }
      return next
    })
  }

  const toggleTheme = useCallback(async () => {
    const next = theme === 'dark' ? 'light' : 'dark'
    setTheme(applyTheme(next))
    if (perm(actor, 'settings.manage')) {
      try { await ipc('settings', 'save', { theme: next }) } catch (e) { toast.error('تعذّر حفظ المظهر: ' + e.message) }
    }
  }, [theme, actor, toast])

  const togglePrivacy = useCallback(() => {
    setPrivacyOn(prev => {
      const next = !prev
      setPrivacy(next)
      toast.info(next ? 'أُخفيت الأرصدة بصرياً' : 'أُعيد عرض الأرصدة')
      return next
    })
  }, [toast])

  const lock = useCallback(async () => {
    if (busyAction) return
    setBusyAction('lock')
    try {
      const next = await ipc('auth', 'lock')
      onSession(next)
    } catch (e) {
      toast.error(e.message)
      await onRefresh()
    } finally { setBusyAction(null) }
  }, [busyAction, onRefresh, toast])

  const logout = useCallback(async () => {
    if (busyAction) return
    setBusyAction('logout')
    try {
      const next = await ipc('auth', 'logout')
      try { sessionStorage.removeItem('siyagha.pos.draft') } catch { /* ignore */ }
      onSession(next)
    } catch (e) {
      toast.error(e.message)
      await onRefresh()
    } finally { setBusyAction(null) }
  }, [busyAction, onRefresh, toast])

  // Global shortcuts: F1–F8 and Ctrl+K. A modal or the palette takes the
  // keyboard first.
  useEffect(() => {
    function onKeyDown(event) {
      if (event.defaultPrevented || event.repeat) return
      const key = event.key
      if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === 'k' || key === 'K')) {
        event.preventDefault()
        if (!passwordModal) setPaletteOpen(open => !open)
        return
      }
      if (passwordModal || paletteOpen) return
      if (document.querySelector('.modal-backdrop')) return
      const target = event.target
      const tag = target && target.tagName ? target.tagName : ''
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)
      const goRoute = (route, params) => { if (routeMap.has(route)) { event.preventDefault(); navigate(route, params) } }
      if (key === 'F1') goRoute('dashboard')
      else if (key === 'F2') goRoute('sales', { tab: 'pos' })
      else if (key === 'F3') goRoute('inventory', { tab: 'receive' })
      else if (key === 'F4') goRoute('inventory', { tab: 'items' })
      else if (key === 'F6') goRoute('suppliers', { tab: 'settlement' })
      else if (key === 'F7') goRoute('labels', { tab: 'batch' })
      else if (key === 'F8') goRoute('stocktake')
      else if (!typing && !event.ctrlKey && !event.altKey && !event.metaKey && key === 'Escape') setPaletteOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [actor, navigate, paletteOpen, passwordModal, routeMap])

  const paletteRoutes = useMemo(
    () => routes.map(r => ({ id: r.id, label: r.label, icon: r.icon, hint: r.shortcut, keywords: r.keywords })),
    [routes]
  )

  function renderScreen() {
    if (!currentRoute) {
      return (
        <EmptyState icon="◇" title="لا توجد شاشات متاحة لحسابك" hint="اطلب من المالك منح حسابك دوراً وصلاحيات مناسبة."
          action={<button type="button" className="btn btn-secondary" onClick={logout}>تسجيل الخروج</button>} />
      )
    }
    const props = { actor, params: currentParams, navigate }
    let screen
    switch (currentRoute) {
      case 'dashboard': screen = <Dashboard {...props} />; break
      case 'sales': screen = <Sales {...props} />; break
      case 'inventory': screen = <Inventory {...props} />; break
      case 'suppliers': screen = <Suppliers {...props} />; break
      case 'customers': screen = <Customers {...props} />; break
      case 'scrap': screen = <Scrap {...props} />; break
      case 'stocktake': screen = <Stocktake {...props} />; break
      case 'reports': screen = <Reports {...props} />; break
      case 'labels': screen = <Labels {...props} />; break
      case 'settings': screen = <Settings {...props} onIdentitySaved={setIdentity} />; break
      default: screen = <EmptyState title="الشاشة غير متاحة" />
    }
    return <div key={`${currentRoute}:${nav.nonce}`}>{screen}</div>
  }

  const displayName = actor.displayName || actor.username
  const roleNames = (actor.roles || []).map(r => r.name).join(' · ') || '—'
  const businessDate = session.businessDate || ''

  return (
    <div dir="rtl" className={`app-shell ${drawer ? "drawer-open" : ""} ${collapsed ? 'is-collapsed' : ''}`}>
      {drawer && <button type="button" aria-label="إغلاق القائمة" className="drawer-cover" onClick={() => setDrawer(false)} />}
      <aside id="navigation" className="sidebar" aria-label="القائمة الجانبية">
        <div className="brand">
          {identity?.logoDataUrl ? <img className="sidebar-shop-logo" src={identity.logoDataUrl} alt="شعار المحل" /> : <BrandMark />}
          <div className="brand-text">
            <strong title={shopName}>{shopName}</strong>
          </div>
        </div>
        <nav className="nav" aria-label="التنقل الرئيسي">
          {navRoutes.map(route => (
            <button key={route.id} type="button" className={`nav-item ${currentRoute === route.id ? 'is-active' : ''}`}
              onClick={() => navigate(route.id)} aria-current={currentRoute === route.id ? 'page' : undefined} title={route.label}>
              <span className="nav-icon" aria-hidden="true"><Icon name={route.icon} /></span>
              <span className="nav-label">{route.label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <span className="side-version"><span className="dot" /><span>صياغة V0.7</span></span>
        </div>
      </aside>

      <div className="main-col">
        <header className="topbar">
          <button type="button" className="icon-btn" aria-controls="navigation"
            onClick={() => window.matchMedia('(max-width:820px)').matches ? setDrawer(v => !v) : toggleCollapsed()}
            aria-label={collapsed ? 'فتح القائمة' : 'طيّ القائمة'} title={collapsed ? 'فتح القائمة' : 'طيّ القائمة'}>
            <Icon name="panel" />
          </button>
          <button type="button" className="search-trigger" onClick={() => setPaletteOpen(true)} aria-label="البحث الشامل">
            <span className="row" style={{ gap: 8 }}><Icon name="search" /> <span>بحث عن قطعة أو عملية</span></span>
            <kbd>Ctrl K</kbd>
          </button>
          <div className="topbar-tools">
            <button type="button" className="profile-chip" onClick={() => setProfileOpen(true)} title={`${displayName} — ${roleNames}`}>
              <Icon name="users" /> <span>{roleNames}</span>
            </button>
            <time>{businessDate}</time>
            <button type="button" className="icon-btn" onClick={togglePrivacy} aria-pressed={privacy}
              aria-label={privacy ? 'إظهار الأرصدة' : 'إخفاء الأرصدة'} title={privacy ? 'إظهار الأرصدة' : 'إخفاء الأرصدة'}>
              <Icon name="eye" />
            </button>
            <button type="button" className="icon-btn" onClick={toggleTheme} aria-label="تبديل المظهر"
              title={theme === 'dark' ? 'المظهر: داكن — اضغط للفاتح' : 'المظهر: فاتح — اضغط للداكن'}>
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
            </button>
          </div>
        </header>
        <main className="content" ref={contentRef}>
          {renderScreen()}
        </main>
      </div>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} routes={paletteRoutes} navigate={navigate} canSearchItems={perm(actor, 'inventory.view')} />

      <Modal open={profileOpen} size="sm" title={displayName} subtitle={roleNames}
        onClose={() => setProfileOpen(false)}
        footer={<button type="button" className="btn btn-secondary" onClick={() => setProfileOpen(false)}>إغلاق</button>}>
        <div className="stack-sm">
          <button type="button" className="btn btn-secondary" onClick={() => { setProfileOpen(false); setPasswordModal({ current: '', next: '', confirm: '', error: null }) }}>
            <Icon name="lock" /> تغيير كلمة المرور
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => { setProfileOpen(false); lock() }} disabled={busyAction === 'lock'}>
            <Icon name="shield" /> قفل الشاشة
          </button>
          <button type="button" className="btn btn-danger" onClick={() => { setProfileOpen(false); logout() }} disabled={busyAction === 'logout'}>
            <Icon name="close" /> تسجيل الخروج
          </button>
        </div>
      </Modal>

      <Modal open={Boolean(passwordModal)} size="sm" title="تغيير كلمة المرور" subtitle={`${displayName} (${actor.username})`}
        onClose={() => { if (!passwordModal?.busy) setPasswordModal(null) }} busy={Boolean(passwordModal?.busy)}
        footer={(
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setPasswordModal(null)} disabled={passwordModal?.busy}>إلغاء</button>
            <button type="submit" form="change-password-form" className="btn btn-primary" disabled={passwordModal?.busy}>{passwordModal?.busy ? 'جارٍ التغيير…' : 'تغيير كلمة المرور'}</button>
          </>
        )}>
        {passwordModal ? (
          <form id="change-password-form" className="stack-sm" onSubmit={async event => {
            event.preventDefault()
            if (passwordModal.next.length < 8) { setPasswordModal({ ...passwordModal, error: { message: 'كلمة المرور الجديدة 8 محارف على الأقل', field: 'newPassword' } }); return }
            if (passwordModal.next !== passwordModal.confirm) { setPasswordModal({ ...passwordModal, error: { message: 'كلمتا المرور الجديدتان غير متطابقتين', field: 'confirm' } }); return }
            setPasswordModal({ ...passwordModal, busy: true, error: null })
            try {
              await ipc('auth', 'changePassword', { currentPassword: passwordModal.current, newPassword: passwordModal.next })
              toast.success('تغيّرت كلمة المرور. استخدمها في الدخول القادم.')
              setPasswordModal(null)
            } catch (e) {
              setPasswordModal(prev => prev ? { ...prev, busy: false, error: e } : prev)
            }
          }}>
            <InlineError error={passwordModal.error} />
            <Field label="كلمة المرور الحالية" required>
              <input className="input ltr" dir="ltr" type="password" value={passwordModal.current} onChange={e => setPasswordModal({ ...passwordModal, current: e.target.value })} autoComplete="current-password" data-autofocus />
            </Field>
            <Field label="كلمة المرور الجديدة" required hint="8 محارف على الأقل">
              <input className="input ltr" dir="ltr" type="password" value={passwordModal.next} onChange={e => setPasswordModal({ ...passwordModal, next: e.target.value })} autoComplete="new-password" />
            </Field>
            <Field label="تأكيد كلمة المرور الجديدة" required>
              <input className="input ltr" dir="ltr" type="password" value={passwordModal.confirm} onChange={e => setPasswordModal({ ...passwordModal, confirm: e.target.value })} autoComplete="new-password" />
            </Field>
          </form>
        ) : null}
      </Modal>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Root: auth state machine (setup / login / locked / app) + pre-login restore
// ---------------------------------------------------------------------------
function Root() {
  const [session, setSession] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [initialRestore, setInitialRestore] = useState(false)
  const [mobilePwa, setMobilePwa] = useState(false)
  const sessionRef = useRef(null)
  sessionRef.current = session

  const refresh = useCallback(async () => {
    try {
      const next = await ipc('auth', 'session')
      setSession(next)
      setLoadError(null)
      return next
    } catch (error) {
      if (!sessionRef.current) setLoadError(error)
      else if (error && error.code === 'NO_BRIDGE') setLoadError(error)
      return null
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    async function boot() {
      // Original product rule: HTTPS = the seller's paired phone, HTTP (Electron
      // loopback) = the owner desktop. The sandbox preview gateway always serves
      // over HTTPS, which would push the mobile seller UI onto desktop reviewers.
      // Keep the seller UI for touch devices over HTTPS, but let desktop browsers
      // open the full system over HTTPS too. ?ui=seller / ?ui=owner force a mode.
      const isHttps = typeof window !== 'undefined' && location.protocol === 'https:'
      let uiParam = null
      try {
        const q = new URLSearchParams(location.search).get('ui')
        if (q === 'seller' || q === 'owner') uiParam = q
      } catch { /* ignore */ }
      const coarsePointer = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches
      const pwa = uiParam ? (uiParam === 'seller' && isHttps) : (isHttps && coarsePointer)
      setMobilePwa(pwa)
      const capture=e=>{e.preventDefault();window.siyaghaInstall=e}
      if(pwa)window.addEventListener('beforeinstallprompt',capture,{once:true})
      if (isHttps && 'serviceWorker' in navigator) {
        if (pwa) navigator.serviceWorker.register('/sw.js').catch(() => {})
        // Desktop preview must always reflect the current build: drop any
        // cache-first shell left over from a previous mobile-mode visit.
        else navigator.serviceWorker.getRegistrations().then(rs => rs.forEach(r => r.unregister())).catch(() => {})
      }
      try {
        const stored = localStorage.getItem('siyagha-theme')
        if (stored === 'dark' || stored === 'light') applyTheme(stored)
      } catch { /* ignore */ }
      await refresh()
      if (cancelled) return
    }
    boot()
    return () => { cancelled = true }
  }, [refresh])

  useEffect(() => {
    const handler = () => { refresh() }
    window.addEventListener('siyagha:auth-required', handler)
    return () => window.removeEventListener('siyagha:auth-required', handler)
  }, [refresh])

  useEffect(() => {
    if (!mobilePwa || loadError?.code !== 'OFFLINE') return
    const retry = () => { if (!document.hidden) refresh() }
    const timer = setTimeout(retry, 5000)
    window.addEventListener('online', retry)
    document.addEventListener('visibilitychange', retry)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('online', retry)
      document.removeEventListener('visibilitychange', retry)
    }
  }, [mobilePwa, loadError, refresh])

  const onAuthed = useCallback(next => { setInitialRestore(false); setSession(next) }, [])
  const onLogout = useCallback(async () => {
    try { setSession(await ipc('auth', 'logout')) } catch { await refresh() }
  }, [refresh])

  let view
  if (loadError && !session) {
    const canPairInApp = typeof window !== 'undefined' && typeof window.SiyaghaAndroid?.openPairing === 'function'
    view = mobilePwa ? (
      <div className="m-pwa">
        <div className="m-shell">
          <main className="m-main" style={{ display: 'grid', placeItems: 'center' }}>
            <div className="m-card m-stack" style={{ width: '100%' }}>
              <ErrorState error={loadError} onRetry={refresh} />
              {canPairInApp ? (
                <button type="button" className="m-primary" onClick={() => window.SiyaghaAndroid.openPairing()}>
                  مسح رمز ربط جديد (QR)
                </button>
              ) : null}
            </div>
          </main>
        </div>
      </div>
    ) : (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24 }}>
        <div className="panel" style={{ maxWidth: 480, width: '100%' }}>
          <div className="panel-body stack-sm">
            <ErrorState error={loadError} onRetry={refresh} />
          </div>
        </div>
      </div>
    )
  } else if (!session) {
    view = mobilePwa ? (
      <div className="m-pwa">
        <div className="m-shell" style={{ display: 'grid', placeItems: 'center' }}>
          <LoadingState label="جارٍ تجهيز صياغة…" />
        </div>
      </div>
    ) : (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center' }}><LoadingState label="جارٍ تجهيز صياغة…" /></div>
    )
  } else if (!session.authenticated && initialRestore) {
    view = <InitialRestore onBack={() => setInitialRestore(false)} onDone={async () => { setInitialRestore(false); await refresh() }} />
  } else if (!session.authenticated && session.setupRequired) {
    view = <SetupScreen status={session} onAuthed={onAuthed} onRestore={() => setInitialRestore(true)} />
  } else if (!session.authenticated) {
    view = mobilePwa
      ? <MobileLogin status={session} onAuthed={onAuthed} />
      : <LoginScreen status={session} onAuthed={onAuthed} />
  } else if (session.locked) {
    view = mobilePwa
      ? <MobileLock session={session} onUnlocked={next => setSession(next)} onLogout={onLogout} />
      : <LockScreen session={session} onUnlocked={next => setSession(next)} onLogout={onLogout} />
  } else {
    view = mobilePwa
      ? <MobileSeller session={session} onSession={next => setSession(next)} onRefresh={refresh} />
      : <AppShell session={session} onSession={next => setSession(next)} onRefresh={refresh} />
  }

  return <ToastProvider>{view}</ToastProvider>
}

export default function Page() {
  return <div id="app-root"><Root /></div>
}
