'use strict'
const { app, BrowserWindow, ipcMain, protocol, session, safeStorage, dialog, shell } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const https = require('node:https')
const { randomBytes, randomUUID } = require('node:crypto')
const ExcelJS = require('exceljs')
const { asset, policy } = require('../infrastructure/static.cjs')
const { openDatabase, generateDbKey } = require('../database/connection.cjs')
const { createApp } = require('../services/app.cjs')
const { setSetting, getSetting, can } = require('../services/helpers.cjs')
const { AppError, fail, publicError } = require('../core/errors.cjs')
const { inspectBackupFile } = require('../infrastructure/backup.cjs')
const { labelsHtml, reportHtml, escapeHtml } = require('../infrastructure/print.cjs')
const { exportRows, csvText, xlsxBuffer } = require('../infrastructure/export.cjs')

const SMOKE = process.argv.includes('--p0-test')
const UIAUDIT = process.argv.includes('--ui-audit')
const home = 'app://shop/'
// Window/taskbar icon: next to the executable when packaged, generated build asset in dev.
const windowIcon = app.isPackaged
  ? path.join(process.resourcesPath, 'icon.png')
  : path.join(__dirname, '..', 'build', 'icon.png')

let phoneServer = null
let phoneNetwork = null
let phoneMonitor = null
let phones = null
const phoneSessions = new Map()
const phoneChannels = new Set(['auth:session','auth:login','auth:logout','auth:lock','auth:unlock','auth:change-password','settings:public','barcode:resolve','sales:list','sales:get','sales:post','sales:status'])
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
app.setName('Siyagha')
const dataDirArg = process.argv.find(arg => arg.startsWith('--data-dir='))
if (dataDirArg) app.setPath('userData', path.resolve(dataDirArg.slice('--data-dir='.length)))
else if (SMOKE) app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'siyagha-smoke-')))
else if (UIAUDIT) app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'siyagha-ui-audit-')))

let mainWindow = null
let splashWindow = null
let host = null
let tmpTokens = new Map()
let dirty = false
let lastAutoLocalAt = 0
let backupState = { running: false, lastError: null, lastAttemptAt: null }
let backupTimer = null
let printing = false
let quitting = false
let shutdownStarted = false

const desktopSessionState = { userId: null, locked: false, lastActivity: 0, lockMinutes: 10, username: null, unlockFailures: 0, unlockBlockedUntil: 0 }
const sessionALS = new (require('node:async_hooks').AsyncLocalStorage)()
const sessionState = new Proxy(desktopSessionState, {
  get(target, prop){ const s=sessionALS.getStore()||desktopSessionState; return s[prop] },
  set(target, prop, value){ const s=sessionALS.getStore()||desktopSessionState; s[prop]=value; return true },
  deleteProperty(target, prop){ const s=sessionALS.getStore()||desktopSessionState; delete s[prop]; return true },
  ownKeys(){ const s=sessionALS.getStore()||desktopSessionState; return Reflect.ownKeys(s) },
  getOwnPropertyDescriptor(target, prop){ const s=sessionALS.getStore()||desktopSessionState; return Object.getOwnPropertyDescriptor(s, prop) }
})

function sessionDir(file) {
  const dir = path.join(app.getPath('userData'), 'security')
  fs.mkdirSync(dir, { recursive: true })
  return path.join(dir, file)
}

// Electron 44+ exposes the async safeStorage API; older runtimes (for example
// Electron 37 builds) only have the synchronous methods. Support both so a
// packaged build never crashes on startup because of a runtime mismatch.
function hasAsyncSafeStorage() {
  return typeof safeStorage.isAsyncEncryptionAvailable === 'function'
    && typeof safeStorage.encryptStringAsync === 'function'
    && typeof safeStorage.decryptStringAsync === 'function'
}

function hasSyncSafeStorage() {
  return typeof safeStorage.isEncryptionAvailable === 'function'
    && typeof safeStorage.encryptString === 'function'
    && typeof safeStorage.decryptString === 'function'
}

async function canEncryptAsync() {
  if (!hasAsyncSafeStorage()) return false
  try { return Boolean(await safeStorage.isAsyncEncryptionAvailable()) } catch { return false }
}

function canEncryptSync() {
  if (!hasSyncSafeStorage()) return false
  try { return Boolean(safeStorage.isEncryptionAvailable()) } catch { return false }
}

async function protectSecret(text, file) {
  const target = sessionDir(file)
  let encrypted = null
  if (await canEncryptAsync()) {
    encrypted = await safeStorage.encryptStringAsync(text)
  } else if (canEncryptSync()) {
    encrypted = safeStorage.encryptString(text)
  }
  if (encrypted) {
    fs.writeFileSync(target, encrypted, { mode: 0o600 })
  } else {
    // Fallback only if the OS keystore is missing; data is still inside the user profile.
    fs.writeFileSync(target, Buffer.from(text, 'utf8'), { mode: 0o600 })
  }
}

async function unprotectSecret(file) {
  const target = sessionDir(file)
  if (!fs.existsSync(target)) return null
  const data = fs.readFileSync(target)
  if (!data.length) return null
  if (await canEncryptAsync()) {
    try {
      const decrypted = await safeStorage.decryptStringAsync(data)
      const text = typeof decrypted === 'string' ? decrypted : decrypted && decrypted.result
      if (typeof text === 'string') {
        if (decrypted && decrypted.shouldReEncrypt) {
          try { await protectSecret(text, file) } catch { /* keep the decrypted value */ }
        }
        return text
      }
    } catch { /* fall through to the synchronous API or plaintext */ }
  }
  if (canEncryptSync()) {
    try { return safeStorage.decryptString(data) } catch { /* fall through */ }
  }
  // Accept the plaintext fallback only if it is valid UTF-8 text; never return
  // undecryptable ciphertext bytes as if they were a secret.
  const text = data.toString('utf8')
  if (Buffer.from(text, 'utf8').equals(data) && !/[\u0000-\u0008\u000E-\u001F\uFFFD]/.test(text)) return text
  return null
}

async function loadOrCreateDbKey() {
  const existing = await unprotectSecret('db.key')
  if (existing) return Buffer.from(existing, 'base64')
  const key = generateDbKey()
  await protectSecret(key.toString('base64'), 'db.key')
  return key
}

// The recovery code is generated locally and protected with the OS keystore so
// automatic backups (local + external) can run unattended. The owner can reveal
// it after re-authentication and must keep it outside the computer.
async function recoverySecret() {
  let secret = await unprotectSecret('recovery.key')
  if (!secret) {
    secret = 'SG-' + randomBytes(24).toString('hex').toUpperCase().match(/.{1,6}/g).join('-')
    await protectSecret(secret, 'recovery.key')
  }
  return secret
}

// ---------------------------------------------------------------------------
// Splash screen (shown while the database opens; no fixed delay)
// ---------------------------------------------------------------------------

function createSplash() {
  const win = new BrowserWindow({
    width: 480, height: 320, frame: false, resizable: false, movable: true, center: true,
    show: false, alwaysOnTop: true, skipTaskbar: true, backgroundColor: '#14213D', title: 'صياغة',
    ...(fs.existsSync(windowIcon) ? { icon: windowIcon } : {}),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false },
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  win.loadFile(path.join(__dirname, 'splash.html'), { query: { v: app.getVersion() } })
  win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show() })
  return win
}

function closeSplash() {
  if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close()
  splashWindow = null
}

