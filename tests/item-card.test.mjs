import { describe, it, expect, afterEach } from 'vitest'
import { makeHarness, addSupplier, receive, expectCode } from './helpers.mjs'
import { itemCardHtml } from '../infrastructure/print.cjs'

const harnesses = []
async function harness() { const h = await makeHarness(); harnesses.push(h); return h }
afterEach(async () => { while (harnesses.length) await harnesses.pop().close() })

// One received piece is all the card needs.
async function firstItem(app, owner, line = { karat: 21, gross: '5.500', other: '0.500' }) {
  const supplier = await addSupplier(app, owner)
  const rec = await receive(app, owner, { supplierId: supplier.id, lines: [line] })
  return rec.result.items[0]
}

describe('item card renderer', () => {
  it('draws the barcode with the weights, the facts and the shop name, escaping hostile text', () => {
    const html = itemCardHtml(
      {
        itemCode: 'SG0000125', barcode: 'SG0000125', categoryName: 'خاتم <b>مطعون</b>', karat: 21,
        gross: '5.5', other: '0.5', net: '5', statusLabel: 'متاحة', countryName: 'تركيا',
        supplierName: 'مورد الاختبار', notes: 'ملاحظة <i>خطيرة</i>', registeredLabel: '2026-12-15',
        barcodeType: 'باركود داخلي',
      },
      { shopName: 'محل الاختبار', generatedAt: '2026-12-15T10:00:00.000Z' },
    )
    expect(html).toContain('<svg')
    expect(html).toContain('SG0000125')
    expect(html).toContain('محل الاختبار')
    expect(html).toContain('صافي الذهب')
    expect(html).toContain('الوزن الإجمالي')
    expect(html).toContain('بلد المنشأ')
    expect(html).not.toContain('<b>مطعون</b>')
    expect(html).not.toContain('<i>خطيرة</i>')
  })

  it('falls back to the plain code when the value cannot be drawn as Code 128', () => {
    const html = itemCardHtml({ itemCode: 'sg-125/a', barcode: 'sg-125/a' }, {})
    expect(html).not.toContain('<svg')
    expect(html).toContain('sg-125/a')
  })
})

describe('inventory.printCard', () => {
  it('prints a received piece directly and audits the print', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const item = await firstItem(app, owner)

    const res = await app.inventory.printCard(owner, { itemId: item.id })
    expect(res.format).toBe('pdf')
    expect(res.filePath).toContain(item.itemCode)
    expect(res.printHtml).toContain('<svg')
    expect(res.printHtml).toContain(item.itemCode)
    expect(res.printHtml).toContain('بطاقة قطعة')

    const audits = await app.reports.auditLogs(owner, { entityType: 'item' })
    expect(audits.some(entry => entry.action === 'ITEM_CARD_PRINTED' && entry.entityId === item.id)).toBe(true)
  })

  it('requires an item id and rejects unknown pieces', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    await expectCode(app_inventory_missing(h), 'INVALID_INPUT')
    await expectCode(h.app.inventory.printCard(owner, { itemId: 'nope' }), 'NOT_FOUND')

    async function app_inventory_missing(harness) {
      return harness.app.inventory.printCard(owner, {})
    }
  })

  it('is refused for an actor without inventory.view', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const item = await firstItem(h.app, owner)
    const stranger = { id: 'u-stranger', displayName: 'غريب', permissions: [], roleCodes: ['role_nothing'] }
    await expectCode(h.app.inventory.printCard(stranger, { itemId: item.id }), 'FORBIDDEN')
  })

  it('prints a sold piece too — the card is a record, not a label', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const item = await firstItem(app, owner)
    const customer = await app.customers.save(owner, { name: 'زبون البطاقة' })
    await app.sales.post(owner, { key: 'card-sale-1', lines: [{ itemId: item.id, finalIqd: 600000 }], customerId: customer.id })
    const res = await app.inventory.printCard(owner, { itemId: item.id })
    expect(res.printHtml).toContain('مباعة')
    expect(res.printHtml).toContain('<svg')
  })
})
