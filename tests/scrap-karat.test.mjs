import { describe, it, expect } from 'vitest'
import { makeHarness, key } from './helpers.mjs'

// SCR-KARAT: the owner ruled that scrap is not weight only — every scrap piece
// carries its own karat (21 in most cases), the balance is kept per karat, and
// a melt is checked against the pure output that karat allows.
describe('scrap with a karat per piece (SCR-KARAT)', () => {
  async function ownerApp() {
    const h = await makeHarness()
    const owner = await h.setupOwner()
    return { h, owner, app: h.app }
  }

  it('records the karat of every scrap piece and keeps one balance per karat', async () => {
    const { h, owner, app } = await ownerApp()
    try {
      const entry = await app.scrap.postScrap(owner, {
        lines: [
          { weightText: '1.250', karat: 21 },
          { weightText: '0.800', karat: 21 },
          { weightText: '0.500', karat: 24 },
        ],
        key: key(),
      })
      expect(entry.totalMg).toBe(2550)
      expect(entry.byKarat).toEqual([{ karat: 21, mg: 2050 }, { karat: 24, mg: 500 }])
      expect(entry.afterMg).toBe(2550)

      const state = await app.scrap.state(owner)
      expect(state.scrapMg).toBe(2550)
      expect(state.scrapByKarat).toEqual([
        { karat: 21, name: 'عيار 21', mg: 2050 },
        { karat: 24, name: 'عيار 24', mg: 500 },
      ])

      // The dashboard and the metal report split the scrap by karat too.
      const dash = await app.reports.dashboard(owner)
      expect(dash.scrapMg).toBe(2550)
      expect(dash.scrapByKarat.map(row => ({ karat: row.karat, mg: row.mg }))).toEqual([
        { karat: 21, mg: 2050 },
        { karat: 24, mg: 500 },
      ])
      const report = await app.reports.scrapReport(owner, {})
      expect(report.totals.scrapBalanceMg).toBe(2550)
      expect(report.byKarat).toEqual([
        { karat: 21, inMg: 2050, outMg: 0 },
        { karat: 24, inMg: 500, outMg: 0 },
      ])
      expect(report.rows.find(row => row.bucketLabel === 'الكسر' && row.karat === 24).delta).toBe('+0.5')
    } finally {
      await h.close()
    }
  })

  it('refuses a karat that is not enabled in Settings', async () => {
    const { h, owner, app } = await ownerApp()
    try {
      await expectCode(
        app.scrap.postScrap(owner, { lines: [{ weightText: '1.000', karat: 22 }], key: key() }),
        'INVALID_INPUT',
      )
      // Once the karat is enabled from Settings the same piece is accepted.
      await app.settings.addKarat(owner, { karat: 22 })
      const entry = await app.scrap.postScrap(owner, { lines: [{ weightText: '1.000', karat: 22 }], key: key() })
      expect(entry.byKarat).toEqual([{ karat: 22, mg: 1000 }])
    } finally {
      await h.close()
    }
  })

  it('melts only the balance of the declared karat and checks the expected output', async () => {
    const { h, owner, app } = await ownerApp()
    try {
      await app.scrap.postScrap(owner, {
        lines: [{ weightText: '2.000', karat: 21 }, { weightText: '1.000', karat: 24 }],
        key: key(),
      })

      // A melt of karat 21 cannot produce more than 2.000 × 21/24 = 1.750 g.
      const tooMuch = await app.scrap.previewMelt(owner, { inputText: '2.000', outputText: '1.800', reason: '', karat: 21 })
      expect(tooMuch.valid).toBe(false)
      expect(tooMuch.errors.map(error => error.code)).toContain('OUTPUT_TOO_LARGE')

      // The melt draws from the karat-21 balance only.
      const melt = await app.scrap.postMelt(owner, { inputText: '2.000', outputText: '1.750', reason: '', karat: 21, key: key() })
      expect(melt).toMatchObject({ karat: 21, inputMg: 2000, outputMg: 1750, lossMg: 250, reason: 'فقد عيار 21' })
      const state = await app.scrap.state(owner)
      expect(state.scrapByKarat).toEqual([{ karat: 24, name: 'عيار 24', mg: 1000 }])
      expect(state.pure24Mg).toBe(1750)

      // Karat 24 scrap melts without a karat loss.
      const melt24 = await app.scrap.postMelt(owner, { inputText: '1.000', outputText: '1.000', reason: '', karat: 24, key: key() })
      expect(melt24).toMatchObject({ karat: 24, outputMg: 1000, lossMg: 0, reason: 'لا فاقد' })
      expect((await app.scrap.state(owner)).scrapMg).toBe(0)
      expect((await app.scrap.state(owner)).pure24Mg).toBe(2750)
    } finally {
      await h.close()
    }
  })

  it('refuses a melt larger than the balance of its karat', async () => {
    const { h, owner, app } = await ownerApp()
    try {
      await app.scrap.postScrap(owner, { lines: [{ weightText: '1.000', karat: 21 }], key: key() })
      const preview = await app.scrap.previewMelt(owner, { inputText: '2.000', outputText: '1.750', reason: '', karat: 21 })
      expect(preview.valid).toBe(false)
      expect(preview.errors.map(error => error.code)).toContain('SCRAP_INSUFFICIENT')
      await expectCode(
        app.scrap.postMelt(owner, { inputText: '2.000', outputText: '1.750', reason: '', karat: 21, key: key() }),
        'INVALID_INPUT',
      )
      // The karat-24 balance (empty) cannot be used either.
      await expectCode(
        app.scrap.postMelt(owner, { inputText: '1.000', outputText: '1.000', reason: '', karat: 24, key: key() }),
        'INVALID_INPUT',
      )
    } finally {
      await h.close()
    }
  })

  it('reverses a scrap entry and a melt back into the same karat balances', async () => {
    const { h, owner, app } = await ownerApp()
    try {
      const scrapOp = await app.scrap.postScrap(owner, {
        lines: [{ weightText: '2.000', karat: 21 }, { weightText: '0.500', karat: 24 }],
        key: key(),
      })
      const melt = await app.scrap.postMelt(owner, { inputText: '2.000', outputText: '1.750', reason: '', karat: 21, key: key() })

      // The karat-21 part was consumed by the melt, so the entry cannot be reversed yet.
      await expectCode(
        app.operations.reverse(owner, { operationId: scrapOp.operationId, reason: 'خطأ', reauthPassword: owner.password, key: key() }),
        'DEPENDENCY_EXISTS',
      )

      const revMelt = await app.operations.reverse(owner, { operationId: melt.operationId, reason: 'صهر خاطئ', reauthPassword: owner.password, key: key() })
      expect(revMelt.effects.weight.karat).toBe(21)
      expect((await app.scrap.state(owner)).scrapByKarat).toEqual([
        { karat: 21, name: 'عيار 21', mg: 2000 },
        { karat: 24, name: 'عيار 24', mg: 500 },
      ])

      const revScrap = await app.operations.reverse(owner, { operationId: scrapOp.operationId, reason: 'وزن خاطئ', reauthPassword: owner.password, key: key() })
      expect(revScrap.effects.weight.byKarat).toEqual([{ karat: 21, mg: 2000 }, { karat: 24, mg: 500 }])
      expect((await app.scrap.state(owner)).scrapMg).toBe(0)
      expect((await app.scrap.state(owner)).pure24Mg).toBe(0)
    } finally {
      await h.close()
    }
  })

  it('shows the expected scrap per karat while a stocktake is open', async () => {
    const { h, owner, app } = await ownerApp()
    try {
      await app.scrap.postScrap(owner, {
        lines: [{ weightText: '2.000', karat: 21 }, { weightText: '0.500', karat: 24 }],
        key: key(),
      })
      const session = await app.stocktake.start(owner, { type: 'SCRAP' })
      expect(session.scrapByKarat).toEqual([{ karat: 21, mg: 2000 }, { karat: 24, mg: 500 }])
      expect(session.buckets.find(bucket => bucket.bucket === 'SCRAP').expectedMg).toBe(2500)
      await app.stocktake.cancel(owner, { sessionId: session.session.id })
    } finally {
      await h.close()
    }
  })
})

async function expectCode(promise, code) {
  try {
    await promise
  } catch (error) {
    if (error.code !== code) {
      throw new Error(`Expected error code ${code} but got ${error.code}: ${error.message}`)
    }
    return error
  }
  throw new Error(`Expected rejection with ${code} but the call succeeded`)
}