async function openHost() {
  const dataDir = path.join(app.getPath('userData'), 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const dbPath = path.join(dataDir, 'siyagha.db')
  const dbKey = await loadOrCreateDbKey()
  const db = await openDatabase({ file: dbPath, key: dbKey })
  const appCtx = createApp({
    db,
    installationId: 'local',
    localBackupDir: path.join(app.getPath('userData'), 'backups', 'local'),
    getExternalBackupDir: async () => {
      const dir = await db.read(q => getSetting(q, 'backup_external_dir', ''))
      return dir || null
    },
  })
  host = { db, app: appCtx, dbKey, dbPath }
  return host
}

async function closeHost() {
  if (!host) return
  const old = host
  host = null
  await old.db.close().catch(() => {})
}

// ---------------------------------------------------------------------------
// Backup scheduling: every 15 minutes when data changed, and on exit.
// A daily external copy is written when an external folder is configured.
// ---------------------------------------------------------------------------

async function lastVerified(scope) {
  return host.db.read(async q => {
    const row = await q.get("SELECT created_at FROM backup_history WHERE status = 'VERIFIED' AND scope = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", [scope])
    return row ? row.created_at : null
  })
}

async function runAutoBackup(scope, reason) {
  if (!host) return null
  const secret = await recoverySecret()
  if (scope === 'EXTERNAL') {
    const dir = await host.db.read(q => getSetting(q, 'backup_external_dir', ''))
    if (!dir) return null
    return host.app.backup.createAutomatic({ secret, scope: 'EXTERNAL', directory: dir, reason: reason || 'نسخة خارجية يومية تلقائية' })
  }
  return host.app.backup.createAutomatic({ secret, scope: 'LOCAL', reason: reason || 'نسخة محلية تلقائية عند التغيير' })
}

async function backupTick({ force = false } = {}) {
  if (!host || backupState.running) return
  backupState.running = true
  backupState.lastAttemptAt = new Date().toISOString()
  try {
    const now = Date.now()
    if ((dirty && now - lastAutoLocalAt >= 15 * 60 * 1000) || (force && dirty)) {
      await runAutoBackup('LOCAL')
      dirty = false
      lastAutoLocalAt = now
      backupState.lastError = null
    }
    if (now - lastAutoLocalAt >= 15 * 60 * 1000 && !dirty) lastAutoLocalAt = now
    const externalDir = await host.db.read(q => getSetting(q, 'backup_external_dir', ''))
    if (externalDir) {
      const intervalDays = Number(await host.db.read(q => getSetting(q, 'backup_external_interval_days', '1'))) || 1
      const last = await lastVerified('EXTERNAL')
      const due = !last || (now - new Date(last).getTime() >= intervalDays * 24 * 60 * 60 * 1000)
      if (due) {
        try { await runAutoBackup('EXTERNAL') } catch (error) { backupState.lastError = { scope: 'EXTERNAL', message: error.message || 'فشلت النسخة الخارجية' } }
      }
    }
  } catch (error) {
    backupState.lastError = { scope: 'LOCAL', message: error.message || 'فشل النسخ التلقائي' }
  } finally {
    backupState.running = false
  }
}

// ---------------------------------------------------------------------------
// Session helpers
// ---------------------------------------------------------------------------

function clearSession() {
  sessionState.userId = null; sessionState.username = null; sessionState.locked = false; sessionState.lastActivity = 0
  sessionState.unlockFailures = 0; sessionState.unlockBlockedUntil = 0
}

async function freshLockMinutes() {
  try {
    const status = await host.app.auth.status()
    return Math.max(1, Number(status.lockMinutes) || 10)
  } catch { return 10 }
}

async function establishSession(actor) {
  sessionState.userId = actor.id
  sessionState.username = actor.username
  sessionState.locked = false
  sessionState.lastActivity = Date.now()
  sessionState.lockMinutes = await freshLockMinutes()
  sessionState.unlockFailures = 0
  sessionState.unlockBlockedUntil = 0
}

async function currentState() {
  const status = await host.app.auth.status()
  if (!sessionState.userId) return { authenticated: false, setupRequired: status.setupRequired, shopName: status.shopName, lockMinutes: status.lockMinutes }
  const actor = await host.app.auth.loadActor(sessionState.userId)
  if (!actor) { clearSession(); return { authenticated: false, setupRequired: false, shopName: status.shopName, lockMinutes: status.lockMinutes } }
  const expired = !sessionState.locked && sessionState.lastActivity && Date.now() - sessionState.lastActivity > sessionState.lockMinutes * 60000
  if (expired) sessionState.locked = true
  return {
    authenticated: true, locked: sessionState.locked, actor, setupRequired: false,
    shopName: status.shopName, lockMinutes: sessionState.lockMinutes, businessDate: host.app.ctx.date(),
  }
}

async function requireActor() {
  if (!sessionState.userId) fail('AUTH_REQUIRED', 'سجّل الدخول للمتابعة')
  if (sessionState.locked) fail('AUTH_REQUIRED', 'الجلسة مقفلة. أدخل كلمة المرور للمتابعة.', { details: { locked: true } })
  const now = Date.now()
  if (sessionState.lastActivity && now - sessionState.lastActivity > sessionState.lockMinutes * 60000) {
    sessionState.locked = true
    fail('AUTH_REQUIRED', 'انتهت مدة الخمول. أدخل كلمة المرور للمتابعة.', { details: { locked: true } })
  }
  // Permissions are reloaded from the database on every request, so role
  // changes and deactivation apply to open sessions immediately.
  const actor = await host.app.auth.loadActor(sessionState.userId)
  if (!actor) { clearSession(); fail('AUTH_REQUIRED', 'الحساب غير متاح. سجّل الدخول من جديد.') }
  sessionState.lastActivity = now
  sessionState.username = actor.username
  return actor
}

function requirePasswordRule(password) {
  if (typeof password !== 'string' || !password) fail('INVALID_INPUT', 'أدخل كلمة المرور', { field: 'password' })
}

function isSeller(actor){
  return actor?.roleCodes?.includes('seller')&&actor.roleCodes.length===1&&actor.permissions.every(p=>['inventory.view','sales.create','sales.viewOwn'].includes(p))
}

function issuePhone(device){
  const id=randomBytes(32).toString('hex')
  phoneSessions.set(id,{mobile:true,device,username:null,userId:null,locked:false,lastActivity:0,lockMinutes:10,unlockFailures:0,unlockBlockedUntil:0,tokens:new Map(),touched:Date.now()})
  return id
}
function clearPhoneSession(state){
  state.userId=null; state.username=null; state.locked=false; state.lastActivity=0; state.unlockFailures=0; state.unlockBlockedUntil=0
}
function expirePhone(id){
  const state=phoneSessions.get(id)
  if(state)for(const entry of state.tokens.values())if(entry.kind==='backup')fs.rmSync(entry.value,{force:true})
  phoneSessions.delete(id)
}
function validPhone(id,device){
  const state=phoneSessions.get(id)
  return Boolean(state && state.mobile && state.device===device)
}

async function phoneInvoke(id,name,input={}){
  const state=phoneSessions.get(id)
  if(!state)return {ok:false,error:{code:'AUTH_REQUIRED',message:'انتهت الجلسة'}}
  try{
    state.touched=Date.now()
    const def=Object.hasOwn(channels,name)?channels[name]:null
    if(!def||!phoneChannels.has(name))fail('FORBIDDEN','الإجراء غير متاح')
    if(!input||typeof input!=='object'||Array.isArray(input))fail('INVALID_INPUT','طلب غير صالح')
    const device=state.mobile?phones.lookup(state.device):null
    if(state.mobile){
      if(!device||!isSeller(await host.app.auth.loadActor(device.id))){
        clearPhoneSession(state);fail('FORBIDDEN','أُلغي ربط هذا الهاتف. اطلب رمزًا جديدًا من المالك.')
      }
      if(name==='auth:login'&&String(input.username||'').trim().toLowerCase()!==device.username)
        fail('FORBIDDEN','استخدم حساب البائع المرتبط بهذا الهاتف')
      phones.seen(state.device)
    }
    let actor=null
    if(!def.public){
      if(!state.userId) fail('AUTH_REQUIRED','سجّل الدخول للمتابعة')
      if(state.locked) fail('AUTH_REQUIRED','الجلسة مقفلة. أدخل كلمة المرور للمتابعة.',{details:{locked:true}})
      const now=Date.now()
      if(state.lastActivity && now-state.lastActivity > state.lockMinutes*60000){
        state.locked=true
        fail('AUTH_REQUIRED','انتهت مدة الخمول. أدخل كلمة المرور للمتابعة.',{details:{locked:true}})
      }
      actor = await host.app.auth.loadActor(state.userId)
      if(!actor){ clearPhoneSession(state); fail('AUTH_REQUIRED','الحساب غير متاح. سجّل الدخول من جديد.') }
      state.lastActivity=now
      state.username=actor.username
    }
    if(state.mobile&&actor&&(!isSeller(actor)||actor.id!==device.id)){clearPhoneSession(state);fail('AUTH_REQUIRED','حساب البائع مطلوب')}
    // Run channel with phone session context for auth channels that mutate sessionState.
    let data
    data = await sessionALS.run(state, async () => await def.run({input,actor}))
    if(state.mobile&&data?.actor&&(!isSeller(data.actor)||data.actor.id!==device.id)){clearPhoneSession(state);fail('FORBIDDEN','استخدم حساب البائع')}
    if(state.mobile&&name==='auth:session')data.pairedUsername=device.username
    if(state.mobile&&name==='auth:session'&&data?.setupRequired)fail('FORBIDDEN','أكمل إعداد المحل من الحاسوب')
    if((def.mutates||['auth:setup','auth:change-password'].includes(name))&&data!=null)dirty=true
    if(data?.restored){phones.reset();for(const key of [...phoneSessions.keys()])expirePhone(key)}
    if(name==='auth:logout'){
      for(const entry of state.tokens.values())if(entry.kind==='backup')fs.rmSync(entry.value,{force:true})
      state.tokens.clear()
    }
    return {ok:true,data}
  }catch(error){
    console.error('[phone] invoke error', name, error && error.stack || error)
    return {ok:false,error:publicError(error)}
  }
}

async function startPhoneServer(options){
  await stopPhoneServer()
  const {host,cert,key}=options
  const server=https.createServer({cert:fs.readFileSync(cert),key:fs.readFileSync(key),minVersion:'TLSv1.2'})
  const origin='https://'+(options.domain||host)+':8443'
  phones.setOrigin(origin)
  const runtimeLike={invoke:phoneInvoke,issue:(mobile,device)=>issuePhone(device),valid:validPhone,phones}
  const serve=require('../server/http.cjs').handler(runtimeLike,{origin,mobile:true})
  server.on('request',(req,res)=>{ Promise.resolve(serve(req,res)).catch(()=>{ try{ if(!res.headersSent) res.statusCode=500; res.end() }catch{} }) })
  await new Promise((resolve,reject)=>{ server.once('error',reject); server.listen(8443,host,()=>{server.off('error',reject);resolve()}) })
  phoneServer={server,origin,host,certDir:path.dirname(cert),ca:options.ca}
  return phoneServer
}

async function stopPhoneServer(){
  if(phoneMonitor){ clearInterval(phoneMonitor); phoneMonitor=null }
  if(phoneServer){
    const s=phoneServer.server
    phoneServer=null
    phones?.setOrigin(undefined)
    await new Promise(resolve=>{ try{s.close(()=>resolve()); s.closeAllConnections?.()}catch{resolve()} })
  }
  for(const key of [...phoneSessions.keys()]) expirePhone(key)
}

async function ensurePhoneManager(){
  if(phones) return phones
  const dir=path.join(app.getPath('userData'),'security')
  fs.mkdirSync(dir,{recursive:true})
  phones=require('../server/phones.cjs')(dir,undefined)
  return phones
}

async function refreshPhone(action,id){
  await ensurePhoneManager()
  if(!phoneNetwork){
    const root=app.getPath('userData')
    const {controller}=require('../server/shop-network.cjs')
    phoneNetwork=controller(root, async (opts)=>{
      if(!opts){ await stopPhoneServer(); return }
      await startPhoneServer(opts)
    })
  }
  const status=await phoneNetwork.refresh(action,id)
  if(status.enabled && status.host && !phoneMonitor){
    phoneMonitor=setInterval(()=>{ if(phoneNetwork?.status().enabled) phoneNetwork.refresh().catch(()=>{}) },20000)
    phoneMonitor.unref?.()
  }
  if(!status.enabled && phoneMonitor){ clearInterval(phoneMonitor); phoneMonitor=null }
  return phoneNetwork.status()
}

// ---------------------------------------------------------------------------
// Channels. Every channel is explicit; there is no generic invoke bridge.
// ---------------------------------------------------------------------------

const channels = {}
function channel(name, { public: isPublic = false, mutates = false } = {}, run) {
  channels[name] = { name, public: isPublic, mutates, run }
}

channel('auth:status', { public: true }, async () => host.app.auth.status())
channel('auth:session', { public: true }, async () => currentState())
channel('auth:setup', { public: true }, async ({ input }) => {
  const res = await host.app.auth.setup(input || {})
  await establishSession(await host.app.auth.loadActor(res.actor.id))
  return currentState()
})
channel('auth:login', { public: true }, async ({ input }) => {
  const res = await host.app.auth.login(input || {})
  await establishSession(res.actor)
  return currentState()
})
channel('auth:logout', { public: true }, async () => { clearSession(); return currentState() })
channel('auth:lock', {}, async () => { if (sessionState.userId) sessionState.locked = true; return currentState() })
// Unlocking is public by necessity: the session is locked, so the normal actor
// check would reject the request. It verifies the password of the signed-in
// user and throttles repeated wrong attempts.
channel('auth:unlock', { public: true }, async ({ input }) => {
  requirePasswordRule(input.password)
  if (!sessionState.userId) fail('AUTH_REQUIRED', 'لا توجد جلسة مقفلة. سجّل الدخول من جديد.')
  if (sessionState.unlockBlockedUntil && Date.now() < sessionState.unlockBlockedUntil) {
    const minutes = Math.max(1, Math.ceil((sessionState.unlockBlockedUntil - Date.now()) / 60000))
    fail('AUTH_LOCKED', `تم إيقاف محاولة فتح القفل مؤقتاً. أعد المحاولة بعد ${minutes} دقيقة.`, { retryable: true })
  }
  try {
    await host.app.auth.verifyPasswordForUser(sessionState.userId, String(input.password))
  } catch (error) {
    sessionState.unlockFailures += 1
    if (sessionState.unlockFailures >= 5) {
      sessionState.unlockFailures = 0
      sessionState.unlockBlockedUntil = Date.now() + 5 * 60 * 1000
    }
    throw error
  }
  sessionState.unlockFailures = 0
  sessionState.unlockBlockedUntil = 0
  sessionState.locked = false
  sessionState.lastActivity = Date.now()
  return currentState()
})
channel('auth:reauth', {}, async ({ input, actor }) => {
  await host.app.auth.verifyPasswordForUser(actor.id, String(input.password || ''))
  return { confirmed: true }
})
channel('auth:change-password', { mutates: false }, async ({ input, actor }) => {
  await host.app.auth.changePassword(actor, { currentPassword: String(input.currentPassword || ''), newPassword: String(input.newPassword || '') })
  return { changed: true }
})

channel('settings:public', {}, async () => host.app.settings.publicInfo())
channel('settings:get', {}, async ({ actor }) => host.app.settings.get(actor))
channel('settings:save', { mutates: true }, async ({ input, actor }) => {
  const saved = await host.app.settings.save(actor, input || {})
  if (input && input.lockMinutes !== undefined) sessionState.lockMinutes = await freshLockMinutes()
  return saved
})
channel('settings:catalog', {}, async ({ actor }) => host.app.settings.catalog(actor))
channel('settings:add-country', { mutates: true }, async ({ input, actor }) => host.app.settings.addCountry(actor, input || {}))
channel('settings:set-country-active', { mutates: true }, async ({ input, actor }) => host.app.settings.setCountryActive(actor, input || {}))
channel('settings:add-category', { mutates: true }, async ({ input, actor }) => host.app.settings.addCategory(actor, input || {}))
channel('settings:set-category-active', { mutates: true }, async ({ input, actor }) => host.app.settings.setCategoryActive(actor, input || {}))

channel('reports:dashboard', {}, async ({ actor }) => host.app.reports.dashboard(actor))
channel('reports:generate', {}, async ({ input, actor }) => host.app.reports.generate(actor, input || {}))
channel('reports:audit', {}, async ({ input, actor }) => host.app.reports.auditLogs(actor, input || {}))
channel('reports:daily-close', { mutates: true }, async ({ input, actor }) => host.app.reports.dailyClose(actor, input || {}))
channel('reports:closings', {}, async ({ actor }) => host.app.reports.closings(actor))
channel('reports:export', {}, async ({ input, actor }) => exportReport(actor, input || {}))

channel('inventory:list', {}, async ({ input, actor }) => host.app.inventory.list(actor, input || {}))
channel('inventory:get', {}, async ({ input, actor }) => host.app.inventory.getItem(actor, input || {}))
channel('inventory:void', { mutates: true }, async ({ input, actor }) => host.app.inventory.voidItem(actor, input || {}))
channel('inventory:adjust', { mutates: true }, async ({ input, actor }) => host.app.inventory.adjustWeight(actor, input || {}))
channel('barcode:resolve', {}, async ({ input, actor }) => host.app.inventory.resolve(actor, input || {}))

channel('suppliers:list', {}, async ({ input, actor }) => host.app.suppliers.list(actor, input || {}))
channel('suppliers:save', { mutates: true }, async ({ input, actor }) => host.app.suppliers.save(actor, input || {}))
channel('suppliers:set-active', { mutates: true }, async ({ input, actor }) => host.app.suppliers.setActive(actor, input || {}))
channel('suppliers:statement', {}, async ({ input, actor }) => host.app.suppliers.statement(actor, input || {}))
channel('suppliers:opening', { mutates: true }, async ({ input, actor }) => host.app.suppliers.opening(actor, input || {}))
channel('settlements:preview', {}, async ({ input, actor }) => host.app.settlements.preview(actor, input || {}))
channel('settlements:post', { mutates: true }, async ({ input, actor }) => host.app.settlements.post(actor, input || {}))
channel('returns:candidates', {}, async ({ input, actor }) => host.app.returns.candidates(actor, input || {}))
channel('returns:preview', {}, async ({ input, actor }) => host.app.returns.preview(actor, input || {}))
channel('returns:post', { mutates: true }, async ({ input, actor }) => host.app.returns.post(actor, input || {}))

channel('receiving:list', {}, async ({ input, actor }) => host.app.receiving.list(actor, input || {}))
channel('receiving:create', { mutates: true }, async ({ input, actor }) => host.app.receiving.create(actor, input || {}))
channel('receiving:get', {}, async ({ input, actor }) => host.app.receiving.get(actor, input || {}))
channel('receiving:add-line', { mutates: true }, async ({ input, actor }) => host.app.receiving.addLine(actor, input || {}))
channel('receiving:remove-line', { mutates: true }, async ({ input, actor }) => host.app.receiving.removeLine(actor, input || {}))
channel('receiving:set-fee', { mutates: true }, async ({ input, actor }) => host.app.receiving.setFee(actor, input || {}))
channel('receiving:set-expected', { mutates: true }, async ({ input, actor }) => host.app.receiving.setExpected(actor, input || {}))
channel('receiving:review', {}, async ({ input, actor }) => host.app.receiving.review(actor, input || {}))
channel('receiving:discard', { mutates: true }, async ({ input, actor }) => host.app.receiving.discard(actor, input || {}))
channel('receiving:post', { mutates: true }, async ({ input, actor }) => host.app.receiving.post(actor, input || {}))
channel('receiving:pick-import', {}, async () => pickImport())

channel('customers:list', {}, async ({ input, actor }) => host.app.customers.list(actor, input || {}))
channel('customers:save', { mutates: true }, async ({ input, actor }) => host.app.customers.save(actor, input || {}))
channel('customers:set-active', { mutates: true }, async ({ input, actor }) => host.app.customers.setActive(actor, input || {}))
channel('customers:history', {}, async ({ input, actor }) => host.app.customers.history(actor, input || {}))
channel('sales:status', {}, async ({ input, actor }) => host.app.sales.statusByKey(actor, input || {}))
channel('invoices:list', {}, async ({ actor }) => host.app.invoices.listTemplates(actor))
channel('invoices:save-template', { mutates: true }, async ({ input, actor }) => host.app.invoices.saveTemplate(actor, input || {}))
channel('invoices:upload-template', { mutates: true }, async ({ input, actor }) => host.app.invoices.uploadTemplate(actor, input || {}))
channel('invoices:set-default', { mutates: true }, async ({ input, actor }) => host.app.invoices.setDefault(actor, input || {}))
channel('invoices:delete-template', { mutates: true }, async ({ input, actor }) => host.app.invoices.deleteTemplate(actor, input || {}))
channel('invoices:render', {}, async ({ input, actor }) => host.app.invoices.render(actor, input || {}))
channel('invoices:preview', {}, async ({ input, actor }) => host.app.invoices.preview(actor, input || {}))
channel('sales:post', { mutates: true }, async ({ input, actor }) => host.app.sales.post(actor, input || {}))
channel('sales:list', {}, async ({ input, actor }) => host.app.sales.list(actor, input || {}))
channel('sales:get', {}, async ({ input, actor }) => host.app.sales.get(actor, input || {}))

channel('scrap:state', {}, async ({ actor }) => host.app.scrap.state(actor))
channel('scrap:post', { mutates: true }, async ({ input, actor }) => host.app.scrap.postScrap(actor, input || {}))
channel('scrap:add-container', { mutates: true }, async ({ input, actor }) => host.app.scrap.addContainer(actor, input || {}))
channel('pure:post', { mutates: true }, async ({ input, actor }) => host.app.scrap.postPure(actor, input || {}))
channel('melting:preview', {}, async ({ input, actor }) => host.app.scrap.previewMelt(actor, input || {}))
channel('melting:post', { mutates: true }, async ({ input, actor }) => host.app.scrap.postMelt(actor, input || {}))

channel('stocktake:list', {}, async ({ input, actor }) => host.app.stocktake.list(actor, input || {}))
channel('stocktake:start', { mutates: true }, async ({ input, actor }) => host.app.stocktake.start(actor, input || {}))
channel('stocktake:get', {}, async ({ input, actor }) => host.app.stocktake.get(actor, input || {}))
channel('stocktake:scan', { mutates: true }, async ({ input, actor }) => host.app.stocktake.scan(actor, input || {}))
channel('stocktake:weigh-container', { mutates: true }, async ({ input, actor }) => host.app.stocktake.weighContainer(actor, input || {}))
channel('stocktake:weigh-pure', { mutates: true }, async ({ input, actor }) => host.app.stocktake.weighPure(actor, input || {}))
channel('stocktake:pause', { mutates: true }, async ({ input, actor }) => host.app.stocktake.pause(actor, input || {}))
channel('stocktake:resume', { mutates: true }, async ({ input, actor }) => host.app.stocktake.resume(actor, input || {}))
channel('stocktake:review', { mutates: true }, async ({ input, actor }) => host.app.stocktake.review(actor, input || {}))
channel('stocktake:complete', { mutates: true }, async ({ input, actor }) => host.app.stocktake.complete(actor, input || {}))
channel('stocktake:cancel', { mutates: true }, async ({ input, actor }) => host.app.stocktake.cancel(actor, input || {}))
channel('stocktake:resolve', { mutates: true }, async ({ input, actor }) => host.app.stocktake.resolve(actor, input || {}))

channel('operations:list', {}, async ({ input, actor }) => host.app.operations.list(actor, input || {}))
channel('operations:get', {}, async ({ input, actor }) => host.app.operations.get(actor, input || {}))
channel('operations:reverse', { mutates: true }, async ({ input, actor }) => host.app.operations.reverse(actor, input || {}))

channel('access:overview', {}, async ({ actor }) => {
  const data = await host.app.access.overview(actor)
  await ensurePhoneManager()
  for (const user of data.users) user.phone = phones.status(user.id)
  const network = (actor.roleCodes.includes('owner') && actor.permissions.includes('access.manage'))
    ? (phoneNetwork ? phoneNetwork.status() : { enabled: false, host: null, choices: [], error: null })
    : undefined
  return { ...data, phoneOrigin: phones.origin, phoneNetwork: network }
})
channel('access:phone', {}, async ({ actor, input }) => {
  if (!actor.roleCodes.includes('owner') || !actor.permissions.includes('access.manage')) fail('FORBIDDEN', 'الربط للمالك فقط')
  await ensurePhoneManager()
  if (['trust','disable','refresh'].includes(input.action)) {
    return await refreshPhone(input.action, input.networkId)
  }
  if (input.action === 'certificate') {
    if (!phoneNetwork) fail('INVALID_INPUT', 'خدمة الهاتف متوقفة')
    const base64 = phoneNetwork.publicCA()
    if (!base64) fail('INVALID_INPUT', 'خدمة الهاتف متوقفة')
    const caPath = path.join(app.getPath('userData'), 'security', 'Siyagha-CA.crt')
    try { fs.copyFileSync(path.join(phoneServer?.certDir || '', 'Siyagha-CA.crt'), caPath) } catch {}
    return { download: base64, filePath: caPath }
  }
  const id = String(input.userId || '')
  if (input.action === 'revoke') { phones.revoke(id); return true }
  const user = await host.app.auth.loadActor(id)
  if (!isSeller(user)) fail('FORBIDDEN', 'اختر حساب بائع فعّالًا بصلاحيات البيع فقط')
  if (input.action === 'status') return phones.status(id)
  if (input.action !== 'invite') fail('INVALID_INPUT', 'إجراء غير معروف')
  return phones.invite(id, user.username)
})
channel('access:create-user', { mutates: true }, async ({ input, actor }) => host.app.access.createUser(actor, input || {}))
channel('access:update-user', { mutates: true }, async ({ input, actor }) => host.app.access.updateUser(actor, input || {}))
channel('access:save-role', { mutates: true }, async ({ input, actor }) => host.app.access.saveRole(actor, input || {}))

channel('labels:templates', {}, async ({ actor }) => host.app.labels.listTemplates(actor))
channel('labels:save-template', { mutates: true }, async ({ input, actor }) => host.app.labels.saveTemplate(actor, input || {}))
channel('labels:set-default', { mutates: true }, async ({ input, actor }) => host.app.labels.setDefault(actor, input || {}))
channel('labels:delete-template', { mutates: true }, async ({ input, actor }) => host.app.labels.deleteTemplate(actor, input || {}))
channel('labels:print-batch', { mutates: true }, async ({ input, actor }) => host.app.labels.createPrintBatch(actor, input || {}))
channel('labels:batches', {}, async ({ input, actor }) => host.app.labels.listBatches(actor, input || {}))
channel('labels:batch', {}, async ({ input, actor }) => host.app.labels.getBatch(actor, input || {}))
channel('labels:job-status', { mutates: true }, async ({ input, actor }) => host.app.labels.updateJobStatus(actor, input || {}))
channel('labels:print', {}, async ({ input, actor }) => printBatch(actor, String(input.batchId || '')))

channel('backup:history', {}, async ({ actor }) => host.app.backup.history(actor, {}))
channel('backup:auto-status', {}, async ({ actor }) => autoStatus(actor))
channel('backup:create', {}, async ({ input, actor }) => createBackupFromUi(actor, input || {}))
channel('backup:verify', {}, async ({ input, actor }) => {
  const file = resolveToken(input.token, 'backup');
  return host.app.backup.verify(actor, { file, secret: String(input.secret || '') })
})
channel('backup:pick-file', {}, async () => pickBackupFile())
channel('backup:choose-dir', {}, async () => pickDirectory('اختر مجلد الحفظ'))
channel('backup:set-external-dir', {}, async ({ actor }) => setExternalDir(actor))
channel('backup:clear-external-dir', {}, async ({ actor }) => {
  if (!can(actor, 'backup.manage')) fail('FORBIDDEN', 'هذا الإجراء متاح للمالك فقط')
  await host.db.tx(q => setSetting(q, 'backup_external_dir', ''))
  return { externalDir: null }
})
channel('backup:reveal-secret', {}, async ({ input, actor }) => {
  if (!can(actor, 'backup.manage')) fail('FORBIDDEN', 'هذا الإجراء متاح للمالك فقط')
  await host.app.access.requireReauth(actor, input.reauthPassword)
  return { secret: await recoverySecret() }
})
channel('backup:restore-preview', {}, async ({ input, actor }) => {
  const file = resolveToken(input.token, 'backup')
  return host.app.backup.restorePreview(actor, { file, secret: String(input.secret || ''), reauthPassword: input.reauthPassword })
})
channel('backup:restore', {}, async ({ input, actor }) => restoreFromBackup(actor, input || {}))
// Pre-login restore is limited to a fresh installation (no owner account yet).
// Once the shop is set up, restoring requires an authenticated owner + re-auth.
channel('backup:initial-verify', { public: true }, async ({ input }) => initialVerifyBackup(input || {}))
channel('backup:initial-restore', { public: true }, async ({ input }) => initialRestoreBackup(input || {}))

// ---------------------------------------------------------------------------
// Tokenised files and directories (renderer never sends raw paths)
// ---------------------------------------------------------------------------

function rememberToken(kind, value) {
  const token = randomUUID()
  tmpTokens.set(token, { kind, value })
  return token
}

function resolveToken(token, kind) {
  const entry = tmpTokens.get(String(token || ''))
  if (!entry || entry.kind !== kind) fail('INVALID_INPUT', 'انتهت صلاحية الاختيار. أعد اختيار الملف أو المجلد.', { field: 'token' })
  return entry.value
}

async function pickBackupFile() {
  const res = await dialog.showOpenDialog(mainWindow, { title: 'اختر ملف نسخة احتياطية', filters: [{ name: 'نسخ صياغة', extensions: ['sgbak'] }], properties: ['openFile'] })
  if (res.canceled || !res.filePaths[0]) return { canceled: true }
  return { canceled: false, token: rememberToken('backup', res.filePaths[0]), fileName: path.basename(res.filePaths[0]) }
}

async function pickDirectory(title) {
  const res = await dialog.showOpenDialog(mainWindow, { title, properties: ['openDirectory', 'createDirectory'] })
  if (res.canceled || !res.filePaths[0]) return { canceled: true }
  return { canceled: false, token: rememberToken('dir', res.filePaths[0]), dirName: path.basename(res.filePaths[0]) }
}

async function setExternalDir(actor) {
  if (!can(actor, 'backup.manage')) fail('FORBIDDEN', 'هذا الإجراء متاح للمالك فقط')
  const picked = await pickDirectory('اختر مجلد النسخ الخارجي (وسيط يُفصل بعد النسخ)')
  if (picked.canceled) return { canceled: true }
  const dir = resolveToken(picked.token, 'dir')
  await host.db.tx(q => setSetting(q, 'backup_external_dir', dir))
  let first = null
  try {
    await backupTick()
    first = await lastVerified('EXTERNAL')
  } catch (error) { backupState.lastError = { scope: 'EXTERNAL', message: error.message } }
  return { canceled: false, externalDir: dir, lastExternalAt: first }
}

async function autoStatus(actor) {
  if (!can(actor, 'backup.manage')) fail('FORBIDDEN', 'هذا الإجراء متاح للمالك فقط')
  return host.db.read(async q => {
    const dir = await getSetting(q, 'backup_external_dir', '')
    const local = await q.get("SELECT backup_id, created_at, status, path, digest FROM backup_history WHERE scope = 'LOCAL' AND status = 'VERIFIED' ORDER BY created_at DESC, rowid DESC LIMIT 1")
    const external = await q.get("SELECT backup_id, created_at, status, path, digest FROM backup_history WHERE scope = 'EXTERNAL' AND status = 'VERIFIED' ORDER BY created_at DESC, rowid DESC LIMIT 1")
    const due = await q.all("SELECT id FROM stocktake_sessions WHERE open_key = 'OPEN'")
    return {
      localDir: host.app.ctx.localBackupDir, externalDir: dir || null,
      lastLocal: local ? { backupId: local.backup_id, createdAt: local.created_at, path: local.path } : null,
      lastExternal: external ? { backupId: external.backup_id, createdAt: external.created_at, path: external.path } : null,
      lastAttemptAt: backupState.lastAttemptAt, lastError: backupState.lastError, pendingChanges: dirty,
      running: backupState.running, openStocktake: due.length > 0,
    }
  })
}

async function createBackupFromUi(actor, input) {
  if (!can(actor, 'backup.manage')) fail('FORBIDDEN', 'هذا الإجراء متاح للمالك فقط')
  const requestedScope = ['LOCAL', 'EXTERNAL', 'MANUAL'].includes(input.scope) ? input.scope : 'LOCAL'
  let directory = null
  if (input.dirToken) directory = resolveToken(input.dirToken, 'dir')
  if (input.pickDirectory) {
    const picked = await pickDirectory('اختر مجلد حفظ النسخة الاحتياطية')
    if (picked.canceled) return { canceled: true }
    directory = resolveToken(picked.token, 'dir')
  }
  if (requestedScope === 'EXTERNAL' && !directory) directory = await host.db.read(q => getSetting(q, 'backup_external_dir', ''))
  if (requestedScope === 'LOCAL') directory = host.app.ctx.localBackupDir
  if (requestedScope === 'EXTERNAL' && !directory) fail('INVALID_INPUT', 'حدّد مجلد النسخ الخارجي أولاً', { field: 'directory' })
  if (requestedScope === 'MANUAL' && !directory) fail('INVALID_INPUT', 'اختر مجلد الحفظ', { field: 'directory' })
  const secret = input.useRecovery ? await recoverySecret() : String(input.secret || '')
  if (!input.useRecovery && secret.length < 8) fail('INVALID_INPUT', 'سر الاسترداد يجب أن يكون 8 محارف على الأقل', { field: 'secret' })
  const result = await host.app.backup.create(actor, { scope: requestedScope, secret, directory, reason: input.reason || 'نسخة يدوية من شاشة الحماية' })
  return { canceled: false, ...result }
}

function publicHeader(header) {
  return {
    backupId: header.backupId, createdAt: header.createdAt, schemaVersion: header.schemaVersion, scope: header.scope,
    reason: header.reason, digest: header.digest, appVersion: header.appVersion,
  }
}

async function initialVerifyBackup(input) {
  const status = await host.app.auth.status()
  if (!status.setupRequired) fail('FORBIDDEN', 'الاستعادة قبل الدخول متاحة فقط عند الإعداد الأول. سجّل الدخول ثم استعد من شاشة الحماية.')
  const file = resolveToken(input.token, 'backup')
  const result = await inspectBackupFile({ file, secret: String(input.secret || '') })
  return { valid: true, header: publicHeader(result.header), summary: result.summary }
}

async function initialRestoreBackup(input) {
  const status = await host.app.auth.status()
  if (!status.setupRequired) fail('FORBIDDEN', 'الاستعادة قبل الدخول متاحة فقط عند الإعداد الأول. سجّل الدخول ثم استعد من شاشة الحماية.')
  const file = resolveToken(input.token, 'backup')
  const secret = String(input.secret || '')
  const result = await inspectBackupFile({ file, secret })
  if (input.confirmText !== 'استعادة') fail('INVALID_INPUT', 'اكتب كلمة «استعادة» لتأكيد الاستبدال', { field: 'confirmText' })
  return swapRestoredDatabase({ file, secret, header: publicHeader(result.header), summary: result.summary, actorId: null })
}

// Shared extract → safety copy → atomic swap → reopen → sanity check → rollback path.
async function swapRestoredDatabase({ file, secret, header, summary, actorId }) {
  const dbPath = host.dbPath
  const dbKey = host.dbKey
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const safetyDir = path.join(app.getPath('userData'), 'backups', 'pre-restore')
  fs.mkdirSync(safetyDir, { recursive: true })
  const safetyDb = path.join(safetyDir, `pre-restore-${stamp}.db`)
  const restoreStage = dbPath + '.restore-' + randomUUID().slice(0, 8)
  let oldMoved = false
  try {
    // 1) Extract and fully verify the backup next to the live database while it is still open.
    await inspectBackupFile({ file, secret, extractTo: restoreStage, newKey: dbKey })
    // 2) Close current connections so WAL is checkpointed, then keep a pre-restore safety copy.
    await closeHost()
    for (const suffix of ['-wal', '-shm']) { try { fs.rmSync(dbPath + suffix, { force: true }) } catch { /* ignore */ } }
    fs.copyFileSync(dbPath, safetyDb)
    // 3) Swap files: move current aside, put the verified copy in place.
    fs.renameSync(dbPath, dbPath + '.previous')
    oldMoved = true
    fs.renameSync(restoreStage, dbPath)
    try {
      await openHost()
      const status = await host.app.auth.status()
      if (!status || typeof status.setupRequired !== 'boolean') throw new Error('restored database failed sanity check')
    } catch (error) {
      await closeHost()
      try { fs.rmSync(dbPath, { force: true }) } catch { /* ignore */ }
      fs.renameSync(dbPath + '.previous', dbPath)
      await openHost()
      throw new AppError('BACKUP_INVALID', 'فشل التحقق بعد الاستعادة؛ أُعيدت قاعدة البيانات السابقة.')
    }
    fs.rmSync(dbPath + '.previous', { force: true })
    oldMoved = false
    // 4) Record the maintenance event in the restored database and require a fresh login.
    await host.app.backup.recordRestore(actorId, { backupId: header.backupId, source: file, currentSummary: null, newSummary: summary || null })
    try { fs.rmSync(restoreStage, { force: true }) } catch { /* ignore */ }
    clearSession()
    tmpTokens.clear()
    dirty = false
    backupState.lastError = null
    return { restored: true, requireLogin: true, safetyCopy: safetyDb, summary, backup: header }
  } catch (error) {
    if (oldMoved) {
      try { fs.rmSync(dbPath, { force: true }); fs.renameSync(dbPath + '.previous', dbPath) } catch { /* ignore */ }
    }
    try { fs.rmSync(restoreStage, { force: true }) } catch { /* ignore */ }
    if (!host) await openHost().catch(() => {})
    if (error instanceof AppError) throw error
    throw new AppError('IO_ERROR', 'تعذّرت الاستعادة: ' + (error.message || 'خطأ غير متوقع'), { cause: error })
  }
}

async function restoreFromBackup(actor, input) {
  if (!can(actor, 'backup.manage')) fail('FORBIDDEN', 'هذا الإجراء متاح للمالك فقط')
  const file = resolveToken(input.token, 'backup')
  const secret = String(input.secret || '')
  // Verify the package and re-authenticate before touching the live database.
  const preview = await host.app.backup.restorePreview(actor, { file, secret, reauthPassword: input.reauthPassword })
  if (input.confirmText !== 'استعادة') fail('INVALID_INPUT', 'اكتب كلمة «استعادة» لتأكيد الاستبدال', { field: 'confirmText' })
  return swapRestoredDatabase({ file, secret, header: preview.header, summary: preview.summary, actorId: actor.id })
}

// ---------------------------------------------------------------------------
// Report export (CSV / XLSX / PDF) — dialog and files live only in main
// ---------------------------------------------------------------------------

async function exportReport(actor, input) {
  const reportType = String(input.report || input.type || '')
  // The statement of a supplier is readable by whoever may see the supplier
  // debts, so it exports for them too; every other report stays owner-only.
  const isStatement = reportType === 'supplierStatement'
  if (!can(actor, 'reports.export') && !(isStatement && can(actor, 'suppliers.view'))) {
    fail('FORBIDDEN', isStatement ? 'تصدير كشف الحساب متاح لمن يملك صلاحية عرض ديون الموردين' : 'تصدير التقارير متاح للمالك فقط')
  }
  const report = await host.app.reports.generate(actor, input)
  const format = ['csv', 'xlsx', 'pdf'].includes(input.format) ? input.format : 'xlsx'
  const dateLabel = report.meta && report.meta.businessDate ? report.meta.businessDate : host.app.ctx.date()
  const baseName = report.fileBase || `تقرير-${report.type}-${dateLabel}`
  const res = await dialog.showSaveDialog(mainWindow, {
    title: 'تصدير التقرير', defaultPath: path.join(app.getPath('documents'), `${baseName}.${format}`),
    filters: [{ name: format === 'xlsx' ? 'Excel' : format === 'pdf' ? 'PDF' : 'CSV', extensions: [format] }],
  })
  if (res.canceled || !res.filePath) return { canceled: true }
  const filePath = res.filePath
  if (format === 'csv') {
    fs.writeFileSync(filePath, csvText(report), 'utf8')
  } else if (format === 'xlsx') {
    fs.writeFileSync(filePath, await xlsxBuffer(report))
  } else {
    const identity = await host.db.read(async q => ({ shopName: await getSetting(q, 'shop_name', 'محل الصياغة'), logoDataUrl: await getSetting(q, 'logo_data_url', '') }))
    const html = reportHtml(report, { generatedAt: new Date().toISOString(), shopName: identity.shopName, logoDataUrl: identity.logoDataUrl })
    const win = createWindow(false)
    try {
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
      const pdf = await win.webContents.printToPDF({ preferCSSPageSize: true, printBackground: true })
      fs.writeFileSync(filePath, pdf)
    } finally { win.destroy() }
  }
  return { canceled: false, filePath, format, rows: exportRows(report).length }
}

// ---------------------------------------------------------------------------
// Excel import preview for receiving drafts
// ---------------------------------------------------------------------------

async function pickImport() {
  const res = await dialog.showOpenDialog(mainWindow, { title: 'اختر ملف Excel للاستلام', filters: [{ name: 'Excel', extensions: ['xlsx'] }], properties: ['openFile'] })
  if (res.canceled || !res.filePaths[0]) return { canceled: true }
  const file = res.filePaths[0]
  try {
    const book = new ExcelJS.Workbook()
    await book.xlsx.readFile(file)
    if (!book.worksheets.length) fail('INVALID_INPUT', 'الملف لا يحتوي أوراق عمل')
    const sheet = book.worksheets[0]
    const rows = []
    const errors = []
    let headerSeen = false
    sheet.eachRow((row, rowNo) => {
      const values = Array.isArray(row.values) ? row.values.slice(1) : []
      if (values.every(v => v === null || v === undefined || v === '')) return
      const first = String(values[0] ?? '').trim()
      if (!headerSeen && rowNo === 1 && /باركود|barcode|رمز/i.test(first + ' ' + String(values[1] ?? ''))) { headerSeen = true; return }
      const cellText = v => {
        if (v === null || v === undefined) return ''
        if (typeof v === 'number') return String(Math.round(v * 1e6) / 1e6)
        if (v && typeof v === 'object' && 'result' in v) return String(v.result ?? '')
        return String(v).trim()
      }
      const barcode = cellText(values[0]).replace(/^'/, '')
      const karatText = cellText(values[1])
      const grossText = cellText(values[2])
      const otherText = cellText(values[3]) || '0'
      const karat = Number(karatText)
      const problems = []
      if (!grossText) problems.push('الوزن الإجمالي مفقود')
      if (![21, 24].includes(karat)) problems.push('العيار يجب أن يكون 21 أو 24')
      if (barcode && !/^[A-Za-z0-9._-]{1,48}$/.test(barcode)) problems.push('الباركود الخارجي يحتوي محارف غير مسموحة')
      if (problems.length) errors.push({ rowNo, message: problems.join('؛ '), raw: [barcode, karatText, grossText, otherText] })
      else rows.push({ rowNo, externalBarcode: barcode || null, karat, grossText, otherText })
    })
    if (!rows.length && !errors.length) fail('INVALID_INPUT', 'الملف فارغ')
    return { canceled: false, fileName: path.basename(file), rows, errors: errors.slice(0, 100) }
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('INVALID_INPUT', 'تعذّرت قراءة ملف Excel. تأكد أن الأعمدة: الباركود، العيار، الإجمالي (غ)، غير الذهب (غ).', { cause: error })
  }
}

// ---------------------------------------------------------------------------
// Label printing through a hidden window; inventory is never touched by print
// ---------------------------------------------------------------------------

function createPrintWindow() {
  return new BrowserWindow({
    show: false, width: 900, height: 700, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: false },
  })
}

async function printBatch(actor, batchId) {
  if (printing) fail('PRINTER_UNKNOWN', 'الطباعة مشغولة حالياً. انتظر انتهاء المهمة السابقة.', { retryable: true })
  const batch = await host.app.labels.getBatch(actor, { batchId })
  const jobs = batch.jobs || []
  if (!jobs.length) fail('INVALID_INPUT', 'لا توجد ملصقات في المهمة')
  printing = true
  let ok = false
  const win = createPrintWindow()
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(labelsHtml(jobs)))
    ok = await new Promise(resolve => {
      let settled = false
      const done = value => { if (!settled) { settled = true; resolve(value) } }
      const timer = setTimeout(() => done(false), 120000)
      try {
        win.webContents.print({ silent: false, printBackground: true, margins: { marginType: 'none' } }, (success, failureReason) => {
          clearTimeout(timer)
          if (!success && failureReason && !/cancel/i.test(failureReason)) backupState.lastError = { scope: 'PRINT', message: failureReason }
          done(Boolean(success))
        })
      } catch { clearTimeout(timer); done(false) }
    })
  } catch (error) {
    ok = false
  } finally {
    win.destroy()
    printing = false
  }
  const status = ok ? 'SENT' : 'FAILED'
  for (const job of jobs) {
    try { await host.app.labels.updateJobStatus(actor, { jobId: job.id, status, errorCode: ok ? null : 'PRINT_NOT_SENT' }) } catch { /* keep print outcome */ }
  }
  return { printed: ok, confirmed: false, batchId, jobIds: jobs.map(j => j.id), status, message: ok ? 'أُرسلت مهمة الطباعة إلى الطابعة. أكّد الطباعة بعد خروج الملصق.' : 'لم يتم تأكيد الطباعة. أعد المحاولة من مركز الملصقات.' }
}

