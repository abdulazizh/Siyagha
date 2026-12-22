import { describe, it, expect, afterEach } from 'vitest'
import { makeHarness, addSupplier, receive, expectCode } from './helpers.mjs'

const harnesses = []
async function harness() { const h = await makeHarness(); harnesses.push(h); return h }
afterEach(async () => { while (harnesses.length) await harnesses.pop().close() })

// Two pieces on hand and one sale of both.
async function oneSale(h, actor) {
  const app = h.app
  const supplier = await addSupplier(app, actor, 'مورد السجل')
  const rec = await receive(app, actor, { supplierId: supplier.id, lines: [{ karat: 21, gross: '5.000' }, { karat: 24, gross: '2.500' }] })
  const items = rec.result.items
  const sale = await app.sales.post(actor, { lines: items.map(item => ({ itemId: item.id, finalIqd: 100000 })), key: 'k-log-' + Math.random() })
  return { items, sale }
}

describe('sales log', () => {
  it('lists every sold piece with its barcode, category, weight, price, date, time and seller', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const { items, sale } = await oneSale(h, owner)

    const report = await app.reports.generate(owner, { report: 'salesLog' })
    expect(report.type).toBe('salesLog')
    expect(report.exportable).toBe(true)
    expect(report.columns.map(column => column.key)).toEqual([
      'time', 'date', 'number', 'sellerName', 'customerName', 'barcode', 'categoryName', 'karat', 'net', 'price', 'statusLabel',
    ])
    expect(report.rows).toHaveLength(2)

    const row = report.rows.find(item => item.barcode === items[0].itemCode)
    expect(row).toMatchObject({
      number: sale.number,
      categoryName: items[0].categoryName,
      karat: 21,
      net: '5',
      price: '100,000 د.ع',
      statusLabel: 'نافذة',
    })
    expect(row.sellerName).toBe('المالك')
    expect(row.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(row.time).toMatch(/^\d{2}:\d{2}$/)
    expect(row.operationId).toBeTruthy()

    expect(report.totals).toMatchObject({ pieces: 2, operations: 1, totalIqd: 200000 })
    expect(report.summary.join(' ')).toContain('عدد القطع: 2')
  })

  it('keeps the log inside the seller own sales and refuses the roles without sales access', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const seller = (await h.createUser(owner, { username: 'seller1', displayName: 'بائع', roleIds: ['role_seller'] })).actor
    const stock = (await h.createUser(owner, { username: 'stock1', displayName: 'مخزون', roleIds: ['role_inventory'] })).actor

    const supplier = await addSupplier(app, owner, 'مورد السجل')
    const ownerRec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '5.000' }, { karat: 24, gross: '2.500' }] })
    await app.sales.post(owner, { lines: ownerRec.result.items.map(item => ({ itemId: item.id, finalIqd: 100000 })), key: 'k-owner-' + Math.random() })
    const sellerRec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '1.000' }] })
    await app.sales.post(seller, { lines: [{ itemId: sellerRec.result.items[0].id, finalIqd: 50000 }], key: 'k-seller-' + Math.random() })

    const sellerReport = await app.reports.generate(seller, { report: 'salesLog' })
    expect(sellerReport.rows).toHaveLength(1)
    expect(sellerReport.rows[0].sellerName).toBe('بائع')
    expect(sellerReport.meta.scope).toBe('own')

    const ownerReport = await app.reports.generate(owner, { report: 'salesLog' })
    expect(ownerReport.rows).toHaveLength(3)
    expect(ownerReport.meta.scope).toBe('all')

    await expectCode(app.reports.generate(stock, { report: 'salesLog' }), 'FORBIDDEN')
  })

  it('filters the log by date and refuses a reversed period', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    await oneSale(h, owner)

    const today = h.now().toISOString().slice(0, 10)
    const inside = await app.reports.generate(owner, { report: 'salesLog', from: today, to: today })
    expect(inside.rows).toHaveLength(2)

    const outside = await app.reports.generate(owner, { report: 'salesLog', from: '2020-01-01', to: '2020-01-31' })
    expect(outside.rows).toHaveLength(0)

    await expectCode(app.reports.generate(owner, { report: 'salesLog', from: '2026-12-20', to: '2026-12-01' }), 'INVALID_INPUT')
    await expectCode(app.reports.generate(owner, { report: 'salesLog', from: 'not-a-date' }), 'INVALID_INPUT')
  })
})
