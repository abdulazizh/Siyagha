'use strict'
// ---------------------------------------------------------------------------
// Sandbox launcher (branch: linux-sandbox)
// يشغّل خدمة صياغة الحقيقية كما هي، مع فروق بيئة العرض فقط:
//   - البيانات داخل المستودع في .sandbox-data (بدل LOCALAPPDATA على Windows)
//   - منفذ 47831 على loopback كما في التطبيق الأصلي
//   - تجاوز بوابة التراخيص (خدمة التراخيص ليست منشورة في بيئة العرض)
// التطبيق نفسه (server/http.cjs, runtime.cjs...) يعمل بكوده الأصلي.
// ---------------------------------------------------------------------------
const path = require('node:path')
const fs = require('node:fs')
const { launch } = require('../server/http.cjs')

const rootDir = process.env.SIYAGHA_DATA_DIR || path.join(__dirname, '..', '.sandbox-data')
fs.mkdirSync(rootDir, { recursive: true })
const port = Number(process.env.SIYAGHA_PORT) || 47831

async function start() {
  const service = await launch({
    rootDir,
    port,
    license: {
      allowed: async () => true,
      activate: async key => ({ valid: false, reason: 'الترخيص مُتجاوَز في بيئة العرض فقط' }),
    },
  })
  console.log('Siyagha (linux-sandbox) | ' + service.url + ' | data: ' + rootDir)
  const stop = async () => {
    try { await service.close(); console.log('Stopped.') }
    catch (e) { console.error('Backup or shutdown failed:', e.message); process.exitCode = 1 }
  }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
}
start().catch(e => {
  console.error(e.code === 'EADDRINUSE' ? 'The port is busy. Check whether Siyagha is running.' : e.message)
  process.exitCode = 1
})
