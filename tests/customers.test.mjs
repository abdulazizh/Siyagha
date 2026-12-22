import { describe, it, expect, afterEach } from 'vitest'
import { makeHarness, addSupplier, receive, key, expectCode } from './helpers.mjs'

const harnesses = []
async function harness() { const h = await makeHarness(); harnesses.push(h); return h }
afterEach(async () => { while (harnesses.length) await harnesses.pop().close() })

// CUST registry: customers are registered with a sequential code, attached to
// sales for the invoice record, and their purchase history is registry-level
// visibility (a plain seller sees the picker but not other sellers' invoices).
describe('customer registry', () => {
  it('registers customers with sequential codes, edits them and audits every change', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app

    const first = await app.customers.save(owner, { name: 'أحمد كاظم', phone: '07701112233', notes: 'زبون دائم' })
    const second = await app.customers.save(owner, { name: 'بتول جاسم', phone: '07804445566' })
    expect(first).toMatchObject({ customerCode: 'CUS-000001', name: 'أحمد كاظم', version: 1 })
    expect(second.customerCode).toBe('CUS-000002')

    const edited = await app.customers.save(owner, { id: first.id, name: 'أحمد كاظم حميد', phone: '07701112233', notes: 'زبون مميز' })
    expect(edited).toMatchObject({ id: first.id, customerCode: 'CUS-000001', name: 'أحمد كاظم حميد', version: 2 })

    const list = await app.customers.list(owner, {})
    expect(list.map(row => row.customerCode)).toEqual(['CUS-000001', 'CUS-000002'])
    const ahmed = list.find(row => row.id === first.id)
    expect(ahmed).toMatchObject({ name: 'أحمد كاظم حميد', phone: '07701112233', notes: 'زبون مميز', active: true })

    const audits = await app.reports.auditLogs(owner, { entityType: 'customer' })
    const actions = audits.map(entry => entry.action)
    expect(actions).toContain('CUSTOMER_CREATED')
    expect(actions).toContain('CUSTOMER_UPDATED')
  })

  it('refuses to register the same name and phone twice and hands back the existing id', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const original = await app.customers.save(owner, { name: 'مريم عبد الله', phone: '07709998877' })
    const error = await expectCode(app.customers.save(owner, { name: 'مريم عبد الله', phone: '07709998877' }), 'DUPLICATE')
    expect(error.details.existingId).toBe(original.id)
    // Same name with a different phone, or without a phone, is allowed.
    await app.customers.save(owner, { name: 'مريم عبد الله', phone: '07700000001' })
    await app.customers.save(owner, { name: 'مريم عبد الله' })
  })

  it('searches by name, phone and code', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    await app.customers.save(owner, { name: 'حسين علي', phone: '07701234567' })
    await app.customers.save(owner, { name: 'زينب حسين', phone: '07809876543' })
    expect((await app.customers.list(owner, { search: 'حسين' })).length).toBe(2)
    expect((await app.customers.list(owner, { search: '07701234567' })).map(r => r.name)).toEqual(['حسين علي'])
    expect((await app.customers.list(owner, { search: 'CUS-000002' })).map(r => r.name)).toEqual(['زينب حسين'])
    expect(await (app.customers.list(owner, { search: 'لا يوجد' }))).toEqual([])
  })

  it('deactivates a customer and hides them from the default list, and sales refuse the deactivated file', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    const rec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '2.000' }] })
    const item = rec.result.items[0].id
    const customer = await app.customers.save(owner, { name: 'سالم جبار', phone: '07705556644' })

    await app.customers.setActive(owner, { id: customer.id, active: false })
    expect((await app.customers.list(owner, {})).map(r => r.id)).not.toContain(customer.id)
    expect((await app.customers.list(owner, { includeInactive: true })).map(r => r.id)).toContain(customer.id)
    await expectCode(app.sales.post(owner, { key: key(), lines: [{ itemId: item, finalIqd: 150000 }], customerId: customer.id }), 'INVALID_INPUT')

    await app.customers.setActive(owner, { id: customer.id, active: true })
    const sale = await app.sales.post(owner, { key: key(), lines: [{ itemId: item, finalIqd: 150000 }], customerId: customer.id })
    expect(sale.customer).toMatchObject({ id: customer.id, name: 'سالم جبار' })
  })
})

