import { describe, it, expect, afterEach } from 'vitest'
import { makeHarness, addSupplier, receive, key, expectCode } from './helpers.mjs'

const harnesses = []
async function harness() { const h = await makeHarness(); harnesses.push(h); return h }
afterEach(async () => { while (harnesses.length) await harnesses.pop().close() })

describe('supplier return candidates', () => {
  it('lists only on-hand items of the supplier with stored debt shares and current balances', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const seller = (await h.createUser(owner, { username: 'seller1', displayName: 'بائع', roleIds: ['role_seller'] })).actor
    const supply = (await h.createUser(owner, { username: 'supply1', displayName: 'موردون', roleIds: ['role_suppliers'] })).actor
    const a = await addSupplier(app, owner, 'المورد أ')
    const b = await addSupplier(app, owner, 'المورد ب')

    // Empty supplier: balances still reported.
    const empty = await app.returns.candidates(supply, { supplierId: b.id })
    expect(empty).toMatchObject({ supplierId: b.id, supplierName: 'المورد ب', items: [], totalDebt24Mg: 0, exceedsDebt: false, feeBalanceIqd: 0, goldBalanceMg: 0 })

    const rec = await receive(app, owner, { supplierId: a.id, feeIqd: 20000, lines: [{ karat: 21, gross: '8.000' }, { karat: 24, gross: '4.001' }] })
    const [item21, item24] = rec.result.items
    const sold = await receive(app, owner, { supplierId: a.id, lines: [{ karat: 24, gross: '1.000' }] })
    await app.sales.post(owner, { lines: [{ itemId: sold.result.items[0].id, finalIqd: 200000 }], key: key() })

    // Permission: seller cannot list return candidates.
    await expectCode(app.returns.candidates(seller, { supplierId: a.id }), 'FORBIDDEN')
    // Unknown supplier is NOT_FOUND.
    await expectCode(app.returns.candidates(supply, { supplierId: 'sup_missing' }), 'NOT_FOUND')

    const listed = await app.returns.candidates(supply, { supplierId: a.id })
    expect(listed.supplierId).toBe(a.id)
    expect(listed.goldBalanceMg).toBe(7000 + 4001 + 1000)
    expect(listed.feeBalanceIqd).toBe(20000)
    expect(listed.exceedsDebt).toBe(false)
    expect(listed.items.map(i => i.itemId).sort()).toEqual([item21.id, item24.id].sort())
    expect(listed.totalDebt24Mg).toBe(7000 + 4001)
    const c21 = listed.items.find(i => i.itemId === item21.id)
    expect(c21).toMatchObject({ karat: 21, debt24Mg: 7000, storedDebt24Mg: 7000, eligible: true, reason: null, receiptNumber: rec.result.number })
    // Sold item is excluded from candidates.
    expect(listed.items.some(i => i.itemId === sold.result.items[0].id)).toBe(false)

    // Once remaining debt falls below the on-hand stored shares, candidates flag exceedsDebt.
    await app.scrap.postPure(owner, { sourceType: 'OPENING', weightText: '10.000', key: key() })
    await app.settlements.post(owner, { supplierId: a.id, pure24Text: '5.000', key: key() })
    const afterSettle = await app.returns.candidates(supply, { supplierId: a.id })
    expect(afterSettle.goldBalanceMg).toBe(7001)
    expect(afterSettle.exceedsDebt).toBe(true)
    expect(afterSettle.totalDebt24Mg).toBe(11001)
  })

  it('hides cash-paid items as ineligible while keeping them visible', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const a = await addSupplier(app, owner, 'المورد النقدي')
    const cash = await receive(app, owner, { supplierId: a.id, dealType: 'CASH', lines: [{ karat: 24, gross: '1.500' }] })
    const listed = await app.returns.candidates(owner, { supplierId: a.id })
    expect(listed.items).toHaveLength(1)
    expect(listed.items[0]).toMatchObject({ eligible: false, debt24Mg: 0, storedDebt24Mg: 0 })
    expect(listed.items[0].reason).toContain('مسددة نقداً')
    expect(listed.totalDebt24Mg).toBe(0)
    expect(listed.items[0].itemId).toBe(cash.result.items[0].id)
  })
})

