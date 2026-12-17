'use strict'
const { id, requirePermission, can, fail, cleanText, audit, nextSequence, allocateNumber, checkIdempotency, assertNoStocktake, pageParams, activeKarats } = require('./helpers.cjs')
const { grams, weights } = require('../core/gold.cjs')

const countryNameSql = `coalesce((SELECT name FROM countries WHERE id=ji.country_id),
  CASE WHEN ji.notes LIKE 'عينة V0.7 · %' THEN
    CASE WHEN instr(substr(ji.notes,length('عينة V0.7 · ')+1),' · ')=0
      THEN substr(ji.notes,length('عينة V0.7 · ')+1)
      ELSE substr(substr(ji.notes,length('عينة V0.7 · ')+1),1,instr(substr(ji.notes,length('عينة V0.7 · ')+1),' · ')-1)
    END
  END)`
function inventorySearch(value, where, params) {
  const search = String(value ?? '').trim()
  if (!search) return
  const like = '%' + search.replace(/[!%_]/g, match=>'!'+match) + '%'
  where.push(`(ji.item_code LIKE ? ESCAPE '!' OR c.name LIKE ? ESCAPE '!' OR ${countryNameSql} LIKE ? ESCAPE '!' OR EXISTS (
    SELECT 1 FROM item_barcodes ib WHERE ib.item_id=ji.id AND ib.active=1 AND ib.scannable=1 AND ib.lookup_value LIKE ? ESCAPE '!'
  ))`)
  params.push(like, like, like, like)
}

