'use strict'
const { id, requirePermission, fail, cleanText, audit, nextSequence, allocateNumber, checkIdempotency, assertNoStocktake } = require('./helpers.cjs')
const { iqd } = require('../core/gold.cjs')

module.exports = function createReturns(ctx) {
  const { db } = ctx

  async function inspect(q, supplierId, itemIds) {
    const supplier = await q.get('SELECT * FROM suppliers WHERE id = ?', [supplierId])
    if (!supplier) fail('NOT_FOUND', 'المورد غير موجود', { field: 'supplierId' })
    if (!supplier.active) fail('INVALID_INPUT', 'المورد معطل', { field: 'supplierId' })
    const ids = [...new Set(Array.isArray(itemIds) ? itemIds.map(String) : [])]
    if (!ids.length) fail('INVALID_INPUT', 'اختر قطعة واحدة على الأقل للإرجاع', { field: 'itemIds' })
    const balances = await ctx.suppliers.balancesIn(q, supplier.id)
    const items = []
    let totalDebt = 0
    let hasIneligible = false
    for (const itemId of ids) {
      const row = await q.get(
        `SELECT ji.id, ji.item_code, ji.karat, ji.gross_weight_mg, ji.other_weight_mg, ji.net_weight_mg, ji.stock_status, ji.version,
                ji.original_supplier_id, c.name AS category_name,
                rdl.debt24_mg, rdl.source_net_mg, rdl.source_karat, rdl.cash_paid, rdl.operation_item_id AS receipt_operation_item_id,
                oi.operation_id AS receipt_operation_id, oi.category_snapshot, oi.barcode_snapshot, op.number AS receipt_number, op.type AS receipt_type
         FROM jewelry_items ji
         JOIN categories c ON c.id = ji.category_id
         LEFT JOIN operations op ON op.id = ji.original_operation_id
         LEFT JOIN operation_items oi ON oi.item_id = ji.id AND oi.direction = 'IN' AND oi.operation_id = ji.original_operation_id
         LEFT JOIN receipt_debt_lines rdl ON rdl.operation_item_id = oi.id
         WHERE ji.id = ? LIMIT 1`, [itemId],
      )
      if (!row) fail('NOT_FOUND', 'القطعة غير موجودة', { field: 'itemIds' })
      let reason = null
      if (row.stock_status !== 'AVAILABLE') reason = 'القطعة غير متاحة للرد (مباعة أو معادة سابقاً)'
      else if (row.original_supplier_id !== supplier.id) reason = 'القطعة ليست من توريد هذا المورد'
      else if (!row.receipt_operation_item_id || row.receipt_type !== 'RECEIPT') reason = 'القطعة من مخزون افتتاحي ولا مورد لها'
      else if (row.cash_paid) reason = 'القطعة مسددة نقداً؛ يتوقف ردّها حتى يوثّق المالك اتفاق التسوية'
      else if (!(Number(row.debt24_mg) > 0)) reason = 'لا توجد حصة دين مسجلة لهذه القطعة'
      const eligible = !reason
      if (!eligible) hasIneligible = true
      const debt24Mg = eligible ? Number(row.debt24_mg) : 0
      totalDebt += debt24Mg
      items.push({
        itemId: row.id, itemCode: row.item_code, barcode: row.barcode_snapshot, category: row.category_name,
        karat: row.karat, netMg: row.net_weight_mg, version: row.version, receiptNumber: row.receipt_number,
        debt24Mg: eligible ? Number(row.debt24_mg) : 0, storedDebt24Mg: Number(row.debt24_mg || 0), eligible, reason,
        receiptOperationItemId: row.receipt_operation_item_id,
      })
    }
    const exceedsDebt = totalDebt > balances.gold24Mg
    return { supplier, balances, items, totalDebt24Mg: totalDebt, exceedsDebt, hasIneligible }
  }

  // Lists items bought from a supplier that are still on hand, with each item's
  // stored debt share; used by the supplier-return screen to pick pieces.
  async function candidates(actor, input = {}) {
    requirePermission(actor, 'supplier.return')
    return db.read(async q => {
      const supplier = await q.get('SELECT * FROM suppliers WHERE id = ?', [input.supplierId])
      if (!supplier) fail('NOT_FOUND', 'المورد غير موجود', { field: 'supplierId' })
      const rows = await q.all(
        "SELECT id FROM jewelry_items WHERE original_supplier_id = ? AND stock_status = 'AVAILABLE' ORDER BY item_code",
        [supplier.id],
      )
      const ids = rows.map(row => row.id)
      if (!ids.length) return { supplierId: supplier.id, supplierName: supplier.name, items: [], totalDebt24Mg: 0, exceedsDebt: false, feeBalanceIqd: (await ctx.suppliers.balancesIn(q, supplier.id)).feeIqd, goldBalanceMg: (await ctx.suppliers.balancesIn(q, supplier.id)).gold24Mg }
      const info = await inspect(q, supplier.id, ids)
      return {
        supplierId: info.supplier.id, supplierName: info.supplier.name, items: info.items, totalDebt24Mg: info.totalDebt24Mg,
        exceedsDebt: info.exceedsDebt, feeBalanceIqd: info.balances.feeIqd, goldBalanceMg: info.balances.gold24Mg,
      }
    })
  }

  async function preview(actor, input = {}) {
    requirePermission(actor, 'supplier.return')
    return db.read(async q => {
      const info = await inspect(q, input.supplierId, input.itemIds)
      const errors = []
      for (const item of info.items) if (!item.eligible) errors.push({ code: 'ITEM_NOT_RETURNABLE', message: `${item.itemCode}: ${item.reason}` })
      if (info.exceedsDebt) errors.push({ code: 'EXCEEDS_DEBT', message: 'مجموع حصص القطع يتجاوز دين المورد المتبقي؛ يتوقف الرد حتى يوثّق المالك اتفاق التسوية' })
      return {
        supplierId: info.supplier.id, supplierName: info.supplier.name, items: info.items, totalDebt24Mg: info.totalDebt24Mg,
        feeBalanceIqd: info.balances.feeIqd, goldBalanceMg: info.balances.gold24Mg, exceedsDebt: info.exceedsDebt,
        valid: errors.length === 0, errors,
      }
    })
  }

  async function post(actor, input = {}) {
    requirePermission(actor, 'supplier.return')
    const feeReduction = input.feeReductionIqd === undefined || input.feeReductionIqd === '' || input.feeReductionIqd === null ? 0 : iqd(input.feeReductionIqd, 'feeReductionIqd', { allowZero: true })
    const payload = { supplierId: String(input.supplierId || ''), itemIds: [...new Set((input.itemIds || []).map(String))].sort(), feeReductionIqd: feeReduction }
    return db.tx(async q => {
      const idem = await checkIdempotency(q, input.key, payload)
      if (idem.replay) return idem.replay
      await assertNoStocktake(q)
      const info = await inspect(q, input.supplierId, input.itemIds)
      const errors = []
      for (const item of info.items) if (!item.eligible) errors.push({ code: 'ITEM_NOT_RETURNABLE', message: `${item.itemCode}: ${item.reason}` })
      if (info.exceedsDebt) errors.push({ code: 'EXCEEDS_DEBT', message: 'مجموع حصص القطع يتجاوز دين المورد المتبقي؛ يتوقف الرد حتى يوثّق المالك اتفاق التسوية' })
      if (errors.length) fail('INVALID_INPUT', errors[0].message, { details: { errors } })
      if (feeReduction > info.balances.feeIqd) fail('INSUFFICIENT_BALANCE', 'تخفيض الأجر أكبر من رصيد الأجر المتبقي', { field: 'feeReductionIqd' })
      const now = ctx.now().toISOString()
      const operationId = id(), number = await allocateNumber(q, 'SRET')
      const sequence = await nextSequence(q, 'POST_SEQ')
      const operationResult = {
        operationId, number, supplierId: info.supplier.id, totalDebt24Mg: info.totalDebt24Mg, feeReductionIqd: feeReduction,
        before: { gold24Mg: info.balances.gold24Mg, feeIqd: info.balances.feeIqd },
        after: { gold24Mg: info.balances.gold24Mg - info.totalDebt24Mg, feeIqd: info.balances.feeIqd - feeReduction },
        itemIds: info.items.map(item => item.itemId),
      }
      await q.run(
        `INSERT INTO operations(id, number, type, status, supplier_id, business_date, created_by, created_at, posted_at, post_sequence, idempotency_key, payload_digest, result_json, notes, version)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
        [operationId, number, 'SUPPLIER_RETURN', 'POSTED', info.supplier.id, ctx.date(), actor.id, now, now, sequence, input.key, idem.digest, JSON.stringify(operationResult), cleanText(input.notes, { max: 300 })],
      )
      await q.run('INSERT INTO supplier_returns(operation_id, supplier_id, fee_reduction_iqd) VALUES (?,?,?)', [operationId, info.supplier.id, feeReduction])
      for (const item of info.items) {
        const itemRow = await q.get('SELECT * FROM jewelry_items WHERE id = ?', [item.itemId])
        const opItemId = id()
        await q.run(
          `INSERT INTO operation_items(id, operation_id, item_id, direction, source_operation_item_id, barcode_snapshot, karat_snapshot, category_snapshot, gross_mg, other_mg, net_mg, before_status, after_status)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [opItemId, operationId, item.itemId, 'OUT', item.receiptOperationItemId, item.barcode || item.itemCode, item.karat, item.category, itemRow.gross_weight_mg, itemRow.other_weight_mg, itemRow.net_weight_mg, 'AVAILABLE', 'RETURNED'],
        )
        await q.run('UPDATE jewelry_items SET stock_status = ?, version = version + 1, updated_at = ? WHERE id = ?', ['RETURNED', now, item.itemId])
        const invSeq = await nextSequence(q, 'INV_SEQ')
        await q.run(
          `INSERT INTO inventory_ledger(id, operation_id, operation_item_id, item_id, movement_type, karat, qty_delta, gross_delta_mg, other_delta_mg, net_delta_mg, previous_status, new_status, seq, posted_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [id(), operationId, opItemId, item.itemId, 'SUPPLIER_RETURN', item.karat, -1, -itemRow.gross_weight_mg, -itemRow.other_weight_mg, -itemRow.net_weight_mg, 'AVAILABLE', 'RETURNED', invSeq, now],
        )
      }
      if (info.totalDebt24Mg > 0) {
        const seq = await nextSequence(q, 'SUP_LEDGER_SEQ')
        await q.run('INSERT INTO supplier_ledger(id, account_id, operation_id, entry_type, amount_delta, description, posted_at, seq) VALUES (?,?,?,?,?,?,?,?)',
          [id(), info.balances.goldAccountId, operationId, 'RETURN_GOLD', -info.totalDebt24Mg, 'إرجاع قطع إلى المورد بحصصها المحفوظة', now, seq])
      }
      if (feeReduction > 0) {
        const seq = await nextSequence(q, 'SUP_LEDGER_SEQ')
        await q.run('INSERT INTO supplier_ledger(id, account_id, operation_id, entry_type, amount_delta, description, posted_at, seq) VALUES (?,?,?,?,?,?,?,?)',
          [id(), info.balances.feeAccountId, operationId, 'RETURN_FEE_REDUCTION', -feeReduction, 'تخفيض أجر متفق عليه عند الإرجاع', now, seq])
      }
      await audit(q, ctx, { actorId: actor.id, action: 'SUPPLIER_RETURN_POSTED', entityType: 'supplier', entityId: info.supplier.id, operationId, before: operationResult.before, after: operationResult.after })
      return operationResult
    })
  }

  return { preview, post, candidates }
}
