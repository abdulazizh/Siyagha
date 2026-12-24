import { describe, it, expect, afterEach } from 'vitest'
import goldPkg from '../core/gold.cjs'
import { makeHarness, addSupplier, receive, key, expectCode } from './helpers.mjs'

const { grams, convert21to24, allocateDebt } = goldPkg
const harnesses = []
async function harness(opts) { const h = await makeHarness(opts); harnesses.push(h); return h }
afterEach(async () => { while (harnesses.length) await harnesses.pop().close() })

it('edits receipt drafts in place and keeps historical origins after deactivation', async () => {
  const h = await harness()
  const owner = await h.setupOwner()
  const { inventory, receiving, settings } = h.app
  const catalog = await settings.catalog(owner)
  const country = await settings.addCountry(owner, { name: 'منشأ تجريبي' })
  const draft = await receiving.create(owner, { dealType: 'OPENING' })
  const request = { id: draft.id, categoryId: catalog.categories[0].id, karat: 21, grossText: '3' }
  const initial = await receiving.addLine(owner, request)
  const edit = { ...request, lineId: initial.lines[0].id, version: initial.draft.version, grossText: '4', countryId: country.id }
  const updated = await receiving.addLine(owner, edit)
  expect(updated.lines).toHaveLength(1)
  expect(updated.lines[0]).toMatchObject({ id: edit.lineId, countryId: country.id, netMg: 4000 })
  await expectCode(receiving.addLine(owner, edit), 'CONFLICT')
  const posted = await receiving.post(owner, { id: draft.id, key: key() })
  const itemId = posted.items[0].id
  await settings.setCountryActive(owner, { id: country.id, active: false })
  const card = await inventory.getItem(owner, { itemId })
  expect(card).toMatchObject({ countryId: country.id, countryName: country.name })
  await inventory.adjustWeight(owner, { itemId, version: card.version, karat: 24, notes: 'تحديث البطاقة', reason: 'خطأ إدخال', key: key() })
  expect(await inventory.getItem(owner, { itemId })).toMatchObject({ karat: 24, countryId: country.id, notes: 'تحديث البطاقة' })
  expect((await inventory.list(owner)).totals.byKarat).toEqual({ 24: { count: 1, netMg: 4000, grossMg: 4000, otherMg: 0 } })
  expect(await settings.addCountry(owner, { name: country.name })).toMatchObject({ id: country.id, active: true })
})

it('voids a posted piece once, compensates its supplier debt share and permits corrected external barcode entry', async () => {
  const h = await harness()
  const owner = await h.setupOwner()
  const { inventory, receiving, settings, suppliers } = h.app
  const supplier = await addSupplier(h.app, owner, 'مورد تصحيح')
  const categoryId = (await settings.catalog(owner)).categories[0].id
  const barcode = 'CORRECT-01'
  const line = { categoryId, karat: 21, grossText: '4', externalBarcode: barcode }
  const draft = await receiving.create(owner, { supplierId: supplier.id, dealType: 'GOLD', feeIqd: 500 })
  await receiving.addLine(owner, { id: draft.id, ...line })
  await receiving.addLine(owner, { id: draft.id, categoryId, karat: 24, grossText: '5' })
  const posted = await receiving.post(owner, { id: draft.id, key: key() })
  const [wrong, other] = posted.items
  const request = { itemId: wrong.id, version: wrong.version, reason: 'قيد مكرر', key: key() }
  const voided = await inventory.voidItem(owner, request)
  expect(voided.debt24Mg).toBe(wrong.debt24Mg)
  expect(await inventory.voidItem(owner, request)).toEqual(voided)
  await expectCode(inventory.voidItem(owner, { ...request, key: key() }), 'ITEM_UNAVAILABLE')
  await expectCode(inventory.resolve(owner, { barcode }), 'NOT_FOUND')
  const card = await inventory.getItem(owner, { itemId: wrong.id })
  expect(card.status).toBe('VOID')
  expect(card.history.at(-1)).toMatchObject({ movementType: 'ITEM_VOIDED', qtyDelta: -1, netDeltaMg: -4000 })
  expect((await inventory.list(owner)).rows.map(row => row.itemId)).toEqual([other.id])
  const statement = await suppliers.statement(owner, { supplierId: supplier.id })
  expect(statement.balances).toMatchObject({ gold24Mg: other.debt24Mg, feeIqd: 500 })

  const replacement = await receiving.create(owner, { supplierId: supplier.id, dealType: 'GOLD' })
  await receiving.addLine(owner, { id: replacement.id, ...line, grossText: '3' })
  const reposted = await receiving.post(owner, { id: replacement.id, key: key() })
  expect(await inventory.resolve(owner, { barcode })).toMatchObject({ itemId: reposted.items[0].id, netMg: 3000 })
})

