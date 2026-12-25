'use strict'
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomBytes, randomUUID, createHash } = require('node:crypto')
const ExcelJS = require('exceljs')
const { openDatabase, generateDbKey } = require('../database/connection.cjs')
const { createApp } = require('../services/app.cjs')
const { setSetting, getSetting, can, audit } = require('../services/helpers.cjs')
const { AppError, fail, publicError } = require('../core/errors.cjs')
const { inspectBackupFile } = require('../infrastructure/backup.cjs')
const { labelsHtml, reportHtml, escapeHtml } = require('../infrastructure/print.cjs')
const { REPORT_DESIGNS, normalizeReportSpec, reportDesignLabel } = require('../core/reportTemplate.cjs')
const reportDesignKeys = REPORT_DESIGNS.map(d => d.key)
const { exportRows, csvText, xlsxBuffer, pdfHtml } = require('../infrastructure/export.cjs')

const { spawnSync } = require('node:child_process')
const { AsyncLocalStorage } = require('node:async_hooks')
const winShell=path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
const isWindows=process.platform==='win32'
// Linux dev/test boxes have no DPAPI. So the whole stack (service, e2e tests,
// the sandbox preview) still runs off Windows, secrets fall back to a
// per-installation random key file (0600) that XOR-masks the payload; the
// Windows release path is unchanged.
function linuxKeystoreKey(dir){
 fs.mkdirSync(dir,{recursive:true})
 const file=path.join(dir,'keystore-linux.key')
 try{
  const key=Buffer.from(fs.readFileSync(file,'utf8').trim(),'base64')
  if(key.length>=32) return key
 }catch{}
 const key=randomBytes(32)
 fs.writeFileSync(file,key.toString('base64'),{mode:0o600})
 try{fs.chmodSync(file,0o600)}catch{}
 return key
}
function linuxCrypt(key,data){
 const out=Buffer.alloc(data.length)
 for(let offset=0;offset<data.length;offset+=32){
  const block=Buffer.concat([key,Buffer.alloc(4)])
  block.writeUInt32BE(offset/32,28)
  const stream=createHash('sha256').update(block).digest()
  for(let i=0;i<32&&offset+i<data.length;i++) out[offset+i]=data[offset+i]^stream[i]
 }
 return out
}
function powershell(script,input=''){ 
  const command="$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; "+script
  const result=spawnSync(winShell,['-NoProfile','-NonInteractive','-STA','-Command',command],
    {input,encoding:'utf8',windowsHide:true,timeout:120000})
  if(result.status!==0) throw new Error('Windows service unavailable')
  return result.stdout.trim().replace(/^\uFEFF/,'')
}
function dpapi(bytes,operation,dir){
  if(!isWindows) return linuxCrypt(linuxKeystoreKey(dir||path.join(os.tmpdir(),'siyagha-keystore')),bytes)
  const input=bytes.toString('base64')
  return Buffer.from(powershell(
    'Add-Type -AssemblyName System.Security; $data=[Convert]::FromBase64String([Console]::In.ReadToEnd()); '+
    '$result=[Security.Cryptography.ProtectedData]::'+operation+
    '($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Convert]::ToBase64String($result)',input),'base64')
}

