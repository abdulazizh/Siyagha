'use strict'
const { id, requirePermission, fail, cleanText, audit, nextSequence, allocateNumber } = require('./helpers.cjs')
const { weights, grams } = require('../core/gold.cjs')

module.exports = function createStocktake(ctx) {
  const { db } = ctx
  const OPEN_STATUSES = ['ACTIVE', 'PAUSED', 'REVIEW']

  async function bucketBalance(q, bucket) {
    return Number(await q.scalar('SELECT coalesce(sum(delta_mg),0) FROM weight_ledger WHERE bucket = ?', [bucket]))
  }

  async function loadSession(q, sessionId) {
    const session = await q.get('SELECT * FROM stocktake_sessions WHERE id = ?', [sessionId])
    if (!session) fail('NOT_FOUND', 'جلسة الجرد غير موجودة', { field: 'sessionId' })
    return session
  }

  async function buildState(q, session) {
    const items = await q.all(
      `SELECT si.*, ji.item_code, c.name AS category_name,
              (SELECT ib.value FROM item_barcodes ib WHERE ib.item_id = si.item_id AND ib.type = 'INTERNAL' AND ib.active = 1 LIMIT 1) AS internal_barcode
       FROM stocktake_items si JOIN jewelry_items ji ON ji.id = si.item_id
       JOIN categories c ON c.id = ji.category_id
       WHERE si.session_id = ? ORDER BY si.item_code_snapshot`, [session.id],
    )
    const scans = await q.all('SELECT * FROM stocktake_scans WHERE session_id = ? ORDER BY scanned_at, rowid', [session.id])
    const differences = await q.all('SELECT * FROM stocktake_differences WHERE session_id = ? ORDER BY created_at, rowid', [session.id])
    const resolutions = await q.all(
      `SELECT sr.* FROM stocktake_resolutions sr JOIN stocktake_differences sd ON sd.id = sr.difference_id
       WHERE sd.session_id = ? ORDER BY sr.resolved_at`, [session.id],
    )
    const buckets = await q.all('SELECT * FROM stocktake_buckets WHERE session_id = ? ORDER BY bucket', [session.id])
    const containers = await q.all('SELECT * FROM stocktake_containers WHERE session_id = ?', [session.id])
    // Scrap carries a karat per piece: show the expected weight per karat next
    // to the container weighing.
    const scrapByKarat = await q.all(
      "SELECT karat, coalesce(sum(delta_mg),0) AS mg FROM weight_ledger WHERE bucket = 'SCRAP' GROUP BY karat ORDER BY karat",
    )
    const itemRows = items.map(item => ({
      id: item.id, itemId: item.item_id, itemCode: item.item_code_snapshot, barcode: item.internal_barcode || item.item_code_snapshot,
      categoryName: item.category_snapshot, karat: item.karat_snapshot,
      expectedGrossMg: item.expected_gross_mg, expectedOtherMg: item.expected_other_mg, expectedNetMg: item.expected_net_mg,
      actualGrossMg: item.actual_gross_mg, actualOtherMg: item.actual_other_mg,
      matchStatus: item.match_status, countedAt: item.counted_at,
      diffNetMg: item.actual_gross_mg === null ? null : (item.actual_gross_mg - item.actual_other_mg) - item.expected_net_mg,
    }))
    const summary = {
      total: itemRows.length,
      counted: itemRows.filter(item => item.matchStatus !== 'PENDING').length,
      matched: itemRows.filter(item => item.matchStatus === 'MATCH').length,
      differences: itemRows.filter(item => item.matchStatus === 'DIFF').length,
      pending: itemRows.filter(item => item.matchStatus === 'PENDING').length,
      openDifferences: differences.filter(diff => diff.status !== 'RESOLVED').length,
      duplicateScans: scans.filter(scan => scan.result === 'DUPLICATE').length,
      unexpectedScans: scans.filter(scan => scan.result === 'UNEXPECTED' || scan.result === 'UNKNOWN').length,
      expectedCount: itemRows.length,
      expectedNetMg: itemRows.reduce((sum, item) => sum + item.expectedNetMg, 0),
      actualNetMgCounted: itemRows.reduce((sum, item) => sum + (item.actualGrossMg === null ? 0 : item.actualGrossMg - item.actualOtherMg), 0),
      diffNetMg: itemRows.reduce((sum, item) => sum + (item.diffNetMg || 0), 0),
    }
    return {
      session: {
        id: session.id, number: session.number, type: session.type, status: session.status,
        startedAt: session.started_at, completedAt: session.completed_at, userId: session.user_id,
        notes: session.notes, version: Number(session.version), open: OPEN_STATUSES.includes(session.status),
      },
      summary,
      items: itemRows,
      scans: scans.map(scan => ({ id: scan.id, barcodeRaw: scan.barcode_raw, itemId: scan.item_id, actualGrossMg: scan.actual_gross_mg, actualOtherMg: scan.actual_other_mg, result: scan.result, scannedAt: scan.scanned_at })),
      differences: differences.map(diff => ({
        id: diff.id, itemId: diff.item_id, scanId: diff.scan_id, differenceType: diff.difference_type,
        actualWeightMg: diff.actual_weight_mg, expectedWeightMg: diff.expected_weight_mg, status: diff.status,
        reason: diff.reason, details: diff.details_json ? JSON.parse(diff.details_json) : null, createdAt: diff.created_at,
        resolutions: resolutions.filter(r => r.difference_id === diff.id).map(r => ({ id: r.id, userId: r.user_id, reason: r.reason, resolvedAt: r.resolved_at })),
      })),
      buckets: buckets.map(b => ({ bucket: b.bucket, expectedMg: b.expected_mg, actualMg: b.actual_mg, matchStatus: b.match_status, weighedAt: b.weighed_at })),
      scrapByKarat: scrapByKarat.map(row => ({ karat: Number(row.karat), mg: Number(row.mg) })).filter(row => row.mg !== 0),
      containers: containers.map(c => ({ id: c.id, containerId: c.container_id, expectedNetMg: c.expected_net_mg, actualNetMg: c.actual_net_mg, matchStatus: c.match_status, weighedAt: c.weighed_at })),
    }
  }

  async function list(actor, input = {}) {
    requirePermission(actor, 'stocktake.manage', 'dashboard.view')
    return db.read(async q => {
      const rows = await q.all('SELECT * FROM stocktake_sessions ORDER BY started_at DESC LIMIT 100')
      const out = []
      for (const row of rows) {
        const counts = await q.get(
          `SELECT count(*) AS total, sum(CASE WHEN match_status = 'PENDING' THEN 1 ELSE 0 END) AS pending,
                  sum(CASE WHEN match_status = 'DIFF' THEN 1 ELSE 0 END) AS diffs
           FROM stocktake_items WHERE session_id = ?`, [row.id],
        )
        out.push({
          id: row.id, number: row.number, type: row.type, status: row.status, startedAt: row.started_at,
          completedAt: row.completed_at, notes: row.notes, version: Number(row.version),
          totalItems: Number(counts.total || 0), pending: Number(counts.pending || 0), differences: Number(counts.diffs || 0),
          open: OPEN_STATUSES.includes(row.status),
        })
      }
      return out
    })
  }

  async function start(actor, input = {}) {
    requirePermission(actor, 'stocktake.manage')
    const type = ['FULL', 'SCRAP', 'PURE'].includes(input.type) ? input.type : 'FULL'
    return db.tx(async q => {
      const open = await q.get("SELECT id, number FROM stocktake_sessions WHERE open_key = 'OPEN'")
      if (open) fail('CONFLICT', 'توجد جلسة جرد مفتوحة (' + open.number + '). أكملها أو ألغِها أولاً.', { details: { sessionId: open.id } })
      const now = ctx.now().toISOString()
      const sessionId = id(), number = await allocateNumber(q, 'STK')
      await q.run(
        `INSERT INTO stocktake_sessions(id, number, type, status, open_key, started_at, user_id, notes, version)
         VALUES (?,?,?,?,?,?,?,?,1)`,
        [sessionId, number, type, 'ACTIVE', 'OPEN', now, actor.id, cleanText(input.notes, { max: 300 })],
      )
      if (type === 'FULL' || type === 'SCRAP') {
        const items = await q.all(
          `SELECT ji.*, c.name AS category_name FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id
           WHERE ji.stock_status = 'AVAILABLE' ORDER BY ji.item_code`,
        )
        for (const item of items) {
          await q.run(
            `INSERT INTO stocktake_items(id, session_id, item_id, expected_gross_mg, expected_other_mg, expected_net_mg, karat_snapshot, category_snapshot, item_code_snapshot, match_status)
             VALUES (?,?,?,?,?,?,?,?,?,'PENDING')`,
            [id(), sessionId, item.id, item.gross_weight_mg, item.other_weight_mg, item.net_weight_mg, item.karat, item.category_name, item.item_code],
          )
        }
      }
      if (type === 'FULL' || type === 'SCRAP') {
        await q.run('INSERT INTO stocktake_buckets(session_id, bucket, expected_mg, match_status) VALUES (?,?,?,?)',
          [sessionId, 'SCRAP', await bucketBalance(q, 'SCRAP'), 'PENDING'])
      }
      if (type === 'FULL' || type === 'PURE') {
        await q.run('INSERT INTO stocktake_buckets(session_id, bucket, expected_mg, match_status) VALUES (?,?,?,?)',
          [sessionId, 'PURE24', await bucketBalance(q, 'PURE24'), 'PENDING'])
      }
      await audit(q, ctx, { actorId: actor.id, action: 'STOCKTAKE_STARTED', entityType: 'stocktake_session', entityId: sessionId, after: { number, type } })
      return buildState(q, await loadSession(q, sessionId))
    })
  }

  async function get(actor, input = {}) {
    requirePermission(actor, 'stocktake.manage', 'dashboard.view')
    return db.read(async q => buildState(q, await loadSession(q, input.sessionId || input.id)))
  }

  async function requireOpenEditable(q, sessionId) {
    const session = await loadSession(q, sessionId)
    if (session.status !== 'ACTIVE') {
      fail('INVALID_INPUT', session.status === 'PAUSED' ? 'الجلسة متوقفة مؤقتاً. استأنفها قبل المسح.' : 'لا يمكن المسح في حالة الجلسة الحالية (' + session.status + ')')
    }
    return session
  }

  async function addDifference(q, { sessionId, itemId, scanId, type, actualWeightMg, expectedWeightMg, details }) {
    await q.run(
      `INSERT INTO stocktake_differences(id, session_id, item_id, scan_id, difference_type, actual_weight_mg, expected_weight_mg, status, details_json, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [id(), sessionId, itemId, scanId, type, actualWeightMg, expectedWeightMg, 'OPEN', details ? JSON.stringify(details) : null, ctx.now().toISOString()],
    )
  }

  async function scan(actor, input = {}) {
    requirePermission(actor, 'stocktake.manage')
    const raw = String(input.barcode ?? '').trim()
    if (!raw || raw.length > 64) fail('INVALID_INPUT', 'أدخل الباركود أو امسحه', { field: 'barcode' })
    return db.tx(async q => {
      const session = await requireOpenEditable(q, input.sessionId)
      const now = ctx.now().toISOString()
      const scanId = id()
      let actualGrossMg = null, actualOtherMg = null
      const hasWeight = input.actualText !== undefined && input.actualText !== null && String(input.actualText).trim() !== ''
      if (hasWeight) {
        actualGrossMg = weights(input.actualText, 'actualText')
        actualOtherMg = input.actualOtherText === undefined || input.actualOtherText === null || String(input.actualOtherText).trim() === ''
          ? 0 : weights(input.actualOtherText, 'actualOtherText', { allowZero: true })
        if (actualOtherMg >= actualGrossMg) fail('INVALID_INPUT', 'وزن غير الذهب يجب أن يكون أقل من الوزن الفعلي', { field: 'actualOtherText' })
      }
      const barcode = await q.get(
        'SELECT item_id FROM item_barcodes WHERE lookup_value = ? AND active = 1 AND scannable = 1 LIMIT 1', [raw],
      )
      let itemId = barcode ? barcode.item_id : null
      let result
      if (!itemId) {
        await q.run('INSERT INTO stocktake_scans(id, session_id, barcode_raw, item_id, result, scanned_at) VALUES (?,?,?,NULL,?,?)', [scanId, session.id, raw, 'UNKNOWN', now])
        await addDifference(q, { sessionId: session.id, itemId: null, scanId, type: 'UNKNOWN_BARCODE', details: { barcode: raw } })
        result = { result: 'UNKNOWN', message: 'باركود غير معروف؛ لم تُنشأ قطعة. وثّق الفرع لدى المالك.' }
      } else {
        const expected = await q.get('SELECT * FROM stocktake_items WHERE session_id = ? AND item_id = ?', [session.id, itemId])
        if (!expected) {
          await q.run('INSERT INTO stocktake_scans(id, session_id, barcode_raw, item_id, actual_gross_mg, actual_other_mg, result, scanned_at) VALUES (?,?,?,?,?,?,?,?)',
            [scanId, session.id, raw, itemId, actualGrossMg, actualOtherMg, 'UNEXPECTED', now])
          await addDifference(q, { sessionId: session.id, itemId, scanId, type: 'UNEXPECTED_ITEM', actualWeightMg: actualGrossMg, details: { barcode: raw } })
          result = { result: 'UNEXPECTED', itemId, message: 'قطعة غير مشمولة في لقطة الجرد (غير متاحة عند البدء)' }
        } else if (expected.match_status !== 'PENDING') {
          await q.run('INSERT INTO stocktake_scans(id, session_id, barcode_raw, item_id, actual_gross_mg, actual_other_mg, result, scanned_at) VALUES (?,?,?,?,?,?,?,?)',
            [scanId, session.id, raw, itemId, actualGrossMg, actualOtherMg, 'DUPLICATE', now])
          result = { result: 'DUPLICATE', itemId, itemCode: expected.item_code_snapshot, message: 'هذه القطعة مسجلة بالفعل في الجلسة؛ لم تُعدّ مرتين' }
        } else {
          if (actualGrossMg === null) fail('INVALID_INPUT', 'أدخل الوزن الفعلي للقطعة (بالغرام)', { field: 'actualText' })
          const actualNet = actualGrossMg - actualOtherMg
          const match = actualNet === expected.expected_net_mg && actualGrossMg === expected.expected_gross_mg
          const status = match ? 'MATCH' : 'DIFF'
          await q.run('INSERT INTO stocktake_scans(id, session_id, barcode_raw, item_id, actual_gross_mg, actual_other_mg, result, scanned_at) VALUES (?,?,?,?,?,?,?,?)',
            [scanId, session.id, raw, itemId, actualGrossMg, actualOtherMg, status, now])
          await q.run(
            'UPDATE stocktake_items SET match_status = ?, actual_gross_mg = ?, actual_other_mg = ?, counted_at = ? WHERE id = ?',
            [status, actualGrossMg, actualOtherMg, now, expected.id],
          )
          if (!match) {
            await addDifference(q, {
              sessionId: session.id, itemId, scanId, type: 'WEIGHT_DIFF', actualWeightMg: actualNet, expectedWeightMg: expected.expected_net_mg,
              details: { actualGrossMg, actualOtherMg, expectedGrossMg: expected.expected_gross_mg, expectedOtherMg: expected.expected_other_mg },
            })
          }
          result = { result: status, itemId, itemCode: expected.item_code_snapshot, diffNetMg: actualNet - expected.expected_net_mg, expectedNetMg: expected.expected_net_mg, actualNetMg: actualNet }
        }
      }
      await q.run('UPDATE stocktake_sessions SET version = version + 1 WHERE id = ?', [session.id])
      return { scan: result, state: await buildState(q, await loadSession(q, session.id)) }
    })
  }

  async function weighContainer(actor, input = {}) {
    requirePermission(actor, 'stocktake.manage')
    const code = String(input.code ?? '').trim().toUpperCase()
    const actualNetMg = weights(input.actualNetText, 'actualNetText', { allowZero: true })
    return db.tx(async q => {
      const session = await requireOpenEditable(q, input.sessionId)
      const container = await q.get('SELECT * FROM scrap_containers WHERE code = ? AND active = 1', [code])
      if (!container) fail('NOT_FOUND', 'حاوية الكسر غير معروفة', { field: 'code' })
      const bucket = await q.get("SELECT * FROM stocktake_buckets WHERE session_id = ? AND bucket = 'SCRAP'", [session.id])
      if (!bucket) fail('INVALID_INPUT', 'جلسة الجرد هذه لا تشمل الكسر')
      const expected = Number(bucket.expected_mg)
      const existing = await q.get('SELECT * FROM stocktake_containers WHERE session_id = ? AND container_id = ?', [session.id, container.id])
      if (existing) fail('CONFLICT', 'هذه الحاوية وُزنت في الجلسة؛ لا يُعاد إدخالها. الفرق يبقى للمراجعة.', { details: { expectedMg: existing.expected_net_mg, actualMg: existing.actual_net_mg } })
      const now = ctx.now().toISOString()
      const match = actualNetMg === expected ? 'MATCH' : 'DIFF'
      await q.run('INSERT INTO stocktake_containers(id, session_id, container_id, expected_net_mg, actual_net_mg, match_status, weighed_at) VALUES (?,?,?,?,?,?,?)',
        [id(), session.id, container.id, expected, actualNetMg, match, now])
      await q.run("UPDATE stocktake_buckets SET actual_mg = ?, match_status = ?, weighed_at = ? WHERE session_id = ? AND bucket = 'SCRAP'", [actualNetMg, match, now, session.id])
      if (match === 'DIFF') {
        const diffId = id()
        await q.run(
          `INSERT INTO stocktake_differences(id, session_id, item_id, scan_id, difference_type, actual_weight_mg, expected_weight_mg, status, details_json, created_at)
           VALUES (?,?,NULL,NULL,'SCRAP_DIFF',?,?,'OPEN',?,?)`,
          [diffId, session.id, actualNetMg, expected, JSON.stringify({ containerCode: code, actualNetMg, expectedNetMg: expected }), now],
        )
      }
      await q.run('UPDATE stocktake_sessions SET version = version + 1 WHERE id = ?', [session.id])
      return { expectedMg: expected, actualMg: actualNetMg, differenceMg: actualNetMg - expected, matchStatus: match, state: await buildState(q, await loadSession(q, session.id)) }
    })
  }

  async function weighPure(actor, input = {}) {
    requirePermission(actor, 'stocktake.manage')
    const actualMg = weights(input.actualText, 'actualText', { allowZero: true })
    return db.tx(async q => {
      const session = await requireOpenEditable(q, input.sessionId)
      const bucket = await q.get("SELECT * FROM stocktake_buckets WHERE session_id = ? AND bucket = 'PURE24'", [session.id])
      if (!bucket) fail('INVALID_INPUT', 'جلسة الجرد هذه لا تشمل الخالص')
      if (bucket.actual_mg !== null) fail('CONFLICT', 'تم تسجيل وزن الخالص في الجلسة مسبقاً')
      const expected = Number(bucket.expected_mg)
      const now = ctx.now().toISOString()
      const match = actualMg === expected ? 'MATCH' : 'DIFF'
      await q.run("UPDATE stocktake_buckets SET actual_mg = ?, match_status = ?, weighed_at = ? WHERE session_id = ? AND bucket = 'PURE24'", [actualMg, match, now, session.id])
      if (match === 'DIFF') {
        await q.run(
          `INSERT INTO stocktake_differences(id, session_id, item_id, scan_id, difference_type, actual_weight_mg, expected_weight_mg, status, details_json, created_at)
           VALUES (?,?,NULL,NULL,'PURE_DIFF',?,?,'OPEN',?,?)`,
          [id(), session.id, actualMg, expected, JSON.stringify({ actualMg, expectedMg: expected }), now],
        )
      }
      await q.run('UPDATE stocktake_sessions SET version = version + 1 WHERE id = ?', [session.id])
      return { expectedMg: expected, actualMg, differenceMg: actualMg - expected, matchStatus: match, state: await buildState(q, await loadSession(q, session.id)) }
    })
  }

  async function transition(actor, input, fromStatuses, toStatus, action) {
    requirePermission(actor, 'stocktake.manage')
    return db.tx(async q => {
      const session = await loadSession(q, input.sessionId || input.id)
      if (!fromStatuses.includes(session.status)) fail('CONFLICT', 'لا يمكن تنفيذ هذا الإجراء في حالة الجلسة الحالية (' + session.status + ')')
      await q.run('UPDATE stocktake_sessions SET status = ?, version = version + 1 WHERE id = ?', [toStatus, session.id])
      await audit(q, ctx, { actorId: actor.id, action, entityType: 'stocktake_session', entityId: session.id, before: { status: session.status }, after: { status: toStatus } })
      return buildState(q, await loadSession(q, session.id))
    })
  }

  const pause = (actor, input) => transition(actor, input, ['ACTIVE'], 'PAUSED', 'STOCKTAKE_PAUSED')
  const resume = (actor, input) => transition(actor, input, ['PAUSED'], 'ACTIVE', 'STOCKTAKE_RESUMED')
  const review = (actor, input) => transition(actor, input, ['ACTIVE', 'PAUSED'], 'REVIEW', 'STOCKTAKE_REVIEWED')

  async function complete(actor, input = {}) {
    requirePermission(actor, 'stocktake.manage')
    return db.tx(async q => {
      const session = await loadSession(q, input.sessionId || input.id)
      if (!['ACTIVE', 'PAUSED', 'REVIEW'].includes(session.status)) fail('CONFLICT', 'الجلسة ليست مفتوحة')
      const state = await buildState(q, session)
      const now = ctx.now().toISOString()
      await q.run("UPDATE stocktake_sessions SET status = 'COMPLETED', open_key = NULL, completed_at = ?, version = version + 1 WHERE id = ?", [now, session.id])
      await audit(q, ctx, {
        actorId: actor.id, action: 'STOCKTAKE_COMPLETED', entityType: 'stocktake_session', entityId: session.id,
        before: { status: session.status }, after: { status: 'COMPLETED', summary: state.summary },
      })
      return buildState(q, await loadSession(q, session.id))
    })
  }

  async function cancel(actor, input = {}) {
    requirePermission(actor, 'stocktake.manage')
    return db.tx(async q => {
      const session = await loadSession(q, input.sessionId || input.id)
      if (!OPEN_STATUSES.includes(session.status)) fail('CONFLICT', 'الجلسة غير قابلة للإلغاء')
      await q.run("UPDATE stocktake_sessions SET status = 'CANCELLED', open_key = NULL, completed_at = ?, version = version + 1 WHERE id = ?", [ctx.now().toISOString(), session.id])
      await audit(q, ctx, { actorId: actor.id, action: 'STOCKTAKE_CANCELLED', entityType: 'stocktake_session', entityId: session.id, before: { status: session.status } })
      return buildState(q, await loadSession(q, session.id))
    })
  }

  async function resolve(actor, input = {}) {
    requirePermission(actor, 'stocktake.manage', 'adjustment.post')
    const reason = cleanText(input.reason, { max: 300, optional: false })
    return db.tx(async q => {
      const diff = await q.get('SELECT * FROM stocktake_differences WHERE id = ?', [input.differenceId])
      if (!diff) fail('NOT_FOUND', 'الفرق غير موجود', { field: 'differenceId' })
      if (diff.status === 'RESOLVED') fail('CONFLICT', 'الفرق مسجل كمُسوّى مسبقاً')
      const session = await loadSession(q, diff.session_id)
      if (OPEN_STATUSES.includes(session.status)) fail('CONFLICT', 'أكمل الجلسة أولاً ثم وثّق معالجة الفروق')
      const resolutionId = id(), now = ctx.now().toISOString()
      await q.run('INSERT INTO stocktake_resolutions(id, difference_id, user_id, reason, resolved_at) VALUES (?,?,?,?,?)', [resolutionId, diff.id, actor.id, reason, now])
      await q.run("UPDATE stocktake_differences SET status = 'RESOLVED', reason = ? WHERE id = ?", [reason, diff.id])
      await audit(q, ctx, { actorId: actor.id, action: 'STOCKTAKE_DIFFERENCE_RESOLVED', entityType: 'stocktake_difference', entityId: diff.id, before: { status: diff.status }, after: { status: 'RESOLVED', reason } })
      return { resolutionId }
    })
  }

  return { list, start, get, scan, weighContainer, weighPure, pause, resume, review, complete, cancel, resolve }
}
