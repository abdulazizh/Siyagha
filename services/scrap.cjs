'use strict'
const {
  id, requirePermission, can, fail, cleanText, audit, nextSequence, allocateNumber,
  checkIdempotency, assertNoStocktake, activeKarats,
} = require('./helpers.cjs')
const { weights, grams, pure24FromKarat } = require('../core/gold.cjs')

// The owner ruled that scrap is not weight only: every piece carries its own
// karat (21 in most cases). Scrap balances are therefore kept per karat and a
// melt consumes the balance of the karat it declares.
const DEFAULT_SCRAP_KARAT = 21

module.exports = function createScrap(ctx) {
  const { db } = ctx

  async function bucketBalance(q, bucket, karat = null) {
    if (karat === null) {
      return Number(await q.scalar('SELECT coalesce(sum(delta_mg),0) FROM weight_ledger WHERE bucket = ?', [bucket]))
    }
    return Number(await q.scalar('SELECT coalesce(sum(delta_mg),0) FROM weight_ledger WHERE bucket = ? AND karat = ?', [bucket, karat]))
  }

  async function scrapBalances(q) {
    const rows = await q.all(
      `SELECT wl.karat AS karat, coalesce(sum(wl.delta_mg),0) AS mg, k.name AS name
       FROM weight_ledger wl LEFT JOIN karats k ON k.karat = wl.karat
       WHERE wl.bucket = 'SCRAP' GROUP BY wl.karat ORDER BY wl.karat`,
    )
    return rows
      .map(row => ({ karat: Number(row.karat), name: row.name || ('عيار ' + row.karat), mg: Number(row.mg) }))
      .filter(row => row.mg !== 0)
  }

  async function state(actor) {
    if (!['scrap.record', 'melt.post', 'stocktake.manage', 'dashboard.view'].some(code => can(actor, code))) {
      requirePermission(actor, 'scrap.record', 'melt.post', 'stocktake.manage', 'dashboard.view')
    }
    return db.read(async q => ({
      scrapMg: await bucketBalance(q, 'SCRAP'),
      scrapByKarat: await scrapBalances(q),
      pure24Mg: await bucketBalance(q, 'PURE24'),
      containers: (await q.all('SELECT id, code, active, created_at FROM scrap_containers ORDER BY code')).map(row => ({ id: row.id, code: row.code, active: Boolean(row.active), createdAt: row.created_at })),
    }))
  }

  // Accepts [{ weightText, karat }] and keeps the older { weights: ['1.000'] }
  // shape working: a plain weight list is recorded as karat 21.
  function parseScrapLines(input) {
    const raw = Array.isArray(input.lines) && input.lines.length
      ? input.lines
      : (Array.isArray(input.weights) ? input.weights.map(text => ({ weightText: text })) : [])
    if (!raw.length) fail('INVALID_INPUT', 'أدخل وزناً واحداً على الأقل للكسر', { field: 'weights' })
    if (raw.length > 200) fail('INVALID_INPUT', 'الحد الأقصى 200 سطر في الحركة الواحدة', { field: 'weights' })
    return raw.map((line, index) => {
      const source = line && typeof line === 'object' ? line : { weightText: line }
      const text = source.weightText ?? source.weight ?? ''
      const weightMg = weights(typeof text === 'number' ? text.toFixed(3) : text, 'weights.' + index)
      const rawKarat = source.karat === undefined || source.karat === null || source.karat === '' ? DEFAULT_SCRAP_KARAT : Number(source.karat)
      if (!Number.isInteger(rawKarat) || rawKarat < 1 || rawKarat > 24) {
        fail('INVALID_INPUT', 'العيار يجب أن يكون رقماً بين 1 و 24', { field: 'karats.' + index })
      }
      return { weightMg, karat: rawKarat }
    })
  }

  async function postScrap(actor, input = {}) {
    requirePermission(actor, 'scrap.record')
    const lines = parseScrapLines(input)
    const totalMg = lines.reduce((sum, line) => sum + line.weightMg, 0)
    const payload = { lines: lines.map(line => ({ weightMg: line.weightMg, karat: line.karat })) }
    return db.tx(async q => {
      const idem = await checkIdempotency(q, input.key, payload)
      if (idem.replay) return idem.replay
      await assertNoStocktake(q)
      const allowed = await activeKarats(q)
      for (const line of lines) {
        if (!allowed.includes(line.karat)) {
          fail('INVALID_INPUT', `العيار ${line.karat} غير مفعّل في الإعدادات`, { field: 'karat' })
        }
      }
      const beforeMg = await bucketBalance(q, 'SCRAP')
      const karats = [...new Set(lines.map(line => line.karat))]
      const beforeByKarat = []
      for (const karat of karats) beforeByKarat.push({ karat, mg: await bucketBalance(q, 'SCRAP', karat) })
      const now = ctx.now().toISOString()
      const operationId = id(), number = await allocateNumber(q, 'SCRAP'), sequence = await nextSequence(q, 'POST_SEQ')
      const byKarat = []
      for (const karat of karats) {
        const mg = lines.filter(line => line.karat === karat).reduce((sum, line) => sum + line.weightMg, 0)
        byKarat.push({ karat, mg })
      }
      const afterByKarat = beforeByKarat.map(row => ({
        karat: row.karat,
        mg: row.mg + (byKarat.find(entry => entry.karat === row.karat)?.mg || 0),
      }))
      const result = {
        operationId, number, totalMg, beforeMg, afterMg: beforeMg + totalMg,
        weightsMg: lines.map(line => line.weightMg),
        byKarat, beforeByKarat, afterByKarat,
        linesCount: lines.length,
      }
      await q.run(
        `INSERT INTO operations(id, number, type, status, business_date, created_by, created_at, posted_at, post_sequence, idempotency_key, payload_digest, result_json, notes, version)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
        [operationId, number, 'SCRAP', 'POSTED', ctx.date(), actor.id, now, now, sequence, input.key, idem.digest, JSON.stringify(result), cleanText(input.notes, { max: 300 })],
      )
      for (let i = 0; i < lines.length; i++) {
        await q.run('INSERT INTO scrap_lines(id, operation_id, sequence, weight_mg, karat) VALUES (?,?,?,?,?)', [id(), operationId, i + 1, lines[i].weightMg, lines[i].karat])
      }
      let wseq = await nextSequence(q, 'WEIGHT_SEQ')
      for (const entry of byKarat) {
        await q.run('INSERT INTO weight_ledger(id, operation_id, bucket, karat, delta_mg, seq, posted_at) VALUES (?,?,?,?,?,?,?)', [id(), operationId, 'SCRAP', entry.karat, entry.mg, wseq, now])
        wseq = await nextSequence(q, 'WEIGHT_SEQ')
      }
      await audit(q, ctx, { actorId: actor.id, action: 'SCRAP_POSTED', entityType: 'operation', entityId: operationId, operationId, before: { scrapMg: beforeMg, byKarat: beforeByKarat }, after: { scrapMg: beforeMg + totalMg, totalMg, byKarat: afterByKarat } })
      return result
    })
  }

  async function postPure(actor, input = {}) {
    requirePermission(actor, 'adjustment.post')
    const sourceType = ['OPENING', 'PURCHASE', 'EXTERNAL'].includes(input.sourceType) ? input.sourceType : null
    if (!sourceType) fail('INVALID_INPUT', 'حدد مصدر الخالص: افتتاحي أو شراء أو إدخال خارجي', { field: 'sourceType' })
    const weightMg = weights(input.weightText, 'weightText')
    let sourceReference = cleanText(input.sourceReference, { max: 200 })
    if (sourceType === 'OPENING' && !sourceReference) sourceReference = 'رصيد افتتاحي'
    if (!sourceReference) fail('INVALID_INPUT', 'اكتب مرجع المصدر (رقم الوصل أو الجهة)', { field: 'sourceReference' })
    const payload = { sourceType, sourceReference, weightMg }
    return db.tx(async q => {
      const idem = await checkIdempotency(q, input.key, payload)
      if (idem.replay) return idem.replay
      await assertNoStocktake(q)
      const beforeMg = await bucketBalance(q, 'PURE24')
      const now = ctx.now().toISOString()
      const operationId = id(), number = await allocateNumber(q, 'PURE'), sequence = await nextSequence(q, 'POST_SEQ')
      const result = { operationId, number, sourceType, sourceReference, weightMg, beforeMg, afterMg: beforeMg + weightMg }
      await q.run(
        `INSERT INTO operations(id, number, type, status, business_date, created_by, created_at, posted_at, post_sequence, idempotency_key, payload_digest, result_json, notes, version)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
        [operationId, number, 'PURE_RECEIPT', 'POSTED', ctx.date(), actor.id, now, now, sequence, input.key, idem.digest, JSON.stringify(result), cleanText(input.notes, { max: 300 })],
      )
      await q.run('INSERT INTO pure_receipts(operation_id, source_type, source_reference, weight_mg) VALUES (?,?,?,?)', [operationId, sourceType, sourceReference, weightMg])
      const wseq = await nextSequence(q, 'WEIGHT_SEQ')
      await q.run('INSERT INTO weight_ledger(id, operation_id, bucket, karat, delta_mg, seq, posted_at) VALUES (?,?,?,?,?,?,?)', [id(), operationId, 'PURE24', 24, weightMg, wseq, now])
      await audit(q, ctx, { actorId: actor.id, action: 'PURE_POSTED', entityType: 'operation', entityId: operationId, operationId, before: { pure24Mg: beforeMg }, after: { pure24Mg: beforeMg + weightMg } })
      return result
    })
  }

  function parseMeltInput(input) {
    const inputMg = weights(input.inputText, 'inputText')
    const rawKarat = input.karat === undefined || input.karat === null || input.karat === '' ? DEFAULT_SCRAP_KARAT : Number(input.karat)
    if (!Number.isInteger(rawKarat) || rawKarat < 1 || rawKarat > 24) {
      fail('INVALID_INPUT', 'العيار يجب أن يكون رقماً بين 1 و 24', { field: 'karat' })
    }
    return { inputMg, karat: rawKarat }
  }

  function parseMelt(input) {
    const { inputMg, karat } = parseMeltInput(input)
    const outputMg = weights(input.outputText, 'outputText')
    return { inputMg, outputMg, karat, lossMg: inputMg - outputMg }
  }

  // A melt of karat-k scrap can never yield more than input * k / 24 of pure
  // gold. The difference between the input and that expected output is the
  // karat loss (dross and impurities) and needs no reason; anything lost on
  // top of it is a real loss and must be justified.
  async function evaluateMelt(q, inputMg, outputMg, karat, reason, { outputProvided = true } = {}) {
    const errors = []
    const scrapBeforeMg = await bucketBalance(q, 'SCRAP', karat)
    const scrapTotalBeforeMg = await bucketBalance(q, 'SCRAP')
    const pureBeforeMg = await bucketBalance(q, 'PURE24')
    const expectedOutputMg = pure24FromKarat(inputMg, karat)
    const expectedLossMg = inputMg - expectedOutputMg
    const lossMg = inputMg - outputMg
    const extraLossMg = lossMg - expectedLossMg
    if (inputMg > scrapBeforeMg) {
      errors.push({ code: 'SCRAP_INSUFFICIENT', message: `رصيد الكسر عيار ${karat} ${grams(scrapBeforeMg)} غ فقط` })
    }
    if (outputProvided && outputMg > expectedOutputMg) {
      errors.push({
        code: 'OUTPUT_TOO_LARGE',
        message: `الناتج ${grams(outputMg)} غ يتجاوز الناتج المتوقع من عيار ${karat} وهو ${grams(expectedOutputMg)} غ`,
      })
    }
    if (outputProvided && extraLossMg > 0 && !String(reason || '').trim()) {
      errors.push({ code: 'REASON_REQUIRED', message: `سبب الفاقد الإضافي ${grams(extraLossMg)} غ مطلوب` })
    }
    return {
      inputMg, outputMg, karat, lossMg, expectedOutputMg, expectedLossMg, extraLossMg: outputProvided ? extraLossMg : 0,
      scrapBeforeMg, scrapAfterMg: scrapBeforeMg - inputMg,
      scrapTotalBeforeMg, scrapTotalAfterMg: scrapTotalBeforeMg - inputMg,
      pureBeforeMg, pureAfterMg: pureBeforeMg + outputMg,
      errors, valid: errors.length === 0,
    }
  }

  async function previewMelt(actor, input = {}) {
    requirePermission(actor, 'melt.post')
    const { inputMg, karat } = parseMeltInput(input)
    const outputText = input.outputText === undefined || input.outputText === null ? '' : String(input.outputText).trim()
    const outputProvided = outputText !== ''
    const outputMg = outputProvided ? weights(outputText, 'outputText') : 0
    return db.read(async q => evaluateMelt(q, inputMg, outputMg, karat, input.reason, { outputProvided }))
  }

  async function postMelt(actor, input = {}) {
    requirePermission(actor, 'melt.post')
    const { inputMg, outputMg, karat, lossMg } = parseMelt(input)
    const reasonText = cleanText(input.reason, { max: 300 })
    const payload = { inputMg, outputMg, lossMg, karat, reason: reasonText || '' }
    return db.tx(async q => {
      const idem = await checkIdempotency(q, input.key, payload)
      if (idem.replay) return idem.replay
      await assertNoStocktake(q)
      const evaluation = await evaluateMelt(q, inputMg, outputMg, karat, reasonText)
      if (!evaluation.valid) fail('INVALID_INPUT', evaluation.errors[0].message, { details: { errors: evaluation.errors } })
      const reason = reasonText || (evaluation.extraLossMg > 0 ? '' : (evaluation.expectedLossMg > 0 ? `فقد عيار ${karat}` : 'لا فاقد'))
      const now = ctx.now().toISOString()
      const operationId = id(), number = await allocateNumber(q, 'MELT'), sequence = await nextSequence(q, 'POST_SEQ')
      const result = {
        operationId, number, inputMg, outputMg, lossMg, karat, reason,
        expectedOutputMg: evaluation.expectedOutputMg, expectedLossMg: evaluation.expectedLossMg, extraLossMg: evaluation.extraLossMg,
        scrapBeforeMg: evaluation.scrapBeforeMg, scrapAfterMg: evaluation.scrapAfterMg,
        scrapTotalBeforeMg: evaluation.scrapTotalBeforeMg, scrapTotalAfterMg: evaluation.scrapTotalAfterMg,
        pureBeforeMg: evaluation.pureBeforeMg, pureAfterMg: evaluation.pureAfterMg,
      }
      await q.run(
        `INSERT INTO operations(id, number, type, status, business_date, created_by, created_at, posted_at, post_sequence, idempotency_key, payload_digest, result_json, notes, version)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
        [operationId, number, 'MELT', 'POSTED', ctx.date(), actor.id, now, now, sequence, input.key, idem.digest, JSON.stringify(result), cleanText(input.notes, { max: 300 })],
      )
      await q.run('INSERT INTO melt_details(operation_id, input_mg, output_mg, loss_mg, input_karat, reason, destination) VALUES (?,?,?,?,?,?,?)', [operationId, inputMg, outputMg, lossMg, karat, reason, 'PURE24'])
      let wseq = await nextSequence(q, 'WEIGHT_SEQ')
      await q.run('INSERT INTO weight_ledger(id, operation_id, bucket, karat, delta_mg, seq, posted_at, source_id) VALUES (?,?,?,?,?,?,?,?)', [id(), operationId, 'SCRAP', karat, -inputMg, wseq, now, operationId])
      wseq = await nextSequence(q, 'WEIGHT_SEQ')
      await q.run('INSERT INTO weight_ledger(id, operation_id, bucket, karat, delta_mg, seq, posted_at, source_id) VALUES (?,?,?,?,?,?,?,?)', [id(), operationId, 'PURE24', 24, outputMg, wseq, now, operationId])
      await audit(q, ctx, {
        actorId: actor.id, action: 'MELT_POSTED', entityType: 'operation', entityId: operationId, operationId,
        before: { scrapMg: evaluation.scrapTotalBeforeMg, pure24Mg: evaluation.pureBeforeMg },
        after: { scrapMg: evaluation.scrapTotalAfterMg, pure24Mg: evaluation.pureAfterMg, lossMg, karat },
      })
      return result
    })
  }

  async function addContainer(actor, input = {}) {
    if (!can(actor, 'stocktake.manage') && !can(actor, 'settings.manage')) requirePermission(actor, 'stocktake.manage', 'settings.manage')
    const code = String(input.code ?? '').trim().toUpperCase()
    if (!/^[A-Z0-9-]{2,24}$/.test(code)) fail('INVALID_INPUT', 'رمز الحاوية يقبل الأحرف اللاتينية والأرقام و - فقط (2 إلى 24)', { field: 'code' })
    return db.tx(async q => {
      const existing = await q.get('SELECT * FROM scrap_containers WHERE code = ?', [code])
      if (existing) {
        if (existing.active) fail('CONFLICT', 'رمز الحاوية مستخدم مسبقاً', { field: 'code' })
        await q.run('UPDATE scrap_containers SET active = 1 WHERE id = ?', [existing.id])
        return { id: existing.id, code, active: true }
      }
      const containerId = id()
      await q.run('INSERT INTO scrap_containers(id, code, active, created_at) VALUES (?,?,1,?)', [containerId, code, ctx.now().toISOString()])
      await audit(q, ctx, { actorId: actor.id, action: 'CONTAINER_ADDED', entityType: 'scrap_container', entityId: containerId, after: { code } })
      return { id: containerId, code, active: true }
    })
  }

  return { state, postScrap, postPure, previewMelt, postMelt, addContainer, bucketBalance, scrapBalances }
}
