'use strict'
const { id, requirePermission, fail, cleanText, audit, nextSequence, allocateNumber, checkIdempotency, assertNoStocktake } = require('./helpers.cjs')
const { grams } = require('../core/gold.cjs')
const { isDateText } = require('../core/dates.cjs')

module.exports = function createOperations(ctx) {
  const { db } = ctx

  const TYPE_LABELS = {
    RECEIPT: 'استلام وجبة', OPENING_ITEMS: 'مخزون افتتاحي', SALE: 'بيع', SCRAP: 'إدخال كسر',
    PURE_RECEIPT: 'إدخال خالص 24', MELT: 'صهر', SETTLEMENT: 'تسديد مورد', SUPPLIER_RETURN: 'إرجاع للمورد',
    OPENING_SUPPLIER: 'رصيد افتتاحي لمورد', REVERSAL: 'عكس عملية',
  }

  async function bucketBalance(q, bucket, karat = null) {
    if (karat === null) {
      return Number(await q.scalar('SELECT coalesce(sum(delta_mg),0) FROM weight_ledger WHERE bucket = ?', [bucket]))
    }
    return Number(await q.scalar('SELECT coalesce(sum(delta_mg),0) FROM weight_ledger WHERE bucket = ? AND karat = ?', [bucket, karat]))
  }

  async function accountBalance(q, accountId) {
    return Number(await q.scalar('SELECT coalesce(sum(amount_delta),0) FROM supplier_ledger WHERE account_id = ?', [accountId]))
  }

  async function reverseSupplierEntries(q, original, reversalId, now) {
    const rows = await q.all('SELECT * FROM supplier_ledger WHERE operation_id = ? ORDER BY seq', [original.id])
    const balances = {}
    for (const row of rows) {
      const target = (balances[row.account_id] ?? await accountBalance(q, row.account_id)) - Number(row.amount_delta)
      if (target < 0) {
        fail('DEPENDENCY_EXISTS', 'لا يمكن عكس الوجبة: جزء من دينها أو أجرها سُدّد أو سُوّي لاحقاً. أعد التسوية أولاً بعملية مستقلة.', {
          details: { accountId: row.account_id, balance: target },
        })
      }
      balances[row.account_id] = target
      const seq = await nextSequence(q, 'SUP_LEDGER_SEQ')
      await q.run(
        'INSERT INTO supplier_ledger(id, account_id, operation_id, entry_type, amount_delta, description, reversal_of_id, posted_at, seq) VALUES (?,?,?,?,?,?,?,?,?)',
        [id(), row.account_id, reversalId, 'REVERSAL_' + row.entry_type, -Number(row.amount_delta), 'عكس: ' + row.description, row.id, now, seq],
      )
    }
    return balances
  }

  async function restoreOutItems(q, original, reversalId, now, { expectedStatus, movementType }) {
    const items = await q.all('SELECT * FROM operation_items WHERE operation_id = ? AND direction = ? ORDER BY rowid', [original.id, 'OUT'])
    if (!items.length) fail('DEPENDENCY_EXISTS', 'لا توجد بنود أصلية لعكسها')
    const restored = []
    for (const line of items) {
      const item = await q.get('SELECT ji.*, c.name AS category_name FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id WHERE ji.id = ?', [line.item_id])
      if (!item) fail('DEPENDENCY_EXISTS', 'القطعة الأصلية غير موجودة')
      if (item.stock_status !== expectedStatus) {
        fail('DEPENDENCY_EXISTS', `القطعة ${item.item_code} حالتها الحالية ${item.stock_status} ولا يمكن عكس العملية.`)
      }
      const movements = Number(await q.scalar('SELECT count(*) FROM inventory_ledger WHERE item_id = ?', [item.id]))
      if (movements !== 2) {
        fail('DEPENDENCY_EXISTS', `القطعة ${item.item_code} لها حركات لاحقة؛ لا يمكن عكس العملية.`)
      }
      await q.run("UPDATE jewelry_items SET stock_status = 'AVAILABLE', version = version + 1, updated_at = ? WHERE id = ?", [now, item.id])
      const opItemId = id()
      await q.run(
        `INSERT INTO operation_items(id, operation_id, item_id, direction, source_operation_item_id, barcode_snapshot, karat_snapshot, category_snapshot, gross_mg, other_mg, net_mg, before_status, after_status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [opItemId, reversalId, item.id, 'IN', line.id, line.barcode_snapshot, line.karat_snapshot, line.category_snapshot, line.gross_mg, line.other_mg, line.net_mg, expectedStatus, 'AVAILABLE'],
      )
      const invSeq = await nextSequence(q, 'INV_SEQ')
      await q.run(
        `INSERT INTO inventory_ledger(id, operation_id, operation_item_id, item_id, movement_type, karat, qty_delta, gross_delta_mg, other_delta_mg, net_delta_mg, previous_status, new_status, seq, posted_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id(), reversalId, opItemId, item.id, movementType, item.karat, 1, line.gross_mg, line.other_mg, line.net_mg, expectedStatus, 'AVAILABLE', invSeq, now],
      )
      restored.push({ itemId: item.id, itemCode: item.item_code, karat: item.karat, netMg: line.net_mg })
    }
    return restored
  }

  // Restores the gold a settlement cut out of the supplier's pieces.
  async function restoreSettlementCuts(q, original, reversalId, now) {
    let source = null
    try { source = JSON.parse(original.result_json || '{}').source } catch { source = null }
    const cuts = source && Array.isArray(source.pieces) ? source.pieces : []
    const restored = []
    for (const cut of cuts) {
      const item = await q.get('SELECT ji.*, c.name AS category_name FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id WHERE ji.id = ?', [cut.itemId])
      if (!item) fail('DEPENDENCY_EXISTS', 'القطعة الأصلية غير موجودة')
      // Only movements made after the settlement block its reversal.
      const maxSeq = Number(await q.scalar('SELECT coalesce(max(seq),0) FROM inventory_ledger WHERE item_id = ? AND operation_id = ?', [cut.itemId, original.id]))
      const later = Number(await q.scalar('SELECT count(*) FROM inventory_ledger WHERE item_id = ? AND seq > ?', [cut.itemId, maxSeq]))
      if (later > 0) fail('DEPENDENCY_EXISTS', `القطعة ${item.item_code} لها حركات لاحقة؛ لا يمكن عكس العملية.`)
      const expectedStatus = cut.full ? 'RETURNED' : 'AVAILABLE'
      if (item.stock_status !== expectedStatus) {
        fail('DEPENDENCY_EXISTS', `القطعة ${item.item_code} حالتها الحالية ${item.stock_status} ولا يمكن عكس العملية.`)
      }
      if (!cut.full && Number(item.net_weight_mg) !== Number(cut.netAfter)) {
        fail('DEPENDENCY_EXISTS', `وزن القطعة ${item.item_code} تغيّر بعد التسديد؛ لا يمكن عكس العملية.`)
      }
      await q.run(
        `UPDATE jewelry_items SET stock_status = 'AVAILABLE', gross_weight_mg = ?, other_weight_mg = ?, net_weight_mg = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        [cut.grossBefore, cut.otherBefore, cut.netBefore, now, cut.itemId],
      )
      if (cut.debtLineId) {
        await q.run('UPDATE receipt_debt_lines SET debt24_mg = ?, source_net_mg = ? WHERE operation_item_id = ?', [cut.debtBefore ?? 0, cut.sourceNetBefore ?? 0, cut.debtLineId])
      }
      const opItemId = id()
      await q.run(
        `INSERT INTO operation_items(id, operation_id, item_id, direction, source_operation_item_id, barcode_snapshot, karat_snapshot, category_snapshot, gross_mg, other_mg, net_mg, before_status, after_status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [opItemId, reversalId, cut.itemId, cut.full ? 'IN' : 'ADJ', null, cut.barcode || item.item_code, cut.karat, cut.category || item.category_name,
          item.gross_weight_mg, item.other_weight_mg, item.net_weight_mg, expectedStatus, 'AVAILABLE'],
      )
      const invSeq = await nextSequence(q, 'INV_SEQ')
      await q.run(
        `INSERT INTO inventory_ledger(id, operation_id, operation_item_id, item_id, movement_type, karat, qty_delta, gross_delta_mg, other_delta_mg, net_delta_mg, previous_status, new_status, seq, posted_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id(), reversalId, opItemId, cut.itemId, 'REVERSAL_SETTLEMENT', cut.karat, cut.full ? 1 : 0,
          cut.full ? cut.grossBefore : cut.takeMg, cut.full ? cut.otherBefore : 0, cut.takeMg, expectedStatus, 'AVAILABLE', invSeq, now],
      )
      restored.push({ itemId: cut.itemId, itemCode: cut.itemCode, takeMg: cut.takeMg, creditMg: cut.creditMg })
    }
    return { restored }
  }

  async function undoReceipt(q, original, reversalId, now) {
    const items = await q.all('SELECT * FROM operation_items WHERE operation_id = ? AND direction = ? ORDER BY rowid', [original.id, 'IN'])
    if (!items.length) fail('DEPENDENCY_EXISTS', 'الوجبة لا تحتوي بنوداً')
    const voided = []
    for (const line of items) {
      const item = await q.get('SELECT ji.*, c.name AS category_name FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id WHERE ji.id = ?', [line.item_id])
      if (!item) fail('DEPENDENCY_EXISTS', 'القطعة غير موجودة')
      if (item.stock_status !== 'AVAILABLE') {
        fail('DEPENDENCY_EXISTS', `لا يمكن عكس الوجبة: القطعة ${item.item_code} حالتها ${item.stock_status} (مباعة أو معادة أو غير متاحة). عكس العمليات اللاحقة أولاً.`)
      }
      const movements = Number(await q.scalar('SELECT count(*) FROM inventory_ledger WHERE item_id = ?', [item.id]))
      if (movements !== 1) {
        fail('DEPENDENCY_EXISTS', `لا يمكن عكس الوجبة: القطعة ${item.item_code} عليها حركات لاحقة (تصحيح وزن أو غيره).`)
      }
      await q.run("UPDATE jewelry_items SET stock_status = 'VOID', version = version + 1, updated_at = ? WHERE id = ?", [now, item.id])
      const opItemId = id()
      await q.run(
        `INSERT INTO operation_items(id, operation_id, item_id, direction, source_operation_item_id, barcode_snapshot, karat_snapshot, category_snapshot, gross_mg, other_mg, net_mg, before_status, after_status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [opItemId, reversalId, item.id, 'OUT', line.id, line.barcode_snapshot, line.karat_snapshot, line.category_snapshot, line.gross_mg, line.other_mg, line.net_mg, 'AVAILABLE', 'VOID'],
      )
      const invSeq = await nextSequence(q, 'INV_SEQ')
      await q.run(
        `INSERT INTO inventory_ledger(id, operation_id, operation_item_id, item_id, movement_type, karat, qty_delta, gross_delta_mg, other_delta_mg, net_delta_mg, previous_status, new_status, seq, posted_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id(), reversalId, opItemId, item.id, 'REVERSAL_RECEIPT', item.karat, -1, -item.gross_weight_mg, -item.other_weight_mg, -item.net_weight_mg, 'AVAILABLE', 'VOID', invSeq, now],
      )
      voided.push({ itemId: item.id, itemCode: item.item_code, netMg: item.net_weight_mg })
    }
    return { items: voided }
  }

  async function reverse(actor, input = {}) {
    requirePermission(actor, 'operations.reverse')
    const reason = cleanText(input.reason, { max: 300, optional: false })
    const reauth = String(input.reauthPassword ?? '')
    if (!reauth) fail('AUTH_REQUIRED', 'أدخل كلمة مرورك لتأكيد العكس', { field: 'reauthPassword' })
    const operationId = String(input.operationId || '')
    const payload = { operationId, reason }
    return db.tx(async q => {
      const idem = await checkIdempotency(q, input.key, payload)
      if (idem.replay) return idem.replay
      // Re-verify the owner's password inside the same transaction before any change.
      const user = await q.get('SELECT id, password_hash, active FROM users WHERE id = ?', [actor.id])
      if (!user || !user.active) fail('AUTH_REQUIRED', 'الحساب غير متاح. سجّل الدخول من جديد.')
      if (!ctx.auth.verifyPassword(reauth, user.password_hash)) fail('AUTH_REQUIRED', 'كلمة المرور غير صحيحة. أعد المحاولة.', { field: 'reauthPassword' })
      await assertNoStocktake(q)
      const original = await q.get('SELECT * FROM operations WHERE id = ?', [operationId])
      if (!original) fail('NOT_FOUND', 'العملية غير موجودة', { field: 'operationId' })
      if (original.type === 'REVERSAL') fail('INVALID_INPUT', 'لا يمكن عكس عملية عكس')
      if (original.status !== 'POSTED') fail('CONFLICT', 'لا يمكن عكس عملية غير معتمدة')
      const existing = await q.get('SELECT id, number FROM operations WHERE reversal_of_id = ?', [original.id])
      if (existing) fail('CONFLICT', 'هذه العملية معكوسة مسبقاً (' + existing.number + ')')

      const now = ctx.now().toISOString()
      const reversalId = id(), number = await allocateNumber(q, 'REV'), sequence = await nextSequence(q, 'POST_SEQ')
      const before = { scrapMg: await bucketBalance(q, 'SCRAP'), pure24Mg: await bucketBalance(q, 'PURE24') }
      await q.run(
        `INSERT INTO operations(id, number, type, status, supplier_id, business_date, created_by, created_at, posted_at, post_sequence, reversal_of_id, idempotency_key, payload_digest, notes, version)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
        [reversalId, number, 'REVERSAL', 'POSTED', original.supplier_id, ctx.date(), actor.id, now, now, sequence, original.id, input.key, idem.digest, reason],
      )

      const effects = {}
      if (original.type === 'RECEIPT' || original.type === 'OPENING_ITEMS') {
        effects.inventory = await undoReceipt(q, original, reversalId, now)
        effects.supplier = await reverseSupplierEntries(q, original, reversalId, now)
      } else if (original.type === 'SALE') {
        effects.inventory = await restoreOutItems(q, original, reversalId, now, { expectedStatus: 'SOLD', movementType: 'REVERSAL_SALE' })
      } else if (original.type === 'SUPPLIER_RETURN') {
        effects.inventory = await restoreOutItems(q, original, reversalId, now, { expectedStatus: 'RETURNED', movementType: 'REVERSAL_RETURN' })
        effects.supplier = await reverseSupplierEntries(q, original, reversalId, now)
      } else if (original.type === 'SCRAP') {
        const lines = await q.all('SELECT karat, coalesce(sum(weight_mg),0) AS total FROM scrap_lines WHERE operation_id = ? GROUP BY karat ORDER BY karat', [original.id])
        const total = lines.reduce((sum, row) => sum + Number(row.total), 0)
        for (const row of lines) {
          const available = await bucketBalance(q, 'SCRAP', Number(row.karat))
          if (available < Number(row.total)) {
            fail('DEPENDENCY_EXISTS', `لا يمكن عكس إدخال الكسر: رصيد الكسر عيار ${row.karat} ${grams(available)} غ أقل من ${grams(Number(row.total))} غ (استُهلك بالصهر أو التسوية).`)
          }
        }
        let wseq = await nextSequence(q, 'WEIGHT_SEQ')
        for (const row of lines) {
          await q.run('INSERT INTO weight_ledger(id, operation_id, bucket, karat, delta_mg, seq, posted_at, source_id) VALUES (?,?,?,?,?,?,?,?)', [id(), reversalId, 'SCRAP', Number(row.karat), -Number(row.total), wseq, now, original.id])
          wseq = await nextSequence(q, 'WEIGHT_SEQ')
        }
        effects.weight = { scrapDeltaMg: -total, totalMg: total, byKarat: lines.map(row => ({ karat: Number(row.karat), mg: Number(row.total) })) }
      } else if (original.type === 'PURE_RECEIPT') {
        const detail = await q.get('SELECT weight_mg FROM pure_receipts WHERE operation_id = ?', [original.id])
        const weight = detail ? Number(detail.weight_mg) : 0
        const pureBefore = await bucketBalance(q, 'PURE24')
        if (pureBefore < weight) {
          fail('DEPENDENCY_EXISTS', `لا يمكن عكس إدخال الخالص: الرصيد الحالي ${grams(pureBefore)} غ أقل من ${grams(weight)} غ (استُخدم في تسديد).`)
        }
        const wseq = await nextSequence(q, 'WEIGHT_SEQ')
        await q.run('INSERT INTO weight_ledger(id, operation_id, bucket, karat, delta_mg, seq, posted_at, source_id) VALUES (?,?,?,?,?,?,?,?)', [id(), reversalId, 'PURE24', 24, -weight, wseq, now, original.id])
        effects.weight = { pure24DeltaMg: -weight }
      } else if (original.type === 'MELT') {
        const detail = await q.get('SELECT * FROM melt_details WHERE operation_id = ?', [original.id])
        if (!detail) fail('DEPENDENCY_EXISTS', 'تفاصيل الصهر غير موجودة')
        const pureBefore = await bucketBalance(q, 'PURE24')
        if (pureBefore < detail.output_mg) {
          fail('DEPENDENCY_EXISTS', `لا يمكن عكس الصهر: رصيد الخالص الحالي ${grams(pureBefore)} غ أقل من الناتج ${grams(detail.output_mg)} غ (استُخدم في تسديد).`)
        }
        const inputKarat = Number(detail.input_karat ?? 21)
        let wseq = await nextSequence(q, 'WEIGHT_SEQ')
        await q.run('INSERT INTO weight_ledger(id, operation_id, bucket, karat, delta_mg, seq, posted_at, source_id) VALUES (?,?,?,?,?,?,?,?)', [id(), reversalId, 'SCRAP', inputKarat, detail.input_mg, wseq, now, original.id])
        wseq = await nextSequence(q, 'WEIGHT_SEQ')
        await q.run('INSERT INTO weight_ledger(id, operation_id, bucket, karat, delta_mg, seq, posted_at, source_id) VALUES (?,?,?,?,?,?,?,?)', [id(), reversalId, 'PURE24', 24, -detail.output_mg, wseq, now, original.id])
        effects.weight = { scrapDeltaMg: detail.input_mg, pure24DeltaMg: -detail.output_mg, lossMg: detail.loss_mg, karat: inputKarat }
      } else if (original.type === 'SETTLEMENT') {
        const weightRows = await q.all('SELECT delta_mg FROM weight_ledger WHERE operation_id = ?', [original.id])
        const purePaid = -weightRows.reduce((sum, row) => sum + Number(row.delta_mg), 0)
        if (purePaid > 0) {
          const wseq = await nextSequence(q, 'WEIGHT_SEQ')
          await q.run('INSERT INTO weight_ledger(id, operation_id, bucket, karat, delta_mg, seq, posted_at, source_id) VALUES (?,?,?,?,?,?,?,?)', [id(), reversalId, 'PURE24', 24, purePaid, wseq, now, original.id])
        }
        effects.supplier = await reverseSupplierEntries(q, original, reversalId, now)
        effects.inventory = await restoreSettlementCuts(q, original, reversalId, now)
        effects.weight = { pure24DeltaMg: purePaid }
      } else if (original.type === 'OPENING_SUPPLIER') {
        effects.supplier = await reverseSupplierEntries(q, original, reversalId, now)
      } else {
        fail('INVALID_INPUT', 'نوع العملية غير قابل للعكس')
      }

      const after = { scrapMg: await bucketBalance(q, 'SCRAP'), pure24Mg: await bucketBalance(q, 'PURE24') }
      const result = {
        operationId: reversalId, number, type: 'REVERSAL', reversalOfId: original.id, reversalOfNumber: original.number,
        reversalOfType: original.type, reason, businessDate: ctx.date(), postedAt: now, effects, weightBefore: before, weightAfter: after,
      }
      await q.run('UPDATE operations SET result_json = ? WHERE id = ?', [JSON.stringify(result), reversalId])
      await audit(q, ctx, {
        actorId: actor.id, action: 'OPERATION_REVERSED', entityType: 'operation', entityId: original.id, operationId: reversalId,
        before: { originalType: original.type, number: original.number, weight: before }, after: { reversalNumber: number, weight: after, effects }, reason,
      })
      return result
    })
  }

  async function list(actor, input = {}) {
    requirePermission(actor, 'audit.view')
    const from = input.from ? String(input.from) : null
    const to = input.to ? String(input.to) : null
    if (from && !isDateText(from)) fail('INVALID_INPUT', 'تاريخ البداية غير صالح', { field: 'from' })
    if (to && !isDateText(to)) fail('INVALID_INPUT', 'تاريخ النهاية غير صالح', { field: 'to' })
    return db.read(async q => {
      const where = ["o.status = 'POSTED'"], params = []
      if (input.type) { where.push('o.type = ?'); params.push(String(input.type)) }
      if (from) { where.push('o.business_date >= ?'); params.push(from) }
      if (to) { where.push('o.business_date <= ?'); params.push(to) }
      const rows = await q.all(
        `SELECT o.id, o.number, o.type, o.status, o.business_date, o.posted_at, o.notes, o.supplier_id, s.name AS supplier_name,
                u.display_name AS created_by_name, o.reversal_of_id, rev.id AS reversed_by_id, rev.number AS reversed_by_number,
                o.result_json,
                (SELECT count(*) FROM operation_items oi WHERE oi.operation_id = o.id) AS item_count
         FROM operations o
         LEFT JOIN suppliers s ON s.id = o.supplier_id
         LEFT JOIN users u ON u.id = o.created_by
         LEFT JOIN operations rev ON rev.reversal_of_id = o.id AND rev.status = 'POSTED'
         WHERE ${where.join(' AND ')}
         ORDER BY o.post_sequence DESC LIMIT ?`,
        [...params, Math.min(500, Number(input.limit) || 200)],
      )
      return rows.map(row => {
        let result = null
        try { result = row.result_json ? JSON.parse(row.result_json) : null } catch { result = null }
        return {
          id: row.id, number: row.number, type: row.type, typeLabel: TYPE_LABELS[row.type] || row.type,
          status: row.reversed_by_id ? 'REVERSED' : 'POSTED', businessDate: row.business_date, postedAt: row.posted_at,
          supplierId: row.supplier_id, supplierName: row.supplier_name, createdByName: row.created_by_name,
          reversalOfId: row.reversal_of_id, reversedById: row.reversed_by_id, reversedByNumber: row.reversed_by_number,
          itemCount: Number(row.item_count), notes: row.notes, totalIqd: result?.totalIqd ?? result?.feeIqd ?? null,
        }
      })
    })
  }

  async function get(actor, input = {}) {
    requirePermission(actor, 'audit.view')
    return db.read(async q => {
      const op = await q.get(
        `SELECT o.*, s.name AS supplier_name, u.display_name AS created_by_name, rev.id AS reversed_by_id, rev.number AS reversed_by_number
         FROM operations o LEFT JOIN suppliers s ON s.id = o.supplier_id LEFT JOIN users u ON u.id = o.created_by
         LEFT JOIN operations rev ON rev.reversal_of_id = o.id AND rev.status = 'POSTED'
         WHERE o.id = ?`, [input.operationId || input.id],
      )
      if (!op) fail('NOT_FOUND', 'العملية غير موجودة', { field: 'operationId' })
      const items = await q.all(
        `SELECT oi.*, ji.item_code AS current_item_code FROM operation_items oi LEFT JOIN jewelry_items ji ON ji.id = oi.item_id
         WHERE oi.operation_id = ? ORDER BY oi.rowid`, [op.id],
      )
      const supplierEntries = await q.all(
        `SELECT sl.*, sa.type AS account_type, sa.name AS account_name FROM supplier_ledger sl JOIN supplier_accounts sa ON sa.id = sl.account_id
         WHERE sl.operation_id = ? ORDER BY sl.seq`, [op.id],
      )
      const weightEntries = await q.all('SELECT * FROM weight_ledger WHERE operation_id = ? ORDER BY seq', [op.id])
      let result = null
      try { result = op.result_json ? JSON.parse(op.result_json) : null } catch { result = null }
      return {
        operation: {
          id: op.id, number: op.number, type: op.type, typeLabel: TYPE_LABELS[op.type] || op.type, status: op.status,
          businessDate: op.business_date, createdAt: op.created_at, postedAt: op.posted_at, notes: op.notes,
          supplierId: op.supplier_id, supplierName: op.supplier_name, createdByName: op.created_by_name,
          reversalOfId: op.reversal_of_id, reversed: Boolean(op.reversed_by_id), reversal: op.reversed_by_id ? { id: op.reversed_by_id, number: op.reversed_by_number } : null,
          result,
        },
        items: items.map(item => ({
          id: item.id, itemId: item.item_id, itemCode: item.current_item_code || item.barcode_snapshot, direction: item.direction,
          barcode: item.barcode_snapshot, karat: item.karat_snapshot, categoryName: item.category_snapshot,
          grossMg: item.gross_mg, otherMg: item.other_mg, netMg: item.net_mg, beforeStatus: item.before_status, afterStatus: item.after_status,
        })),
        supplierEntries: supplierEntries.map(entry => ({ id: entry.id, accountType: entry.account_type, accountName: entry.account_name, entryType: entry.entry_type, amountDelta: entry.amount_delta, description: entry.description, postedAt: entry.posted_at })),
        weightEntries: weightEntries.map(entry => ({ id: entry.id, bucket: entry.bucket, deltaMg: entry.delta_mg, postedAt: entry.posted_at })),
      }
    })
  }

  return { reverse, list, get, TYPE_LABELS }
}