describe('suppliers.list balance masking', () => {
  it('shows debt figures only to holders of suppliers.view', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const seller = (await h.createUser(owner, { username: 'seller1', displayName: 'بائع', roleIds: ['role_seller'] })).actor
    const stock = (await h.createUser(owner, { username: 'stock1', displayName: 'مخزون', roleIds: ['role_inventory'] })).actor
    const supply = (await h.createUser(owner, { username: 'supply1', displayName: 'موردون', roleIds: ['role_suppliers'] })).actor
    const supplier = await addSupplier(app, owner, 'مورد الأرصدة')
    await app.suppliers.opening(owner, { supplierId: supplier.id, goldText: '5.000' })
    const s = await app.receiving.create(owner, { supplierId: supplier.id, dealType: 'GOLD', feeIqd: 7500 })
    expect(s.id).toBeTruthy()

    // Seller has no supplier-facing permission at all.
    await expectCode(app.suppliers.list(seller), 'FORBIDDEN')

    // Inventory staff can see names (for receiving) but balances are masked.
    const stockList = await app.suppliers.list(stock)
    const stockRow = stockList.find(r => r.id === supplier.id)
    expect(stockRow).toMatchObject({ name: 'مورد الأرصدة', gold24Mg: null, feeIqd: null, equivalent21Mg: null })
    expect(typeof stockRow.goldAccountId).toBe('string')

    // Suppliers role and owner see the real figures.
    const supplyRow = (await app.suppliers.list(supply)).find(r => r.id === supplier.id)
    expect(supplyRow).toMatchObject({ gold24Mg: 5000, feeIqd: 0 })
    expect(supplyRow.equivalent21Mg).toBe(Number((5000n * 24n + 10n) / 21n))
    const ownerRow = (await app.suppliers.list(owner)).find(r => r.id === supplier.id)
    expect(ownerRow.gold24Mg).toBe(5000)

    // Inactive suppliers are hidden unless includeInactive is requested.
    await app.suppliers.setActive(owner, { id: supplier.id, active: false })
    expect((await app.suppliers.list(owner)).some(r => r.id === supplier.id)).toBe(false)
    expect((await app.suppliers.list(owner, { includeInactive: true })).some(r => r.id === supplier.id && r.active === false)).toBe(true)
  })
})

describe('settings theme and auto-lock persistence', () => {
  it('saves theme and lockMinutes for the owner, validates input, audits and reflects in auth.status', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const stock = (await h.createUser(owner, { username: 'stock1', displayName: 'مخزون', roleIds: ['role_inventory'] })).actor

    const initial = await app.settings.get(owner)
    expect(initial).toMatchObject({ theme: 'light', lockMinutes: 10 })
    expect(initial.categoryCount).toBeGreaterThanOrEqual(1)
    expect(await app.auth.status()).toMatchObject({ lockMinutes: 10 })

    await expectCode(app.settings.save(stock, { theme: 'dark' }), 'FORBIDDEN')

    const saved = await app.settings.save(owner, { shopName: 'محل ذهب', theme: 'dark', lockMinutes: 25 })
    expect(saved).toMatchObject({ shopName: 'محل ذهب', theme: 'dark', lockMinutes: 25 })
    expect((await app.settings.get(owner))).toMatchObject({ shopName: 'محل ذهب', theme: 'dark', lockMinutes: 25 })
    // auth.status is unauthenticated: shop name + lock minutes only, never the theme/logo.
    const status = await app.auth.status()
    expect(status).toMatchObject({ setupRequired: false, shopName: 'محل ذهب', lockMinutes: 25 })
    expect(status.theme).toBeUndefined()

    // A theme-only save keeps lockMinutes and vice versa.
    expect(await app.settings.save(owner, { theme: 'light' })).toMatchObject({ theme: 'light', lockMinutes: 25 })
    expect(await app.settings.save(owner, { lockMinutes: 5 })).toMatchObject({ theme: 'light', lockMinutes: 5 })

    for (const bad of ['blue', '', null, 'DARK']) {
      await expectCode(app.settings.save(owner, { theme: bad }), 'INVALID_INPUT')
    }
    for (const bad of [0, 121, -3, 2.5, 'abc', null]) {
      await expectCode(app.settings.save(owner, { lockMinutes: bad }), 'INVALID_INPUT')
    }
    expect((await app.settings.get(owner))).toMatchObject({ theme: 'light', lockMinutes: 5 })

    const audits = await app.reports.auditLogs(owner, { action: 'SETTINGS_UPDATED' })
    expect(audits.length).toBeGreaterThanOrEqual(3)
    expect(audits[0].after).toMatchObject({ theme: 'light', lockMinutes: 5 })
    expect(audits[0].before).toMatchObject({ theme: 'light', lockMinutes: 25 })
  })
})
