'use strict'
const {
  id, requirePermission, can, fail, cleanText, cleanBarcode, audit, nextSequence, allocateNumber,
  checkIdempotency, assertNoStocktake, digestOf, activeKarats,
} = require('./helpers.cjs')
const { weights, iqd, grams, convert21to24, allocateDebt } = require('../core/gold.cjs')

module.exports = function createReceiving(ctx) {
  const { db } = ctx
  const DRAFT_PERMS = ['receipt.create', 'receipt.post', 'receipt.fee']

  // Karat buckets are created on demand so any settings-managed karat flows
  // through totals without hardcoding 21/24 here.
  function totalsOf(lines) {
    const byKarat = {}
    const totals = { count: 0, grossMg: 0, otherMg: 0, netMg: 0, byKarat }
    for (const line of lines) {
      const netMg = Number(line.net_mg ?? (line.gross_mg - line.other_mg))
      const bucket = byKarat[line.karat] || (byKarat[line.karat] = { count: 0, grossMg: 0, otherMg: 0, netMg: 0 })
      bucket.count += 1; bucket.grossMg += Number(line.gross_mg); bucket.otherMg += Number(line.other_mg); bucket.netMg += netMg
      totals.count += 1; totals.grossMg += Number(line.gross_mg); totals.otherMg += Number(line.other_mg); totals.netMg += netMg
    }
    return totals
  }

  async function draftLines(q, operationId) {
    return q.all(
      `SELECT rdl.*, c.name AS category_name FROM receipt_draft_lines rdl
       JOIN categories c ON c.id = rdl.category_id
       WHERE rdl.operation_id = ? ORDER BY rdl.line_no`, [operationId],
    )
  }

  function externalDuplicates(lines) {
    const counts = new Map()
    for (const line of lines) {
      const value = line.external_barcode
      if (value) counts.set(value, (counts.get(value) || 0) + 1)
    }
    return counts
  }

  async function externalConflicts(q, lines) {
    const duplicates = externalDuplicates(lines)
    const conflicts = []
    for (const line of lines) {
      const value = line.external_barcode
      if (!value) continue
      const existing = await q.get("SELECT id FROM item_barcodes WHERE (value = ? OR (lookup_value = ? AND scannable = 1)) AND (type = 'INTERNAL' OR coalesce(reason, '') <> 'ITEM_VOIDED') LIMIT 1", [value, value])
      if ((duplicates.get(value) || 0) > 1) conflicts.push({ lineNo: line.line_no, externalBarcode: value, message: 'الباركود الخارجي مكرر داخل الوجبة؛ سيُستخدم الملصق الداخلي' })
      else if (existing) conflicts.push({ lineNo: line.line_no, externalBarcode: value, message: 'الباركود الخارجي مستخدم لقطعة أخرى؛ سيُستخدم الملصق الداخلي' })
    }
    return conflicts
  }

  async function loadDraft(q, operationId) {
    const op = await q.get(
      `SELECT o.*, rd.deal_type, rd.payment_status, rd.agreement_snapshot, rd.notes AS receipt_notes,
              s.name AS supplier_name, s.active AS supplier_active, s.supplier_code
       FROM operations o JOIN receipt_details rd ON rd.operation_id = o.id
       LEFT JOIN suppliers s ON s.id = o.supplier_id
       WHERE o.id = ? AND o.type IN ('RECEIPT', 'OPENING_ITEMS')`, [operationId],
    )
    if (!op) fail('NOT_FOUND', 'وجبة الاستلام غير موجودة', { field: 'id' })
    return op
  }

  // The V0.7 prototype keeps the whole-batch agreement (gold / paid / opening),
  // the expected net weight and the expected piece count on the receiving form.
  // The ledger stores them in the unused receipt_details.agreement_snapshot
  // column so no schema change is needed.
  function parseSnapshot(raw) {
    const base = { agreement: null, expectedTotalMg: null, expectedCount: null }
    try {
      const parsed = JSON.parse(raw || '{}')
      return {
        agreement: typeof parsed.agreement === 'string' ? parsed.agreement : null,
        expectedTotalMg: Number.isFinite(Number(parsed.expectedTotalMg)) && parsed.expectedTotalMg !== null ? Number(parsed.expectedTotalMg) : null,
        expectedCount: Number.isFinite(Number(parsed.expectedCount)) && parsed.expectedCount !== null ? Number(parsed.expectedCount) : null,
      }
    } catch { return base }
  }

  // Whole-batch differences (expected total weight / expected piece count).
  function batchDifferences(totals, snapshot) {
    const out = []
    if (snapshot.expectedTotalMg !== null && Number(totals.netMg) !== snapshot.expectedTotalMg) {
      out.push({
        scope: 'batch', karat: null, label: 'إجمالي الوجبة', hasDiff: true,
        expectedNetMg: snapshot.expectedTotalMg, actualNetMg: Number(totals.netMg), diffNetMg: Number(totals.netMg) - snapshot.expectedTotalMg,
      })
    }
    if (snapshot.expectedCount !== null && Number(totals.count) !== snapshot.expectedCount) {
      out.push({
        scope: 'count', karat: null, label: 'عدد القطع', hasDiff: true,
        expectedCount: snapshot.expectedCount, actualCount: Number(totals.count), diffCount: Number(totals.count) - snapshot.expectedCount,
      })
    }
    return out
  }

  async function buildReview(q, op) {
    const lines = await draftLines(q, op.id)
    const totals = totalsOf(lines)
    const snapshot = parseSnapshot(op.agreement_snapshot)
    const expectedRows = await q.all('SELECT * FROM receipt_expected_totals WHERE operation_id = ? ORDER BY karat', [op.id])
    const differences = []
    for (const expected of expectedRows) {
      const actualBucket = totals.byKarat[expected.karat] || { netMg: 0, grossMg: 0 }
      const actualNet = actualBucket.netMg
      const actualGross = actualBucket.grossMg
      const expectedNetMg = expected.expected_net_mg === null ? actualNet : Number(expected.expected_net_mg)
      const expectedGrossMg = expected.expected_gross_mg === null ? actualGross : Number(expected.expected_gross_mg)
      differences.push({
        karat: expected.karat, expectedNetMg, actualNetMg: actualNet, diffNetMg: actualNet - expectedNetMg,
        expectedGrossMg, actualGrossMg: actualGross, diffGrossMg: actualGross - expectedGrossMg,
        hasDiff: actualNet !== expectedNetMg || actualGross !== expectedGrossMg,
      })
    }
    differences.push(...batchDifferences(totals, snapshot))
    const anyDiff = differences.some(item => item.hasDiff)
    const conflicts = await externalConflicts(q, lines)
    // Next internal item code, shown on the prototype's "الباركود الداخلي التالي" hint.
    const seqRow = await q.get("SELECT next_number FROM number_sequences WHERE namespace = 'ITEM_CODE'")
    const nextItemCode = 'SG' + String(Number(seqRow ? seqRow.next_number : 1)).padStart(7, '0')
    const feeIqd = Number(op.draft_fee_iqd || 0)
    const problems = []
    if (!lines.length) problems.push('أضف قطعة واحدة على الأقل')
    if (op.deal_type !== 'OPENING' && !op.supplier_id) problems.push('اختر المورد')
    if (op.deal_type !== 'OPENING' && op.supplier_id && !op.supplier_active) problems.push('المورد معطل')
    return {
      draft: {
        id: op.id, number: op.number, type: op.type, status: op.status, version: Number(op.version),
        dealType: op.deal_type, paymentStatus: op.payment_status, supplierId: op.supplier_id,
        supplierName: op.supplier_name, feeIqd, notes: op.receipt_notes || op.notes || '',
        agreement: snapshot.agreement, expectedTotalMg: snapshot.expectedTotalMg, expectedCount: snapshot.expectedCount,
        businessDate: op.business_date, createdAt: op.created_at,
      },
      lines: lines.map(line => ({
        id: line.id, lineNo: line.line_no, categoryId: line.category_id, categoryName: line.category_name,
        karat: line.karat, grossMg: line.gross_mg, otherMg: line.other_mg, netMg: line.gross_mg - line.other_mg,
        gross: grams(line.gross_mg), other: grams(line.other_mg), net: grams(line.gross_mg - line.other_mg),
        externalBarcode: line.external_barcode, countryId: line.country_id || null, notes: line.notes,
      })),
      totals,
      nextItemCode,
      expected: expectedRows.map(row => ({ karat: row.karat, expectedGrossMg: row.expected_gross_mg, expectedNetMg: row.expected_net_mg, differenceReason: row.difference_reason })),
      differences,
      anyDiff,
      conflicts,
      problems,
      canPost: problems.length === 0,
    }
  }

  async function create(actor, input = {}) {
    requirePermission(actor, 'receipt.create')
    const dealType = ['GOLD', 'CASH', 'OPENING'].includes(input.dealType) ? input.dealType : 'GOLD'
    const feeIqd = input.feeIqd === undefined || input.feeIqd === '' || input.feeIqd === null ? 0 : iqd(input.feeIqd, 'feeIqd', { allowZero: true })
    // Form values taken from the V0.7 prototype step one.
    const agreement = ['gold', 'paid', 'opening'].includes(input.agreement) ? input.agreement : null
    const expectedTotalMg = input.expectedTotalText === undefined || input.expectedTotalText === '' || input.expectedTotalText === null
      ? null : weights(input.expectedTotalText, 'expectedTotalText', { allowZero: true })
    const expectedCount = input.expectedCount === undefined || input.expectedCount === '' || input.expectedCount === null
      ? null : Math.max(1, Math.floor(Number(input.expectedCount)) || 0)
    if (feeIqd > 0 && !can(actor, 'receipt.fee')) fail('FORBIDDEN', 'تسجيل أجر الوجبة يحتاج صلاحية أجر الاستلام', { field: 'feeIqd' })
    if (feeIqd > 0 && dealType !== 'GOLD') fail('INVALID_INPUT', 'أجر الوجبة يسجل على استلام الذهب فقط', { field: 'feeIqd' })
    return db.tx(async q => {
      let supplierId = input.supplierId ? String(input.supplierId) : null
      if (dealType === 'OPENING') {
        supplierId = null
        if (feeIqd > 0) fail('INVALID_INPUT', 'المخزون الافتتاحي لا يرتبط بمورد أو أجر', { field: 'feeIqd' })
      } else {
        if (!supplierId) fail('INVALID_INPUT', 'اختر المورد', { field: 'supplierId' })
        const supplier = await q.get('SELECT * FROM suppliers WHERE id = ?', [supplierId])
        if (!supplier) fail('NOT_FOUND', 'المورد غير موجود', { field: 'supplierId' })
        if (!supplier.active) fail('INVALID_INPUT', 'المورد معطل', { field: 'supplierId' })
      }
      const operationId = id(), now = ctx.now().toISOString()
      const prefix = dealType === 'OPENING' ? 'OPN' : 'REC'
      const number = await allocateNumber(q, prefix)
      const type = dealType === 'OPENING' ? 'OPENING_ITEMS' : 'RECEIPT'
      await q.run(
        `INSERT INTO operations(id, number, type, status, supplier_id, business_date, created_by, created_at, notes, draft_fee_iqd, version)
         VALUES (?,?,?,?,?,?,?,?,?,?,1)`,
        [operationId, number, type, 'DRAFT', supplierId, ctx.date(), actor.id, now, cleanText(input.notes, { max: 300 }), feeIqd],
      )
      const paymentStatus = dealType === 'CASH' ? 'PAID' : dealType === 'GOLD' ? 'UNPAID' : 'NONE'
      await q.run('INSERT INTO receipt_details(operation_id, deal_type, payment_status, notes, agreement_snapshot) VALUES (?,?,?,?,?)',
        [operationId, dealType, paymentStatus, cleanText(input.notes, { max: 300 }), JSON.stringify({ agreement, expectedTotalMg, expectedCount })])
      await audit(q, ctx, { actorId: actor.id, action: 'RECEIPT_DRAFT_CREATED', entityType: 'operation', entityId: operationId, operationId, after: { number, dealType, supplierId, feeIqd } })
      return { id: operationId, number, dealType, version: 1 }
    })
  }

  async function get(actor, input = {}) {
    requirePermission(actor, ...DRAFT_PERMS)
    return db.read(async q => buildReview(q, await loadDraft(q, input.id)))
  }

  async function list(actor, input = {}) {
    requirePermission(actor, ...DRAFT_PERMS)
    return db.read(async q => {
      const rows = await q.all(
        `SELECT o.id, o.number, o.type, o.status, o.business_date, o.created_at, o.posted_at, o.draft_fee_iqd, o.notes,
                rd.deal_type, rd.payment_status, s.name AS supplier_name, s.id AS supplier_id
         FROM operations o JOIN receipt_details rd ON rd.operation_id = o.id
         LEFT JOIN suppliers s ON s.id = o.supplier_id
         WHERE o.type IN ('RECEIPT', 'OPENING_ITEMS') ${input.status ? 'AND o.status = ?' : ''}
         ORDER BY o.created_at DESC LIMIT ?`,
        input.status ? [input.status, Math.min(500, Number(input.limit) || 100)] : [Math.min(500, Number(input.limit) || 100)],
      )
      const result = []
      for (const row of rows) {
        let totals
        if (row.status === 'POSTED') {
          const items = await q.all('SELECT karat_snapshot AS karat, gross_mg, other_mg, net_mg FROM operation_items WHERE operation_id = ? AND direction = ?', [row.id, 'IN'])
          totals = totalsOf(items.map(item => ({ karat: item.karat, gross_mg: item.gross_mg, other_mg: item.other_mg, net_mg: item.net_mg })))
        } else {
          const lines = await q.all('SELECT karat, gross_mg, other_mg, (gross_mg - other_mg) AS net_mg FROM receipt_draft_lines WHERE operation_id = ?', [row.id])
          totals = totalsOf(lines)
        }
        result.push({
          id: row.id, number: row.number, type: row.type, status: row.status, businessDate: row.business_date,
          createdAt: row.created_at, postedAt: row.posted_at, dealType: row.deal_type, paymentStatus: row.payment_status,
          supplierId: row.supplier_id, supplierName: row.supplier_name, feeIqd: Number(row.draft_fee_iqd || 0), totals,
        })
      }
      return result
    })
  }

  async function addLine(actor, input = {}) {
    requirePermission(actor, 'receipt.create')
    const grossMg = weights(input.grossText, 'grossText')
    const otherMg = input.otherText === undefined || input.otherText === '' || input.otherText === null ? 0 : weights(input.otherText, 'otherText', { allowZero: true })
    if (otherMg >= grossMg) fail('INVALID_INPUT', 'وزن الأحجار والأجزاء يجب أن يكون أقل من الوزن الإجمالي', { field: 'otherText' })
    const karat = Number(input.karat)
    const externalBarcode = input.externalBarcode ? cleanBarcode(input.externalBarcode, 'externalBarcode') : null
    return db.tx(async q => {
      if (!(await activeKarats(q)).includes(karat)) fail('INVALID_INPUT', 'العيار غير مفعّل في الإعدادات', { field: 'karat' })
      const op = await loadDraft(q, input.id)
      if (op.status !== 'DRAFT') fail('CONFLICT', 'لا يمكن تعديل وجبة معتمدة أو ملغاة')
      const previous = input.lineId ? await q.get('SELECT * FROM receipt_draft_lines WHERE id = ? AND operation_id = ?', [input.lineId, op.id]) : null
      if (input.lineId && !previous) fail('NOT_FOUND', 'السطر غير موجود', { field: 'lineId' })
      if (previous && input.version !== undefined && Number(input.version) !== Number(op.version)) {
        fail('CONFLICT', 'تغيّرت الوجبة. أعد فتحها قبل تعديل القطعة.')
      }
      const category = await q.get('SELECT * FROM categories WHERE id = ?', [input.categoryId])
      if (!category || !category.active) fail('INVALID_INPUT', 'اختر صنفاً فعالاً', { field: 'categoryId' })
      let countryId = null
      if (input.countryId) {
        const country = await q.get('SELECT * FROM countries WHERE id = ?', [String(input.countryId)])
        if (!country || !country.active) fail('INVALID_INPUT', 'بلد المنشأ غير معروف', { field: 'countryId' })
        countryId = country.id
      }
      const notes = cleanText(input.notes, { max: 200 })
      const values = [category.id, karat, grossMg, otherMg, externalBarcode, countryId, notes]
      let lineNo = previous?.line_no
      if (previous) {
        await q.run('UPDATE receipt_draft_lines SET category_id = ?, karat = ?, gross_mg = ?, other_mg = ?, external_barcode = ?, country_id = ?, notes = ? WHERE id = ?', [...values, previous.id])
      } else {
        const count = Number(await q.scalar('SELECT count(*) FROM receipt_draft_lines WHERE operation_id = ?', [op.id]))
        if (count >= 500) fail('INVALID_INPUT', 'الحد الأقصى 500 سطر في الوجبة الواحدة')
        lineNo = Number(await q.scalar('SELECT coalesce(max(line_no),0)+1 FROM receipt_draft_lines WHERE operation_id = ?', [op.id]))
        await q.run(
          `INSERT INTO receipt_draft_lines(id, operation_id, line_no, category_id, karat, gross_mg, other_mg, external_barcode, country_id, notes)
           VALUES (?,?,?,?,?,?,?,?,?,?)`, [id(), op.id, lineNo, ...values],
        )
      }
      await q.run('UPDATE operations SET version = version + 1 WHERE id = ?', [op.id])
      await audit(q, ctx, { actorId: actor.id, action: previous ? 'RECEIPT_LINE_UPDATED' : 'RECEIPT_LINE_ADDED', entityType: 'operation', entityId: op.id, operationId: op.id, before: previous, after: { lineNo, category: category.name, karat, grossMg, otherMg, externalBarcode, countryId, notes } })
      const updated = await loadDraft(q, op.id)
      return buildReview(q, updated)
    })
  }

  async function removeLine(actor, input = {}) {
    requirePermission(actor, 'receipt.create')
    return db.tx(async q => {
      const op = await loadDraft(q, input.id)
      if (op.status !== 'DRAFT') fail('CONFLICT', 'لا يمكن تعديل وجبة معتمدة أو ملغاة')
      const line = await q.get('SELECT * FROM receipt_draft_lines WHERE id = ? AND operation_id = ?', [input.lineId, op.id])
      if (!line) fail('NOT_FOUND', 'السطر غير موجود', { field: 'lineId' })
      await q.run('DELETE FROM receipt_draft_lines WHERE id = ?', [line.id])
      await q.run('UPDATE operations SET version = version + 1 WHERE id = ?', [op.id])
      await audit(q, ctx, { actorId: actor.id, action: 'RECEIPT_LINE_REMOVED', entityType: 'operation', entityId: op.id, operationId: op.id, before: { lineNo: line.line_no, grossMg: line.gross_mg, karat: line.karat } })
      return buildReview(q, await loadDraft(q, op.id))
    })
  }

  async function setFee(actor, input = {}) {
    const feeIqd = input.feeIqd === undefined || input.feeIqd === '' || input.feeIqd === null ? 0 : iqd(input.feeIqd, 'feeIqd', { allowZero: true })
    if (feeIqd > 0) requirePermission(actor, 'receipt.fee')
    else requirePermission(actor, 'receipt.create')
    return db.tx(async q => {
      const op = await loadDraft(q, input.id)
      if (op.status !== 'DRAFT') fail('CONFLICT', 'لا يمكن تعديل وجبة معتمدة أو ملغاة')
      if (op.deal_type !== 'GOLD') fail('INVALID_INPUT', 'أجر الوجبة يسجل على استلام الذهب فقط', { field: 'feeIqd' })
      await q.run('UPDATE operations SET draft_fee_iqd = ?, version = version + 1 WHERE id = ?', [feeIqd, op.id])
      await audit(q, ctx, { actorId: actor.id, action: 'RECEIPT_FEE_SET', entityType: 'operation', entityId: op.id, operationId: op.id, before: { feeIqd: Number(op.draft_fee_iqd) }, after: { feeIqd } })
      return buildReview(q, await loadDraft(q, op.id))
    })
  }

  async function setExpected(actor, input = {}) {
    requirePermission(actor, 'receipt.create')
    const karat = Number(input.karat)
    const expectedNetMg = input.expectedNetText === '' || input.expectedNetText === undefined || input.expectedNetText === null ? null : weights(input.expectedNetText, 'expectedNetText', { allowZero: true })
    const expectedGrossMg = input.expectedGrossText === '' || input.expectedGrossText === undefined || input.expectedGrossText === null ? null : weights(input.expectedGrossText, 'expectedGrossText', { allowZero: true })
    return db.tx(async q => {
      if (!(await activeKarats(q)).includes(karat)) fail('INVALID_INPUT', 'العيار غير مفعّل في الإعدادات', { field: 'karat' })
      const op = await loadDraft(q, input.id)
      if (op.status !== 'DRAFT') fail('CONFLICT', 'لا يمكن تعديل وجبة معتمدة أو ملغاة')
      if (expectedNetMg === null && expectedGrossMg === null) {
        await q.run('DELETE FROM receipt_expected_totals WHERE operation_id = ? AND karat = ?', [op.id, karat])
      } else {
        await q.run(
          `INSERT INTO receipt_expected_totals(id, operation_id, karat, expected_gross_mg, expected_net_mg, difference_reason)
           VALUES (?,?,?,?,?,NULL)
           ON CONFLICT(operation_id, karat) DO UPDATE SET expected_gross_mg = excluded.expected_gross_mg, expected_net_mg = excluded.expected_net_mg, difference_reason = NULL`,
          [id(), op.id, karat, expectedGrossMg, expectedNetMg],
        )
      }
      await q.run('UPDATE operations SET version = version + 1 WHERE id = ?', [op.id])
      return buildReview(q, await loadDraft(q, op.id))
    })
  }

  async function review(actor, input = {}) {
    requirePermission(actor, ...DRAFT_PERMS)
    return db.read(async q => buildReview(q, await loadDraft(q, input.id)))
  }

  async function discard(actor, input = {}) {
    requirePermission(actor, 'receipt.create')
    return db.tx(async q => {
      const op = await loadDraft(q, input.id)
      if (op.status !== 'DRAFT') fail('CONFLICT', 'لا يمكن إلغاء وجبة معتمدة')
      await q.run("UPDATE operations SET status = 'DISCARDED', version = version + 1 WHERE id = ?", [op.id])
      await audit(q, ctx, { actorId: actor.id, action: 'RECEIPT_DISCARDED', entityType: 'operation', entityId: op.id, operationId: op.id })
      return true
    })
  }

  async function post(actor, input = {}) {
    requirePermission(actor, 'receipt.post', 'receipt.fee')
    return db.tx(async q => {
      const op = await loadDraft(q, input.id)
      const lines = await draftLines(q, op.id)
      const expectedRows = await q.all('SELECT * FROM receipt_expected_totals WHERE operation_id = ? ORDER BY karat', [op.id])
      const feeIqd = Number(op.draft_fee_iqd || 0)
      const payload = {
        draftId: op.id,
        content: digestOf({
          dealType: op.deal_type, supplierId: op.supplier_id, feeIqd,
          lines: lines.map(line => [line.line_no, line.category_id, line.karat, line.gross_mg, line.other_mg, line.external_barcode]),
          expected: expectedRows.map(row => [row.karat, row.expected_gross_mg, row.expected_net_mg]),
        }),
      }
      const idem = await checkIdempotency(q, input.key, payload)
      if (idem.replay) return idem.replay
      if (op.status !== 'DRAFT') fail('CONFLICT', 'هذه الوجبة معتمدة أو ملغاة مسبقاً')
      // Plain posting needs receipt.post; posting a batch that carries a fee needs receipt.fee.
      // A fee-less draft cannot be posted by someone who only holds the fee-posting permission.
      if (feeIqd > 0) requirePermission(actor, 'receipt.fee')
      else if (!can(actor, 'receipt.post')) fail('FORBIDDEN', 'اعتماد استلام بدون أجر يحتاج صلاحية اعتماد الاستلام', { field: 'id' })
      if (!lines.length) fail('INVALID_INPUT', 'أضف قطعة واحدة على الأقل قبل الاعتماد')
      if (op.deal_type !== 'OPENING') {
        if (!op.supplier_id) fail('INVALID_INPUT', 'اختر المورد قبل الاعتماد')
        if (!op.supplier_active) fail('INVALID_INPUT', 'المورد معطل؛ لا يمكن الاعتماد')
      }
      await assertNoStocktake(q)

      const totals = totalsOf(lines)
      const differences = []
      for (const expected of expectedRows) {
        const actualBucket = totals.byKarat[expected.karat] || { netMg: 0, grossMg: 0 }
        const actualNet = actualBucket.netMg
        const actualGross = actualBucket.grossMg
        const expectedNet = expected.expected_net_mg === null ? actualNet : Number(expected.expected_net_mg)
        const expectedGross = expected.expected_gross_mg === null ? actualGross : Number(expected.expected_gross_mg)
        if (actualNet !== expectedNet || actualGross !== expectedGross) {
          differences.push({ karat: expected.karat, expectedNetMg: expectedNet, actualNetMg: actualNet, diffNetMg: actualNet - expectedNet, expectedGrossMg: expectedGross, actualGrossMg: actualGross, diffGrossMg: actualGross - expectedGross })
        }
      }
      differences.push(...batchDifferences(totals, parseSnapshot(op.agreement_snapshot)))
      const diffReason = cleanText(input.differenceReason, { max: 300 })
      if (differences.length && !diffReason) {
        fail('REVIEW_REQUIRED', 'يوجد فرق بين وزن الوصل والمجموع المسجل. اكتب سبب الفرق قبل الاعتماد.', { field: 'differenceReason', details: { differences } })
      }
      if (differences.length && diffReason) {
        for (const expected of expectedRows) await q.run('UPDATE receipt_expected_totals SET difference_reason = ? WHERE id = ?', [diffReason, expected.id])
      }

      const accounts = op.supplier_id ? await ctx.suppliers.accountsOf(q, op.supplier_id) : null
      const now = ctx.now().toISOString()
      const sequence = await nextSequence(q, 'POST_SEQ')

      // Batch debt: sum 21 net once, rounded once to 24 mg; 24 net added as-is.
      // Karats other than 21/24 carry no supplier debt (WGT-005 converts 21 only).
      const total21 = totals.byKarat[21]?.netMg || 0
      const total24 = totals.byKarat[24]?.netMg || 0
      let conversion = null, debt24Total = 0
      const lines21 = lines.filter(line => line.karat === 21)
      const shares = new Map()
      if (op.deal_type === 'GOLD' || op.deal_type === 'CASH') {
        if (op.deal_type === 'GOLD') {
          if (total21 > 0) {
            conversion = convert21to24(total21)
            const allocated = allocateDebt(lines21.map(line => ({ netMg: line.gross_mg - line.other_mg })), conversion.roundedUnits)
            lines21.forEach((line, index) => shares.set(line.id, allocated[index]))
          }
          debt24Total = conversion ? conversion.roundedUnits : 0
          for (const line of lines.filter(l => l.karat === 24)) shares.set(line.id, line.gross_mg - line.other_mg)
          debt24Total += total24
        }
      }
      let conversionId = null
      if (conversion) {
        conversionId = id()
        await q.run(
          `INSERT INTO conversion_details(id, operation_id, source_net_mg, source_num, source_den, rounded_units, diff_num, diff_den, approval_note)
           VALUES (?,?,?,?,?,?,?,?,?)`,
          [conversionId, op.id, conversion.sourceNetMg, conversion.sourceNum, conversion.sourceDen, conversion.roundedUnits, conversion.diffNum, conversion.diffDen, 'تحويل دفعة 21 إلى 24 بتقريب واحد (WGT-005)'],
        )
      }

      const duplicateExternals = externalDuplicates(lines)
      const items = []
      const warnings = []
      const categoryCache = new Map()
      for (const line of lines) {
        let categoryName = categoryCache.get(line.category_id)
        if (!categoryName) {
          const category = await q.get('SELECT name FROM categories WHERE id = ?', [line.category_id])
          categoryName = category ? category.name : line.category_name
          categoryCache.set(line.category_id, categoryName)
        }
        // Internal item code and barcode are never reused.
        let itemCode
        for (;;) {
          const n = await nextSequence(q, 'ITEM_CODE')
          itemCode = 'SG' + String(n).padStart(7, '0')
          const clash = await q.get('SELECT 1 AS x FROM item_barcodes WHERE value = ? OR lookup_value = ? LIMIT 1', [itemCode, itemCode])
          const clashItem = await q.get('SELECT 1 AS x FROM jewelry_items WHERE item_code = ? LIMIT 1', [itemCode])
          if (!clash && !clashItem) break
        }
        const itemId = id()
        const netMg = line.gross_mg - line.other_mg
        const supplierId = op.deal_type === 'OPENING' ? null : op.supplier_id
        await q.run(
          `INSERT INTO jewelry_items(id, item_code, karat, category_id, gross_weight_mg, other_weight_mg, net_weight_mg, country_id, original_supplier_id, original_operation_id, stock_status, notes, version, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`,
          [itemId, itemCode, line.karat, line.category_id, line.gross_mg, line.other_mg, netMg, line.country_id || null, supplierId, op.id, 'AVAILABLE', line.notes || null, now, now],
        )
        await q.run('INSERT INTO item_barcodes(id, item_id, value, lookup_value, type, supplier_id, symbology, active, scannable, created_at) VALUES (?,?,?,?,?,?,?,1,1,?)',
          [id(), itemId, itemCode, itemCode, 'INTERNAL', supplierId, 'CODE128', now])
        let externalScannable = false, externalConflict = false
        if (line.external_barcode) {
          const existing = await q.get("SELECT 1 AS x FROM item_barcodes WHERE (value = ? OR lookup_value = ?) AND (type = 'INTERNAL' OR coalesce(reason, '') <> 'ITEM_VOIDED') LIMIT 1", [line.external_barcode, line.external_barcode])
          const duplicated = (duplicateExternals.get(line.external_barcode) || 0) > 1
          if (existing || duplicated) {
            externalConflict = true
            await q.run('INSERT INTO item_barcodes(id, item_id, value, lookup_value, type, supplier_id, symbology, active, scannable, created_at, retired_at, reason) VALUES (?,?,?,?,?,?,?,0,0,?,?,?)',
              [id(), itemId, line.external_barcode, line.external_barcode, 'EXTERNAL', supplierId, 'UNKNOWN', now, now, 'BARCODE_CONFLICT'])
            warnings.push({ lineNo: line.line_no, externalBarcode: line.external_barcode, message: 'الباركود الخارجي متعارض أو مكرر؛ استُخدم الملصق الداخلي ' + itemCode })
          } else {
            externalScannable = true
            await q.run('INSERT INTO item_barcodes(id, item_id, value, lookup_value, type, supplier_id, symbology, active, scannable, created_at) VALUES (?,?,?,?,?,?,?,1,1,?)',
              [id(), itemId, line.external_barcode, line.external_barcode, 'EXTERNAL', supplierId, 'UNKNOWN', now])
          }
        }
        const opItemId = id()
        await q.run(
          `INSERT INTO operation_items(id, operation_id, item_id, direction, source_operation_item_id, barcode_snapshot, karat_snapshot, category_snapshot, gross_mg, other_mg, net_mg, before_status, after_status, notes)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [opItemId, op.id, itemId, 'IN', null, line.external_barcode && externalScannable ? line.external_barcode : itemCode, line.karat, categoryName, line.gross_mg, line.other_mg, netMg, null, 'AVAILABLE', line.notes || null],
        )
        const invSeq = await nextSequence(q, 'INV_SEQ')
        await q.run(
          `INSERT INTO inventory_ledger(id, operation_id, operation_item_id, item_id, movement_type, karat, qty_delta, gross_delta_mg, other_delta_mg, net_delta_mg, previous_status, new_status, seq, posted_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [id(), op.id, opItemId, itemId, op.deal_type === 'OPENING' ? 'OPENING' : 'RECEIPT', line.karat, 1, line.gross_mg, line.other_mg, netMg, null, 'AVAILABLE', invSeq, now],
        )
        let debtShare = 0
        if (op.deal_type === 'GOLD' || op.deal_type === 'CASH') {
          debtShare = op.deal_type === 'GOLD' ? (shares.get(line.id) || 0) : 0
          await q.run(
            'INSERT INTO receipt_debt_lines(operation_item_id, source_net_mg, source_karat, debt24_mg, conversion_id, cash_paid) VALUES (?,?,?,?,?,?)',
            [opItemId, netMg, line.karat, debtShare, line.karat === 21 && op.deal_type === 'GOLD' ? conversionId : null, op.deal_type === 'CASH' ? 1 : 0],
          )
        }
        items.push({
          id: itemId, itemCode, categoryId: line.category_id, categoryName, karat: line.karat,
          grossMg: line.gross_mg, otherMg: line.other_mg, netMg, debt24Mg: debtShare,
          externalBarcode: line.external_barcode, externalScannable, externalConflict, version: 1,
        })
      }

      let feeAccountId = null
      if (feeIqd > 0 && op.deal_type === 'GOLD') {
        feeAccountId = accounts.fee.id
        await q.run('INSERT INTO operation_fees(id, operation_id, account_id, amount_iqd, agreement_snapshot) VALUES (?,?,?,?,?)', [id(), op.id, feeAccountId, feeIqd, JSON.stringify({ amountIqd: feeIqd, unit: 'IQD' })])
        const seq = await nextSequence(q, 'SUP_LEDGER_SEQ')
        await q.run('INSERT INTO supplier_ledger(id, account_id, operation_id, entry_type, amount_delta, description, posted_at, seq) VALUES (?,?,?,?,?,?,?,?)',
          [id(), feeAccountId, op.id, 'FEE_CHARGE', feeIqd, 'أجر وجبة الاستلام ' + op.number, now, seq])
      }
      if (op.deal_type === 'GOLD' && op.supplier_id) {
        if (debt24Total > 0) {
          const seq = await nextSequence(q, 'SUP_LEDGER_SEQ')
          await q.run('INSERT INTO supplier_ledger(id, account_id, operation_id, entry_type, amount_delta, description, posted_at, seq) VALUES (?,?,?,?,?,?,?,?)',
            [id(), accounts.gold.id, op.id, 'RECEIPT_DEBT', debt24Total, 'دين وجبة الاستلام ' + op.number + ' عيار 24', now, seq])
        }
      }
      const result = {
        operationId: op.id, number: op.number, dealType: op.deal_type, supplierId: op.supplier_id, supplierName: op.supplier_name || null,
        totals, feeIqd, debt24Mg: debt24Total, conversion,
        conversionInfo: conversion ? { sourceNum: conversion.sourceNum, sourceDen: conversion.sourceDen, roundedUnits: conversion.roundedUnits, diffNum: conversion.diffNum, diffDen: conversion.diffDen } : null,
        items, warnings, differences, differenceReason: diffReason || null,
      }
      await q.run(
        "UPDATE operations SET status = 'POSTED', posted_at = ?, post_sequence = ?, idempotency_key = ?, payload_digest = ?, result_json = ?, version = version + 1 WHERE id = ?",
        [now, sequence, input.key, idem.digest, JSON.stringify(result), op.id],
      )
      await audit(q, ctx, { actorId: actor.id, action: 'RECEIPT_POSTED', entityType: 'operation', entityId: op.id, operationId: op.id, after: { number: op.number, count: totals.count, netMg: totals.netMg, debt24Mg: debt24Total, feeIqd } })
      return result
    })
  }

  return { create, get, list, addLine, removeLine, setFee, setExpected, review, discard, post, buildReview }
}
