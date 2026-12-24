import { describe, it, expect, afterEach } from 'vitest'
import { makeHarness, addSupplier, receive, key, expectCode } from './helpers.mjs'
import { renderInvoice, sampleData, normalizeSpec, sanitizeUploadedHtml } from '../core/invoice.cjs'

const harnesses = []
async function harness() { const h = await makeHarness(); harnesses.push(h); return h }
afterEach(async () => { while (harnesses.length) await harnesses.pop().close() })

// One sale with a customer and one anonymous sale, ready for invoice tests.
async function makeSales(app, owner) {
  const supplier = await addSupplier(app, owner)
  const rec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '3.000' }, { karat: 21, gross: '2.000' }] })
  const items = rec.result.items
  const customer = await app.customers.save(owner, { name: 'هدى صابر', phone: '07711112222' })
  const sale = await app.sales.post(owner, {
    key: key(),
    lines: [{ itemId: items[0].id, finalIqd: 400000 }, { itemId: items[1].id, finalIqd: 250000 }],
    customerId: customer.id,
    notes: 'ملاحظة <b>خاصة</b> للفحص',
  })
  const rec2 = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 24, gross: '1.000' }] })
  const anonymous = await app.sales.post(owner, { key: key(), lines: [{ itemId: rec2.result.items[0].id, finalIqd: 90000 }] })
  return { sale, anonymous, customer }
}

describe('invoice templates registry', () => {
  it('seeds the default design and lists it for the owner and the seller, not the inventory role', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const list = await app.invoices.listTemplates(owner, {})
    expect(list.length).toBeGreaterThanOrEqual(1)
    expect(list[0]).toMatchObject({ name: 'الفاتورة القياسية', kind: 'DESIGN', isDefault: true, active: true })
    expect(list[0].spec.paper).toBe('a5')

    const seller = (await h.createUser(owner, { username: 'sale', displayName: 'بائع', roleIds: ['role_seller'] })).actor
    expect((await app.invoices.listTemplates(seller, {})).length).toBeGreaterThanOrEqual(1)

    const stock = (await h.createUser(owner, { username: 'stock1', displayName: 'مخزون', roleIds: ['role_inventory'] })).actor
    await expectCode(app.invoices.listTemplates(stock, {}), 'FORBIDDEN')
  })

  it('saves a design, bumps versions, refuses stale edits and audits every change', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app

    const created = await app.invoices.saveTemplate(owner, { spec: { name: 'فاتورة العيد', paper: 'a4', accent: '#aa2233', showSignature: false } })
    expect(created).toMatchObject({ name: 'فاتورة العيد', kind: 'DESIGN', version: 1, isDefault: false })
    expect(created.spec).toMatchObject({ paper: 'a4', accent: '#aa2233', showSignature: false })

    await expectCode(app.invoices.saveTemplate(owner, { id: created.id, version: 5, spec: { name: 'x' } }), 'STALE_VERSION')
    const updated = await app.invoices.saveTemplate(owner, { id: created.id, version: 1, spec: { name: 'فاتورة العيد المعدلة', paper: 'a4' } })
    expect(updated).toMatchObject({ id: created.id, version: 2, name: 'فاتورة العيد المعدلة' })

    const audits = await app.reports.auditLogs(owner, { entityType: 'invoice_template' })
    const actions = audits.map(entry => entry.action)
    expect(actions).toContain('INVOICE_TEMPLATE_CREATED')
    expect(actions).toContain('INVOICE_TEMPLATE_UPDATED')

    const seller = (await h.createUser(owner, { username: 'sale', displayName: 'بائع', roleIds: ['role_seller'] })).actor
    await expectCode(app.invoices.saveTemplate(seller, { spec: { name: 'ممنوع' } }), 'FORBIDDEN')
  })

  it('switches the default template exclusively and refuses to delete the default', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const list = await app.invoices.listTemplates(owner, {})
    const original = list[0]
    const created = await app.invoices.saveTemplate(owner, { spec: { name: 'رول الكاشير', paper: 'roll80' }, setDefault: true })
    expect(created.isDefault).toBe(true)

    const after = await app.invoices.listTemplates(owner, {})
    expect(after.find(t => t.id === created.id).isDefault).toBe(true)
    expect(after.find(t => t.id === original.id).isDefault).toBe(false)

    await expectCode(app.invoices.deleteTemplate(owner, { id: created.id }), 'DEPENDENCY_EXISTS')
    await app.invoices.setDefault(owner, { id: original.id })
    const removed = await app.invoices.deleteTemplate(owner, { id: created.id })
    expect(removed).toBe(true)
    expect((await app.invoices.listTemplates(owner, {})).map(t => t.id)).not.toContain(created.id)
  })

  it('uploads an HTML template, strips scripts and refuses files without tokens', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app

    const uploaded = await app.invoices.uploadTemplate(owner, {
      name: 'قالب المتجر',
      html: '<html dir="rtl"><body><h1>{{shop}}</h1>{{items}}{{totals}}<script>alert(1)</script><img src="x" onerror="alert(2)"></body></html>',
    })
    expect(uploaded).toMatchObject({ name: 'قالب المتجر', kind: 'HTML', isDefault: false })
    expect(uploaded.spec.html).not.toMatch(/<script/i)
    expect(uploaded.spec.html).not.toMatch(/onerror/i)
    expect(uploaded.spec.html).toContain('{{shop}}')

    await expectCode(app.invoices.uploadTemplate(owner, { name: 'بلا رموز', html: '<p>قالب بدون رموز</p>' }), 'INVALID_INPUT')
    await expectCode(app.invoices.uploadTemplate(owner, { name: 'فارغ', html: '   ' }), 'INVALID_INPUT')
    await expectCode(app.invoices.uploadTemplate(owner, { name: '', html: '{{total}}' }), 'INVALID_INPUT')

    const seller = (await h.createUser(owner, { username: 'sale', displayName: 'بائع', roleIds: ['role_seller'] })).actor
    await expectCode(app.invoices.uploadTemplate(seller, { name: 'ممنوع', html: '{{total}}' }), 'FORBIDDEN')

    const audits = await app.reports.auditLogs(owner, { entityType: 'invoice_template' })
    expect(audits.map(entry => entry.action)).toContain('INVOICE_TEMPLATE_UPLOADED')
  })
})