describe('customers on sales', () => {
  it('attaches the customer to the sale, snapshots it on the invoice and lists it in the log', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    const rec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '3.000' }, { karat: 21, gross: '2.000' }] })
    const items = rec.result.items
    const customer = await app.customers.save(owner, { name: 'هدى صابر', phone: '07711112222' })

    const sale = await app.sales.post(owner, {
      key: key(),
      lines: [{ itemId: items[0].id, finalIqd: 400000 }, { itemId: items[1].id, finalIqd: 250000 }],
      customerId: customer.id,
    })
    expect(sale.customer).toEqual({ id: customer.id, code: 'CUS-000001', name: 'هدى صابر', phone: '07711112222' })

    const loaded = await app.sales.get(owner, { id: sale.saleId })
    expect(loaded.customer).toMatchObject({ id: customer.id, code: 'CUS-000001', name: 'هدى صابر' })

    const row = await h.db.read(q => q.get('SELECT customer_id FROM sale_details WHERE operation_id = ?', [sale.saleId]))
    expect(row.customer_id).toBe(customer.id)

    const log = await app.reports.generate(owner, { report: 'salesLog' })
    const logRow = log.rows.find(r => r.operationId === sale.saleId)
    expect(logRow.customerName).toBe('هدى صابر')
    const column = log.columns.find(c => c.key === 'customerName')
    expect(column.label).toBe('الزبون')

    // A second sale accumulates the purchase count and history totals.
    const rec2 = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 24, gross: '1.000' }] })
    const item3 = rec2.result.items[0].id
    const sale2 = await app.sales.post(owner, { key: key(), lines: [{ itemId: item3, finalIqd: 200000 }], customerId: customer.id })
    const list = await app.customers.list(owner, {})
    const entry = list.find(r => r.id === customer.id)
    expect(entry.purchases).toBe(2)

    const history = await app.customers.history(owner, { id: customer.id })
    expect(history.total).toBe(2)
    expect(history.sales.map(s => s.number).sort()).toEqual([sale.number, sale2.number].sort())
    expect(history.totalIqd).toBe(850000)
    expect(history.sales.every(s => s.sellerName === 'المالك')).toBe(true)

    // The totals keep covering the whole history when the page is smaller
    // than the number of sales (the sum used to count the current page only).
    const paged = await app.customers.history(owner, { id: customer.id, pageSize: 1 })
    expect(paged.sales).toHaveLength(1)
    expect(paged.total).toBe(2)
    expect(paged.totalIqd).toBe(850000)
  })

  it('rejects unknown customers and keeps the customer inside the idempotency payload', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    const rec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '1.000' }] })
    const item = rec.result.items[0].id
    const customer = await app.customers.save(owner, { name: 'فاطمة حميد', phone: '07722223333' })

    await expectCode(app.sales.post(owner, { key: key(), lines: [{ itemId: item, finalIqd: 100000 }], customerId: 'no-such-customer' }), 'NOT_FOUND')

    const attemptKey = key()
    const first = await app.sales.post(owner, { key: attemptKey, lines: [{ itemId: item, finalIqd: 100000 }], customerId: customer.id })
    const rec2 = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '1.500' }] })
    const otherItem = rec2.result.items[0].id

    // Same key, different customer → conflict, not a silent replay.
    await expectCode(
      app.sales.post(owner, { key: attemptKey, lines: [{ itemId: otherItem, finalIqd: 100000 }], customerId: customer.id }),
      'CONFLICT',
    )
    // Same key, identical payload → replay of the original sale.
    const replay = await app.sales.post(owner, { key: attemptKey, lines: [{ itemId: item, finalIqd: 100000 }], customerId: customer.id })
    expect(replay.saleId).toBe(first.saleId)
  })

  it('keeps the plain seller on the picker: create and list allowed, history and edits denied', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const sellerUser = await h.createUser(owner, { username: 'sale', displayName: 'بائع', roleIds: ['role_seller'] })
    const seller = sellerUser.actor

    const created = await app.customers.save(seller, { name: 'علي الديواني', phone: '07733334444' })
    expect(created.customerCode).toBe('CUS-000001')
    const list = await app.customers.list(seller, {})
    expect(list.map(r => r.name)).toEqual(['علي الديواني'])

    await expectCode(app.customers.save(seller, { id: created.id, name: 'علي الديواني الجديد' }), 'FORBIDDEN')
    await expectCode(app.customers.setActive(seller, { id: created.id, active: false }), 'FORBIDDEN')
    await expectCode(app.customers.history(seller, { id: created.id }), 'FORBIDDEN')
  })
})
