import { describe, it, expect, afterEach } from 'vitest'
import { makeHarness, addSupplier, receive, key, expectCode } from './helpers.mjs'

const harnesses = []
async function harness() { const h = await makeHarness(); harnesses.push(h); return h }
afterEach(async () => { while (harnesses.length) await harnesses.pop().close() })

describe('supplier settlement and returns (V0.7 example)', () => {
  it('settles 2.000 g and 10,000 IQD from 10.000 g pure, then returns the first item at its stored debt share', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner, 'مورد الإرجاع')
    const { result } = await receive(app, owner, {
      supplierId: supplier.id, feeIqd: 25000,
      lines: [{ karat: 21, gross: '8.000' }, { karat: 24, gross: '4.001' }],
    })
    expect(result.debt24Mg).toBe(7000 + 4001)
    expect(result.items.find(i => i.karat === 21).debt24Mg).toBe(7000)
    expect(result.items.find(i => i.karat === 24).debt24Mg).toBe(4001)
    let statement = await app.suppliers.statement(owner, { supplierId: supplier.id })
    expect(statement.balances).toMatchObject({ gold24Mg: 11001, feeIqd: 25000 })
    expect(statement.equivalent21Mg).toBe(Number((11001n * 24n + 10n) / 21n))

    await app.scrap.postPure(owner, { sourceType: 'OPENING', weightText: '10.000', key: key() })

    // Overpay is refused in preview and post and changes nothing.
    // The gold available for settlement is the pure pool plus the gold still
    // held in the supplier's pieces (10.000 g pure + 11.001 g of pieces).
    const overGold = await app.settlements.preview(owner, { supplierId: supplier.id, pure24Text: '12.000', feeIqd: 0 })
    expect(overGold.valid).toBe(false)
    expect(overGold.errors.map(e => e.code)).toContain('DEBT_INSUFFICIENT')
    await expectCode(app.settlements.post(owner, { supplierId: supplier.id, pure24Text: '12.000', key: key() }), 'INSUFFICIENT_BALANCE')
    // More gold than the shop owns at all (pure + pieces = 21.001 g).
    const noGold = await app.settlements.preview(owner, { supplierId: supplier.id, pure24Text: '25.000', feeIqd: 0 })
    expect(noGold.valid).toBe(false)
    expect(noGold.errors.map(e => e.code)).toContain('PURE_INSUFFICIENT')
    const overFee = await app.settlements.preview(owner, { supplierId: supplier.id, pure24Text: '1.000', feeIqd: 26000 })
    expect(overFee.valid).toBe(false)
    expect(overFee.errors.map(e => e.code)).toContain('FEE_INSUFFICIENT')
    await expectCode(app.settlements.post(owner, { supplierId: supplier.id, pure24Text: '1.000', feeIqd: 26000, key: key() }), 'INSUFFICIENT_BALANCE')
    await expectCode(app.settlements.post(owner, { supplierId: supplier.id, pure24Text: '', feeIqd: '', key: key() }), 'INVALID_INPUT')
    expect((await app.scrap.state(owner)).pure24Mg).toBe(10000)

    const preview = await app.settlements.preview(owner, { supplierId: supplier.id, pure24Text: '2.000', feeIqd: 10000 })
    expect(preview.valid).toBe(true)
    expect(preview.before).toMatchObject({ pure24Mg: 10000, gold24Mg: 11001, feeIqd: 25000 })
    expect(preview.after).toMatchObject({ pure24Mg: 8000, gold24Mg: 9001, feeIqd: 15000 })
    const settleKey = key()
    const settlement = await app.settlements.post(owner, { supplierId: supplier.id, pure24Text: '2.000', feeIqd: 10000, key: settleKey })
    expect(settlement.after).toMatchObject({ pure24Mg: 8000, gold24Mg: 9001, feeIqd: 15000 })
    const replay = await app.settlements.post(owner, { supplierId: supplier.id, pure24Text: '2.000', feeIqd: 10000, key: settleKey })
    expect(replay.operationId).toBe(settlement.operationId)
    expect((await app.scrap.state(owner)).pure24Mg).toBe(8000)
    statement = await app.suppliers.statement(owner, { supplierId: supplier.id })
    expect(statement.balances).toMatchObject({ gold24Mg: 9001, feeIqd: 15000 })
    // Statement separates gold principal (24k mg) from fee (IQD) and includes sale-independent return/settlement rows.
    expect(statement.entries.some(e => e.entryType === 'SETTLEMENT_GOLD' && e.goldDeltaMg === -2000 && e.feeDeltaIqd === 0)).toBe(true)
    expect(statement.entries.some(e => e.entryType === 'SETTLEMENT_FEE' && e.feeDeltaIqd === -10000 && e.goldDeltaMg === 0)).toBe(true)

    // Return the first (21k, 8.000 g) item: stored debt share 7.000 g; pure and fee unchanged.
    const item21 = result.items.find(i => i.karat === 21)
    const item24 = result.items.find(i => i.karat === 24)
    const returnPreview = await app.returns.preview(owner, { supplierId: supplier.id, itemIds: [item21.id] })
    expect(returnPreview.valid).toBe(true)
    expect(returnPreview.totalDebt24Mg).toBe(7000)
    const ret = await app.returns.post(owner, { supplierId: supplier.id, itemIds: [item21.id], key: key() })
    expect(ret.totalDebt24Mg).toBe(7000)
    expect(ret.before).toMatchObject({ gold24Mg: 9001, feeIqd: 15000 })
    expect(ret.after).toMatchObject({ gold24Mg: 2001, feeIqd: 15000 })
    expect(ret.feeReductionIqd).toBe(0)
    expect((await app.scrap.state(owner)).pure24Mg).toBe(8000)
    statement = await app.suppliers.statement(owner, { supplierId: supplier.id })
    expect(statement.balances).toMatchObject({ gold24Mg: 2001, feeIqd: 15000 })
    expect((await app.inventory.getItem(owner, { itemId: item21.id })).status).toBe('RETURNED')

    // Second return is refused: already returned.
    const again = await app.returns.preview(owner, { supplierId: supplier.id, itemIds: [item21.id] })
    expect(again.valid).toBe(false)
    await expectCode(app.returns.post(owner, { supplierId: supplier.id, itemIds: [item21.id], key: key() }), 'INVALID_INPUT')
    expect((await app.suppliers.statement(owner, { supplierId: supplier.id })).balances.gold24Mg).toBe(2001)

    // The 24k item's stored share (4.001 g) now exceeds the remaining debt (2.001 g) -> blocked unless owner settlement.
    const blocked = await app.returns.preview(owner, { supplierId: supplier.id, itemIds: [item24.id] })
    expect(blocked.exceedsDebt).toBe(true)
    expect(blocked.valid).toBe(false)
    await expectCode(app.returns.post(owner, { supplierId: supplier.id, itemIds: [item24.id], key: key() }), 'INVALID_INPUT')
    expect((await app.inventory.getItem(owner, { itemId: item24.id })).status).toBe('AVAILABLE')
    expect((await app.suppliers.statement(owner, { supplierId: supplier.id })).balances.gold24Mg).toBe(2001)

    // Explicit fee reduction beyond the fee balance is rejected.
    await expectCode(app.returns.post(owner, { supplierId: supplier.id, itemIds: [item24.id], feeReductionIqd: 20000, key: key() }), 'INVALID_INPUT')
  })

  it('rejects returns of sold items, items of another supplier, cash-paid items and explicit fee reduction beyond balance', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const a = await addSupplier(app, owner, 'المورد أ')
    const b = await addSupplier(app, owner, 'المورد ب')
    const recA = await receive(app, owner, { supplierId: a.id, lines: [{ karat: 24, gross: '2.000' }, { karat: 24, gross: '3.000' }], feeIqd: 5000 })
    const [soldItem, otherItem] = recA.result.items
    // Sell one item of A -> cannot be returned.
    await app.sales.post(owner, { lines: [{ itemId: soldItem.id, finalIqd: 250000 }], key: key() })
    const soldPreview = await app.returns.preview(owner, { supplierId: a.id, itemIds: [soldItem.id] })
    expect(soldPreview.valid).toBe(false)
    await expectCode(app.returns.post(owner, { supplierId: a.id, itemIds: [soldItem.id], key: key() }), 'INVALID_INPUT')
    // Item of A offered to supplier B -> rejected (wrong original supplier).
    const wrongSupplier = await app.returns.preview(owner, { supplierId: b.id, itemIds: [otherItem.id] })
    expect(wrongSupplier.valid).toBe(false)
    expect(wrongSupplier.items[0].reason).toContain('ليست من توريد هذا المورد')
    await expectCode(app.returns.post(owner, { supplierId: b.id, itemIds: [otherItem.id], key: key() }), 'INVALID_INPUT')
    // Cash-paid receipt has no gold debt and its items cannot be returned without an explicit owner settlement.
    const recCash = await receive(app, owner, { supplierId: b.id, dealType: 'CASH', lines: [{ karat: 24, gross: '1.500' }] })
    expect(recCash.result.debt24Mg).toBe(0)
    expect((await app.suppliers.statement(owner, { supplierId: b.id })).balances.gold24Mg).toBe(0)
    const cashPreview = await app.returns.preview(owner, { supplierId: b.id, itemIds: [recCash.result.items[0].id] })
    expect(cashPreview.valid).toBe(false)
    expect(cashPreview.items[0].reason).toContain('مسددة نقداً')
    await expectCode(app.returns.post(owner, { supplierId: b.id, itemIds: [recCash.result.items[0].id], key: key() }), 'INVALID_INPUT')
    // Explicit fee reduction above the remaining fee balance is refused (fee is 5,000).
    await expectCode(app.returns.post(owner, { supplierId: a.id, itemIds: [otherItem.id], feeReductionIqd: 5001, key: key() }), 'INSUFFICIENT_BALANCE')
    // Explicit agreed fee reduction within balance succeeds and reduces the fee only.
    const reduced = await app.returns.post(owner, { supplierId: a.id, itemIds: [otherItem.id], feeReductionIqd: 1200, key: key() })
    expect(reduced.before.feeIqd).toBe(5000)
    expect(reduced.after.feeIqd).toBe(3800)
    // 3.000 g returned at its stored share; the 2.000 g share of the already-sold item remains owed.
    expect(reduced.before.gold24Mg).toBe(5000)
    expect(reduced.after.gold24Mg).toBe(2000)
    const st = await app.returns.preview(owner, { supplierId: a.id, itemIds: [recCash.result.items[0].id] })
    expect(st.valid).toBe(false)
  })

  it('settles gold of a different karat by its 24k equivalent, cut from the supplier’s pieces', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner, 'مورد التسديد بالذهب')
    const { result } = await receive(app, owner, { supplierId: supplier.id, feeIqd: 0, lines: [{ karat: 21, gross: '8.000' }] })
    const item = result.items[0]
    expect(item.debt24Mg).toBe(7000)
    // No pure gold at all: the settlement draws on the gold of the piece.
    expect((await app.scrap.state(owner)).pure24Mg).toBe(0)

    const preview = await app.settlements.preview(owner, { supplierId: supplier.id, paymentKarat: 21, paymentWeightText: '4.800' })
    expect(preview.valid).toBe(true)
    expect(preview.pure24Mg).toBe(4200)
    expect(preview.paymentMg).toBe(4800)
    expect(preview.source.fromPureMg).toBe(0)
    expect(preview.source.fromPiecesMg).toBe(4200)
    expect(preview.source.pieces[0]).toMatchObject({ itemCode: item.itemCode, takeMg: 4800, creditMg: 4200, full: false })

    const settlement = await app.settlements.post(owner, { supplierId: supplier.id, paymentKarat: 21, paymentWeightText: '4.800', key: key() })
    expect(settlement.after).toMatchObject({ gold24Mg: 2800, pure24Mg: 0 })
    expect((await app.scrap.state(owner)).pure24Mg).toBe(0)
    // The piece lost exactly the gold that was handed over and stays for sale.
    const card = await app.inventory.getItem(owner, { itemId: item.id })
    expect(card.status).toBe('AVAILABLE')
    expect(card.netMg).toBe(3200)
    // Its stored debt share shrank with the gold that left it.
    const statement = await app.suppliers.statement(owner, { supplierId: supplier.id })
    expect(statement.balances).toMatchObject({ gold24Mg: 2800, feeIqd: 0 })
    expect(statement.availableGold).toMatchObject({ pure24Mg: 0, piecesGoldMg: 2800 })

    // Reversing the settlement restores the piece and its debt share.
    const reversal = await app.operations.reverse(owner, { operationId: settlement.operationId, reason: 'تصحيح', reauthPassword: owner.password, key: key() })
    expect(reversal.effects.inventory.restored).toHaveLength(1)
    const restored = await app.inventory.getItem(owner, { itemId: item.id })
    expect(restored.netMg).toBe(8000)
    expect((await app.suppliers.statement(owner, { supplierId: supplier.id })).balances.gold24Mg).toBe(7000)
  })

  it('exports the supplier statement with the movements, the running balances and the period opening', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner, 'مورد التصدير')
    await receive(app, owner, { supplierId: supplier.id, feeIqd: 25000, lines: [{ karat: 21, gross: '8.000' }] })

    const report = await app.reports.supplierStatementReport(owner, { supplierId: supplier.id })
    expect(report.type).toBe('supplierStatement')
    expect(report.title).toContain('مورد التصدير')
    expect(report.fileBase).toContain(supplier.supplierCode)
    expect(report.columns.map(c => c.key)).toEqual(['businessDate', 'movement', 'reference', 'description', 'goldDelta', 'goldBalance', 'feeDelta', 'feeBalance'])
    const debt = report.rows.find(row => row.movement === 'دين استلام (24)')
    expect(debt).toMatchObject({ reference: 'REC-000001', goldDelta: '7', goldBalance: '7', feeDelta: '0' })
    const fee = report.rows.find(row => row.movement === 'أجر استلام')
    expect(fee).toMatchObject({ goldDelta: '0', feeDelta: '25,000', feeBalance: '25,000' })
    expect(report.summary.join(' ')).toContain('رصيد نهاية الفترة: 7 غ ذهب 24 و 25,000 د.ع')
    expect(report.totals).toMatchObject({ entries: 2, balanceGold24Mg: 7000, balanceFeeIqd: 25000 })
    // The printed page shows the three figures first and closes with the totals.
    expect(report.cards.map(card => card.label)).toEqual(['رصيد ما قبل الفترة', 'حركة الفترة', 'رصيد نهاية الفترة'])
    expect(report.cards[2].value).toBe('7 غ ذهب 24')
    expect(report.totalsRow).toMatchObject({ movement: 'إجمالي الفترة', goldBalance: '7', feeBalance: '25,000' })
    expect(report.columns.find(col => col.key === 'goldBalance').numeric).toBe(true)

    // A period starts with the opening row, so the balances stay readable.
    // The receipt was posted on 2026-12-15, so it opens the next period.
    const period = await app.reports.supplierStatementReport(owner, { supplierId: supplier.id, from: '2026-12-16', to: '2026-12-16' })
    expect(period.rows[0].movement).toBe('رصيد ما قبل الفترة')
    expect(period.rows[0].goldBalance).toBe('7')
    expect(period.rows[0].feeBalance).toBe('25,000')
    expect(period.rows.length).toBe(1)

    // The statement is readable by whoever may see the supplier debts; a
    // seller may not.
    const roles = await h.db.read(q => q.all('SELECT id, code FROM roles'))
    const suppliersRole = roles.find(role => role.code === 'suppliers')
    const sellerRole = roles.find(role => role.code === 'seller')
    const { actor: manager } = await h.createUser(owner, { username: 'moudir', displayName: 'مسؤول الموردون', roleIds: [suppliersRole.id] })
    expect((await app.reports.supplierStatementReport(manager, { supplierId: supplier.id })).rows.length).toBe(2)
    const { actor: seller } = await h.createUser(owner, { username: 'seller1', displayName: 'البائع', roleIds: [sellerRole.id] })
    await expectCode(app.reports.supplierStatementReport(seller, { supplierId: supplier.id }), 'FORBIDDEN')
  })

  it('records an opening supplier balance as an approved 24k gold operation only', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    await expectCode(app.suppliers.opening(owner, { supplierId: supplier.id, goldText: '0' }), 'INVALID_INPUT')
    const opened = await app.suppliers.opening(owner, { supplierId: supplier.id, goldText: '5.000' })
    expect(opened.before.gold24Mg).toBe(0)
    expect(opened.after.gold24Mg).toBe(5000)
    const statement = await app.suppliers.statement(owner, { supplierId: supplier.id })
    expect(statement.balances).toMatchObject({ gold24Mg: 5000, feeIqd: 0 })
    expect(statement.entries[0].entryType).toBe('OPENING')
    // A supplier's balance can never be pushed below zero by reversal: settle part of the opening first.
    await app.scrap.postPure(owner, { sourceType: 'PURCHASE', sourceReference: 'وصل', weightText: '5.000', key: key() })
    await app.settlements.post(owner, { supplierId: supplier.id, pure24Text: '3.000', key: key() })
    await expectCode(app.operations.reverse(owner, { operationId: opened.operationId, reason: 'خطأ', reauthPassword: owner.password, key: key() }), 'DEPENDENCY_EXISTS')
    expect((await app.suppliers.statement(owner, { supplierId: supplier.id })).balances.gold24Mg).toBe(2000)
  })
})