describe('E2E-CORE-001 golden shop scenario', () => {
  it('runs receipt, scrap, sale, stocktake and melt against the reference table', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner, 'مورد الذهب')
    const cats = await app.settings.catalog(owner)
    const cat = cats.categories[0].id

    // --- Receipt: 5.950 - 0.200 stones + 4.250 = 10.000 g of 21k, fee 20,000 IQD
    const draft = await app.receiving.create(owner, { supplierId: supplier.id, dealType: 'GOLD', feeIqd: 20000 })
    const draftState1 = await app.receiving.addLine(owner, { id: draft.id, categoryId: cat, karat: 21, grossText: '5.950', otherText: '0.200' })
    const draftState2 = await app.receiving.addLine(owner, { id: draft.id, categoryId: cat, karat: 21, grossText: '4.250', otherText: '0' })
    expect(draftState2.totals.byKarat[21].netMg).toBe(10000)
    expect(draftState2.totals.count).toBe(2)
    // Draft has zero inventory/supplier effect (REC/INV-007).
    const beforePost = await app.inventory.list(owner, {})
    expect(beforePost.total).toBe(0)
    const supplierBefore = await app.suppliers.statement(owner, { supplierId: supplier.id })
    expect(supplierBefore.balances.gold24Mg).toBe(0)
    expect(supplierBefore.balances.feeIqd).toBe(0)

    const receipt = await app.receiving.post(owner, { id: draft.id, key: key() })
    expect(receipt.totals.byKarat[21].netMg).toBe(10000)
    expect(receipt.debt24Mg).toBe(8750)
    expect(receipt.conversion.roundedUnits).toBe(8750)
    expect(receipt.items).toHaveLength(2)
    // 5750*21/24 = 5031.25, 4250*21/24 = 3718.75 -> floors 8749, one mg remainder goes to the largest remainder (4250 line).
    expect(receipt.items.find(item => item.netMg === 5750).debt24Mg).toBe(5031)
    expect(receipt.items.find(item => item.netMg === 4250).debt24Mg).toBe(3719)
    expect(receipt.items.reduce((sum, item) => sum + item.debt24Mg, 0)).toBe(8750)
    expect(receipt.feeIqd).toBe(20000)

    let statement = await app.suppliers.statement(owner, { supplierId: supplier.id })
    expect(statement.balances).toMatchObject({ gold24Mg: 8750, feeIqd: 20000 })
    expect(statement.entries).toHaveLength(2)
    expect(statement.equivalent21Mg).toBe(10000)
    statement = null

    let dash = await app.reports.dashboard(owner)
    expect(dash.available).toMatchObject({ count: 2, netMg: 10000 })
    expect(dash.available.byKarat[21]).toMatchObject({ count: 2, netMg: 10000 })
    expect(dash.scrapMg).toBe(0)
    expect(dash.pure24Mg).toBe(0)
    expect(dash.totalWithScrapMg).toBe(10000)
    expect(dash.suppliers).toMatchObject({ gold24Mg: 8750, feeIqd: 20000 })

    // --- Scrap: 1.250 and 1.800 g, both karat 21 -> 3.050 g kept under karat 21.
    const scrapKey = key()
    const scrap = await app.scrap.postScrap(owner, { lines: [{ weightText: '1.250', karat: 21 }, { weightText: '1.800', karat: 21 }], key: scrapKey })
    expect(scrap.totalMg).toBe(3050)
    expect(scrap.beforeMg).toBe(0)
    expect(scrap.afterMg).toBe(3050)
    expect(scrap.byKarat).toEqual([{ karat: 21, mg: 3050 }])
    // Idempotent replay
    const scrapReplay = await app.scrap.postScrap(owner, { lines: [{ weightText: '1.250', karat: 21 }, { weightText: '1.800', karat: 21 }], key: scrapKey })
    expect(scrapReplay.operationId).toBe(scrap.operationId)
    // Same key, different content -> CONFLICT
    await expectCode(app.scrap.postScrap(owner, { lines: [{ weightText: '1.251', karat: 21 }, { weightText: '1.800', karat: 21 }], key: scrapKey }), 'CONFLICT')
    // Scrap validation: zero / negative / more than 3 decimals rejected
    await expectCode(app.scrap.postScrap(owner, { weights: ['0'], key: key() }), 'INVALID_INPUT')
    await expectCode(app.scrap.postScrap(owner, { weights: ['-1.000'], key: key() }), 'INVALID_INPUT')
    await expectCode(app.scrap.postScrap(owner, { weights: ['0.0001'], key: key() }), 'INVALID_INPUT')
    await expectCode(app.scrap.postScrap(owner, { weights: ['0.001', '0.0001'], key: key() }), 'INVALID_INPUT')
    // A karat that is not enabled in Settings is refused
    await expectCode(app.scrap.postScrap(owner, { lines: [{ weightText: '1.000', karat: 18 }], key: key() }), 'INVALID_INPUT')

    // --- Sale the first (5.750 g net) piece for 500,000 IQD.
    const first = receipt.items.find(item => item.netMg === 5750)
    const second = receipt.items.find(item => item.netMg === 4250)
    expect(first && second).toBeTruthy()

    // Rejections must not change any balance.
    await expectCode(app.inventory.resolve(owner, { barcode: 'UNKNOWN-CODE' }), 'NOT_FOUND')
    await expectCode(app.sales.post(owner, { lines: [{ itemId: first.id, finalIqd: '' }], key: key() }), 'INVALID_INPUT')
    await expectCode(app.sales.post(owner, { lines: [{ itemId: first.id, finalIqd: 0 }], key: key() }), 'INVALID_INPUT')
    await expectCode(app.sales.post(owner, { lines: [{ itemId: first.id, finalIqd: 500.5 }], key: key() }), 'INVALID_INPUT')
    await expectCode(app.sales.post(owner, { lines: [{ itemId: first.id, finalIqd: 100 }, { itemId: first.id, finalIqd: 200 }], key: key() }), 'DUPLICATE_ITEM')

    const sale = await app.sales.post(owner, { lines: [{ itemId: first.id, finalIqd: 500000, version: first.version }], key: key() })
    expect(sale.totalIqd).toBe(500000)
    expect(sale.totalWeightMg).toBe(5750)
    expect(sale.byKarat[21]).toMatchObject({ count: 1, weightMg: 5750 })
    expect(sale.items[0].finalIqd).toBe(500000)
    await expectCode(app.sales.post(owner, { lines: [{ itemId: first.id, finalIqd: 500000 }], key: key() }), 'ITEM_UNAVAILABLE')
    await expectCode(app.sales.post(owner, { lines: [{ itemId: second.id, finalIqd: 100 }, { itemId: first.id, finalIqd: 200 }], key: key() }), 'ITEM_UNAVAILABLE')

    const afterFailed = await app.reports.dashboard(owner)
    expect(afterFailed.available).toMatchObject({ count: 1, netMg: 4250 })
    expect(afterFailed.todaySales).toMatchObject({ count: 1, totalIqd: 500000, totalWeightMg: 5750 })

    // Correct weight correction attempts are rejected by owner rules (garbage extra fields do not reach stock).
    const secondBefore = await app.inventory.getItem(owner, { itemId: second.id })
    expect(secondBefore).toMatchObject({ karat: 21, netMg: 4250, status: 'AVAILABLE' })

    // --- Stocktake lock + scan + container weighing.
    const session = await app.stocktake.start(owner, { type: 'FULL', notes: 'جرد نهاية اليوم' })
    expect(session.session.status).toBe('ACTIVE')
    expect(session.summary.total).toBe(1) // only the AVAILABLE piece is snapshotted
    expect(session.buckets).toHaveLength(2)
    expect(session.buckets.find(b => b.bucket === 'SCRAP').expectedMg).toBe(3050)

    // Every inventory-affecting post is blocked while the session is open (AUD-001).
    await expectCode(app.sales.post(owner, { lines: [{ itemId: second.id, finalIqd: 100 }], key: key() }), 'STOCKTAKE_LOCKED')
    await expectCode(app.scrap.postScrap(owner, { weights: ['1.000'], key: key() }), 'STOCKTAKE_LOCKED')
    await expectCode(app.scrap.postMelt(owner, { inputText: '3.050', outputText: '3.000', reason: 'فقد', key: key() }), 'STOCKTAKE_LOCKED')
    await expectCode(app.scrap.postPure(owner, { sourceType: 'PURCHASE', sourceReference: 'x', weightText: '1.000', key: key() }), 'STOCKTAKE_LOCKED')
    await expectCode(app.settlements.post(owner, { supplierId: supplier.id, pure24Text: '1.000', key: key() }), 'STOCKTAKE_LOCKED')
    const extraDraft = await app.receiving.create(owner, { supplierId: supplier.id, dealType: 'GOLD' })
    await app.receiving.addLine(owner, { id: extraDraft.id, categoryId: cat, karat: 21, grossText: '1.000', otherText: '0' })
    await expectCode(app.receiving.post(owner, { id: extraDraft.id, key: key() }), 'STOCKTAKE_LOCKED')

    // Pause blocks scanning until resumed.
    const paused = await app.stocktake.pause(owner, { sessionId: session.session.id })
    expect(paused.session.status).toBe('PAUSED')
    await expectCode(app.stocktake.scan(owner, { sessionId: session.session.id, barcode: second.itemCode, actualText: '4.250' }), 'INVALID_INPUT')
    await app.stocktake.resume(owner, { sessionId: session.session.id })

    // Duplicate/unexpected/unknown scans recorded without double counting.
    const unknown = await app.stocktake.scan(owner, { sessionId: session.session.id, barcode: 'NOPE-123', actualText: '1.000' })
    expect(unknown.scan.result).toBe('UNKNOWN')
    expect(unknown.state.items).toHaveLength(1)
    const soldScan = await app.stocktake.scan(owner, { sessionId: session.session.id, barcode: first.itemCode, actualText: '5.750' })
    expect(soldScan.scan.result).toBe('UNEXPECTED')
    const match = await app.stocktake.scan(owner, { sessionId: session.session.id, barcode: second.itemCode, actualText: '4.250' })
    expect(match.scan.result).toBe('MATCH')
    const duplicate = await app.stocktake.scan(owner, { sessionId: session.session.id, barcode: second.itemCode, actualText: '4.200' })
    expect(duplicate.scan.result).toBe('DUPLICATE')
    expect(duplicate.state.items[0].actualGrossMg).toBe(4250)
    expect(duplicate.state.summary).toMatchObject({ total: 1, counted: 1, matched: 1, differences: 0, duplicateScans: 1, unexpectedScans: 2 })

    await app.scrap.addContainer(owner, { code: 'C1' })
    const container = await app.stocktake.weighContainer(owner, { sessionId: session.session.id, code: 'C1', actualNetText: '3.050' })
    expect(container).toMatchObject({ expectedMg: 3050, actualMg: 3050, differenceMg: 0, matchStatus: 'MATCH' })
    await expectCode(app.stocktake.weighContainer(owner, { sessionId: session.session.id, code: 'C1', actualNetText: '3.050' }), 'CONFLICT')

    const completed = await app.stocktake.complete(owner, { sessionId: session.session.id })
    expect(completed.session.status).toBe('COMPLETED')
    expect(completed.session.open).toBe(false)
    // Report only: no balance changed by the stocktake itself.
    dash = await app.reports.dashboard(owner)
    expect(dash.available).toMatchObject({ count: 1, netMg: 4250 })
    expect(dash.scrapMg).toBe(3050)
    expect(dash.activeStocktake).toBeNull()

    // --- Melt: 3.050 g of karat-21 scrap -> expected pure 24 = 2.669 g (3050 × 21/24).
    const exact = await app.scrap.previewMelt(owner, { inputText: '3.050', outputText: '2.669', reason: '', karat: 21 })
    expect(exact.valid).toBe(true)
    expect(exact.expectedOutputMg).toBe(2669)
    expect(exact.expectedLossMg).toBe(381)
    // The karat loss itself needs no reason; an extra loss does.
    const badMelt = await app.scrap.previewMelt(owner, { inputText: '3.050', outputText: '2.650', reason: '' })
    expect(badMelt.valid).toBe(false)
    expect(badMelt.errors.map(e => e.code)).toContain('REASON_REQUIRED')
    await expectCode(app.scrap.postMelt(owner, { inputText: '3.050', outputText: '2.650', reason: '', key: key() }), 'INVALID_INPUT')
    // More pure gold than the karat allows is refused.
    const tooLarge = await app.scrap.previewMelt(owner, { inputText: '3.050', outputText: '3.000', reason: 'فقد' })
    expect(tooLarge.errors.map(e => e.code)).toContain('OUTPUT_TOO_LARGE')
    await expectCode(app.scrap.postMelt(owner, { inputText: '3.050', outputText: '3.000', reason: 'فقد', key: key() }), 'INVALID_INPUT')
    await expectCode(app.scrap.postMelt(owner, { inputText: '9.000', outputText: '8.000', reason: 'خطأ', key: key() }), 'INVALID_INPUT')
    const melt = await app.scrap.postMelt(owner, { inputText: '3.050', outputText: '2.650', reason: 'فقد صهر طبيعي', karat: 21, key: key() })
    expect(melt).toMatchObject({ inputMg: 3050, outputMg: 2650, lossMg: 400, karat: 21, scrapBeforeMg: 3050, scrapAfterMg: 0, pureBeforeMg: 0, pureAfterMg: 2650 })

    // --- Final reference balances.
    dash = await app.reports.dashboard(owner)
    expect(dash.available).toMatchObject({ count: 1, netMg: 4250 })
    expect(dash.scrapMg).toBe(0)
    expect(dash.pure24Mg).toBe(2650)
    expect(dash.totalWithScrapMg).toBe(4250)
    expect(dash.totalWithPureMg).toBe(6900)
    expect(dash.suppliers).toMatchObject({ gold24Mg: 8750, feeIqd: 20000 })

    const salesReport = await app.reports.salesReport(owner, {})
    expect(salesReport.totals).toMatchObject({ salesCount: 1, totalIqd: 500000, totalWeightMg: 5750 })
    expect(salesReport.totals.byKarat[21].weightMg).toBe(5750)
    expect(salesReport.rows).toHaveLength(1)
    expect(salesReport.rows[0].totalIqd).toBe(500000)

    const inventoryReport = await app.reports.inventoryReport(owner, {})
    expect(inventoryReport.totals).toMatchObject({ count: 1, netMg: 4250 })
    expect(inventoryReport.totals.scrapMg).toBe(0)
    expect(inventoryReport.totals.pure24Mg).toBe(2650)

    const scrapReport = await app.reports.scrapReport(owner, {})
    expect(scrapReport.totals).toMatchObject({ scrapInMg: 3050, scrapOutMg: 3050, scrapBalanceMg: 0, pureInMg: 2650, pureBalanceMg: 2650, totalLossMg: 400 })
    expect(scrapReport.melts).toHaveLength(1)
    expect(scrapReport.melts[0].reason).toBe('فقد صهر طبيعي')
    expect(scrapReport.melts[0].karat).toBe(21)

    const stocktakeReport = await app.reports.stocktakesReport(owner)
    expect(stocktakeReport.rows).toHaveLength(1)
    expect(stocktakeReport.rows[0]).toMatchObject({ total: 1, matched: 1, differences: 0, pending: 0 })

    // Weight conservation: everything received (10.000 g) plus scrap entered (3.050 g) is accounted for as sold, available, pure 24 or melt loss.
    expect(salesReport.totals.totalWeightMg + dash.available.netMg + dash.scrapMg + dash.pure24Mg + melt.lossMg).toBe(10000 + 3050)
  })

  it('replays a receipt post with the same idempotency key and rejects a different payload with the same key', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    const cats = await app.settings.catalog(owner)
    const draft = await app.receiving.create(owner, { supplierId: supplier.id, dealType: 'GOLD' })
    await app.receiving.addLine(owner, { id: draft.id, categoryId: cats.categories[0].id, karat: 21, grossText: '2.000', otherText: '0' })
    const k = key()
    const first = await app.receiving.post(owner, { id: draft.id, key: k })
    const replay = await app.receiving.post(owner, { id: draft.id, key: k })
    expect(replay.operationId).toBe(first.operationId)
    expect((await app.inventory.list(owner, {})).total).toBe(1)
    expect((await app.suppliers.statement(owner, { supplierId: supplier.id })).entries).toHaveLength(1)
    // Reusing the key for a different draft content must be CONFLICT.
    const draft2 = await app.receiving.create(owner, { supplierId: supplier.id, dealType: 'GOLD' })
    await app.receiving.addLine(owner, { id: draft2.id, categoryId: cats.categories[0].id, karat: 24, grossText: '3.000', otherText: '0' })
    await expectCode(app.receiving.post(owner, { id: draft2.id, key: k }), 'CONFLICT')
    // Posting the same already-posted draft with a new key is rejected as already posted.
    await expectCode(app.receiving.post(owner, { id: draft.id, key: key() }), 'CONFLICT')
  })

  it('works without a batch fee (fee column stays zero, no fee ledger entry)', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    const { result } = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '2.000' }] })
    expect(result.feeIqd).toBe(0)
    const statement = await app.suppliers.statement(owner, { supplierId: supplier.id })
    expect(statement.balances).toMatchObject({ gold24Mg: 1750, feeIqd: 0 })
    expect(statement.entries).toHaveLength(1)
    expect(statement.entries[0].entryType).toBe('RECEIPT_DEBT')
  })

  it('handles batch rounding and per-item debt shares summing to the rounded batch debt', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    const { result } = await receive(app, owner, {
      supplierId: supplier.id,
      lines: [{ karat: 21, gross: '1.004' }, { karat: 21, gross: '1.004', externalBarcode: 'GL000126' }, { karat: 24, gross: '0.500' }],
    })
    expect(result.debt24Mg).toBe(2257) // 2.008*21/24 = 1.757 rounded + 0.500
    expect(result.items.reduce((sum, item) => sum + item.debt24Mg, 0)).toBe(2257)
    const shares21 = result.items.filter(item => item.karat === 21).map(item => item.debt24Mg)
    expect(shares21.reduce((a, b) => a + b, 0)).toBe(1757)
    expect(result.items.find(item => item.karat === 24).debt24Mg).toBe(500)
    // External unique barcode becomes scannable; internal code still works.
    const external = result.items.find(item => item.externalBarcode === 'GL000126')
    expect(external.externalScannable).toBe(true)
    expect((await app.inventory.resolve(owner, { barcode: 'GL000126' })).itemId).toBe(external.id)
    expect((await app.inventory.resolve(owner, { barcode: external.itemCode })).itemId).toBe(external.id)
    // 1.001 g of 21k rounds to 0.876 g of 24k (876 mg), not 875 or 877.
    expect(convert21to24(1001).roundedUnits).toBe(876)
    expect(convert21to24(1757).roundedUnits).toBe(1537) // 1.757 g * 21/24 = 1.537375 g -> 1.537 g (1537 mg)
  })

  it('keeps duplicate external barcodes non-scannable and uses the internal label instead', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    const { result } = await receive(app, owner, {
      supplierId: supplier.id,
      lines: [{ karat: 21, gross: '1.000', externalBarcode: 'DUP-1' }, { karat: 21, gross: '2.000', externalBarcode: 'DUP-1' }],
    })
    expect(result.warnings).toHaveLength(2)
    expect(result.items.every(item => item.externalScannable === false && item.externalConflict === true)).toBe(true)
    await expectCode(app.inventory.resolve(owner, { barcode: 'DUP-1' }), 'NOT_FOUND')
    for (const item of result.items) {
      expect((await app.inventory.resolve(owner, { barcode: item.itemCode })).itemId).toBe(item.id)
    }
    // Posting a second receipt with the same external barcode conflicts with the first (non-scannable conflict) and reuses internal labels.
    const second = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 24, gross: '3.000', externalBarcode: 'DUP-1' }] })
    expect(second.result.items[0].externalConflict).toBe(true)
    expect(second.result.items[0].externalScannable).toBe(false)
  })
})

