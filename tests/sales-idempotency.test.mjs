import { describe, it, expect, afterEach } from 'vitest'
import { makeHarness, addSupplier, receive, key } from './helpers.mjs'

const harnesses = []
async function harness() { const h = await makeHarness(); harnesses.push(h); return h }
afterEach(async () => { while (harnesses.length) await harnesses.pop().close() })

// TC MOB-04 (server side): a sale posted with an idempotency key is never
// duplicated — a replay with the same key returns the original operation, and
// sales.statusByKey lets the phone recover the result of a lost response
// without creating a second sale.
describe('sale idempotency and lost-response recovery', () => {
  it('replays the same sale number and sells each piece once when the same key is posted twice', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner, 'مورد الاعتماد')
    const rec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '5.000' }, { karat: 24, gross: '2.500' }] })
    const items = rec.result.items
    const lines = items.map(item => ({ itemId: item.id, finalIqd: 450000 }))
    const attemptKey = key()

    const first = await app.sales.post(owner, { key: attemptKey, lines })
    const replay = await app.sales.post(owner, { key: attemptKey, lines })

    expect(replay.number).toBe(first.number)
    expect(replay.saleId).toBe(first.saleId)
    expect(replay.totalIqd).toBe(first.totalIqd)

    // A third attempt after the lost response returns the original sale again.
    const status = await app.sales.statusByKey(owner, { key: attemptKey })
    expect(status.found).toBe(true)
    expect(status.sale.number).toBe(first.number)
    expect(status.sale.totalIqd).toBe(first.totalIqd)
    expect(status.sale.items).toHaveLength(2)

    // The pieces were sold exactly once — a new attempt on the same piece fails.
    await expect(app.sales.post(owner, { key: key(), lines: [{ itemId: items[0].id, finalIqd: 100000 }] }))
      .rejects.toMatchObject({ code: 'ITEM_UNAVAILABLE' })
  })

  it('refuses a key reused for a different payload and answers found:false for an unknown key', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner, 'مورد التعارض')
    const rec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '3.000' }] })
    const item = rec.result.items[0]
    const attemptKey = key()

    await app.sales.post(owner, { key: attemptKey, lines: [{ itemId: item.id, finalIqd: 300000 }] })
    await expect(app.sales.post(owner, { key: attemptKey, lines: [{ itemId: item.id, finalIqd: 999999 }] }))
      .rejects.toMatchObject({ code: 'CONFLICT' })

    expect(await app.sales.statusByKey(owner, { key: 'k-unknown-00000000' })).toEqual({ found: false })
    await expect(app.sales.statusByKey(owner, { key: 'short' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('keeps the recovery lookup inside the seller own sales', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const seller = (await h.createUser(owner, { username: 'seller1', displayName: 'بائع', roleIds: ['role_seller'] })).actor
    const other = (await h.createUser(owner, { username: 'seller2', displayName: 'بائع آخر', roleIds: ['role_seller'] })).actor
    const supplier = await addSupplier(app, owner, 'مورد العزل')
    const rec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '2.000' }] })
    const item = rec.result.items[0]
    const attemptKey = key()

    const sale = await app.sales.post(seller, { key: attemptKey, lines: [{ itemId: item.id, finalIqd: 200000 }] })

    // The seller recovers their own lost response.
    const own = await app.sales.statusByKey(seller, { key: attemptKey })
    expect(own.found).toBe(true)
    expect(own.sale.number).toBe(sale.number)

    // Another seller learns nothing about it, the owner sees every sale.
    expect(await app.sales.statusByKey(other, { key: attemptKey })).toEqual({ found: false })
    const ownerView = await app.sales.statusByKey(owner, { key: attemptKey })
    expect(ownerView.found).toBe(true)
    expect(ownerView.sale.sellerName).toBe('بائع')
  })
})
