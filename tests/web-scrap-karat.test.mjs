import { it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import runtime from '../server/runtime.cjs'
import web from '../server/http.cjs'
import { Readable } from 'node:stream'

function client(rt) {
  const origin = 'http://127.0.0.1:47831'
  const handle = web.handler(rt, { origin })
  let cookie = ''
  return async (name, input = {}) => {
    const req = Readable.from([Buffer.from(JSON.stringify(input))])
    req.method = 'POST'
    req.url = '/api/' + name
    req.headers = { host: new URL(origin).host, origin, cookie, 'content-type': 'application/json' }
    let status, body
    await handle(req, {
      writeHead(n, headers) {
        status = n
        if (headers['Set-Cookie']) cookie = headers['Set-Cookie'].split(';')[0]
      },
      end(bytes) { body = JSON.parse(bytes) },
    })
    return { status, ...body }
  }
}

// The owner's rule travels through the web channel as well: every scrap piece
// carries its karat, the balance is kept per karat, and the melt output is
// checked against what that karat allows.
it('local web: scrap karat per piece, per-karat balance and expected melt output', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-scrap-karat-'))
  const password = 'local-testing-example-448'
  let rt
  try {
    rt = await runtime.createRuntime(dir)
    const local = client(rt)
    async function ok(op, body = {}) {
      const res = await local(op, body)
      expect(res.ok, op + ' ' + JSON.stringify(res.error)).toBe(true)
      return res.data
    }
    expect((await ok('auth:session')).setupRequired).toBe(true)
    await ok('auth:setup', { username: 'owner', password, shopName: 'اختبار الكسر', displayName: 'المالك' })

    const entry = await ok('scrap:post', {
      lines: [
        { weightText: '1.250', karat: 21 },
        { weightText: '0.800', karat: 21 },
        { weightText: '0.500', karat: 24 },
      ],
      key: randomUUID(),
    })
    expect(entry.totalMg).toBe(2550)
    expect(entry.byKarat).toEqual([{ karat: 21, mg: 2050 }, { karat: 24, mg: 500 }])

    const state = await ok('scrap:state')
    expect(state.scrapMg).toBe(2550)
    expect(state.scrapByKarat.map(row => ({ karat: row.karat, mg: row.mg }))).toEqual([
      { karat: 21, mg: 2050 },
      { karat: 24, mg: 500 },
    ])

    // The dashboard splits the scrap by karat as well.
    const dash = await ok('reports:dashboard')
    expect(dash.scrapByKarat.map(row => ({ karat: row.karat, mg: row.mg }))).toEqual([
      { karat: 21, mg: 2050 },
      { karat: 24, mg: 500 },
    ])

    // A karat that is not enabled in Settings is refused.
    const refused = await local('scrap:post', { lines: [{ weightText: '1.000', karat: 22 }], key: randomUUID() })
    expect(refused.ok).toBe(false)
    expect(refused.error.code).toBe('INVALID_INPUT')

    // The melt cannot yield more than input * karat / 24.
    const tooMuch = await ok('melting:preview', { inputText: '2.000', outputText: '1.800', reason: '', karat: 21 })
    expect(tooMuch.valid).toBe(false)
    expect(tooMuch.errors.map(error => error.code)).toContain('OUTPUT_TOO_LARGE')
    expect(tooMuch.expectedOutputMg).toBe(1750)

    // An extra loss beyond the karat loss needs a reason.
    const noReason = await ok('melting:preview', { inputText: '2.000', outputText: '1.700', reason: '', karat: 21 })
    expect(noReason.errors.map(error => error.code)).toContain('REASON_REQUIRED')

    const melt = await ok('melting:post', { inputText: '2.000', outputText: '1.750', reason: '', karat: 21, key: randomUUID() })
    expect(melt).toMatchObject({ karat: 21, inputMg: 2000, outputMg: 1750, lossMg: 250, reason: 'فقد عيار 21' })

    const after = await ok('scrap:state')
    expect(after.scrapByKarat.map(row => ({ karat: row.karat, mg: row.mg }))).toEqual([
      { karat: 21, mg: 50 },
      { karat: 24, mg: 500 },
    ])
    expect(after.pure24Mg).toBe(1750)
  } finally {
    if (rt) await rt.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}, 45000)