module.exports = function createInventory(ctx) {
  const { db } = ctx

  function itemSnapshot(row) {
    return {
      itemId: row.id, code: row.item_code, itemCode: row.item_code, barcode: row.scanned_barcode || row.item_code,
      categoryId: row.category_id, categoryName: row.category_name, karat: row.karat,
      grossMg: row.gross_weight_mg, otherMg: row.other_weight_mg, netMg: row.net_weight_mg,
      gross: grams(row.gross_weight_mg), other: grams(row.other_weight_mg), net: grams(row.net_weight_mg),
      status: row.stock_status, available: row.stock_status === 'AVAILABLE', version: row.version,
    }
  }

  async function resolve(actor, input = {}) {
    requirePermission(actor, 'inventory.view')
    const raw = String(input.barcode ?? '').trim()
    if (!raw || raw.length > 64) fail('INVALID_INPUT', 'أدخل الباركود أو امسحه', { field: 'barcode' })
    return db.read(async q => {
      const row = await q.get(
        `SELECT ji.*, c.name AS category_name, ib.value AS scanned_barcode
         FROM item_barcodes ib
         JOIN jewelry_items ji ON ji.id = ib.item_id
         JOIN categories c ON c.id = ji.category_id
         WHERE ib.lookup_value = ? AND ib.active = 1 AND ib.scannable = 1 LIMIT 1`, [raw],
      )
      if (!row) fail('NOT_FOUND', 'الباركود غير مسجل في المخزون', { field: 'barcode' })
      return itemSnapshot(row)
    })
  }

  async function list(actor, input = {}) {
    requirePermission(actor, 'inventory.view')
    const { limit, offset, page, pageSize } = pageParams(input)
    const status = input.status === undefined ? 'AVAILABLE' : String(input.status)
    const karat = input.karat ? Number(input.karat) : null
    const categoryId = input.categoryId ? String(input.categoryId) : null
    const where = [], params = []
    if (status && status !== 'ALL') { where.push('ji.stock_status = ?'); params.push(status) }
    if (karat) { where.push('ji.karat = ?'); params.push(karat) }
    if (categoryId) { where.push('ji.category_id = ?'); params.push(categoryId) }
    inventorySearch(input.search, where, params)
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : ''
    return db.read(async q => {
      if (karat && !(await activeKarats(q)).includes(karat)) fail('INVALID_INPUT', 'العيار غير مفعّل في الإعدادات', { field: 'karat' })
      const total = !can(actor,"dashboard.view") ? null : Number(await q.scalar(`SELECT count(*) FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id ${clause}`, params))
      const rows = await q.all(
        `SELECT ji.*, c.name AS category_name, ${countryNameSql} AS country_name,
                coalesce(
                  (SELECT ib.value FROM item_barcodes ib WHERE ib.item_id=ji.id AND ib.active=1 AND ib.scannable=1 AND ib.type='EXTERNAL' AND ji.notes LIKE 'عينة V0.7 · %' LIMIT 1),
                  (SELECT ib.value FROM item_barcodes ib WHERE ib.item_id=ji.id AND ib.active=1 AND ib.scannable=1
                    ORDER BY CASE WHEN ib.type='INTERNAL' THEN 0 ELSE 1 END, ib.created_at LIMIT 1)
                ) AS primary_barcode,
                (SELECT count(*) FROM item_barcodes ib WHERE ib.item_id = ji.id AND ib.active = 1 AND ib.scannable = 1) AS barcode_count,
                (EXISTS (SELECT 1 FROM print_jobs pj WHERE pj.item_id = ji.id AND pj.status = 'CONFIRMED')) AS printed
         FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id
         ${clause} ORDER BY ji.created_at DESC, ji.item_code DESC LIMIT ? OFFSET ?`, [...params, limit+1, offset],
      )
      let totals = null
      if (can(actor, 'dashboard.view')) {
        const sumRows = await q.all(
          `SELECT ji.karat, count(*) AS count, coalesce(sum(ji.net_weight_mg),0) AS net_mg, coalesce(sum(ji.gross_weight_mg),0) AS gross_mg, coalesce(sum(ji.other_weight_mg),0) AS other_mg
           FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id ${clause} GROUP BY ji.karat`, params,
        )
        totals = { count: 0, netMg: 0, grossMg: 0, otherMg: 0, byKarat: {} }
        const conditions = [...where, "ji.stock_status='AVAILABLE'", "NOT EXISTS (SELECT 1 FROM print_jobs j WHERE j.item_id=ji.id AND j.status='CONFIRMED')"]
        totals.awaitingPrint = Number(await q.scalar(`SELECT count(*) FROM jewelry_items ji JOIN categories c ON c.id=ji.category_id WHERE ${conditions.join(' AND ')}`, params))
        for (const row of sumRows) {
          const bucket = { count: Number(row.count), netMg: Number(row.net_mg), grossMg: Number(row.gross_mg), otherMg: Number(row.other_mg) }
          totals.byKarat[row.karat] = bucket
          totals.count += bucket.count; totals.netMg += bucket.netMg; totals.grossMg += bucket.grossMg; totals.otherMg += bucket.otherMg
        }
      }
      return {
        hasNext:rows.length>limit, rows: rows.slice(0,limit).map(row => ({ ...itemSnapshot(row), countryName:row.country_name, primaryBarcode: row.primary_barcode, barcodeCount: Number(row.barcode_count), printed: Boolean(row.printed), createdAt: row.created_at, updatedAt: row.updated_at })),
        total, page, pageSize, totals,
      }
    })
  }

  async function getItem(actor, input = {}) {
    requirePermission(actor, 'inventory.view')
    return db.read(async q => {
      const row = await q.get(
        `SELECT ji.*, c.name AS category_name, s.name AS supplier_name, ${countryNameSql} AS country_name
         FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id
         LEFT JOIN suppliers s ON s.id = ji.original_supplier_id WHERE ji.id = ?`, [input.itemId],
      )
      if (!row) fail('NOT_FOUND', 'القطعة غير موجودة', { field: 'itemId' })
      const barcodes = await q.all('SELECT id, value, type, active, scannable, created_at, retired_at, reason FROM item_barcodes WHERE item_id = ? ORDER BY created_at', [row.id])
      const history = await q.all(
        `SELECT il.movement_type, il.qty_delta, il.gross_delta_mg, il.other_delta_mg, il.net_delta_mg, il.previous_status, il.new_status, il.posted_at,
                o.number AS operation_number, o.type AS operation_type, o.business_date
         FROM inventory_ledger il JOIN operations o ON o.id = il.operation_id
         WHERE il.item_id = ? ORDER BY il.seq`, [row.id],
      )
      const sales = []
      if (can(actor, 'sales.viewAllPrices')) {
        const saleRows = await q.all(
          `SELECT sp.final_iqd, sd.total_iqd, sd.currency_code, o.number, o.business_date, o.posted_at, o.id AS sale_id, u.display_name AS seller_name,
                  EXISTS (SELECT 1 FROM operations rev WHERE rev.reversal_of_id = o.id) AS reversed
           FROM sale_prices sp JOIN sale_details sd ON sd.operation_id = sp.sale_id JOIN operations o ON o.id = sp.sale_id
           JOIN users u ON u.id = sd.seller_id
           JOIN operation_items oi ON oi.id = sp.operation_item_id
           WHERE oi.item_id = ? ORDER BY o.posted_at`, [row.id],
        )
        for (const sale of saleRows) sales.push({ saleId: sale.sale_id, number: sale.number, finalIqd: sale.final_iqd, totalIqd: sale.total_iqd, currency: sale.currency_code, businessDate: sale.business_date, postedAt: sale.posted_at, sellerName: sale.seller_name, reversed: Boolean(sale.reversed) })
      }
      let debt = null
      if (can(actor, 'suppliers.view') || can(actor, 'dashboard.view')) {
        const debtRow = await q.get(
          `SELECT rdl.debt24_mg, rdl.source_net_mg, rdl.source_karat, rdl.cash_paid FROM operation_items oi
           JOIN receipt_debt_lines rdl ON rdl.operation_item_id = oi.id
           WHERE oi.item_id = ? AND oi.direction = 'IN' AND oi.operation_id = ? LIMIT 1`, [row.id, row.original_operation_id],
        )
        if (debtRow) debt = { debt24Mg: Number(debtRow.debt24_mg), sourceNetMg: Number(debtRow.source_net_mg), sourceKarat: Number(debtRow.source_karat), cashPaid: Boolean(debtRow.cash_paid) }
      }
      const card = {
        ...itemSnapshot(row), notes: row.notes, createdAt: row.created_at, updatedAt: row.updated_at,
        supplierName: row.supplier_name || null, countryName: row.country_name || null, barcodes,
        history: history.map(h => ({ movementType: h.movement_type, qtyDelta: h.qty_delta, grossDeltaMg: h.gross_delta_mg, otherDeltaMg: h.other_delta_mg, netDeltaMg: h.net_delta_mg, previousStatus: h.previous_status, newStatus: h.new_status, postedAt: h.posted_at, operationNumber: h.operation_number, operationType: h.operation_type, businessDate: h.business_date })),
        sales, debt,
      }
      return card
    })
  }

  // INV-009: approved weight correction with before/after snapshot and ledger movement.
  async function adjustWeight(actor, input = {}) {
    requirePermission(actor, 'adjustment.post')
    const reason = cleanText(input.reason, { max: 300, optional: false })
    const grossMg = weights(input.grossText, 'grossText')
    const otherMg = input.otherText === undefined || input.otherText === '' || input.otherText === null ? 0 : weights(input.otherText, 'otherText', { allowZero: true })
    if (otherMg >= grossMg) fail('INVALID_INPUT', 'وزن غير الذهب يجب أن يكون أقل من الوزن الإجمالي', { field: 'otherText' })
    const netMg = grossMg - otherMg
    const itemId = String(input.itemId || '')
    const payload = { itemId, grossMg, otherMg, reason }
    return db.tx(async q => {
      const idem = await checkIdempotency(q, input.key, payload)
      if (idem.replay) return idem.replay
      await assertNoStocktake(q)
      const item = await q.get('SELECT ji.*, c.name AS category_name FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id WHERE ji.id = ?', [itemId])
      if (!item) fail('NOT_FOUND', 'القطعة غير موجودة', { field: 'itemId' })
      if (item.stock_status !== 'AVAILABLE') fail('ITEM_UNAVAILABLE', 'تصحيح الوزن متاح للقطع المتاحة فقط', { field: 'itemId' })
      if (item.gross_weight_mg === grossMg && item.other_weight_mg === otherMg) fail('INVALID_INPUT', 'الوزن الجديد مطابق للوزن الحالي')
      const now = ctx.now().toISOString()
      const operationId = id(), number = await allocateNumber(q, 'ADJ'), sequence = await nextSequence(q, 'POST_SEQ')
      const opItemId = id()
      const result = {
        operationId, number, itemId, itemCode: item.item_code, reason,
        before: { grossMg: item.gross_weight_mg, otherMg: item.other_weight_mg, netMg: item.net_weight_mg },
        after: { grossMg, otherMg, netMg },
      }
      await q.run(
        `INSERT INTO operations(id, number, type, status, business_date, created_by, created_at, posted_at, post_sequence, idempotency_key, payload_digest, result_json, notes, version)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
        [operationId, number, 'ADJUSTMENT', 'POSTED', ctx.date(), actor.id, now, now, sequence, input.key, idem.digest, JSON.stringify(result), reason],
      )
      await q.run(
        `INSERT INTO operation_items(id, operation_id, item_id, direction, source_operation_item_id, barcode_snapshot, karat_snapshot, category_snapshot, gross_mg, other_mg, net_mg, before_status, after_status, notes)
         VALUES (?,?,?,?,NULL,?,?,?,?,?,?,?,?,?)`,
        [opItemId, operationId, item.id, 'ADJ', item.item_code, item.karat, item.category_name, item.gross_weight_mg, item.other_weight_mg, item.net_weight_mg, 'AVAILABLE', 'AVAILABLE', reason],
      )
      await q.run('UPDATE jewelry_items SET gross_weight_mg = ?, other_weight_mg = ?, net_weight_mg = ?, version = version + 1, updated_at = ? WHERE id = ?', [grossMg, otherMg, netMg, now, item.id])
      const invSeq = await nextSequence(q, 'INV_SEQ')
      await q.run(
        `INSERT INTO inventory_ledger(id, operation_id, operation_item_id, item_id, movement_type, karat, qty_delta, gross_delta_mg, other_delta_mg, net_delta_mg, previous_status, new_status, seq, posted_at)
         VALUES (?,?,?,?,?,?,0,?,?,?,?,?,?,?)`,
        [id(), operationId, opItemId, item.id, 'ADJUSTMENT', item.karat, grossMg - item.gross_weight_mg, otherMg - item.other_weight_mg, netMg - item.net_weight_mg, 'AVAILABLE', 'AVAILABLE', invSeq, now],
      )
      await audit(q, ctx, { actorId: actor.id, action: 'ITEM_WEIGHT_ADJUSTED', entityType: 'jewelry_item', entityId: item.id, operationId, before: result.before, after: { ...result.after, reason } })
      return result
    })
  }

  return { resolve, list, getItem, adjustWeight }
}

module.exports.inventorySearch = inventorySearch
