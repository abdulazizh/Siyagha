import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { launch } = require(path.join(root, 'server', 'http.cjs'))
const ExcelJS = require('exceljs')

// The whole point of this file: the web client talks to the server through
// POST /api/<channel>, so the sales log must be reachable on exactly that
// path on a freshly booted server — the failure that produced the
// "نوع التقرير غير معروف" error in the shop.
const ROOT_DIR = path.join(os.tmpdir(), 'siyagha-http-e2e-' + Date.now())
const PASSWORD = 'SiyaghaE2E2026'
let origin = ''
let server = null
let cookie = ''

function freePort() {
  return new Promise(resolve => {
    const probe = net.createServer()
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port
      probe.close(() => resolve(port))
    })
  })
}

function post(channel, input = {}) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(input), 'utf8')
    const url = new URL('/api/' + channel, origin)
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': body.length,
      Origin: origin,
      Host: url.host,
    }
    if (cookie) headers.Cookie = cookie
    const request = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      headers,
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let parsed = null
        try { parsed = JSON.parse(raw) } catch { /* not json */ }
        resolve({ status: response.statusCode, headers: response.headers, body: parsed })
      })
    })
    request.on('error', reject)
    request.end(body)
  })
}

beforeAll(async () => {
  fs.mkdirSync(ROOT_DIR, { recursive: true })
  const port = await freePort()
  server = await launch({ rootDir: ROOT_DIR, port, license: { allowed: () => true } })
  origin = 'http://127.0.0.1:' + port
  const session = await post('auth:session')
  const setCookie = (session.headers['set-cookie'] || [])[0] || ''
  cookie = setCookie.split(';')[0]
  expect(session.body.data.setupRequired).toBe(true)
}, 120000)

afterAll(async () => {
  if (server) await server.close()
})

describe('the sales log over the real HTTP channel', () => {
  it('creates the owner session on a fresh server and signs in', async () => {
    const setup = await post('auth:setup', {
      shopName: 'محل الصياغة',
      username: 'owner_e2e',
      displayName: 'مالك',
      password: PASSWORD,
    })
    expect(setup.body.ok).toBe(true)
    expect(setup.body.data.authenticated).toBe(true)
    expect(setup.body.data.actor.roleCodes).toContain('owner')
  }, 60000)

  it('generates the sales log instead of refusing the report type', async () => {
    const generated = await post('reports:generate', { report: 'salesLog' })
    expect(generated.body.ok).toBe(true)
    expect(generated.body.data.type).toBe('salesLog')
    expect(generated.body.data.title).toBe('سجل المبيعات')
    expect(generated.body.data.exportable).toBe(true)
    expect(Array.isArray(generated.body.data.rows)).toBe(true)
    expect(generated.body.data.columns.map(column => column.label)).toContain('الباركود')
  }, 60000)

  it('still refuses a type it does not know', async () => {
    const generated = await post('reports:generate', { report: 'notAReport' })
    expect(generated.body.ok).toBe(false)
    expect(generated.body.error.code).toBe('INVALID_INPUT')
    expect(generated.body.error.message).toBe('نوع التقرير غير معروف')
  }, 60000)

  it('exports the sales log to an Excel file that opens again', async () => {
    const exported = await post('reports:export', { report: 'salesLog', format: 'xlsx' })
    expect(exported.body.ok).toBe(true)
    expect(exported.body.data.filePath).toContain('.xlsx')
    const bytes = Buffer.from(exported.body.data.download, 'base64')
    expect(bytes.subarray(0, 2).toString('latin1')).toBe('PK')
    const book = new ExcelJS.Workbook()
    await book.xlsx.load(bytes)
    const sheet = book.worksheets[0]
    expect(sheet.name).toBe('سجل المبيعات')
    expect(sheet.views[0].rightToLeft).toBe(true)
    expect(sheet.getRow(1).values.slice(1)).toContain('الباركود')
  }, 60000)

  it('exports the sales log to a CSV for Excel', async () => {
    const exported = await post('reports:export', { report: 'salesLog', format: 'csv' })
    expect(exported.body.ok).toBe(true)
    const csv = Buffer.from(exported.body.data.download, 'base64').toString('utf8')
    expect(csv.charCodeAt(0)).toBe(0xFEFF)
    expect(csv).toContain('الباركود')
  }, 60000)

  it('exports the sales log to the page the printer turns into a PDF', async () => {
    const exported = await post('reports:export', { report: 'salesLog', format: 'pdf' })
    expect(exported.body.ok).toBe(true)
    expect(exported.body.data.printHtml).toContain('@page{size:A4')
    expect(exported.body.data.printHtml).toContain('سجل المبيعات')
  }, 60000)
})