// ---------------------------------------------------------------------------
// IPC wiring: one allowlisted channel per function, envelope every response
// ---------------------------------------------------------------------------

function verifySender(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return false
  if (event.sender !== mainWindow.webContents) return false
  const frame = event.senderFrame
  if (!frame || frame !== mainWindow.webContents.mainFrame) return false
  try { return frame.url === home || frame.url === home + 'index.html' || frame.url.startsWith(home + '?') } catch { return false }
}

function registerIpc() {
  for (const def of Object.values(channels)) {
    ipcMain.handle(def.name, async (event, payload) => {
      try {
        if (!verifySender(event)) return { ok: false, error: { code: 'FORBIDDEN', message: 'طلب غير موثوق', retryable: false } }
        const input = payload && typeof payload === 'object' ? payload : {}
        if (!def.public) {
          const actor = await requireActor()
          const data = await def.run({ input, actor })
          if (def.mutates && data != null) dirty = true
          return { ok: true, data }
        }
        const data = await def.run({ input, actor: null })
        return { ok: true, data }
      } catch (error) {
        if (!(error instanceof AppError)) console.error('[ipc]', def.name, error && error.message)
        return { ok: false, error: publicError(error) }
      }
    })
  }
}

// ---------------------------------------------------------------------------
// Window, protocol and lifecycle
// ---------------------------------------------------------------------------

