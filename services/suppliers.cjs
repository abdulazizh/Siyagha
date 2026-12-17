'use strict'
const { id, requireActor, requirePermission, fail, cleanText, audit, nextSequence, allocateNumber, getSetting } = require('./helpers.cjs')
const { weights, grams, iqd, toPure24Mg } = require('../core/gold.cjs')
const { isDateText } = require('../core/dates.cjs')

module.exports = function createSuppliers(ctx) {
  const { db } = ctx

  async function accountsOf(q, supplierId) {
    const rows = await q.all('SELECT * FROM supplier_accounts WHERE supplier_id = ?', [supplierId])
    if (rows.length < 2) fail('DB_UNAVAILABLE', 'حسابات المورد غير مكتملة')
    const gold = rows.find(row => row.type === 'GOLD')
    const fee = rows.find(row => row.type === 'CASH')
    return { gold, fee }
  }

  async function balancesIn(q, supplierId) {
    const { gold, fee } = await accountsOf(q, supplierId)
    const goldBalance = Number(await q.scalar('SELECT coalesce(sum(amount_delta),0) FROM supplier_ledger WHERE account_id = ?', [gold.id]))
    const feeBalance = Number(await q.scalar('SELECT coalesce(sum(amount_delta),0) FROM supplier_ledger WHERE account_id = ?', [fee.id]))
    return { gold24Mg: goldBalance, feeIqd: feeBalance, goldAccountId: gold.id, feeAccountId: fee.id }
  }

  function equivalent21(gold24Mg) {
    const num = BigInt(gold24Mg) * 24n
    return Number((num + 10n) / 21n)
  }

  async function list(actor, input = {}) {
    // Receiving staff need supplier names to create receipts, but debt figures stay behind suppliers.view.
    requirePermission(actor, 'suppliers.view', 'receipt.create', 'suppliers.manage')
    const seeBalances = require('./helpers.cjs').can(actor, 'suppliers.view')
    return db.read(async q => {
      const suppliers = await q.all('SELECT * FROM suppliers ORDER BY active DESC, name')
      const accounts = await q.all('SELECT * FROM supplier_accounts')
      const sums = await q.all('SELECT account_id, coalesce(sum(amount_delta),0) AS total FROM supplier_ledger GROUP BY account_id')
      const sumMap = new Map(sums.map(row => [row.account_id, Number(row.total)]))
      const rows = suppliers
        .filter(row => input.includeInactive || row.active)
        .map(row => {
          const own = accounts.filter(a => a.supplier_id === row.id)
          const gold = own.find(a => a.type === 'GOLD')
          const fee = own.find(a => a.type === 'CASH')
          const gold24Mg = gold ? sumMap.get(gold.id) || 0 : 0
          return {
            id: row.id, supplierCode: row.supplier_code, name: row.name, phone: row.phone, address: row.address,
            notes: row.notes, defaultDealType: row.default_deal_type, active: Boolean(row.active), version: row.version,
            goldAccountId: gold && gold.id, feeAccountId: fee && fee.id,
            gold24Mg: seeBalances ? gold24Mg : null,
            feeIqd: seeBalances ? (fee ? sumMap.get(fee.id) || 0 : 0) : null,
            equivalent21Mg: seeBalances ? equivalent21(gold24Mg) : null,
          }
        })
      return rows
    })
  }

  async function save(actor, input = {}) {
    requirePermission(actor, 'suppliers.manage')
    const name = cleanText(input.name, { max: 100, optional: false })
    const phone = cleanText(input.phone, { max: 40 })
    const address = cleanText(input.address, { max: 200 })
    const notes = cleanText(input.notes, { max: 500 })
    const dealType = input.defaultDealType === 'CASH' ? 'CASH' : 'GOLD'
    return db.tx(async q => {
      const now = ctx.now().toISOString()
      if (input.id) {
        const current = await q.get('SELECT * FROM suppliers WHERE id = ?', [input.id])
        if (!current) fail('NOT_FOUND', 'المورد غير موجود', { field: 'id' })
        await q.run(
          'UPDATE suppliers SET name = ?, phone = ?, address = ?, notes = ?, default_deal_type = ?, version = version + 1 WHERE id = ?',
          [name, phone, address, notes, dealType, current.id],
        )
        await audit(q, ctx, { actorId: actor.id, action: 'SUPPLIER_UPDATED', entityType: 'supplier', entityId: current.id, before: { name: current.name, phone: current.phone, address: current.address, notes: current.notes, defaultDealType: current.default_deal_type }, after: { name, phone, address, notes, defaultDealType: dealType } })
        return { id: current.id, name, supplierCode: current.supplier_code, version: current.version + 1 }
      }
      const n = await nextSequence(q, 'NUM_SUP')
      const code = 'SUP-' + String(n).padStart(4, '0')
      const supplierId = id()
      await q.run('INSERT INTO suppliers(id, supplier_code, name, phone, address, default_deal_type, active, notes, created_at, version) VALUES (?,?,?,?,?,?,1,?,?,1)', [supplierId, code, name, phone, address, dealType, notes, now])
      await q.run('INSERT INTO supplier_accounts(id, supplier_id, type, purpose, karat, currency_code, name, active) VALUES (?,?,?,?,?,?,?,1)', [id(), supplierId, 'GOLD', 'PRINCIPAL', 24, null, 'حساب الذهب عيار 24'])
      await q.run('INSERT INTO supplier_accounts(id, supplier_id, type, purpose, karat, currency_code, name, active) VALUES (?,?,?,?,?,?,?,1)', [id(), supplierId, 'CASH', 'FEE', null, 'IQD', 'حساب الأجر بالدينار'])
      await audit(q, ctx, { actorId: actor.id, action: 'SUPPLIER_CREATED', entityType: 'supplier', entityId: supplierId, after: { code, name } })
      return { id: supplierId, name, supplierCode: code, version: 1 }
    })
  }

  async function setActive(actor, input = {}) {
    requirePermission(actor, 'suppliers.manage')
    return db.tx(async q => {
      const supplier = await q.get('SELECT * FROM suppliers WHERE id = ?', [input.id])
      if (!supplier) fail('NOT_FOUND', 'المورد غير موجود', { field: 'id' })
      const active = input.active ? 1 : 0
      await q.run('UPDATE suppliers SET active = ?, version = version + 1 WHERE id = ?', [active, supplier.id])
      await audit(q, ctx, { actorId: actor.id, action: active ? 'SUPPLIER_ENABLED' : 'SUPPLIER_DISABLED', entityType: 'supplier', entityId: supplier.id, before: { active: Boolean(supplier.active) }, after: { active: Boolean(active) } })
      return { id: supplier.id, active: Boolean(active) }
    })
  }

  async function statement(actor, input = {}) {
    requirePermission(actor, 'suppliers.view')
    const from = input.from ? String(input.from) : null
    const to = input.to ? String(input.to) : null
    if (from && !isDateText(from)) fail('INVALID_INPUT', 'تاريخ البداية غير صالح', { field: 'from' })
    if (to && !isDateText(to)) fail('INVALID_INPUT', 'تاريخ النهاية غير صالح', { field: 'to' })
    if (from && to && from > to) fail('INVALID_INPUT', 'تاريخ البداية بعد تاريخ النهاية', { field: 'from' })
    return db.read(async q => {
      const supplier = await q.get('SELECT * FROM suppliers WHERE id = ?', [input.supplierId])
      if (!supplier) fail('NOT_FOUND', 'المورد غير موجود', { field: 'supplierId' })
      const { gold, fee } = await accountsOf(q, supplier.id)
      const rows = await q.all(
        `SELECT sl.*, o.number AS operation_number, o.type AS operation_type, o.business_date, o.posted_at
         FROM supplier_ledger sl JOIN operations o ON o.id = sl.operation_id
         WHERE sl.account_id IN (?, ?) ORDER BY sl.seq`,
        [gold.id, fee.id],
      )
      let openingGold = 0, openingFee = 0, goldRun = 0, feeRun = 0
      const entries = []
      for (const row of rows) {
        const isGold = row.account_id === gold.id
        const goldDelta = isGold ? Number(row.amount_delta) : 0
        const feeDelta = isGold ? 0 : Number(row.amount_delta)
        if (from && row.business_date < from) { openingGold += goldDelta; openingFee += feeDelta; continue }
        if (to && row.business_date > to) continue
        if (!from && !entries.length) { /* running starts from zero */ }
        goldRun += goldDelta; feeRun += feeDelta
        entries.push({
          id: row.id, seq: row.seq, postedAt: row.posted_at, businessDate: row.business_date,
          operationId: row.operation_id, operationNumber: row.operation_number, operationType: row.operation_type,
          entryType: row.entry_type, description: row.description, goldDeltaMg: goldDelta, feeDeltaIqd: feeDelta,
          goldBalanceMg: openingGold + goldRun, feeBalanceIqd: openingFee + feeRun,
        })
      }
      // Apply opening snapshot to running balances when a period is requested.
      if (from || to) {
        let g = openingGold, f = openingFee
        for (const entry of entries) { g += entry.goldDeltaMg; f += entry.feeDeltaIqd; entry.goldBalanceMg = g; entry.feeBalanceIqd = f }
      }
      const balances = await balancesIn(q, supplier.id)
      // Gold the shop may hand back for this supplier: its pure 24k pool plus
      // the gold still held in the supplier's pieces.
      const pure24Mg = Number(await q.scalar("SELECT coalesce(sum(delta_mg),0) FROM weight_ledger WHERE bucket = 'PURE24'"))
      const pieceRows = await q.all('SELECT net_weight_mg, karat FROM jewelry_items WHERE original_supplier_id = ? AND stock_status = \'AVAILABLE\'', [supplier.id])
      let piecesGoldMg = 0
      for (const piece of pieceRows) {
        try { piecesGoldMg += toPure24Mg(piece.net_weight_mg, piece.karat) } catch { /* unsupported karat is not usable for gold settlement */ }
      }
      const availableGold = { pure24Mg, piecesGoldMg, totalMg: pure24Mg + piecesGoldMg }
      return {
        supplier: { id: supplier.id, supplierCode: supplier.supplier_code, name: supplier.name, phone: supplier.phone, address: supplier.address, notes: supplier.notes, defaultDealType: supplier.default_deal_type, active: Boolean(supplier.active) },
        from, to,
        opening: { gold24Mg: openingGold, feeIqd: openingFee },
        balances,
        availableGold,
        closing: { gold24Mg: entries.length ? entries[entries.length - 1].goldBalanceMg : openingGold, feeIqd: entries.length ? entries[entries.length - 1].feeBalanceIqd : openingFee },
        equivalent21Mg: equivalent21(balances.gold24Mg),
        entries,
      }
    })
  }

  async function opening(actor, input = {}) {
    requirePermission(actor, 'adjustment.post')
    const gold24Mg = weights(input.goldText, 'goldText')
    return db.tx(async q => {
      const supplier = await q.get('SELECT * FROM suppliers WHERE id = ?', [input.supplierId])
      if (!supplier) fail('NOT_FOUND', 'المورد غير موجود', { field: 'supplierId' })
      if (!supplier.active) fail('INVALID_INPUT', 'المورد معطل', { field: 'supplierId' })
      const { gold } = await accountsOf(q, supplier.id)
      const before = await balancesIn(q, supplier.id)
      const now = ctx.now().toISOString()
      const operationId = id(), number = await allocateNumber(q, 'OPEN')
      const sequence = await nextSequence(q, 'POST_SEQ')
      await q.run(
        `INSERT INTO operations(id, number, type, status, supplier_id, business_date, created_by, created_at, posted_at, post_sequence, result_json, notes, version)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1)`,
        [operationId, number, 'OPENING_SUPPLIER', 'POSTED', supplier.id, ctx.date(), actor.id, now, now, sequence, JSON.stringify({ operationId }), cleanText(input.notes, { max: 300 })],
      )
      const ledgerSeq = await nextSequence(q, 'SUP_LEDGER_SEQ')
      await q.run('INSERT INTO supplier_ledger(id, account_id, operation_id, entry_type, amount_delta, description, posted_at, seq) VALUES (?,?,?,?,?,?,?,?)',
        [id(), gold.id, operationId, 'OPENING', gold24Mg, 'رصيد افتتاحي للمورد', now, ledgerSeq])
      await audit(q, ctx, { actorId: actor.id, action: 'SUPPLIER_OPENING', entityType: 'supplier', entityId: supplier.id, operationId, before, after: { gold24Mg: before.gold24Mg + gold24Mg } })
      return { operationId, number, before, after: { ...before, gold24Mg: before.gold24Mg + gold24Mg } }
    })
  }

  return { list, save, setActive, statement, opening, accountsOf, balancesIn, equivalent21 }
}

module.exports.iqdHelpers = { iqd, grams, getSetting }
