'use strict'
const { id, requirePermission, can, fail, cleanText, audit, nextSequence, pageParams } = require('./helpers.cjs')

module.exports = function createCustomers(ctx) {
  const { db } = ctx

  // Everyone who can ring a sale may look customers up by name/phone to attach
  // one to the invoice; the full registry and purchase history stay behind
  // customers.view / customers.manage.
  function requireLookup(actor) {
    requirePermission(actor, 'customers.view', 'customers.manage', 'sales.create')
  }

  function rowOf(row, stats) {
    return {
      id: row.id, customerCode: row.customer_code, name: row.name, phone: row.phone,
      notes: row.notes, active: Boolean(row.active), version: row.version,
      purchases: stats ? Number(stats.purchases) : 0, lastPurchaseAt: stats?.last_at || null,
    }
  }

  async function statsByCustomer(q) {
    const rows = await q.all(
      `SELECT sd.customer_id AS cid, count(*) AS purchases, max(o.posted_at) AS last_at
       FROM sale_details sd JOIN operations o ON o.id = sd.operation_id
       WHERE sd.customer_id IS NOT NULL AND o.status = 'POSTED'
       GROUP BY sd.customer_id`,
    )
    return new Map(rows.map(row => [row.cid, row]))
  }

  async function list(actor, input = {}) {
    requireLookup(actor)
    const search = cleanText(input.search, { max: 80 }) || ''
    return db.read(async q => {
      const params = []
      let where = '1=1'
      if (search) {
        where = `(name LIKE ? OR phone LIKE ? OR customer_code LIKE ?)`
        const term = '%' + search.replace(/[%_]/g, m => '\\' + m) + '%'
        params.push(term, term, term)
      }
      if (!input.includeInactive) where += ' AND active = 1'
      const rows = await q.all(
        `SELECT * FROM customers WHERE ${where} ORDER BY active DESC, name LIMIT 200`, params,
      )
      const stats = await statsByCustomer(q)
      return rows.map(row => rowOf(row, stats.get(row.id)))
    })
  }

  async function save(actor, input = {}) {
    requirePermission(actor, 'customers.manage', 'sales.create')
    const name = cleanText(input.name, { max: 100, optional: false })
    const phone = cleanText(input.phone, { max: 40 })
    const notes = cleanText(input.notes, { max: 500 })
    return db.tx(async q => {
      const now = ctx.now().toISOString()
      if (input.id) {
        // Editing an existing file is registry management, not counter work.
        requirePermission(actor, 'customers.manage')
        const current = await q.get('SELECT * FROM customers WHERE id = ?', [input.id])
        if (!current) fail('NOT_FOUND', 'الزبون غير موجود', { field: 'id' })
        await q.run('UPDATE customers SET name = ?, phone = ?, notes = ?, version = version + 1 WHERE id = ?', [name, phone, notes, current.id])
        await audit(q, ctx, {
          actorId: actor.id, action: 'CUSTOMER_UPDATED', entityType: 'customer', entityId: current.id,
          before: { name: current.name, phone: current.phone, notes: current.notes },
          after: { name, phone, notes },
        })
        return { id: current.id, customerCode: current.customer_code, name, version: current.version + 1 }
      }
      // Guard against the same person being registered twice from the counter:
      // an exact name + phone match is refused with the existing id so the
      // caller can simply select it instead.
      if (phone) {
        const twin = await q.get('SELECT id, customer_code FROM customers WHERE name = ? AND phone = ? AND active = 1', [name, phone])
        if (twin) {
          fail('DUPLICATE', 'هذا الزبون مسجل مسبقاً بهذا الاسم والهاتف', { field: 'name', details: { existingId: twin.id, existingCode: twin.customer_code } })
        }
      }
      const n = await nextSequence(q, 'NUM_CUS')
      const code = 'CUS-' + String(n).padStart(6, '0')
      const customerId = id()
      await q.run('INSERT INTO customers(id, customer_code, name, phone, notes, active, created_at, version) VALUES (?,?,?,?,?,1,?,1)', [customerId, code, name, phone, notes, now])
      await audit(q, ctx, { actorId: actor.id, action: 'CUSTOMER_CREATED', entityType: 'customer', entityId: customerId, after: { code, name, phone } })
      return { id: customerId, customerCode: code, name, version: 1 }
    })
  }

  async function setActive(actor, input = {}) {
    requirePermission(actor, 'customers.manage')
    return db.tx(async q => {
      const customer = await q.get('SELECT * FROM customers WHERE id = ?', [input.id])
      if (!customer) fail('NOT_FOUND', 'الزبون غير موجود', { field: 'id' })
      const active = input.active ? 1 : 0
      await q.run('UPDATE customers SET active = ?, version = version + 1 WHERE id = ?', [active, customer.id])
      await audit(q, ctx, { actorId: actor.id, action: active ? 'CUSTOMER_ENABLED' : 'CUSTOMER_DISABLED', entityType: 'customer', entityId: customer.id, before: { active: Boolean(customer.active) }, after: { active: Boolean(active) } })
      return { id: customer.id, active: Boolean(active) }
    })
  }

  // The customer's purchases across all sellers — registry visibility, so a
  // plain seller (own sales only) cannot read other sellers' invoices.
  async function history(actor, input = {}) {
    requirePermission(actor, 'customers.view', 'customers.manage')
    return db.read(async q => {
      const customer = await q.get('SELECT * FROM customers WHERE id = ?', [input.id])
      if (!customer) fail('NOT_FOUND', 'الزبون غير موجود', { field: 'id' })
      const { limit, offset, page, pageSize } = pageParams({ page: input.page, pageSize: input.pageSize })
      const rows = await q.all(
        `SELECT o.id, o.number, o.business_date, o.posted_at, o.status, sd.total_iqd,
                u.display_name AS seller_name,
                (SELECT count(*) FROM operation_items oi WHERE oi.operation_id = o.id) AS pieces,
                EXISTS (SELECT 1 FROM operations r WHERE r.reversal_of_id = o.id AND r.status = 'POSTED') AS reversed
         FROM sale_details sd
         JOIN operations o ON o.id = sd.operation_id
         JOIN users u ON u.id = sd.seller_id
         WHERE sd.customer_id = ?
         ORDER BY o.post_sequence DESC LIMIT ? OFFSET ?`,
        [customer.id, limit, offset],
      )
      const total = Number(await q.scalar('SELECT count(*) FROM sale_details WHERE customer_id = ?', [customer.id]))
      // The purchase total covers the customer's whole history, not only the
      // current page (sales beyond the requested page used to drop out of
      // the sum, understating the customer's total purchases).
      const totalIqd = Number(
        await q.scalar(
          `SELECT coalesce(sum(sd.total_iqd), 0)
           FROM sale_details sd JOIN operations o ON o.id = sd.operation_id
           WHERE sd.customer_id = ?
             AND NOT EXISTS (SELECT 1 FROM operations r WHERE r.reversal_of_id = o.id AND r.status = 'POSTED')`,
          [customer.id],
        ),
      )
      const sales = rows.map(row => {
        return {
          operationId: row.id, number: row.number, businessDate: row.business_date, postedAt: row.posted_at,
          sellerName: row.seller_name, pieces: Number(row.pieces), totalIqd: Number(row.total_iqd),
          reversed: Boolean(row.reversed),
        }
      })
      return {
        customer: rowOf(customer, (await statsByCustomer(q)).get(customer.id)),
        page, pageSize, total, sales, totalIqd,
      }
    })
  }

  // Used by sales.post to validate and snapshot the customer on the invoice.
  async function loadForSale(q, customerId) {
    const row = await q.get('SELECT id, customer_code, name, phone, active FROM customers WHERE id = ?', [customerId])
    if (!row) fail('NOT_FOUND', 'الزبون غير موجود', { field: 'customerId' })
    if (!row.active) fail('INVALID_INPUT', 'ملف الزبون معطل — فعّله من سجل الزبائن قبل البيع', { field: 'customerId' })
    return { id: row.id, code: row.customer_code, name: row.name, phone: row.phone }
  }

  return { list, save, setActive, history, loadForSale }
}