describe('operation reversals (OPR-003, owner + reauth + reason)', () => {
  it('reverses a receipt only when it has no dependencies, restoring debt, fee and inventory', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    const { result } = await receive(app, owner, { supplierId: supplier.id, feeIqd: 25000, lines: [{ karat: 21, gross: '8.000' }, { karat: 24, gross: '4.001' }] })
    // Wrong password / missing reason / seller role are all refused without effect.
    await expectCode(app.operations.reverse(owner, { operationId: result.operationId, reason: 'خطأ', reauthPassword: 'wrong-password', key: key() }), 'AUTH_REQUIRED')
    await expectCode(app.operations.reverse(owner, { operationId: result.operationId, reason: '', reauthPassword: owner.password, key: key() }), 'INVALID_INPUT')
    await expectCode(app.operations.reverse(owner, { operationId: result.operationId, reauthPassword: owner.password }), 'INVALID_INPUT')
    expect((await app.suppliers.statement(owner, { supplierId: supplier.id })).balances).toMatchObject({ gold24Mg: 11001, feeIqd: 25000 })
    const rev = await app.operations.reverse(owner, { operationId: result.operationId, reason: 'وجبة مسجلة بالخطأ', reauthPassword: owner.password, key: key() })
    expect(rev.type).toBe('REVERSAL')
    expect(rev.reversalOfId).toBe(result.operationId)
    expect(rev.effects.inventory.items).toHaveLength(2)
    const st = await app.suppliers.statement(owner, { supplierId: supplier.id })
    expect(st.balances).toMatchObject({ gold24Mg: 0, feeIqd: 0 })
    const dash = await app.reports.dashboard(owner)
    expect(dash.available).toMatchObject({ count: 0, netMg: 0 })
    const all = await app.inventory.list(owner, { status: 'ALL' })
    expect(all.rows.every(row => row.status === 'VOID')).toBe(true)
    // Cannot reverse twice, cannot reverse a reversal.
    await expectCode(app.operations.reverse(owner, { operationId: result.operationId, reason: 'مرة أخرى', reauthPassword: owner.password, key: key() }), 'CONFLICT')
    await expectCode(app.operations.reverse(owner, { operationId: rev.operationId, reason: 'عكس العكس', reauthPassword: owner.password, key: key() }), 'INVALID_INPUT')
    // Original operation and audit remain; reversal is listed and flagged.
    const ops = await app.operations.list(owner, {})
    expect(ops.find(op => op.id === result.operationId).status).toBe('REVERSED')
    expect(ops.find(op => op.id === result.operationId).reversedByNumber).toBe(rev.number)
    const auditLogs = await app.reports.auditLogs(owner, { action: 'OPERATION_REVERSED' })
    expect(auditLogs.length).toBeGreaterThanOrEqual(1)
    expect(auditLogs[0].reason).toBe('وجبة مسجلة بالخطأ')
  })

  it('blocks reversing a receipt whose item was sold, and reverses a sale to allow resale', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    const { result } = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 24, gross: '2.000' }] })
    const item = result.items[0]
    const sale = await app.sales.post(owner, { lines: [{ itemId: item.id, finalIqd: 300000 }], key: key() })
    await expectCode(app.operations.reverse(owner, { operationId: result.operationId, reason: 'خطأ', reauthPassword: owner.password, key: key() }), 'DEPENDENCY_EXISTS')
    // Reverse the sale.
    const revSale = await app.operations.reverse(owner, { operationId: sale.operationId, reason: 'سعر خاطئ', reauthPassword: owner.password, key: key() })
    expect(revSale.effects.inventory[0].itemCode).toBe(item.itemCode)
    expect((await app.inventory.getItem(owner, { itemId: item.id })).status).toBe('AVAILABLE')
    const salesReport = await app.reports.salesReport(owner, {})
    expect(salesReport.totals).toMatchObject({ salesCount: 0, totalIqd: 0, totalWeightMg: 0 })
    expect(salesReport.rows).toHaveLength(1)
    expect(salesReport.rows[0].statusLabel).toBe('معكوسة')
    expect(salesReport.reversedTotals).toMatchObject({ salesCount: 1, totalIqd: 300000 })
    // The item can now be sold at the corrected price.
    const resale = await app.sales.post(owner, { lines: [{ itemId: item.id, finalIqd: 350000 }], key: key() })
    expect(resale.totalIqd).toBe(350000)
    expect((await app.reports.salesReport(owner, {})).totals).toMatchObject({ salesCount: 1, totalIqd: 350000, totalWeightMg: 2000 })
    // Original sale stays stored, not edited.
    expect((await app.sales.get(owner, { id: sale.operationId })).totalIqd).toBe(300000)
    expect((await app.sales.get(owner, { id: sale.operationId })).reversed).toBe(true)
  })

  it('blocks reversing consumed scrap or pure 24, and reverses melt/settlement/return symmetrically', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    const { result } = await receive(app, owner, { supplierId: supplier.id, feeIqd: 25000, lines: [{ karat: 21, gross: '8.000' }, { karat: 24, gross: '4.001' }] })
    const item21 = result.items.find(i => i.karat === 21)
    const scrapOp = await app.scrap.postScrap(owner, { lines: [{ weightText: '2.000', karat: 21 }], key: key() })
    const melt = await app.scrap.postMelt(owner, { inputText: '2.000', outputText: '1.750', reason: '', karat: 21, key: key() })
    // Scrap bucket is now zero -> scrap entry cannot be reversed while its output still exists in pure.
    await expectCode(app.operations.reverse(owner, { operationId: scrapOp.operationId, reason: 'خطأ', reauthPassword: owner.password, key: key() }), 'DEPENDENCY_EXISTS')
    // Reverse the melt: scrap restored under its own karat, pure deducted.
    const revMelt = await app.operations.reverse(owner, { operationId: melt.operationId, reason: 'صهر خاطئ', reauthPassword: owner.password, key: key() })
    expect(revMelt.weightBefore).toMatchObject({ scrapMg: 0, pure24Mg: 1750 })
    expect(revMelt.weightAfter).toMatchObject({ scrapMg: 2000, pure24Mg: 0 })
    expect(revMelt.effects.weight.karat).toBe(21)
    // Reverse the scrap entry now (scrap bucket holds 2.000 g again): scrap back to zero.
    const revScrap = await app.operations.reverse(owner, { operationId: scrapOp.operationId, reason: 'وزن خاطئ', reauthPassword: owner.password, key: key() })
    expect(revScrap.weightBefore).toMatchObject({ scrapMg: 2000, pure24Mg: 0 })
    expect(revScrap.weightAfter).toMatchObject({ scrapMg: 0, pure24Mg: 0 })
    expect(revScrap.effects.weight.byKarat).toEqual([{ karat: 21, mg: 2000 }])
    // Now exercise settlement + return reversal.
    await app.scrap.postPure(owner, { sourceType: 'OPENING', weightText: '10.000', key: key() })
    const settlement = await app.settlements.post(owner, { supplierId: supplier.id, pure24Text: '2.000', feeIqd: 10000, key: key() })
    const ret = await app.returns.post(owner, { supplierId: supplier.id, itemIds: [item21.id], key: key() })
    // Reversing settlement restores pure 24, supplier debt and fee.
    const revSettle = await app.operations.reverse(owner, { operationId: settlement.operationId, reason: 'تسديد خاطئ', reauthPassword: owner.password, key: key() })
    expect(revSettle.weightAfter).toMatchObject({ pure24Mg: 10000 })
    // 2001 + 2000 = 4001 mg (the return's 7000 mg share is still applied until the return itself is reversed).
    expect((await app.suppliers.statement(owner, { supplierId: supplier.id })).balances).toMatchObject({ gold24Mg: 4001, feeIqd: 25000 })
    // Reversing the return brings the item back to AVAILABLE and restores its stored debt share (7.000 g) and fee reduction.
    const revReturn = await app.operations.reverse(owner, { operationId: ret.operationId, reason: 'إرجاع خاطئ', reauthPassword: owner.password, key: key() })
    expect(revReturn.effects.inventory[0].itemCode).toBe(item21.itemCode)
    expect((await app.inventory.getItem(owner, { itemId: item21.id })).status).toBe('AVAILABLE')
    expect((await app.suppliers.statement(owner, { supplierId: supplier.id })).balances).toMatchObject({ gold24Mg: 11001, feeIqd: 25000 })
    // Reversing pure receipt while pure balance covers it succeeds and lowers pure.
    const pureOp = await app.scrap.postPure(owner, { sourceType: 'PURCHASE', sourceReference: 'وصل 9', weightText: '1.000', key: key() })
    const revPure = await app.operations.reverse(owner, { operationId: pureOp.operationId, reason: 'شراء خاطئ', reauthPassword: owner.password, key: key() })
    expect(revPure.weightAfter).toMatchObject({ pure24Mg: 10000 })
  })
})