function createWindow(visible, preload) {
  const win = new BrowserWindow({
    show: visible, width: 1440, height: 900, minWidth: 1024, minHeight: 700, autoHideMenuBar: true, backgroundColor: '#132427',
    ...(fs.existsSync(windowIcon) ? { icon: windowIcon } : {}),
    title: 'صياغة',
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: !app.isPackaged && !SMOKE && !UIAUDIT,
      ...(preload ? { preload } : {}),
    },
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, url) => { if (url !== home && !url.startsWith(home + '?')) event.preventDefault() })
  return win
}

async function start() {
  const ses = session.defaultSession
  ses.setPermissionRequestHandler((_wc, _perm, done) => done(false))
  ses.setPermissionCheckHandler(() => false)
  ses.webRequest.onBeforeRequest((details, cb) => {
    const url = details.url
    const allowed = url.startsWith(home) || url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('devtools:')
    cb({ cancel: !allowed })
  })
  protocol.handle('app', req => {
    const url = new URL(req.url)
    if (url.host !== 'shop' || req.method !== 'GET') return new Response(null, { status: 403 })
    const file = asset(url)
    if (!file) return new Response(null, { status: 404 })
    return new Response(file.data, { headers: { 'Content-Type': file.type, 'Content-Security-Policy': policy, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' } })
  })
  const showSplash = !SMOKE && !UIAUDIT
  if (showSplash) {
    try { splashWindow = createSplash() } catch { splashWindow = null }
  }
  try {
    await openHost()
  } catch (error) {
    closeSplash()
    dialog.showErrorBox('صياغة', error && error.message ? error.message : 'تعذّر فتح قاعدة البيانات')
    app.exit(1)
    return
  }
  registerIpc()
  mainWindow = createWindow(false, path.join(__dirname, 'preload.cjs'))
  mainWindow.on('closed', () => { mainWindow = null })
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus() }
  })
  app.on('window-all-closed', () => app.quit())
  app.on('activate', () => { if (!mainWindow && !SMOKE && !quitting) { mainWindow = createWindow(true, path.join(__dirname, 'preload.cjs')); mainWindow.loadURL(home) } })

  let auditConsole = null
  if (UIAUDIT) {
    auditConsole = []
    require('./ui-audit.cjs').attach(mainWindow.webContents, auditConsole)
  }

  await mainWindow.loadURL(home)
  // The splash stays up only while the database and first screen load; show
  // the main window as soon as it is ready with no minimum display time.
  if (showSplash) {
    closeSplash()
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show()
  }

  // Best effort checks at open: external backup due and last backup status.
  backupTick().catch(() => {})
  backupTimer = setInterval(() => { backupTick().catch(() => {}) }, 60 * 1000)
  if (backupTimer.unref) backupTimer.unref()

  app.on('before-quit', event => {
    if (quitting) return
    event.preventDefault()
    closeSplash()
    if (shutdownStarted) return
    shutdownStarted = true
    ;(async () => {
      try {
        if (host && dirty) await backupTick({ force: true })
      } catch (error) { backupState.lastError = { scope: 'LOCAL', message: error.message || 'فشلت نسخة الإغلاق' } }
      finally {
        if (backupTimer) clearInterval(backupTimer)
        await closeHost().catch(() => {})
        quitting = true
        app.quit()
      }
    })()
  })

  if (SMOKE) await smoke()
  else if (UIAUDIT) {
    await require('./ui-audit.cjs')({
      mainWindow, consoleSink: auditConsole, outDir: path.join(process.cwd(), 'evidence', 'development'),
      hooks: {
        async recoverySecret() { return recoverySecret() },
        async restoreBackup({ file, secret, actorId = null }) {
          const inspected = await inspectBackupFile({ file, secret })
          return swapRestoredDatabase({ file, secret, header: publicHeader(inspected.header), summary: inspected.summary, actorId })
        },
      },
      finish: async code => { await closeHost().catch(() => {}); quitting = true; app.exit(code) },
    })
  }
}