describe('weight formatting and arithmetic', () => {
  it('trims trailing zeros and accepts only three decimals of grams', () => {
    expect(grams(145900)).toBe('145.9')
    expect(grams(5750)).toBe('5.75')
    expect(grams(8000)).toBe('8')
    expect(grams(5)).toBe('0.005')
    expect(grams(3000)).toBe('3')
    expect(grams(0)).toBe('0')
    expect(() => goldPkg.weights('5.7505')).toThrow()
    expect(goldPkg.weights('0.001')).toBe(1)
    expect(() => goldPkg.weights('0.000')).toThrow()
    expect(goldPkg.weights('0.000', 'w', { allowZero: true })).toBe(0)
  })
  it('sums one thousand 0.100 g entries to exactly 100.000 g (integer arithmetic)', () => {
    let total = 0
    for (let i = 0; i < 1000; i++) total += goldPkg.mg('0.100')
    expect(total).toBe(100000)
    expect(grams(total)).toBe('100')
  })
  it('allocates batch debt with largest remainders preserving the exact sum', () => {
    const shares = allocateDebt([{ netMg: 1004 }, { netMg: 1004 }], 1757)
    expect(shares.reduce((a, b) => a + b, 0)).toBe(1757)
    const third = allocateDebt([{ netMg: 1001 }, { netMg: 1001 }, { netMg: 1001 }], convert21to24(3003).roundedUnits)
    expect(third.reduce((a, b) => a + b, 0)).toBe(convert21to24(3003).roundedUnits)
    expect(convert21to24(3003).roundedUnits).toBe(2628) // 3003*21/24 = 2627.625 -> 2628
  })
})

