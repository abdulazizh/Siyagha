'use strict'
const { id, requirePermission, fail, cleanText, audit, nextSequence, allocateNumber, checkIdempotency, assertNoStocktake } = require('./helpers.cjs')
const { weights, iqd, grams, toPure24Mg } = require('../core/gold.cjs')

module.exports = function createSettlements(ctx) {
  const { db } = ctx

  async function pureBalanceIn(q) {
    return Number(await q.scalar("SELECT coalesce(sum(delta_mg),0) FROM weight_ledger WHERE bucket = 'PURE24'"))
  }

  // 24k equivalent of a weight, 0 when the karat cannot be converted.
  function pureOf(weightMg, karat) {
    try { return toPure24Mg(weightMg, karat) } catch { return 0 }
  }

  // Pieces of this supplier that are still on hand. Their gold is the physical
  // backing of the debt, so the shop may hand it back as a gold settlement.
  async function supplierPieces(q, supplierId) {
    const rows = await q.all(
      `SELECT ji.id, ji.item_code, ji.karat, ji.gross_weight_mg, ji.other_weight_mg, ji.net_weight_mg, ji.stock_status,
              ji.original_operation_id, c.name AS category_name,
              (SELECT ib.value FROM item_barcodes ib WHERE ib.item_id = ji.id AND ib.active = 1 AND ib.scannable = 1
               ORDER BY CASE WHEN ib.type = 'INTERNAL' THEN 0 ELSE 1 END, ib.created_at LIMIT 1) AS primary_barcode
       FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id
       WHERE ji.original_supplier_id = ? AND ji.stock_status = 'AVAILABLE'
       ORDER BY ji.created_at, ji.rowid`, [supplierId])
    return rows.map(row => ({ ...row, pure24Mg: pureOf(row.net_weight_mg, row.karat) })).filter(row => row.pure24Mg > 0)
  }

  // Largest amount (in the piece's own karat) whose 24k equivalent does not
  // exceed `remainingPureMg`.
  function maxTakeMg(piece, remainingPureMg) {
    const karat = Number(piece.karat)
    if (piece.pure24Mg <= remainingPureMg) return piece.net_weight_mg
    let take = Math.floor((remainingPureMg * 24) / karat)
    if (take > piece.net_weight_mg) take = piece.net_weight_mg
    while (take > 0 && pureOf(take, karat) > remainingPureMg) take--
    while (take < piece.net_weight_mg && pureOf(take + 1, karat) <= remainingPureMg) take++
    return take > 0 ? take : 0
  }

  // Splits a gold settlement between the pure 24k pool and the supplier's
  // pieces. The pure pool is used first; the rest is cut from the pieces so
  // that every cut matches the requested amount to the milligram.
  function planSources({ pureMg, pieces, targetMg }) {
    let remaining = targetMg
    const fromPureMg = Math.min(pureMg, remaining)
    remaining -= fromPureMg
    const cuts = []
    for (const piece of pieces) {
      if (remaining <= 0) break
      const takeMg = maxTakeMg(piece, remaining)
      if (!takeMg) continue
      const creditMg = pureOf(takeMg, piece.karat)
      if (creditMg <= 0) continue
      cuts.push({ piece, takeMg, creditMg, full: takeMg >= piece.net_weight_mg })
      remaining -= creditMg
    }
    return { fromPureMg, cuts, remainingMg: remaining }
  }

  function parseInput(input) {
    const karat = Number(input.paymentKarat || 24)
    if (![18, 21, 22, 24].includes(karat)) fail('INVALID_INPUT', 'عيار التسديد غير مدعوم', { field: 'paymentKarat' })
    // Backward compat: pure24Text means weight in 24k. New: paymentWeightText is in selected karat.
    const hasPaymentWeight = !(input.paymentWeightText === undefined || input.paymentWeightText === '' || input.paymentWeightText === null)
    const raw = hasPaymentWeight ? input.paymentWeightText : input.pure24Text
    const paymentMg = raw === undefined || raw === '' || raw === null ? 0 : weights(raw, hasPaymentWeight ? 'paymentWeightText' : 'pure24Text', { allowZero: true })
    const pure24Mg = paymentMg > 0 ? toPure24Mg(paymentMg, karat) : 0
    const feeIqd = input.feeIqd === undefined || input.feeIqd === '' || input.feeIqd === null ? 0 : iqd(input.feeIqd, 'feeIqd', { allowZero: true })
    if (pure24Mg <= 0 && feeIqd <= 0) fail('INVALID_INPUT', 'أدخل وزناً من الخالص أو مبلغاً من الأجر لتسديده', { field: hasPaymentWeight ? 'paymentWeightText' : 'pure24Text' })
    return { pure24Mg, feeIqd, paymentKarat: karat, paymentMg }
  }

  async function evaluate(q, supplierId, pure24Mg, feeIqd) {
    const supplier = await q.get('SELECT * FROM suppliers WHERE id = ?', [supplierId])
    if (!supplier) fail('NOT_FOUND', 'المورد غير موجود', { field: 'supplierId' })
    if (!supplier.active) fail('INVALID_INPUT', 'المورد معطل', { field: 'supplierId' })
    const balances = await ctx.suppliers.balancesIn(q, supplier.id)
    const pure24Before = await pureBalanceIn(q)
    const pieces = await supplierPieces(q, supplier.id)
    const piecesGoldMg = pieces.reduce((sum, piece) => sum + piece.pure24Mg, 0)
    const availableGoldMg = pure24Before + piecesGoldMg
    const plan = pure24Mg > 0 ? planSources({ pureMg: pure24Before, pieces, targetMg: pure24Mg }) : { fromPureMg: 0, cuts: [], remainingMg: 0 }
    const cutGoldMg = plan.cuts.reduce((sum, cut) => sum + cut.creditMg, 0)
    const errors = []
    if (pure24Mg > 0) {
      if (plan.remainingMg > 0) {
        errors.push({ code: 'PURE_INSUFFICIENT', message: `الذهب المتاح للتسديد ${grams(availableGoldMg)} غ فقط (الخالص ${grams(pure24Before)} غ + قطع المورد ${grams(piecesGoldMg)} غ)` })
      }
      if (pure24Mg > balances.gold24Mg) errors.push({ code: 'DEBT_INSUFFICIENT', message: `دين المورد ${grams(balances.gold24Mg)} غ فقط؛ التسديد الزائد ممنوع` })
    }
    if (feeIqd > 0 && feeIqd > balances.feeIqd) errors.push({ code: 'FEE_INSUFFICIENT', message: `رصيد الأجر ${grams(balances.feeIqd)} د.ع فقط` })
    const before = { pure24Mg: pure24Before, gold24Mg: balances.gold24Mg, feeIqd: balances.feeIqd, piecesGoldMg }
    const after = { pure24Mg: pure24Before - plan.fromPureMg, gold24Mg: balances.gold24Mg - pure24Mg, feeIqd: balances.feeIqd - feeIqd, piecesGoldMg: piecesGoldMg - cutGoldMg }
    return { supplier, before, after, errors, balances, plan, pieces, piecesGoldMg, availableGoldMg, cutGoldMg, equivalent21Mg: ctx.suppliers.equivalent21(balances.gold24Mg) }
  }

  function sourceSummary(result) {
    const { plan, cutGoldMg } = result
    const pieces = plan.cuts.map(cut => ({
      itemId: cut.piece.id,
      itemCode: cut.piece.item_code,
      karat: cut.piece.karat,
      category: cut.piece.category_name,
      barcode: cut.piece.primary_barcode || cut.piece.item_code,
      takeMg: cut.takeMg,
      creditMg: cut.creditMg,
      full: cut.full,
      grossBefore: cut.piece.gross_weight_mg,
      otherBefore: cut.piece.other_weight_mg,
      netBefore: cut.piece.net_weight_mg,
      grossAfter: cut.piece.gross_weight_mg - cut.takeMg,
      netAfter: cut.piece.net_weight_mg - cut.takeMg,
    }))
    return { fromPureMg: plan.fromPureMg, fromPiecesMg: cutGoldMg, pieces }
  }

  async function preview(actor, input = {}) {
    requirePermission(actor, 'settlement.post')
    const { pure24Mg, feeIqd, paymentKarat, paymentMg } = parseInput(input)
    return db.read(async q => {
      const result = await evaluate(q, input.supplierId, pure24Mg, feeIqd)
      return {
        supplierId: result.supplier.id, supplierName: result.supplier.name, pure24Mg, feeIqd, paymentKarat, paymentMg,
        before: result.before, after: result.after, errors: result.errors, valid: result.errors.length === 0,
        availableGoldMg: result.availableGoldMg, piecesGoldMg: result.piecesGoldMg, source: sourceSummary(result),
      }
    })
  }

  async function post(actor, input = {}) {
    requirePermission(actor, 'settlement.post')
    const { pure24Mg, feeIqd, paymentKarat, paymentMg } = parseInput(input)
    const payload = { supplierId: String(input.supplierId || ''), pure24Mg, feeIqd, paymentKarat, paymentMg }
    return db.tx(async q => {
      const idem = await checkIdempotency(q, input.key, payload)
      if (idem.replay) return idem.replay
      await assertNoStocktake(q)
      const result = await evaluate(q, input.supplierId, pure24Mg, feeIqd)
      if (result.errors.length) fail('INSUFFICIENT_BALANCE', result.errors[0].message, { details: { errors: result.errors } })
      const { supplier, balances, plan } = result
      const now = ctx.now().toISOString()
      const operationId = id(), number = await allocateNumber(q, 'SET')
      const sequence = await nextSequence(q, 'POST_SEQ')
      const source = sourceSummary(result)
      const operationResult = { operationId, number, supplierId: supplier.id, pure24Mg, feeIqd, paymentKarat, paymentMg, before: result.before, after: result.after, source }
      await q.run(
        `INSERT INTO operations(id, number, type, status, supplier_id, business_date, created_by, created_at, posted_at, post_sequence, idempotency_key, payload_digest, result_json, notes, version)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
        [operationId, number, 'SETTLEMENT', 'POSTED', supplier.id, ctx.date(), actor.id, now, now, sequence, input.key, idem.digest, JSON.stringify(operationResult), cleanText(input.notes, { max: 300 })],
      )
      if (pure24Mg > 0) {
        if (plan.fromPureMg > 0) {
          const wseq = await nextSequence(q, 'WEIGHT_SEQ')
          await q.run('INSERT INTO weight_ledger(id, operation_id, bucket, karat, delta_mg, seq, posted_at) VALUES (?,?,?,?,?,?,?)', [id(), operationId, 'PURE24', 24, -plan.fromPureMg, wseq, now])
        }
        for (const cut of plan.cuts) {
          const piece = cut.piece
          const opItemId = id()
          const newStatus = cut.full ? 'RETURNED' : 'AVAILABLE'
          const newGross = piece.gross_weight_mg - cut.takeMg
          const newNet = piece.net_weight_mg - cut.takeMg
          await q.run(
            `INSERT INTO operation_items(id, operation_id, item_id, direction, source_operation_item_id, barcode_snapshot, karat_snapshot, category_snapshot, gross_mg, other_mg, net_mg, before_status, after_status, notes)
             VALUES (?,?,?,?,NULL,?,?,?,?,?,?,?,?,?)`,
            [opItemId, operationId, piece.id, cut.full ? 'OUT' : 'ADJ', piece.primary_barcode || piece.item_code, piece.karat, piece.category_name,
              piece.gross_weight_mg, piece.other_weight_mg, piece.net_weight_mg, 'AVAILABLE', newStatus, 'تسديد ذهب للمورد'],
          )
          if (cut.full) {
            await q.run("UPDATE jewelry_items SET stock_status = 'RETURNED', version = version + 1, updated_at = ? WHERE id = ?", [now, piece.id])
          } else {
            await q.run('UPDATE jewelry_items SET gross_weight_mg = ?, net_weight_mg = ?, version = version + 1, updated_at = ? WHERE id = ?', [newGross, newNet, now, piece.id])
          }
          const invSeq = await nextSequence(q, 'INV_SEQ')
          await q.run(
            `INSERT INTO inventory_ledger(id, operation_id, operation_item_id, item_id, movement_type, karat, qty_delta, gross_delta_mg, other_delta_mg, net_delta_mg, previous_status, new_status, seq, posted_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [id(), operationId, opItemId, piece.id, 'SETTLEMENT_OUT', piece.karat, cut.full ? -1 : 0,
              cut.full ? -piece.gross_weight_mg : -cut.takeMg, cut.full ? -piece.other_weight_mg : 0, -cut.takeMg, 'AVAILABLE', newStatus, invSeq, now],
          )
          // The piece's stored debt share shrinks with the gold that left it.
          const debtRow = await q.get(
            `SELECT rdl.operation_item_id, rdl.debt24_mg, rdl.source_net_mg FROM receipt_debt_lines rdl
             JOIN operation_items oi ON oi.id = rdl.operation_item_id
             WHERE oi.item_id = ? AND oi.direction = 'IN' AND oi.operation_id = ? LIMIT 1`,
            [piece.id, piece.original_operation_id],
          )
          if (debtRow) {
            const debtBefore = Number(debtRow.debt24_mg)
            const sourceNetBefore = Number(debtRow.source_net_mg)
            const debtAfter = Math.max(0, debtBefore - cut.creditMg)
            const sourceNetAfter = Math.max(0, sourceNetBefore - cut.takeMg)
            await q.run('UPDATE receipt_debt_lines SET debt24_mg = ?, source_net_mg = ? WHERE operation_item_id = ?', [debtAfter, sourceNetAfter, debtRow.operation_item_id])
            const entry = source.pieces.find(pieceRow => pieceRow.itemId === piece.id)
            if (entry) { entry.debtLineId = debtRow.operation_item_id; entry.debtBefore = debtBefore; entry.debtAfter = debtAfter; entry.sourceNetBefore = sourceNetBefore; entry.sourceNetAfter = sourceNetAfter }
          }
        }
        const seq = await nextSequence(q, 'SUP_LEDGER_SEQ')
        const desc = settlementDescription({ paymentKarat, paymentMg, pure24Mg, source })
        await q.run('INSERT INTO supplier_ledger(id, account_id, operation_id, entry_type, amount_delta, description, posted_at, seq) VALUES (?,?,?,?,?,?,?,?)',
          [id(), balances.goldAccountId, operationId, 'SETTLEMENT_GOLD', -pure24Mg, desc, now, seq])
      }
      if (feeIqd > 0) {
        const seq = await nextSequence(q, 'SUP_LEDGER_SEQ')
        await q.run('INSERT INTO supplier_ledger(id, account_id, operation_id, entry_type, amount_delta, description, posted_at, seq) VALUES (?,?,?,?,?,?,?,?)',
          [id(), balances.feeAccountId, operationId, 'SETTLEMENT_FEE', -feeIqd, 'دفع أجر الوجبة نقداً', now, seq])
      }
      await audit(q, ctx, { actorId: actor.id, action: 'SETTLEMENT_POSTED', entityType: 'supplier', entityId: supplier.id, operationId, before: result.before, after: result.after })
      await q.run('UPDATE operations SET result_json = ? WHERE id = ?', [JSON.stringify(operationResult), operationId])
      return operationResult
    })
  }

  function settlementDescription({ paymentKarat, paymentMg, pure24Mg, source }) {
    const base = paymentKarat === 24
      ? 'تسديد من الخالص عيار 24'
      : `تسديد ذهب عيار ${paymentKarat} (${grams(paymentMg)} غ = ${grams(pure24Mg)} غ عيار 24)`
    const codes = (source.pieces || []).map(piece => piece.itemCode)
    if (source.fromPureMg > 0 && source.fromPiecesMg > 0) return `${base} — من الخالص وقطع المورد ${codes.join('، ')}`
    if (source.fromPureMg > 0) return `${base} — من رصيد الخالص`
    if (source.fromPiecesMg > 0) return `${base} — من قطع المورد ${codes.join('، ')}`
    return base
  }

  return { preview, post, pureBalanceIn }
}