async function smoke() {
  const dir = path.join(process.cwd(), 'evidence', app.isPackaged ? 'packaged' : 'development')
  fs.mkdirSync(dir, { recursive: true })
  try {
    const read = code => mainWindow.webContents.executeJavaScript(code)
    for (let i = 0; i < 100; i++) {
      const ready = await read("!!(window.siyagha && document.querySelector('#app-root'))")
      if (ready) break
      await new Promise(r => setTimeout(r, 100))
    }
    const info = await read(`(async()=>({
      rtl: document.dir, lang: document.documentElement.lang, isolated: typeof window.require === 'undefined',
      font: (await document.fonts.load('16px "Noto Sans Arabic"', 'صياغة')).length,
      apiKeys: Object.keys(window.siyagha || {}).sort(),
      status: await window.siyagha.auth.status()
    }))()`)
    if (info.rtl !== 'rtl' || info.lang !== 'ar' || info.isolated !== true || !info.font || !info.apiKeys.length) throw new Error('Shell self-check failed')
    if (!info.status.ok || info.status.data.setupRequired !== true) throw new Error('First-run state wrong: ' + JSON.stringify(info.status))
    // Full journey through the real bridge: setup → dashboard → logout → login → session.
    const journey = await read(`(async()=>{
      const s = await window.siyagha.auth.setup({ shopName: 'محل الفحص', username: 'owner', displayName: 'المالك', password: 'smoke-pass-1234' })
      if (!s.ok) return { step: 'setup', res: s }
      const dash = await window.siyagha.reports.dashboard()
      if (!dash.ok) return { step: 'dashboard', res: dash }
      const inv = await window.siyagha.inventory.list()
      if (!inv.ok) return { step: 'inventory', res: inv }
      const out = await window.siyagha.auth.logout()
      if (!out.ok || out.data.authenticated) return { step: 'logout', res: out }
      const bad = await window.siyagha.reports.dashboard()
      if (bad.ok) return { step: 'guard', res: bad }
      const login = await window.siyagha.auth.login({ username: 'owner', password: 'smoke-pass-1234' })
      if (!login.ok || !login.data.authenticated) return { step: 'login', res: login }
      return { ok: true, shopName: login.data.shopName, permissions: login.data.actor.permissions.length, dashboardTotal: dash.data.totalWithScrapMg }
    })()`)
    if (!journey.ok) throw new Error('Journey failed: ' + JSON.stringify(journey))
    const evidence = {
      smoke: true, electron: process.versions.electron, platform: process.platform, appVersion: app.getVersion(),
      rtl: info.rtl, isolated: info.isolated, fontLoaded: info.font > 0, apiKeyCount: info.apiKeys.length,
      setupRequiredFirst: info.status.data.setupRequired, journey,
    }
    fs.writeFileSync(path.join(dir, 'smoke.json'), JSON.stringify(evidence, null, 2))
    console.log(JSON.stringify(evidence))
    await closeHost()
    quitting = true
    app.exit(0)
  } catch (error) {
    console.error('SMOKE_FAILED', error)
    try { fs.writeFileSync(path.join(dir, 'smoke-failure.txt'), String(error && error.stack || error)) } catch { /* ignore */ }
    await closeHost().catch(() => {})
    quitting = true
    app.exit(1)
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.whenReady().then(start).catch(error => {
    console.error(error)
    if (!SMOKE) dialog.showErrorBox('صياغة', error && error.message ? error.message : 'تعذّر بدء البرنامج')
    app.exit(1)
  })
}