describe('scrap, melt, pure 24 bucket and stocktake lock invariants', () => {
  it('builds pure 24 from opening, melt, purchase and external sources to 9.625 g, idempotently', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const openingKey = key()
    const opening = await app.scrap.postPure(owner, { sourceType: 'OPENING', weightText: '2.000', key: openingKey })
    const replay = await app.scrap.postPure(owner, { sourceType: 'OPENING', weightText: '2.000', key: openingKey })
    expect(replay.operationId).toBe(opening.operationId)
    // Melt 3.000 g of karat-21 scrap: the expected pure output is 2.625 g (3000 × 21/24).
    await app.scrap.postScrap(owner, { lines: [{ weightText: '3.000', karat: 21 }], key: key() })
    const melt = await app.scrap.postMelt(owner, { inputText: '3.000', outputText: '2.625', reason: '', karat: 21, key: key() })
    expect(melt).toMatchObject({ outputMg: 2625, lossMg: 375, karat: 21, reason: 'فقد عيار 21' })
    await app.scrap.postPure(owner, { sourceType: 'PURCHASE', sourceReference: 'وصل شراء 55', weightText: '4.000', key: key() })
    await app.scrap.postPure(owner, { sourceType: 'EXTERNAL', sourceReference: 'إدخال موثق', weightText: '1.000', key: key() })
    // External purchase/pure receipts never create jewelry pieces or scrap.
    expect((await app.inventory.list(owner, { status: 'ALL' })).total).toBe(0)
    const state = await app.scrap.state(owner)
    expect(state.pure24Mg).toBe(9625)
    expect(state.scrapMg).toBe(0)
    const dash = await app.reports.dashboard(owner)
    expect(dash.pure24Mg).toBe(9625)
    expect(dash.available.count).toBe(0)
    expect(dash.totalWithScrapMg).toBe(0)
    expect(dash.totalWithPureMg).toBe(9625)
    // Validation of pure source
    await expectCode(app.scrap.postPure(owner, { sourceType: 'PURCHASE', sourceReference: '', weightText: '1.000', key: key() }), 'INVALID_INPUT')
    await expectCode(app.scrap.postPure(owner, { sourceType: 'GIFT', sourceReference: 'x', weightText: '1.000', key: key() }), 'INVALID_INPUT')
    await expectCode(app.scrap.postPure(owner, { sourceType: 'PURCHASE', sourceReference: 'x', weightText: '0', key: key() }), 'INVALID_INPUT')
  })

  it('accepts the karat loss of a melt without a reason, and demands a reason only for the extra loss', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const scrap = await app.scrap.postScrap(owner, { lines: [{ weightText: '2.000', karat: 21 }], key: key() })
    expect(scrap.totalMg).toBe(2000)
    // The karat loss of 21k (2.000 → 1.750) needs no reason.
    const karatLoss = await app.scrap.postMelt(owner, { inputText: '2.000', outputText: '1.750', reason: '', karat: 21, key: key() })
    expect(karatLoss).toMatchObject({ outputMg: 1750, lossMg: 250, karat: 21, reason: 'فقد عيار 21' })
    // An extra loss beyond the karat needs a reason before anything is posted.
    await app.scrap.postScrap(owner, { lines: [{ weightText: '2.000', karat: 21 }], key: key() })
    await expectCode(app.scrap.postMelt(owner, { inputText: '2.000', outputText: '1.740', reason: '   ', karat: 21, key: key() }), 'INVALID_INPUT')
    const ok = await app.scrap.postMelt(owner, { inputText: '2.000', outputText: '1.740', reason: 'تنظيف البوتقة', karat: 21, key: key() })
    expect(ok.lossMg).toBe(260)
    expect(ok.reason).toBe('تنظيف البوتقة')
    // More pure gold than the karat allows is refused.
    await app.scrap.postScrap(owner, { lines: [{ weightText: '1.000', karat: 21 }], key: key() })
    await expectCode(app.scrap.postMelt(owner, { inputText: '1.000', outputText: '1.000', reason: 'x', karat: 21, key: key() }), 'INVALID_INPUT')
    // output must be > 0
    await expectCode(app.scrap.postMelt(owner, { inputText: '0.001', outputText: '0', reason: 'x', karat: 21, key: key() }), 'INVALID_INPUT')
    // Zero scrap must never be posted even if the reason is present.
    await expectCode(app.scrap.postMelt(owner, { inputText: '2.000', outputText: '2.000', key: '' }), 'INVALID_INPUT')
    // Karat 24 scrap melts without a karat loss: nothing is lost and no reason is needed.
    await app.scrap.postScrap(owner, { lines: [{ weightText: '1.000', karat: 24 }], key: key() })
    const lossless = await app.scrap.postMelt(owner, { inputText: '1.000', outputText: '1.000', reason: '', karat: 24, key: key() })
    expect(lossless.lossMg).toBe(0)
    expect(lossless.reason).toBe('لا فاقد')
    // melt requires an idempotency key
    await app.scrap.postScrap(owner, { lines: [{ weightText: '1.000', karat: 21 }], key: key() })
    await expectCode(app.scrap.postMelt(owner, { inputText: '1.000', outputText: '0.875', reason: '', karat: 21 }), 'INVALID_INPUT')
  })

  it('locks all inventory posts across pause/review, keeps lock after reopening the DB, and releases only on complete/cancel', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    const { result } = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 24, gross: '4.000' }] })
    const item = result.items[0]
    const session = await app.stocktake.start(owner, { type: 'FULL' })
    await app.stocktake.pause(owner, { sessionId: session.session.id })
    await expectCode(app.sales.post(owner, { lines: [{ itemId: item.id, finalIqd: 1000 }], key: key() }), 'STOCKTAKE_LOCKED')
    await app.stocktake.resume(owner, { sessionId: session.session.id })
    await app.stocktake.review(owner, { sessionId: session.session.id })
    await expectCode(app.scrap.postScrap(owner, { weights: ['1.000'], key: key() }), 'STOCKTAKE_LOCKED')
    // Starting another session while one is open is refused.
    await expectCode(app.stocktake.start(owner, { type: 'SCRAP' }), 'CONFLICT')
    // Cancel releases the lock without changing any balance.
    const cancelled = await app.stocktake.cancel(owner, { sessionId: session.session.id })
    expect(cancelled.session.status).toBe('CANCELLED')
    const sale = await app.sales.post(owner, { lines: [{ itemId: item.id, finalIqd: 1000 }], key: key() })
    expect(sale.totalIqd).toBe(1000)
  })

  it('records stocktake weight differences and pure/scrap differences without changing balances', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const supplier = await addSupplier(app, owner)
    const { result } = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 24, gross: '4.000' }] })
    const item = result.items[0]
    await app.scrap.addContainer(owner, { code: 'SCRAP-C1' })
    const session = await app.stocktake.start(owner, { type: 'FULL' })
    const diff = await app.stocktake.scan(owner, { sessionId: session.session.id, barcode: item.itemCode, actualText: '3.950' })
    expect(diff.scan.result).toBe('DIFF')
    expect(diff.scan.diffNetMg).toBe(-50)
    const weighed = await app.stocktake.weighContainer(owner, { sessionId: session.session.id, code: 'SCRAP-C1', actualNetText: '0.050' })
    expect(weighed.matchStatus).toBe('DIFF')
    const pure = await app.stocktake.weighPure(owner, { sessionId: session.session.id, actualText: '0' })
    expect(pure.matchStatus).toBe('MATCH')
    const done = await app.stocktake.complete(owner, { sessionId: session.session.id })
    expect(done.summary).toMatchObject({ total: 1, counted: 1, matched: 0, differences: 1, openDifferences: 2 })
    const dash = await app.reports.dashboard(owner)
    expect(dash.available).toMatchObject({ count: 1, netMg: 4000 })
    expect(dash.scrapMg).toBe(0)
    // Differences must be documented after the session is finished; balance still unchanged.
    const weightDiff = done.differences.find(d => d.differenceType === 'WEIGHT_DIFF')
    const res = await app.stocktake.resolve(owner, { differenceId: weightDiff.id, reason: 'يُسوّى بتصحيح وزن معتمد' })
    expect(res.resolutionId).toBeTruthy()
    await expectCode(app.stocktake.resolve(owner, { differenceId: weightDiff.id, reason: 'مرة ثانية' }), 'CONFLICT')
    // Weight correction is a separate approved operation with before/after snapshot (INV-009 / AUD-008).
    const preAdjustCard = await app.inventory.getItem(owner, { itemId: item.id })
    const correction = await app.inventory.adjustWeight(owner, { itemId: item.id, grossText: '3.950', otherText: '0', reason: 'مطابقة الجرد', key: key() })
    expect(correction.before.netMg).toBe(4000)
    expect(correction.after.netMg).toBe(3950)
    const card = await app.inventory.getItem(owner, { itemId: item.id })
    expect(card.netMg).toBe(3950)
    expect(card.history.at(-1).movementType).toBe('ADJUSTMENT')
    // A sale prepared against the pre-correction version is rejected (TC-FAIL-004).
    await expectCode(app.sales.post(owner, { lines: [{ itemId: item.id, finalIqd: 1000, version: preAdjustCard.version }], key: key() }), 'STALE_VERSION')
  })
})