describe('invoice rendering', () => {
  it('uses corrected inventory and updated shop identity for a customer sale, excluding void items', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const { settings, inventory, customers, sales, invoices } = h.app
    const { result } = await receive(h.app, owner, {
      dealType: 'OPENING', lines: [{ karat: 21, gross: '2' }, { karat: 21, gross: '3' }],
    })
    const [piece, duplicate] = result.items
    await inventory.adjustWeight(owner, { itemId: piece.id, grossText: '2.375', reason: 'تصحيح الوزن', key: key() })
    await inventory.voidItem(owner, { itemId: duplicate.id, reason: 'تكرار', key: key() })
    const customer = await customers.save(owner, { name: 'زبون الاختبار', phone: '07711112222' })
    const sell = itemId => sales.post(owner, {
      key: key(), customerId: customer.id, lines: [{ itemId, finalIqd: 250000 }],
    })
    await expectCode(sell(duplicate.id), 'ITEM_UNAVAILABLE')
    const sale = await sell(piece.id)
    expect(sale.totalWeightMg).toBe(2375)
    await settings.save(owner, { shopName: 'مجوهرات الاختبار' })
    const invoice = await invoices.render(owner, { saleId: sale.saleId })
    expect(invoice.printHtml).toContain('مجوهرات الاختبار')
    expect(invoice.printHtml).toContain(customer.name)
    expect(invoice.printHtml).toContain('2.375')
  })

  it('renders the sale with the default design: shop, customer, items, totals and escaping', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const { sale } = await makeSales(app, owner)

    const res = await app.invoices.render(owner, { saleId: sale.saleId })
    expect(res.printHtml).toBeTruthy()
    expect(res.number).toBe(sale.number)
    expect(res.templateName).toBe('الفاتورة القياسية')
    expect(res.printHtml).toContain('محل الاختبار')
    expect(res.printHtml).toContain('هدى صابر')
    expect(res.printHtml).toContain('CUS-000001')
    expect(res.printHtml).toContain('650,000 د.ع')
    // The HTML inside the notes is escaped, never injected as markup.
    expect(res.printHtml).toContain('&lt;b&gt;خاصة&lt;/b&gt;')
    expect(res.printHtml).not.toContain('<b>خاصة</b>')

    const audits = await app.reports.auditLogs(owner, { action: 'INVOICE_PRINTED' })
    expect(audits.some(entry => entry.entityId === sale.saleId)).toBe(true)
  })

  it('renders an anonymous sale as a cash customer and honours the chosen template', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const { anonymous } = await makeSales(app, owner)
    const template = await app.invoices.saveTemplate(owner, { spec: { name: 'مختصرة', showWeights: false, showKaratSummary: false, showSignature: false }, setDefault: false })

    const res = await app.invoices.render(owner, { saleId: anonymous.saleId, templateId: template.id })
    expect(res.printHtml).toContain('زبون نقدي')
    expect(res.templateName).toBe('مختصرة')
  })

  it('preview returns the html for the screen without printing or auditing, and refuses non-managers', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const { sale } = await makeSales(app, owner)

    const res = await app.invoices.render(owner, { saleId: sale.saleId, preview: true })
    expect(res.html).toBeTruthy()
    expect(res.printHtml).toBeUndefined()

    const sample = await app.invoices.preview(owner, { spec: { name: 'تجربة', paper: 'roll80', accent: '#112233' } })
    expect(sample.html).toContain('محل الاختبار') // the sample renders with the shop identity
    expect(sample.html).toContain('عيار 21')
    expect(sample.spec.paper).toBe('roll80')

    const seller = (await h.createUser(owner, { username: 'sale', displayName: 'بائع', roleIds: ['role_seller'] })).actor
    await expectCode(app.invoices.preview(seller, { spec: { name: 'x' } }), 'FORBIDDEN')
  })

  it("keeps the seller inside his own sales: his invoice prints, another seller's sale is refused", async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    const sellerUser = await h.createUser(owner, { username: 'sale', displayName: 'بائع', roleIds: ['role_seller'] })
    const seller = sellerUser.actor

    const sellerRec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '1.000' }] })
    const sellerSale = await app.sales.post(seller, { key: key(), lines: [{ itemId: sellerRec.result.items[0].id, finalIqd: 50000 }] })
    const ownerRec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '2.000' }] })
    const ownerSale = await app.sales.post(owner, { key: key(), lines: [{ itemId: ownerRec.result.items[0].id, finalIqd: 120000 }] })

    const res = await app.invoices.render(seller, { saleId: sellerSale.saleId })
    expect(res.number).toBe(sellerSale.number)
    await expectCode(app.invoices.render(seller, { saleId: ownerSale.saleId }), 'FORBIDDEN')
  })

  it('renders an uploaded template by replacing its tokens and clearing unknown ones', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const { sale } = await makeSales(app, owner)
    const uploaded = await app.invoices.uploadTemplate(owner, {
      name: 'قالب مرفوع',
      html: '<div class="t">المحل: {{shop}} | الزبون: {{customer}} | المبلغ: {{total}} | {{items}} | {{totals}} | {{karat_summary}} | {{unknown_token}} | {{count}}</div>',
    })

    const res = await app.invoices.render(owner, { saleId: sale.saleId, templateId: uploaded.id })
    expect(res.printHtml).toContain('المحل: محل الاختبار')
    expect(res.printHtml).toContain('الزبون: هدى صابر')
    expect(res.printHtml).toContain('المبلغ: 650,000 د.ع')
    expect(res.printHtml).toContain('inv-items')
    expect(res.printHtml).toContain('عيار 21 · 2 قطعة')
    expect(res.printHtml).not.toContain('{{')
    expect(res.printHtml).not.toContain('unknown_token')
  })
})

describe('invoice renderer units', () => {
  it('normalizes specs with safe fallbacks', () => {
    const spec = normalizeSpec({ name: '  ', paper: 'a9', accent: 'red', fontScale: 9 })
    expect(spec.name).toBe('قالب فاتورة')
    expect(spec.paper).toBe('a5')
    expect(spec.accent).toBe('#8a6a2e')
    expect(spec.fontScale).toBe(1.3)
  })

  it('sanitizes active content from uploaded html', () => {
    const dirty = '<p onclick="x()">{{total}}</p><script>bad()</script><iframe src="x"></iframe><a href="javascript:bad()">x</a>'
    const clean = sanitizeUploadedHtml(dirty)
    expect(clean).not.toMatch(/script|iframe|onclick|javascript/i)
    expect(clean).toContain('{{total}}')
  })

  it('renders sample data into a full RTL document', () => {
    const html = renderInvoice({ kind: 'DESIGN', spec: normalizeSpec({}) }, sampleData())
    expect(html).toContain('dir="rtl"')
    expect(html).toContain('فاتورة بيع')
    expect(html).toContain('S-000123')
    expect(html).toContain('2,850,000 د.ع')
    expect(html).toContain('أحمد كاظم')
  })
})
