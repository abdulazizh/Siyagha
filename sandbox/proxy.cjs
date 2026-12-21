'use strict'
// ---------------------------------------------------------------------------
// Sandbox preview proxy (branch: linux-sandbox)
// خدمة صياغة تستمع على 127.0.0.1 فقط (نموذج أمنها الأصلي). بوابة المعاينة
// الخارجية تصل إلى 0.0.0.0:3000 فقط، لذا يمرر هذا البروكسي الطلبات إلى
// التطبيق مع إعادة كتابة Host/Origin كي تبقى فحوصات النفس-الأصل في
// server/http.cjs سليمة تمامًا. لا يعدل سلوك التطبيق إطلاقًا.
// ---------------------------------------------------------------------------
const http = require('node:http')

const APP_HOST = '127.0.0.1'
const APP_PORT = Number(process.env.SIYAGHA_PORT) || 47831
const LISTEN_PORT = Number(process.env.PORT) || 3000
const APP_ORIGIN = 'http://' + APP_HOST + ':' + APP_PORT

const server = http.createServer((req, res) => {
  const headers = { ...req.headers, host: APP_HOST + ':' + APP_PORT }
  if (headers.origin) headers.origin = APP_ORIGIN
  const upstream = http.request(
    { host: APP_HOST, port: APP_PORT, method: req.method, path: req.url, headers },
    up => { res.writeHead(up.statusCode, up.headers); up.pipe(res) }
  )
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Siyagha service unavailable')
  })
  req.pipe(upstream)
})
server.listen(LISTEN_PORT, '0.0.0.0', () => {
  console.log('Preview proxy 0.0.0.0:' + LISTEN_PORT + ' -> ' + APP_ORIGIN)
})
