'use strict'
const { id, requirePermission, can, fail, cleanText, audit, nextSequence, allocateNumber, checkIdempotency, assertNoStocktake, digestOf, stable, requireKey } = require('./helpers.cjs')
const { iqd } = require('../core/gold.cjs')
const { isDateText, baghdadDateTime } = require('../core/dates.cjs')

module.exports = function createSales(ctx) {
  const { db } = ctx

// Karat buckets are created on demand; the list is managed in Settings.
  const emptyBucket = () => ({ count: 0, weightMg: 0 })
  const emptyByKarat = () => ({ 21: emptyBucket(), 24: emptyBucket() })

  function parseLines(input) {
    if (!Array.isArray(input) || !input.length) fail('INVALID_INPUT', 'أضف قطعة واحدة على الأقل إلى الفاتورة', { field: 'lines' })
    if (input.length > 200) fail('INVALID_INPUT', 'الحد الأقصى 200 قطعة في البيع الواحد', { field: 'lines' })
    const seen = new Set()
    const lines = input.map((line, index) => {
      const itemId = String(line?.itemId || '')
      if (!itemId) fail('INVALID_INPUT', 'بند بيع غير صالح', { field: 'lines' })
      if (seen.has(itemId)) fail('DUPLICATE_ITEM', 'هذه القطعة مضافة بالفعل في الفاتورة', { field: 'lines', details: { itemId } })
      seen.add(itemId)
      const finalIqd = iqd(line.finalIqd, `lines.${index}.finalIqd`)
      const version = line.version === undefined || line.version === null || line.version === '' ? null : Number(line.version)
      if (version !== null && !Number.isInteger(version)) fail('INVALID_INPUT', 'نسخة القطعة غير صالحة', { field: 'lines' })
      return { itemId, finalIqd, version }
    })
    return lines
  }

  async function post(actor, input = {}) {
    requirePermission(actor, 'sales.create')
    const lines = parseLines(input.lines)
    const customerId = input.customerId ? String(input.customerId) : null
    const payload = { lines: stable([...lines].sort((a, b) => a.itemId.localeCompare(b.itemId))), customer: customerId }
    return db.tx(async q => {
      const idem = await checkIdempotency(q, input.key, payload)
      if (idem.replay) return idem.replay
      await assertNoStocktake(q)
      const now = ctx.now().toISOString()
      let customer = null
      if (customerId) customer = await ctx.customers.loadForSale(q, customerId)
      const prepared = []
      for (const line of lines) {
        const item = await q.get(
          `SELECT ji.*, c.name AS category_name,
                  (SELECT ib.value FROM item_barcodes ib WHERE ib.item_id = ji.id AND ib.active = 1 AND ib.scannable = 1
                   ORDER BY CASE WHEN ib.type = 'INTERNAL' THEN 0 ELSE 1 END, ib.created_at LIMIT 1) AS primary_barcode
           FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id WHERE ji.id = ?`, [line.itemId],
        )
        if (!item) fail('NOT_FOUND', 'القطعة غير موجودة', { field: 'lines', details: { itemId: line.itemId } })
        if (item.stock_status !== 'AVAILABLE') {
          const reason = item.stock_status === 'SOLD' ? 'هذه القطعة مباعة مسبقاً' : 'هذه القطعة غير متاحة للبيع حالياً'
          fail('ITEM_UNAVAILABLE', reason + ' (' + item.item_code + ')', { field: 'lines', details: { itemId: item.id, status: item.stock_status } })
        }
        if (line.version !== null && line.version !== Number(item.version)) {
          fail('STALE_VERSION', 'تغيّرت بيانات القطعة ' + item.item_code + ' منذ إضافتها. أعد مسحها وراجعها.', { field: 'lines', details: { itemId: item.id } })
        }
        prepared.push({ line, item, barcode: item.primary_barcode || item.item_code })
      }
      const operationId = id(), number = await allocateNumber(q, 'SALE')
      const sequence = await nextSequence(q, 'POST_SEQ')
      const totalIqd = prepared.reduce((sum, entry) => sum + entry.line.finalIqd, 0)
      const byKarat = emptyByKarat()
      let totalWeightMg = 0
      for (const entry of prepared) {
        const bucket = byKarat[entry.item.karat] || (byKarat[entry.item.karat] = emptyBucket())
        bucket.count += 1
        bucket.weightMg += entry.item.net_weight_mg
        totalWeightMg += entry.item.net_weight_mg
      }
      const result = {
        saleId: operationId, operationId, number, sellerId: actor.id, sellerName: actor.displayName || actor.username,
        businessDate: ctx.date(), createdAt: now, totalIqd, currency: 'IQD', count: prepared.length, totalWeightMg, byKarat,
        customer: customer ? { ...customer } : null, items: [],
      }
      await q.run(
        `INSERT INTO operations(id, number, type, status, business_date, created_by, created_at, posted_at, post_sequence, idempotency_key, payload_digest, notes, version)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1)`,
        [operationId, number, 'SALE', 'POSTED', ctx.date(), actor.id, now, now, sequence, input.key, idem.digest, cleanText(input.notes, { max: 300 })],
      )
      await q.run('INSERT INTO sale_details(operation_id, seller_id, currency_code, total_iqd, customer_id, notes) VALUES (?,?,?,?,?,?)', [operationId, actor.id, 'IQD', totalIqd, customer ? customer.id : null, cleanText(input.notes, { max: 300 })])
      for (const { line, item, barcode } of prepared) {
        const opItemId = id()
        await q.run(
          `INSERT INTO operation_items(id, operation_id, item_id, direction, source_operation_item_id, barcode_snapshot, karat_snapshot, category_snapshot, gross_mg, other_mg, net_mg, before_status, after_status)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [opItemId, operationId, item.id, 'OUT', null, barcode, item.karat, item.category_name, item.gross_weight_mg, item.other_weight_mg, item.net_weight_mg, 'AVAILABLE', 'SOLD'],
        )
        await q.run('UPDATE jewelry_items SET stock_status = ?, version = version + 1, updated_at = ? WHERE id = ?', ['SOLD', now, item.id])
        const invSeq = await nextSequence(q, 'INV_SEQ')
        await q.run(
          `INSERT INTO inventory_ledger(id, operation_id, operation_item_id, item_id, movement_type, karat, qty_delta, gross_delta_mg, other_delta_mg, net_delta_mg, previous_status, new_status, seq, posted_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [id(), operationId, opItemId, item.id, 'SALE', item.karat, -1, -item.gross_weight_mg, -item.other_weight_mg, -item.net_weight_mg, 'AVAILABLE', 'SOLD', invSeq, now],
        )
        await q.run('INSERT INTO sale_prices(id, sale_id, operation_item_id, final_iqd) VALUES (?,?,?,?)', [id(), operationId, opItemId, line.finalIqd])
        result.items.push({
          itemId: item.id, itemCode: item.item_code, barcode, categoryName: item.category_name, karat: item.karat,
          grossMg: item.gross_weight_mg, otherMg: item.other_weight_mg, netMg: item.net_weight_mg,
          finalIqd: line.finalIqd, version: Number(item.version) + 1, operationItemId: opItemId,
        })
      }
      await q.run('UPDATE operations SET result_json = ? WHERE id = ?', [JSON.stringify(result), operationId])
      await audit(q, ctx, { actorId: actor.id, action: 'SALE_POSTED', entityType: 'operation', entityId: operationId, operationId, after: { number, count: result.count, totalIqd, totalWeightMg, itemIds: result.items.map(item => item.itemId) } })
      return result
    })
  }

  async function loadSale(q, operationId) {
    const op = await q.get(
      `SELECT o.*, sd.seller_id, sd.currency_code, sd.total_iqd, sd.customer_id, sd.notes AS sale_notes,
              u.display_name AS seller_name, c.customer_code AS customer_code, c.name AS customer_name, c.phone AS customer_phone
       FROM operations o JOIN sale_details sd ON sd.operation_id = o.id JOIN users u ON u.id = sd.seller_id
       LEFT JOIN customers c ON c.id = sd.customer_id
       WHERE o.id = ? AND o.type = 'SALE'`, [operationId],
    )
    if (!op) fail('NOT_FOUND', 'عملية البيع غير موجودة', { field: 'id' })
    const items = await q.all(
      `SELECT oi.*, sp.final_iqd FROM operation_items oi JOIN sale_prices sp ON sp.operation_item_id = oi.id
       WHERE oi.operation_id = ? ORDER BY oi.rowid`, [operationId],
    )
    const reversal = await q.get(
      `SELECT r.id, r.number, r.posted_at, r.notes, u.display_name AS created_by_name FROM operations r
       LEFT JOIN users u ON u.id = r.created_by WHERE r.reversal_of_id = ? AND r.status = 'POSTED'`, [operationId],
    )
    const byKarat = emptyByKarat()
    let totalWeightMg = 0
    for (const item of items) { const bucket = byKarat[item.karat_snapshot] || (byKarat[item.karat_snapshot] = emptyBucket()); bucket.count += 1; bucket.weightMg += item.net_mg; totalWeightMg += item.net_mg }
    return {
      id: op.id, number: op.number, sellerId: op.seller_id, sellerName: op.seller_name, businessDate: op.business_date,
      createdAt: op.created_at, postedAt: op.posted_at, totalIqd: op.total_iqd, currency: op.currency_code, notes: op.sale_notes,
      customer: op.customer_id ? { id: op.customer_id, code: op.customer_code, name: op.customer_name, phone: op.customer_phone } : null,
      count: items.length, totalWeightMg, byKarat, reversed: Boolean(reversal),
      reversal: reversal ? { id: reversal.id, number: reversal.number, postedAt: reversal.posted_at, reason: reversal.notes, createdByName: reversal.created_by_name } : null,
      items: items.map(item => ({
        itemId: item.item_id, operationItemId: item.id, itemCode: item.barcode_snapshot, barcode: item.barcode_snapshot,
        categoryName: item.category_snapshot, karat: item.karat_snapshot, grossMg: item.gross_mg, otherMg: item.other_mg,
        netMg: item.net_mg, finalIqd: item.final_iqd,
      })),
    }
  }

  async function list(actor, input = {}) {
    if (!can(actor, 'sales.viewOwn') && !can(actor, 'sales.viewAllPrices')) {
      requirePermission(actor, 'sales.viewOwn', 'sales.viewAllPrices')
    }
    const from = input.from ? String(input.from) : null
    const to = input.to ? String(input.to) : null
    if (from && !isDateText(from)) fail('INVALID_INPUT', 'تاريخ البداية غير صالح', { field: 'from' })
    if (to && !isDateText(to)) fail('INVALID_INPUT', 'تاريخ النهاية غير صالح', { field: 'to' })
    const seeAll = can(actor, 'sales.viewAllPrices')
    return db.read(async q => {
      const where = ["o.type = 'SALE'", "o.status = 'POSTED'"], params = []
      if (!seeAll) { where.push('sd.seller_id = ?'); params.push(actor.id) }
      if (from) { where.push('o.business_date >= ?'); params.push(from) }
      if (to) { where.push('o.business_date <= ?'); params.push(to) }
      const rows = await q.all(
        `SELECT o.id FROM operations o JOIN sale_details sd ON sd.operation_id = o.id
         WHERE ${where.join(' AND ')} ORDER BY o.post_sequence DESC LIMIT ?`,
        [...params, Math.min(500, Number(input.limit) || 100)],
      )
      const sales = []
      for (const row of rows) sales.push(await loadSale(q, row.id))
      return sales
    })
  }

  async function get(actor, input = {}) {
    if (!can(actor, 'sales.viewOwn') && !can(actor, 'sales.viewAllPrices')) requirePermission(actor, 'sales.viewOwn', 'sales.viewAllPrices')
    return db.read(async q => {
      const sale = await loadSale(q, input.id)
      if (!can(actor, 'sales.viewAllPrices') && sale.sellerId !== actor.id) fail('FORBIDDEN', 'تقتصر مراجعة المبيعات على عمليات البائع نفسه')
      return sale
    })
  }

  // MOB-04: when the confirmation of sales:post is lost, the phone asks by the
  // same idempotency key before any retry. An unknown or unposted key answers
  // {found:false} so the caller may safely reuse the key — the original post is
  // never duplicated. A seller never learns about another seller's key.
  async function statusByKey(actor, input = {}) {
    requirePermission(actor, 'sales.viewOwn', 'sales.viewAllPrices')
    const key = requireKey(input.key)
    return db.read(async q => {
      const row = await q.get(
        `SELECT id, created_by, status FROM operations WHERE idempotency_key = ? AND type = 'SALE'`, [key],
      )
      if (!row || row.status !== 'POSTED') return { found: false }
      if (!can(actor, 'sales.viewAllPrices') && row.created_by !== actor.id) return { found: false }
      return { found: true, sale: await loadSale(q, row.id) }
    })
  }

  return { post, list, get, statusByKey, emptyByKarat }
}