async function createRuntime(rootDir,phoneOrigin){
const local=new AsyncLocalStorage()
const sessions=new Map()
let host=null,dirty=false,lastAutoLocalAt=Date.now()
const backupState={running:false,lastError:null,lastAttemptAt:null}
const security=path.join(rootDir,'security')
fs.mkdirSync(security,{recursive:true})
const phones=require('./phones.cjs')(security,phoneOrigin)
async function protectSecret(text,file){
 const cipher=dpapi(Buffer.from(text),'Protect',security)
 if(!cipher.length)throw Error('Windows key protection failed')
 fs.writeFileSync(path.join(security,file),cipher,{flag:'wx'})
}
async function unprotectSecret(file){
 const f=path.join(security,file)
 return fs.existsSync(f)?dpapi(fs.readFileSync(f),'Unprotect',security).toString():null
}
async function loadOrCreateDbKey() {
  const existing = await unprotectSecret('db.key')
  if (existing) return Buffer.from(existing, 'base64')
  if(fs.existsSync(path.join(rootDir,'data','siyagha.db')))throw Error('Missing protected database key')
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

async function openHost() {
  const dataDir = path.join(rootDir, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const dbPath = path.join(dataDir, 'siyagha.db')
  if(!fs.existsSync(dbPath)&&fs.existsSync(path.join(security,'db.key')))throw Error('Database missing, recovery required')
  const dbKey = await loadOrCreateDbKey()
  const db = await openDatabase({ file: dbPath, key: dbKey })
  const appCtx = createApp({
    db,
    installationId: 'local',
    localBackupDir: path.join(rootDir, 'backups', 'local'),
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
    return host.app.backup.createAutomatic({ secret, scope: 'EXTERNAL', directory: dir, reason: reason || 'Ù†Ø³Ø®Ø© Ø®Ø§Ø±Ø¬ÙŠØ© ÙŠÙˆÙ…ÙŠØ© ØªÙ„Ù‚Ø§Ø¦ÙŠØ©' })
  }
  return host.app.backup.createAutomatic({ secret, scope: 'LOCAL', reason: reason || 'Ù†Ø³Ø®Ø© Ù…Ø­Ù„ÙŠØ© ØªÙ„Ù‚Ø§Ø¦ÙŠØ© Ø¹Ù†Ø¯ Ø§Ù„ØªØºÙŠÙŠØ±' })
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

    const externalDir = await host.db.read(q => getSetting(q, 'backup_external_dir', ''))
    if (externalDir) {
      const intervalDays = Number(await host.db.read(q => getSetting(q, 'backup_external_interval_days', '1'))) || 1
      const last = await lastVerified('EXTERNAL')
      const due = !last || (now - new Date(last).getTime() >= intervalDays * 24 * 60 * 60 * 1000)
      if (due) {
        try { await runAutoBackup('EXTERNAL') } catch (error) { backupState.lastError = { scope: 'EXTERNAL', message: error.message || 'ÙØ´Ù„Øª Ø§Ù„Ù†Ø³Ø®Ø© Ø§Ù„Ø®Ø§Ø±Ø¬ÙŠØ©' } }
      }
    }
  } catch (error) {
    backupState.lastError = { scope: 'LOCAL', message: error.message || 'ÙØ´Ù„ Ø§Ù„Ù†Ø³Ø® Ø§Ù„ØªÙ„Ù‚Ø§Ø¦ÙŠ' }
  } finally {
    backupState.running = false
  }
}
function clearSession() {
  local.getStore().userId = null; local.getStore().username = null; local.getStore().locked = false; local.getStore().lastActivity = 0
  local.getStore().unlockFailures = 0; local.getStore().unlockBlockedUntil = 0
}

async function freshLockMinutes() {
  try {
    const status = await host.app.auth.status()
    return Math.max(1, Number(status.lockMinutes) || 10)
  } catch { return 10 }
}

async function establishSession(actor) {
  local.getStore().userId = actor.id
  local.getStore().username = actor.username
  local.getStore().locked = false
  local.getStore().lastActivity = Date.now()
  local.getStore().lockMinutes = await freshLockMinutes()
  local.getStore().unlockFailures = 0
  local.getStore().unlockBlockedUntil = 0
}

async function currentState() {
  const status = await host.app.auth.status()
  if (!local.getStore().userId) return { authenticated: false, setupRequired: status.setupRequired, shopName: status.shopName, lockMinutes: status.lockMinutes }
  const actor = await host.app.auth.loadActor(local.getStore().userId)
  if (!actor) { clearSession(); return { authenticated: false, setupRequired: false, shopName: status.shopName, lockMinutes: status.lockMinutes } }
  const expired = !local.getStore().locked && local.getStore().lastActivity && Date.now() - local.getStore().lastActivity > local.getStore().lockMinutes * 60000
  if (expired) local.getStore().locked = true
  return {
    authenticated: true, locked: local.getStore().locked, actor, setupRequired: false,
    shopName: status.shopName, lockMinutes: local.getStore().lockMinutes, businessDate: host.app.ctx.date(),
  }
}

async function requireActor() {
  if (!local.getStore().userId) fail('AUTH_REQUIRED', 'Ø³Ø¬Ù‘Ù„ Ø§Ù„Ø¯Ø®ÙˆÙ„ Ù„Ù„Ù…ØªØ§Ø¨Ø¹Ø©')
  if (local.getStore().locked) fail('AUTH_REQUIRED', 'Ø§Ù„Ø¬Ù„Ø³Ø© Ù…Ù‚ÙÙ„Ø©. Ø£Ø¯Ø®Ù„ ÙƒÙ„Ù…Ø© Ø§Ù„Ù…Ø±ÙˆØ± Ù„Ù„Ù…ØªØ§Ø¨Ø¹Ø©.', { details: { locked: true } })
  const now = Date.now()
  if (local.getStore().lastActivity && now - local.getStore().lastActivity > local.getStore().lockMinutes * 60000) {
    local.getStore().locked = true
    fail('AUTH_REQUIRED', 'Ø§Ù†ØªÙ‡Øª Ù…Ø¯Ø© Ø§Ù„Ø®Ù…ÙˆÙ„. Ø£Ø¯Ø®Ù„ ÙƒÙ„Ù…Ø© Ø§Ù„Ù…Ø±ÙˆØ± Ù„Ù„Ù…ØªØ§Ø¨Ø¹Ø©.', { details: { locked: true } })
  }
  // Permissions are reloaded from the database on every request, so role
  // changes and deactivation apply to open sessions immediately.
  const actor = await host.app.auth.loadActor(local.getStore().userId)
  if (!actor) { clearSession(); fail('AUTH_REQUIRED', 'Ø§Ù„Ø­Ø³Ø§Ø¨ ØºÙŠØ± Ù…ØªØ§Ø­. Ø³Ø¬Ù‘Ù„ Ø§Ù„Ø¯Ø®ÙˆÙ„ Ù…Ù† Ø¬Ø¯ÙŠØ¯.') }
  local.getStore().lastActivity = now
  local.getStore().username = actor.username
  return actor
}

function requirePasswordRule(password) {
  if (typeof password !== 'string' || !password) fail('INVALID_INPUT', 'Ø£Ø¯Ø®Ù„ ÙƒÙ„Ù…Ø© Ø§Ù„Ù…Ø±ÙˆØ±', { field: 'password' })
}

// ---------------------------------------------------------------------------
// Channels. Every channel is explicit; there is no generic invoke bridge.
// ---------------------------------------------------------------------------

const channels = Object.create(null)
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
channel('auth:lock', {}, async () => { if (local.getStore().userId) local.getStore().locked = true; return currentState() })
// Unlocking is public by necessity: the session is locked, so the normal actor
// check would reject the request. It verifies the password of the signed-in
// user and throttles repeated wrong attempts.
channel('auth:unlock', { public: true }, async ({ input }) => {
  requirePasswordRule(input.password)
  if (!local.getStore().userId) fail('AUTH_REQUIRED', 'Ù„Ø§ ØªÙˆØ¬Ø¯ Ø¬Ù„Ø³Ø© Ù…Ù‚ÙÙ„Ø©. Ø³Ø¬Ù‘Ù„ Ø§Ù„Ø¯Ø®ÙˆÙ„ Ù…Ù† Ø¬Ø¯ÙŠØ¯.')
  if (local.getStore().unlockBlockedUntil && Date.now() < local.getStore().unlockBlockedUntil) {
    const minutes = Math.max(1, Math.ceil((local.getStore().unlockBlockedUntil - Date.now()) / 60000))
    fail('AUTH_LOCKED', `ØªÙ… Ø¥ÙŠÙ‚Ø§Ù Ù…Ø­Ø§ÙˆÙ„Ø© ÙØªØ­ Ø§Ù„Ù‚ÙÙ„ Ù…Ø¤Ù‚ØªØ§Ù‹. Ø£Ø¹Ø¯ Ø§Ù„Ù…Ø­Ø§ÙˆÙ„Ø© Ø¨Ø¹Ø¯ ${minutes} Ø¯Ù‚ÙŠÙ‚Ø©.`, { retryable: true })
  }
  try {
    await host.app.auth.verifyPasswordForUser(local.getStore().userId, String(input.password))
  } catch (error) {
    local.getStore().unlockFailures += 1
    if (local.getStore().unlockFailures >= 5) {
      local.getStore().unlockFailures = 0
      local.getStore().unlockBlockedUntil = Date.now() + 5 * 60 * 1000
    }
    throw error
  }
  local.getStore().unlockFailures = 0
  local.getStore().unlockBlockedUntil = 0
  local.getStore().locked = false
  local.getStore().lastActivity = Date.now()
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
  if (input && input.lockMinutes !== undefined) local.getStore().lockMinutes = await freshLockMinutes()
  return saved
})
channel('settings:catalog', {}, async ({ actor }) => host.app.settings.catalog(actor))
channel('settings:add-country', { mutates: true }, async ({ input, actor }) => host.app.settings.addCountry(actor, input || {}))
channel('settings:set-country-active', { mutates: true }, async ({ input, actor }) => host.app.settings.setCountryActive(actor, input || {}))
channel('settings:add-category', { mutates: true }, async ({ input, actor }) => host.app.settings.addCategory(actor, input || {}))
channel('settings:set-category-active', { mutates: true }, async ({ input, actor }) => host.app.settings.setCategoryActive(actor, input || {}))
channel('settings:add-karat', { mutates: true }, async ({ input, actor }) => host.app.settings.addKarat(actor, input || {}))
channel('settings:set-karat-active', { mutates: true }, async ({ input, actor }) => host.app.settings.setKaratActive(actor, input || {}))

const wordTypes=['all','inventory','sales','suppliers','scrap','stocktakes','operations']
channel('settings:word-templates',{},async({actor})=>{
 if(!can(actor,'identity.manage'))fail('FORBIDDEN','Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
 return host.db.read(async q=>Object.fromEntries(await Promise.all(wordTypes.map(async type=>[type,await getSetting(q,'word_name_'+type,'')]))))
})
channel('settings:word-save',{mutates:true},async({actor,input})=>{
 if(!can(actor,'identity.manage')||!wordTypes.includes(input.type))fail('FORBIDDEN','ØºÙŠØ± Ù…ØªØ§Ø­')
 if(!input.remove)await require('../infrastructure/word.cjs').open(decodeUpload(input,'.docx'))
 await host.db.tx(async q=>{
   await setSetting(q,'word_template_'+input.type,input.remove?'':input.base64)
   await setSetting(q,'word_name_'+input.type,input.remove?'':path.basename(input.name).slice(0,120))
 })
 return true
})
channel('reports:dashboard', {}, async ({ actor }) => host.app.reports.dashboard(actor))
channel('reports:generate', {}, async ({ input, actor }) => host.app.reports.generate(actor, input || {}))
channel('reports:audit', {}, async ({ input, actor }) => host.app.reports.auditLogs(actor, input || {}))
channel('reports:daily-close', { mutates: true }, async ({ input, actor }) => host.app.reports.dailyClose(actor, input || {}))
channel('reports:closings', {}, async ({ actor }) => host.app.reports.closings(actor))
channel('reports:export', {}, async ({ input, actor }) => exportReport(actor, input || {}))
channel('reports:template', {}, async ({ input, actor }) => {
  if (!can(actor, 'identity.manage')) fail('FORBIDDEN', 'Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
  const key = String((input || {}).key || '')
  if (!reportDesignKeys.includes(key)) fail('INVALID_INPUT', 'Ù†ÙˆØ¹ ØªÙ‚Ø±ÙŠØ± ØºÙŠØ± Ù…Ø¹Ø±ÙˆÙ', { field: 'key' })
  const raw = await host.db.read(async q => getSetting(q, 'report_tpl_' + key, ''))
  let spec = null
  try { spec = raw ? JSON.parse(raw) : null } catch { spec = null }
  return { key, label: reportDesignLabel(key), spec }
})
channel('reports:save-template', { mutates: true }, async ({ input, actor }) => {
  if (!can(actor, 'identity.manage')) fail('FORBIDDEN', 'Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
  const key = String((input || {}).key || '')
  if (!reportDesignKeys.includes(key)) fail('INVALID_INPUT', 'Ù†ÙˆØ¹ ØªÙ‚Ø±ÙŠØ± ØºÙŠØ± Ù…Ø¹Ø±ÙˆÙ', { field: 'key' })
  if (!(input || {}).remove) normalizeReportSpec(input.spec || {})
  return host.db.tx(async q => {
    if ((input || {}).remove) {
      await setSetting(q, 'report_tpl_' + key, '')
    } else {
      await setSetting(q, 'report_tpl_' + key, JSON.stringify(normalizeReportSpec(input.spec || {})))
    }
    await audit(q, host.app.ctx, { actorId: actor.id, action: 'REPORT_TEMPLATE_SAVED', entityType: 'report_template', entityId: key, after: { remove: Boolean((input || {}).remove) } })
    return true
  })
})
channel('reports:template-preview', {}, async ({ input, actor }) => {
  if (!can(actor, 'identity.manage')) fail('FORBIDDEN', 'Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
  const payload = input || {}
  const key = String(payload.key || '')
  if (!reportDesignKeys.includes(key)) fail('INVALID_INPUT', 'Ù†ÙˆØ¹ ØªÙ‚Ø±ÙŠØ± ØºÙŠØ± Ù…Ø¹Ø±ÙˆÙ', { field: 'key' })
  const report = await host.app.reports.generate(actor, { report: key, ...(payload.filters || {}) })
  const identity = await host.db.read(async q => ({ shopName: await getSetting(q, 'shop_name', 'Ù…Ø­Ù„ Ø§Ù„ØµÙŠØ§ØºØ©'), logoDataUrl: await getSetting(q, 'logo_data_url', '') }))
  const spec = normalizeReportSpec(payload.spec || {})
  const html = reportHtml(report, { ...identity, generatedAt: new Date().toISOString() }, spec)
  return { html, paper: spec.paper, orientation: spec.orientation, label: reportDesignLabel(key) }
})

channel('inventory:list', {}, async ({ input, actor }) => host.app.inventory.list(actor, input || {}))
channel('inventory:get', {}, async ({ input, actor }) => host.app.inventory.getItem(actor, input || {}))
channel('inventory:void', { mutates: true }, async ({ input, actor }) => host.app.inventory.voidItem(actor, input || {}))
channel('inventory:adjust', { mutates: true }, async ({ input, actor }) => host.app.inventory.adjustWeight(actor, input || {}))
channel('inventory:print-card', {}, async ({ input, actor }) => host.app.inventory.printCard(actor, input || {}))
channel('barcode:resolve', {}, async ({ input, actor }) => host.app.inventory.resolve(actor, input || {}))

channel('suppliers:list', {}, async ({ input, actor }) => host.app.suppliers.list(actor, input || {}))
channel('suppliers:save', { mutates: true }, async ({ input, actor }) => host.app.suppliers.save(actor, input || {}))
channel('suppliers:set-active', { mutates: true }, async ({ input, actor }) => host.app.suppliers.setActive(actor, input || {}))
channel('suppliers:statement', {}, async ({ input, actor }) => host.app.suppliers.statement(actor, input || {}))
channel('suppliers:opening', { mutates: true }, async ({ input, actor }) => host.app.suppliers.opening(actor, input || {}))
channel('customers:list', {}, async ({ input, actor }) => host.app.customers.list(actor, input || {}))
channel('customers:save', { mutates: true }, async ({ input, actor }) => host.app.customers.save(actor, input || {}))
channel('customers:set-active', { mutates: true }, async ({ input, actor }) => host.app.customers.setActive(actor, input || {}))
channel('customers:history', {}, async ({ input, actor }) => host.app.customers.history(actor, input || {}))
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
channel('receiving:pick-import', {}, async ({input,actor}) => pickImport(input,actor))

channel('sales:post', { mutates: true }, async ({ input, actor }) => host.app.sales.post(actor, input || {}))
channel('sales:list', {}, async ({ input, actor }) => host.app.sales.list(actor, input || {}))
channel('sales:get', {}, async ({ input, actor }) => host.app.sales.get(actor, input || {}))
channel('sales:status', {}, async ({ input, actor }) => host.app.sales.statusByKey(actor, input || {}))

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
 const data=await host.app.access.overview(actor)
 for(const user of data.users)user.phone=phones.status(user.id)
 return {...data,phoneOrigin:phones.origin,phoneNetwork:actor.roleCodes.includes('owner')?phones.network?.status():undefined}
})
channel('access:phone', {}, async ({actor,input})=>{
 if(!actor.roleCodes.includes('owner')||!actor.permissions.includes('access.manage'))fail('FORBIDDEN','Ø§Ù„Ø±Ø¨Ø· Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
 if(phones.network&&['trust','disable','refresh'].includes(input.action)){
   return phones.network.refresh(input.action,input.networkId)
 }
 if(phones.network&&input.action==='certificate'){
   const base64=phones.network.publicCA()
   if(!base64)fail('INVALID_INPUT','Ø®Ø¯Ù…Ø© Ø§Ù„Ù‡Ø§ØªÙ Ù…ØªÙˆÙ‚ÙØ©')
   return {download:base64,filePath:'Siyagha-CA.crt'}
 }
 const id=String(input.userId||'')
 if(input.action==='revoke'){phones.revoke(id);return true}
 const user=await host.app.auth.loadActor(id)
 if(!isSeller(user))fail('FORBIDDEN','Ø§Ø®ØªØ± Ø­Ø³Ø§Ø¨ Ø¨Ø§Ø¦Ø¹ ÙØ¹Ù‘Ø§Ù„Ù‹Ø§ Ø¨ØµÙ„Ø§Ø­ÙŠØ§Øª Ø§Ù„Ø¨ÙŠØ¹ ÙÙ‚Ø·')
 if(input.action==='status')return phones.status(id)
 if(input.action!=='invite')fail('INVALID_INPUT','Ø¥Ø¬Ø±Ø§Ø¡ ØºÙŠØ± Ù…Ø¹Ø±ÙˆÙ')
 return phones.invite(id,user.username)
})
channel('access:create-user', { mutates: true }, async ({ input, actor }) => host.app.access.createUser(actor, input || {}))
channel('access:update-user', { mutates: true }, async ({ input, actor }) => {
 const user=await host.app.access.updateUser(actor,input||{})
 if(!user.active||!isSeller(await host.app.auth.loadActor(user.id)))phones.revoke(user.id)
 return user
})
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

channel('invoices:list', {}, async ({ actor }) => host.app.invoices.listTemplates(actor))
channel('invoices:save-template', { mutates: true }, async ({ input, actor }) => host.app.invoices.saveTemplate(actor, input || {}))
channel('invoices:upload-template', { mutates: true }, async ({ input, actor }) => host.app.invoices.uploadTemplate(actor, input || {}))
channel('invoices:set-default', { mutates: true }, async ({ input, actor }) => host.app.invoices.setDefault(actor, input || {}))
channel('invoices:delete-template', { mutates: true }, async ({ input, actor }) => host.app.invoices.deleteTemplate(actor, input || {}))
channel('invoices:render', {}, async ({ input, actor }) => host.app.invoices.render(actor, input || {}))
channel('invoices:preview', {}, async ({ input, actor }) => host.app.invoices.preview(actor, input || {}))
channel('invoices:sample', {}, async ({ input, actor }) => host.app.invoices.sample(actor, input || {}))

channel('backup:history', {}, async ({ actor }) => host.app.backup.history(actor, {}))
channel('backup:auto-status', {}, async ({ actor }) => autoStatus(actor))
channel('backup:create', {}, async ({ input, actor }) => createBackupFromUi(actor, input || {}))
channel('backup:verify', {}, async ({ input, actor }) => {
  const file = resolveToken(input.token, 'backup');
  return host.app.backup.verify(actor, { file, secret: String(input.secret || '') })
})
channel('backup:pick-file', {public:true}, async ({input}) => pickBackupFile(input))
channel('backup:choose-dir', {}, async () => pickDirectory('Ø§Ø®ØªØ± Ù…Ø¬Ù„Ø¯ Ø§Ù„Ø­ÙØ¸'))
channel('backup:set-external-dir', {}, async ({ actor }) => setExternalDir(actor))
channel('backup:clear-external-dir', {}, async ({ actor }) => {
  if (!can(actor, 'backup.manage')) fail('FORBIDDEN', 'Ù‡Ø°Ø§ Ø§Ù„Ø¥Ø¬Ø±Ø§Ø¡ Ù…ØªØ§Ø­ Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
  await host.db.tx(q => setSetting(q, 'backup_external_dir', ''))
  return { externalDir: null }
})
channel('backup:reveal-secret', {}, async ({ input, actor }) => {
  if (!can(actor, 'backup.manage')) fail('FORBIDDEN', 'Ù‡Ø°Ø§ Ø§Ù„Ø¥Ø¬Ø±Ø§Ø¡ Ù…ØªØ§Ø­ Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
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
function rememberToken(kind, value) {
  const token = randomUUID()
  local.getStore().tokens.set(token, { kind, value })
  return token
}

function resolveToken(token, kind) {
  const entry = local.getStore().tokens.get(String(token || ''))
  if (!entry || entry.kind !== kind) fail('INVALID_INPUT', 'Ø§Ù†ØªÙ‡Øª ØµÙ„Ø§Ø­ÙŠØ© Ø§Ù„Ø§Ø®ØªÙŠØ§Ø±. Ø£Ø¹Ø¯ Ø§Ø®ØªÙŠØ§Ø± Ø§Ù„Ù…Ù„Ù Ø£Ùˆ Ø§Ù„Ù…Ø¬Ù„Ø¯.', { field: 'token' })
  return entry.value
}


async function pickBackupFile(input) {
  const status=await host.app.auth.status()
  if(!status.setupRequired && !can(await requireActor(),'backup.manage'))fail('FORBIDDEN','Ù‡Ø°Ø§ Ø§Ù„Ø¥Ø¬Ø±Ø§Ø¡ Ù…ØªØ§Ø­ Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
  const dir=path.join(rootDir,'imports')
  fs.mkdirSync(dir,{recursive:true})
  const file=path.join(dir,randomUUID()+'.sgbak')
  fs.writeFileSync(file,decodeUpload(input,'.sgbak'),{flag:'wx'})
  return {token:rememberToken('backup',file),fileName:path.basename(input.name),canceled:false}
}
async function pickDirectory(){
  if(!can(await requireActor(),'backup.manage'))fail('FORBIDDEN','Ù‡Ø°Ø§ Ø§Ù„Ø¥Ø¬Ø±Ø§Ø¡ Ù…ØªØ§Ø­ Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
  // Linux sandbox: no folder picker, remember a fixed directory inside the
  // data dir so the external-backup flow stays usable headless.
  if(process.platform!=='win32'){
    const dir=path.join(rootDir,'external-backups')
    fs.mkdirSync(dir,{recursive:true})
    return {canceled:false,token:rememberToken('dir',dir),dirName:path.basename(dir)}
  }
  const dir=powershell("Add-Type -AssemblyName System.Windows.Forms; $d=New-Object Windows.Forms.FolderBrowserDialog; if($d.ShowDialog() -eq 'OK'){$d.SelectedPath}")
  if(!dir)return {canceled:true}
  return {canceled:false,token:rememberToken('dir',dir),dirName:path.basename(dir)}
}
async function setExternalDir(actor) {
  if (!can(actor, 'backup.manage')) fail('FORBIDDEN', 'Ù‡Ø°Ø§ Ø§Ù„Ø¥Ø¬Ø±Ø§Ø¡ Ù…ØªØ§Ø­ Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
  const picked = await pickDirectory('Ø§Ø®ØªØ± Ù…Ø¬Ù„Ø¯ Ø§Ù„Ù†Ø³Ø® Ø§Ù„Ø®Ø§Ø±Ø¬ÙŠ (ÙˆØ³ÙŠØ· ÙŠÙÙØµÙ„ Ø¨Ø¹Ø¯ Ø§Ù„Ù†Ø³Ø®)')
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
  if (!can(actor, 'backup.manage')) fail('FORBIDDEN', 'Ù‡Ø°Ø§ Ø§Ù„Ø¥Ø¬Ø±Ø§Ø¡ Ù…ØªØ§Ø­ Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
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
  if (!can(actor, 'backup.manage')) fail('FORBIDDEN', 'Ù‡Ø°Ø§ Ø§Ù„Ø¥Ø¬Ø© Ù…ØªØ§Ø­ Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
  const requestedScope = ['LOCAL', 'EXTERNAL', 'MANUAL'].includes(input.scope) ? input.scope : 'LOCAL'
  let directory = null
  if (input.dirToken) directory = resolveToken(input.dirToken, 'dir')
  if (input.pickDirectory) {
    const picked = await pickDirectory('Ø§Ø®ØªØ± Ù…Ø¬Ù„Ø¯ Ø­ÙØ¸ Ø§Ù„Ù†Ø³Ø®Ø© Ø§Ù„Ø§Ø­ØªÙŠØ§Ø·ÙŠØ©')
    if (picked.canceled) return { canceled: true }
    directory = resolveToken(picked.token, 'dir')
  }
  if (requestedScope === 'EXTERNAL' && !directory) directory = await host.db.read(q => getSetting(q, 'backup_external_dir', ''))
  if (requestedScope === 'LOCAL') directory = host.app.ctx.localBackupDir
  if (requestedScope === 'EXTERNAL' && !directory) fail('INVALID_INPUT', 'Ø­Ø¯Ù‘Ø¯ Ù…Ø¬Ù„Ø¯ Ø§Ù„Ù†Ø³Ø® Ø§Ù„Ø®Ø§Ø±Ø¬ÙŠ Ø£ÙˆÙ„Ø§Ù‹', { field: 'directory' })
  if (requestedScope === 'MANUAL' && !directory) fail('INVALID_INPUT', 'Ø§Ø®ØªØ± Ù…Ø¬Ù„Ø¯ Ø§Ù„Ø­ÙØ¸', { field: 'directory' })
  const secret = input.useRecovery ? await recoverySecret() : String(input.secret || '')
  if (!input.useRecovery && secret.length < 8) fail('INVALID_INPUT', 'Ø³Ø± Ø§Ù„Ø§Ø³ØªØ±Ø¯Ø§Ø¯ ÙŠØ¬Ø¨ Ø£Ù† ÙŠÙƒÙˆÙ† 8 Ù…Ø­Ø§Ø±Ù Ø¹Ù„Ù‰ Ø§Ù„Ø£Ù‚Ù„', { field: 'secret' })
  const result = await host.app.backup.create(actor, { scope: requestedScope, secret, directory, reason: input.reason || 'Ù†Ø³Ø®Ø© ÙŠØ¯ÙˆÙŠØ© Ù…Ù† Ø´Ø§Ø´Ø© Ø§Ù„Ø­Ù…Ø§ÙŠØ©' })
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
  if (!status.setupRequired) fail('FORBIDDEN', 'Ø§Ù„Ø§Ø³ØªØ¹Ø§Ø¯Ø© Ù‚Ø¨Ù„ Ø§Ù„Ø¯Ø®ÙˆÙ„ Ù…ØªØ§Ø­Ø© ÙÙ‚Ø· Ø¹Ù†Ø¯ Ø§Ù„Ø¥Ø¹Ø¯Ø§Ø¯ Ø§Ù„Ø£ÙˆÙ„. Ø³Ø¬Ù‘Ù„ Ø§Ù„Ø¯Ø®ÙˆÙ„ Ø«Ù… Ø§Ø³ØªØ¹Ø¯ Ù…Ù† Ø´Ø§Ø´Ø© Ø§Ù„Ø­Ù…Ø§ÙŠØ©.')
  const file = resolveToken(input.token, 'backup')
  const result = await inspectBackupFile({ file, secret: String(input.secret || '') })
  return { valid: true, header: publicHeader(result.header), summary: result.summary }
}

async function initialRestoreBackup(input) {
  const status = await host.app.auth.status()
  if (!status.setupRequired) fail('FORBIDDEN', 'Ø§Ù„Ø§Ø³ØªØ¹Ø§Ø¯Ø© Ù‚Ø¨Ù„ Ø§Ù„Ø¯Ø®ÙˆÙ„ Ù…ØªØ§Ø­Ø© ÙÙ‚Ø· Ø¹Ù†Ø¯ Ø§Ù„Ø¥Ø¹Ø¯Ø§Ø¯ Ø§Ù„Ø£ÙˆÙ„. Ø³Ø¬Ù‘Ù„ Ø§Ù„Ø¯Ø®ÙˆÙ„ Ø«Ù… Ø§Ø³ØªØ¹Ø¯ Ù…Ù† Ø´Ø§Ø´Ø© Ø§Ù„Ø­Ù…Ø§ÙŠØ©.')
  const file = resolveToken(input.token, 'backup')
  const secret = String(input.secret || '')
  const result = await inspectBackupFile({ file, secret })
  if (input.confirmText !== 'Ø§Ø³ØªØ¹Ø§Ø¯Ø©') fail('INVALID_INPUT', 'Ø§ÙƒØªØ¨ ÙƒÙ„Ù…Ø© Â«Ø§Ø³ØªØ¹Ø§Ø¯Ø©Â» Ù„ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø§Ø³ØªØ¨Ø¯Ø§Ù„', { field: 'confirmText' })
  return swapRestoredDatabase({ file, secret, header: publicHeader(result.header), summary: result.summary, actorId: null })
}

// Shared extract â†’ safety copy â†’ atomic swap â†’ reopen â†’ sanity check â†’ rollback path.
async function swapRestoredDatabase({ file, secret, header, summary, actorId }) {
  const dbPath = host.dbPath
  const dbKey = host.dbKey
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const safetyDir = path.join(rootDir, 'backups', 'pre-restore')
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
      throw new AppError('BACKUP_INVALID', 'ÙØ´Ù„ Ø§Ù„ØªØ­Ù‚Ù‚ Ø¨Ø¹Ø¯ Ø§Ù„Ø§Ø³ØªØ¹Ø§Ø¯Ø©Ø› Ø£ÙØ¹ÙŠØ¯Øª Ù‚Ø§Ø¹Ø¯Ø© Ø§Ù„Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø³Ø§Ø¨Ù‚Ø©.')
    }
    fs.rmSync(dbPath + '.previous', { force: true })
    oldMoved = false
    // 4) Record the maintenance event in the restored database and require a fresh login.
    await host.app.backup.recordRestore(actorId, { backupId: header.backupId, source: file, currentSummary: null, newSummary: summary || null })
    try { fs.rmSync(restoreStage, { force: true }) } catch { /* ignore */ }
    clearSession()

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
    throw new AppError('IO_ERROR', 'ØªØ¹Ø°Ù‘Ø±Øª Ø§Ù„Ø§Ø³ØªØ¹Ø§Ø¯Ø©: ' + (error.message || 'Ø®Ø·Ø£ ØºÙŠØ± Ù…ØªÙˆÙ‚Ø¹'), { cause: error })
  }
}

async function restoreFromBackup(actor, input) {
  if (!can(actor, 'backup.manage')) fail('FORBIDDEN', 'Ù‡Ø°Ø§ Ø§Ù„Ø¥Ø¬Ø±Ø§Ø¡ Ù…ØªØ§Ø­ Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
  const file = resolveToken(input.token, 'backup')
  const secret = String(input.secret || '')
  // Verify the package and re-authenticate before touching the live database.
  const preview = await host.app.backup.restorePreview(actor, { file, secret, reauthPassword: input.reauthPassword })
  if (input.confirmText !== 'Ø§Ø³ØªØ¹Ø§Ø¯Ø©') fail('INVALID_INPUT', 'Ø§ÙƒØªØ¨ ÙƒÙ„Ù…Ø© Â«Ø§Ø³ØªØ¹Ø§Ø¯Ø©Â» Ù„ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø§Ø³ØªØ¨Ø¯Ø§Ù„', { field: 'confirmText' })
  return swapRestoredDatabase({ file, secret, header: preview.header, summary: preview.summary, actorId: actor.id })
}

// ---------------------------------------------------------------------------
// Report export (CSV / XLSX / PDF) â€” dialog and files live only in main
// ---------------------------------------------------------------------------

async function exportReport(actor, input) {
  const reportType = String(input.report || input.type || '')
  // The statement of a supplier is readable by whoever may see the supplier
  // debts, so it exports for them too; every other report stays owner-only.
  const isStatement = reportType === 'supplierStatement'
  if (!can(actor, 'reports.export') && !(isStatement && can(actor, 'suppliers.view'))) {
    fail('FORBIDDEN', isStatement ? 'ØªØµØ¯ÙŠØ± ÙƒØ´Ù Ø§Ù„Ø­Ø³Ø§Ø¨ Ù…ØªØ§Ø­ Ù„Ù…Ù† ÙŠÙ…Ù„Ùƒ ØµÙ„Ø§Ø­ÙŠØ© Ø¹Ø±Ø¶ Ø¯ÙŠÙˆÙ† Ø§Ù„Ù…ÙˆØ±Ø¯ÙŠÙ†' : 'ØªØµØ¯ÙŠØ± Ø§Ù„ØªÙ‚Ø§Ø±ÙŠØ± Ù…ØªØ§Ø­ Ù„Ù„Ù…Ø§Ù„Ùƒ ÙÙ‚Ø·')
  }
  const report = await host.app.reports.generate(actor, input)
  const format = ['docx','csv', 'xlsx', 'pdf'].includes(input.format) ? input.format : 'xlsx'
  const dateLabel = report.meta && report.meta.businessDate ? report.meta.businessDate : host.app.ctx.date()
  const baseName = report.fileBase || `ØªÙ‚Ø±ÙŠØ±-${report.type}-${dateLabel}`

  const filePath=baseName+'.'+format
  let content
  if(format==='docx'){
   const [custom,general,shop,logo]=await host.db.read(q=>Promise.all(['word_template_'+report.type,'word_template_all','shop_name','logo_data_url'].map(k=>getSetting(q,k,''))))
   const template=custom||general
   const bytes=template?Buffer.from(template,'base64'):fs.readFileSync(path.join(__dirname,'../public/Siyagha-Template.docx'))
   content=await require('../infrastructure/word.cjs').render(bytes,report,shop,dateLabel,logo)
  } else if (format === 'csv') {
    content=csvText(report)
  } else if (format === 'xlsx') {
    content=await xlsxBuffer(report)
  } else {
    const identity = await host.db.read(async q => ({ shopName: await getSetting(q, 'shop_name', 'Ù…Ø­Ù„ Ø§Ù„ØµÙŠØ§ØºØ©'), logoDataUrl: await getSetting(q, 'logo_data_url', ''), savedSpec: await getSetting(q, 'report_tpl_' + report.type, '') }))
    let savedSpec = null
    try { savedSpec = identity.savedSpec ? JSON.parse(identity.savedSpec) : null } catch { savedSpec = null }
    const html = pdfHtml(report, { generatedAt: new Date().toISOString(), shopName: identity.shopName, logoDataUrl: identity.logoDataUrl }, savedSpec ? normalizeReportSpec(savedSpec) : null)

    return {printHtml:html,format,filePath,rows:exportRows(report).length}
  }
  return {filePath,download:Buffer.from(content).toString('base64'),format,rows:exportRows(report).length}
}
function decodeUpload(input,ext){
 if(typeof input.name!=='string'||!input.name.toLowerCase().endsWith(ext)||typeof input.base64!=='string'||!input.base64)fail('INVALID_INPUT','Ù…Ù„Ù ØºÙŠØ± ØµØ§Ù„Ø­')
 return Buffer.from(input.base64,'base64')
}
async function pickImport(input,actor){
 if(!can(actor,'receipt.create'))fail('FORBIDDEN','Ù„Ø§ ØªÙ…Ù„Ùƒ ØµÙ„Ø§Ø­ÙŠØ© Ø§Ù„Ø§Ø³ØªÙŠØ±Ø§Ø¯')
 const file=path.basename(String(input.name||''))
  try {
    const karatRows = await host.db.read(q => q.all('SELECT karat FROM karats WHERE active = 1 ORDER BY sort_order, karat'))
    const activeKarats = karatRows.map(r => Number(r.karat)).filter(Number.isFinite)
    if (!activeKarats.length) activeKarats.push(21, 24)
    const book = new ExcelJS.Workbook()
    await book.xlsx.load(decodeUpload(input,'.xlsx'))
    if (!book.worksheets.length) fail('INVALID_INPUT', 'Ø§Ù„Ù…Ù„Ù Ù„Ø§ ÙŠØ­ØªÙˆÙŠ Ø£ÙˆØ±Ø§Ù‚ Ø¹Ù…Ù„')
    const sheet = book.worksheets[0]
    const rows = []
    const errors = []
    let headerSeen = false
    sheet.eachRow((row, rowNo) => {
      const values = Array.isArray(row.values) ? row.values.slice(1) : []
      if (values.every(v => v === null || v === undefined || v === '')) return
      const first = String(values[0] ?? '').trim()
      if (!headerSeen && rowNo === 1 && /Ø¨Ø§Ø±ÙƒÙˆØ¯|barcode|Ø±Ù…Ø²/i.test(first + ' ' + String(values[1] ?? ''))) { headerSeen = true; return }
      const cellText = v => {
        if (v === null || v === undefined) return ''
        if (typeof v === 'number') return String(Math.round(v * 1e6) / 1e6)
        if (typeof v === 'object') fail('INVALID_INPUT','Ø§Ø³ØªØ®Ø¯Ù… Ù‚ÙŠÙ…Ø§Ù‹ Ù…Ø¨Ø§Ø´Ø±Ø© Ø¯ÙˆÙ† ØµÙŠØº')
        return String(v).trim()
      }
      const barcode = cellText(values[0]).replace(/^'/, '')
      const karatText = cellText(values[1])
      const grossText = cellText(values[2])
      const otherText = cellText(values[3]) || '0'
      const karat = Number(karatText)
      const problems = []
      if (!grossText) problems.push('Ø§Ù„ÙˆØ²Ù† Ø§Ù„Ø¥Ø¬Ù…Ø§Ù„ÙŠ Ù…ÙÙ‚ÙˆØ¯')
      if (!activeKarats.includes(karat)) problems.push('Ø§Ù„Ø¹ÙŠØ§Ø± ' + (karat || karatText) + ' ØºÙŠØ± Ù…ÙØ¹Ù‘Ù„ ÙÙŠ Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª Ø§Ù„Ø¹ÙŠØ§Ø±Ø§Øª')
      if (barcode && !/^[A-Za-z0-9._-]{1,48}$/.test(barcode)) problems.push('Ø§Ù„Ø¨Ø§Ø±ÙƒÙˆØ¯ Ø§Ù„Ø®Ø§Ø±Ø¬ÙŠ ÙŠØ­ØªÙˆÙŠ Ù…Ø­Ø§Ø±Ù ØºÙŠØ± Ù…Ø³Ù…ÙˆØ­Ø©')
      if (problems.length) errors.push({ rowNo, message: problems.join('Ø› '), raw: [barcode, karatText, grossText, otherText] })
      else rows.push({ rowNo, externalBarcode: barcode || null, karat, grossText, otherText })
    })
    if (!rows.length && !errors.length) fail('INVALID_INPUT', 'Ø§Ù„Ù…Ù„Ù ÙØ§Ø±Øº')
    return { canceled: false, fileName: path.basename(file), rows, errors: errors.slice(0, 100) }
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('INVALID_INPUT', 'ØªØ¹Ø°Ù‘Ø±Øª Ù‚Ø±Ø§Ø¡Ø© Ù…Ù„Ù Excel. ØªØ£ÙƒØ¯ Ø£Ù† Ø§Ù„Ø£Ø¹Ù…Ø¯Ø©: Ø§Ù„Ø¨Ø§Ø±ÙƒÙˆØ¯ØŒ Ø§Ù„Ø¹ÙŠØ§Ø±ØŒ Ø§Ù„Ø¥Ø¬Ù…Ø§Ù„ÙŠ (Øº)ØŒ ØºÙŠØ± Ø§Ù„Ø°Ù‡Ø¨ (Øº).', { cause: error })
  }
}

async function printBatch(actor,batchId){
 const {jobs}=await host.app.labels.getBatch(actor,{batchId})
 if(!jobs?.length)fail('INVALID_INPUT','Ù„Ø§ ØªÙˆØ¬Ø¯ Ù…Ù„ØµÙ‚Ø§Øª ÙÙŠ Ø§Ù„Ù…Ù‡Ù…Ø©')
 return {printHtml:labelsHtml(jobs),printed:false,preview:true,batchId,message:'ÙÙØªØ­ Ø­ÙˆØ§Ø± Ø§Ù„Ø·Ø¨Ø§Ø¹Ø©. Ø£ÙƒÙ‘Ø¯ Ø§Ù„Ø·Ø¨Ø§Ø¹Ø© Ø¨Ø¹Ø¯ Ø®Ø±ÙˆØ¬ Ø§Ù„Ù…Ù„ØµÙ‚Ø§Øª.'}
}
let queue=Promise.resolve()
function enqueue(task){
 const result=queue.then(task)
 queue=result.catch(()=>{})
 return result
}
const phoneChannels=new Set(['auth:session','auth:login','auth:logout','auth:lock','auth:unlock','auth:change-password','settings:public','barcode:resolve','sales:list','sales:get','sales:post','sales:status'])
function isSeller(actor){
 return actor?.roleCodes?.includes('seller')&&actor.roleCodes.length===1&&actor.permissions.every(p=>['inventory.view','sales.create','sales.viewOwn'].includes(p))
}
function issue(mobile=false,device=null){
 const id=randomBytes(32).toString('hex')
 sessions.set(id,{mobile,username:null,userId:null,locked:false,lastActivity:0,lockMinutes:10,unlockFailures:0,unlockBlockedUntil:0,tokens:new Map(),touched:Date.now()})
 sessions.get(id).device=device
 return id
}
function expire(id){
 const session=sessions.get(id)
 if(session)for(const entry of session.tokens.values())if(entry.kind==='backup')fs.rmSync(entry.value,{force:true})
 sessions.delete(id)
}
function invoke(id,name,input={}){
 return enqueue(async()=>{
  const state=sessions.get(id)
  if(!state)return {ok:false,error:{code:'AUTH_REQUIRED',message:'Ø§Ù†ØªÙ‡Øª Ø§Ù„Ø¬Ù„Ø³Ø©'}}
  return local.run(state,async()=>{
   try{
    state.touched=Date.now()
    const def=Object.hasOwn(channels,name)?channels[name]:null
    if(!def||(state.mobile&&!phoneChannels.has(name)))fail('FORBIDDEN','Ø§Ù„Ø¥Ø¬Ø±Ø§Ø¡ ØºÙŠØ± Ù…ØªØ§Ø­')
    if(!input||typeof input!=='object'||Array.isArray(input))fail('INVALID_INPUT','Ø·Ù„Ø¨ ØºÙŠØ± ØµØ§Ù„Ø­')
    const device=state.mobile?phones.lookup(state.device):null
    if(state.mobile){
      if(!device||!isSeller(await host.app.auth.loadActor(device.id))){
        clearSession();fail('FORBIDDEN','Ø£ÙÙ„ØºÙŠ Ø±Ø¨Ø· Ù‡Ø°Ø§ Ø§Ù„Ù‡Ø§ØªÙ. Ø§Ø·Ù„Ø¨ Ø±Ù…Ø²Ù‹Ø§ Ø¬Ø¯ÙŠØ¯Ù‹Ø§ Ù…Ù† Ø§Ù„Ù…Ø§Ù„Ùƒ.')
      }
      if(name==='auth:login'&&String(input.username||'').trim().toLowerCase()!==device.username)
        fail('FORBIDDEN','Ø§Ø³ØªØ®Ø¯Ù… Ø­Ø³Ø§Ø¨ Ø§Ù„Ø¨Ø§Ø¦Ø¹ Ø§Ù„Ù…Ø±ØªØ¨Ø· Ø¨Ù‡Ø°Ø§ Ø§Ù„Ù‡Ø§ØªÙ')
      phones.seen(state.device)
    }
    const actor=def.public?null:await requireActor()
    if(state.mobile&&actor&&(!isSeller(actor)||actor.id!==device.id)){clearSession();fail('AUTH_REQUIRED','Ø­Ø³Ø§Ø¨ Ø§Ù„Ø¨Ø§Ø¦Ø¹ Ù…Ø·Ù„ÙˆØ¨')}
    const data=await def.run({input,actor})
    if(state.mobile&&data?.actor&&(!isSeller(data.actor)||data.actor.id!==device.id)){clearSession();fail('AUTH_REQUIRED','Ø§Ø³ØªØ®Ø¯Ù… Ø­Ø³Ø§Ø¨ Ø§Ù„Ø¨Ø§Ø¦Ø¹')}
    if(state.mobile&&name==='auth:session')data.pairedUsername=device.username
    if(state.mobile&&name==='auth:session'&&data?.setupRequired)fail('FORBIDDEN','Ø£ÙƒÙ…Ù„ Ø¥Ø¹Ø¯Ø§Ø¯ Ø§Ù„Ù…Ø­Ù„ Ù…Ù† Ø§Ù„Ø­Ø§Ø³ÙˆØ¨')
    if((def.mutates||['auth:setup','auth:change-password','backup:set-external-dir','backup:clear-external-dir'].includes(name))&&data!=null)dirty=true
    if(data?.restored){phones.reset();for(const key of [...sessions.keys()])expire(key)}
    if(name==='auth:logout'){
      for(const entry of state.tokens.values())if(entry.kind==='backup')fs.rmSync(entry.value,{force:true})
      state.tokens.clear()
    }
    return {ok:true,data}
   }catch(e){return {ok:false,error:publicError(e)}}
  })
 })
}
await openHost()
const timer=setInterval(()=>enqueue(async()=>{
 for(const [key,state] of sessions)if(Date.now()-state.touched>86400000)expire(key)
 await backupTick()
}),60000)
timer.unref()
return {invoke,issue,phones,valid:(id,device)=>sessions.has(id)&&(!sessions.get(id).mobile||sessions.get(id).device===device),seedPrototype:()=>enqueue(async()=>{
 const result=await require('./seed-prototype.cjs').seed(host.db)
 if(!result.alreadyLoaded)dirty=true
 return result
}),close:()=>enqueue(async()=>{
 clearInterval(timer)
 for(const key of [...sessions.keys()])expire(key)
 await backupTick({force:true})
 await closeHost()
 if(backupState.lastError)throw Error(backupState.lastError.message)
})}
}
module.exports={createRuntime,dpapi}
