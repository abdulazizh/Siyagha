'use strict'
const { id, requirePermission, can, fail, cleanText, audit, baghdadToday, activeKarats } = require('./helpers.cjs')
const { grams, formatIqd } = require('../core/gold.cjs')
const { isDateText, baghdadDateTimeParts } = require('../core/dates.cjs')

const OPERATION_TYPE_LABELS = {
  SALE: 'بيع',
  RECEIPT: 'استلام ذهب',
  OPENING_ITEMS: 'رصيد افتتاحي',
  SCRAP: 'إضافة كسر',
  PURE_RECEIPT: 'إدخال خالص 24',
  MELT: 'صهر الكسر',
  SETTLEMENT: 'تسديد مورد',
  SUPPLIER_RETURN: 'إرجاع للمورد',
  ADJUSTMENT: 'تصحيح',
  REVERSAL: 'عكس عملية',
}

// The movements of a supplier account, as the Suppliers page shows them.
const SUPPLIER_ENTRY_LABELS = {
  OPENING: 'رصيد افتتاحي', RECEIPT_DEBT: 'دين استلام (24)', FEE_CHARGE: 'أجر استلام',
  SETTLEMENT_GOLD: 'تسديد ذهب 24', SETTLEMENT_FEE: 'تسديد أجر', RETURN_GOLD: 'إرجاع بضاعة (دين)',
  ITEM_VOID_DEBT: 'إلغاء دين قطعة أُدخلت بالخطأ',
  RETURN_FEE_REDUCTION: 'تخفيض أجر بالإرجاع',
}

function supplierEntryLabel(type) {
  if (!type) return ''
  if (SUPPLIER_ENTRY_LABELS[type]) return SUPPLIER_ENTRY_LABELS[type]
  if (type.startsWith('REVERSAL_')) return 'عكس: ' + (SUPPLIER_ENTRY_LABELS[type.slice(9)] || type.slice(9))
  return type
}

// Signed display: a positive movement carries a plus sign, a negative one the
// minus sign that grams()/formatIqd() already add.
function signedMg(mg) {
  const n = Number(mg || 0)
  return (n > 0 ? '+' : '') + grams(n)
}

function signedIqd(value) {
  const n = Number(value || 0)
  return (n > 0 ? '+' : '') + formatIqd(n)
}

// The money without its unit, exactly as the statement table shows it.
function iqdNumber(value) {
  return new Intl.NumberFormat('en-US').format(Number(value || 0))
}

function signedIqdNumber(value) {
  const n = Number(value || 0)
  return (n > 0 ? '+' : '') + iqdNumber(n)
}

module.exports = function createReports(ctx) {
  const { db } = ctx

  async function bucketBalance(q, bucket, karat = null) {
    if (karat === null) {
      return Number(await q.scalar('SELECT coalesce(sum(delta_mg),0) FROM weight_ledger WHERE bucket = ?', [bucket]))
    }
    return Number(await q.scalar('SELECT coalesce(sum(delta_mg),0) FROM weight_ledger WHERE bucket = ? AND karat = ?', [bucket, karat]))
  }

  // Scrap is kept per karat: the owner declares the karat of every scrap
  // piece, so the balance and the metal report are split by karat.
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

  function iqdValue(value) {
    return value === undefined || value === null ? null : Number(value)
  }

  // Operation weight in mg, taken from the operation's own result_json.
  function operationWeightMg(type, result) {
    if (!result) return 0
    if (type === 'SALE') return Number(result.totalWeightMg ?? 0)
    if (type === 'RECEIPT' || type === 'OPENING_ITEMS') return Number(result.totals?.netMg ?? 0)
    if (type === 'SCRAP') return Number(result.totalMg ?? 0)
    if (type === 'MELT') return Number(result.outputMg ?? 0)
    if (type === 'PURE_RECEIPT') return Number(result.weightMg ?? 0)
    if (type === 'SETTLEMENT') return Number(result.goldMg ?? 0)
    return 0
  }

  // Operation money in IQD, taken from the operation's own result_json.
  function operationCashIqd(type, result) {
    if (!result) return null
    if (type === 'SALE') return iqdValue(result.totalIqd)
    if (type === 'RECEIPT') return iqdValue(result.feeIqd)
    if (type === 'SETTLEMENT') return iqdValue(result.feeIqd ?? result.totalIqd)
    if (type === 'SUPPLIER_RETURN') return iqdValue(result.feeIqd)
    return null
  }

  async function salesBetween(q, from, to, { excludeReversed = true } = {}) {
    const where = ["o.type = 'SALE'", "o.status = 'POSTED'"], params = []
    if (from) { where.push('o.business_date >= ?'); params.push(from) }
    if (to) { where.push('o.business_date <= ?'); params.push(to) }
    if (excludeReversed) where.push("NOT EXISTS (SELECT 1 FROM operations r WHERE r.reversal_of_id = o.id AND r.status = 'POSTED')")
    const rows = await q.all(
      `SELECT o.id, o.number, o.business_date, o.posted_at, sd.total_iqd, sd.currency_code, sd.seller_id, u.display_name AS seller_name,
              (SELECT count(*) FROM operation_items oi WHERE oi.operation_id = o.id) AS item_count
       FROM operations o JOIN sale_details sd ON sd.operation_id = o.id JOIN users u ON u.id = sd.seller_id
       WHERE ${where.join(' AND ')} ORDER BY o.post_sequence`, params,
    )
    // Per-operation, per-karat weights; the karat list is whatever Settings manages.
    const weightRows = await q.all(
      `SELECT oi.operation_id AS op_id, oi.karat_snapshot AS karat, count(*) AS pieces, coalesce(sum(oi.net_mg),0) AS weight_mg
       FROM operation_items oi JOIN operations o ON o.id = oi.operation_id JOIN sale_details sd ON sd.operation_id = o.id
       WHERE ${where.join(' AND ')} GROUP BY oi.operation_id, oi.karat_snapshot`, params,
    )
    const weightsByOp = new Map()
    for (const row of weightRows) {
      const list = weightsByOp.get(row.op_id) || []
      list.push({ karat: Number(row.karat), pieces: Number(row.pieces), weightMg: Number(row.weight_mg) })
      weightsByOp.set(row.op_id, list)
    }
    const byKarat = {}
    const bucketOf = (map, karat) => map[karat] || (map[karat] = { count: 0, weightMg: 0 })
    let totalIqd = 0, totalWeightMg = 0
    const sales = rows.map(row => {
      const entries = weightsByOp.get(row.id) || []
      const weights = {}
      let saleWeight = 0
      for (const entry of entries) {
        weights[entry.karat] = entry.weightMg
        saleWeight += entry.weightMg
        const bucket = bucketOf(byKarat, entry.karat)
        bucket.count += entry.weightMg > 0 ? 1 : 0
        bucket.weightMg += entry.weightMg
      }
      totalIqd += Number(row.total_iqd); totalWeightMg += saleWeight
      return {
        id: row.id, number: row.number, businessDate: row.business_date, postedAt: row.posted_at,
        sellerId: row.seller_id, sellerName: row.seller_name, itemCount: Number(row.item_count),
        weightsByKarat: weights, weight21Mg: weights[21] || 0, weight24Mg: weights[24] || 0,
        totalWeightMg: saleWeight, totalIqd: Number(row.total_iqd), currency: row.currency_code,
      }
    })
    // Count per karat is based on pieces, not sales; recompute piece counts for accuracy.
    const pieces = {}
    for (const row of weightRows) bucketOf(pieces, Number(row.karat)).count += Number(row.pieces)
    for (const [karat, bucket] of Object.entries(byKarat)) bucketOf(pieces, Number(karat)).weightMg = bucket.weightMg
    return { sales, totals: { salesCount: sales.length, totalIqd, totalWeightMg, byKarat: pieces } }
  }


  async function dashboard(actor) {
    requirePermission(actor, 'dashboard.view')
    return db.read(async q => {
      const today = baghdadToday(ctx)
      const itemRows = await q.all(
        `SELECT c.id AS category_id, c.name AS category_name, ji.karat, count(*) AS count,
                coalesce(sum(ji.gross_weight_mg),0) AS gross_mg, coalesce(sum(ji.other_weight_mg),0) AS other_mg, coalesce(sum(ji.net_weight_mg),0) AS net_mg
         FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id
         WHERE ji.stock_status = 'AVAILABLE' GROUP BY c.id, ji.karat`,
      )
      const categories = await q.all('SELECT id, name, active, sort_order FROM categories WHERE active = 1 ORDER BY sort_order, name')
      const karats = await activeKarats(q)
      const catBuckets = () => Object.fromEntries(karats.map(k => [k, { count: 0, grossMg: 0, netMg: 0 }]))
      const catMap = new Map()
      for (const cat of categories) {
        catMap.set(cat.id, { id: cat.id, name: cat.name, total: { count: 0, grossMg: 0, netMg: 0 }, byKarat: catBuckets() })
      }
      const available = { count: 0, grossMg: 0, otherMg: 0, netMg: 0, byKarat: Object.fromEntries(karats.map(k => [k, { count: 0, grossMg: 0, otherMg: 0, netMg: 0 }])) }
      for (const row of itemRows) {
        const bucket = { count: Number(row.count), grossMg: Number(row.gross_mg), netMg: Number(row.net_mg) }
        let cat = catMap.get(row.category_id)
        if (!cat) { cat = { id: row.category_id, name: row.category_name, total: { count: 0, grossMg: 0, netMg: 0 }, byKarat: catBuckets() }; catMap.set(cat.id, cat) }
        cat.byKarat[row.karat] = bucket
        cat.total.count += bucket.count; cat.total.grossMg += bucket.grossMg; cat.total.netMg += bucket.netMg
        // The rows are grouped per category and karat, so the karat totals must be
        // accumulated; assigning would keep only the last category of each karat.
        const karatBucket = available.byKarat[row.karat] || (available.byKarat[row.karat] = { count: 0, grossMg: 0, otherMg: 0, netMg: 0 })
        karatBucket.count += bucket.count; karatBucket.grossMg += bucket.grossMg
        karatBucket.otherMg += Number(row.other_mg); karatBucket.netMg += bucket.netMg
        available.count += bucket.count; available.grossMg += bucket.grossMg; available.otherMg += Number(row.other_mg); available.netMg += bucket.netMg
      }
      const scrapMg = await bucketBalance(q, 'SCRAP')
      const scrapByKarat = await scrapBalances(q)
      const pure24Mg = await bucketBalance(q, 'PURE24')
      const totalWithScrapMg = available.netMg + scrapMg
      const totalWithPureMg = totalWithScrapMg + pure24Mg
      const receipts = await q.get(`SELECT count(DISTINCT o.id) AS batches,count(i.id) AS pieces,coalesce(sum(i.net_mg),0) AS weight
        FROM operations o JOIN operation_items i ON i.operation_id=o.id WHERE o.type='RECEIPT' AND o.status='POSTED' AND o.business_date=?
        AND NOT EXISTS (SELECT 1 FROM operations rev WHERE rev.reversal_of_id=o.id AND rev.status='POSTED')`,[today])
      const heldRow = await q.get("SELECT count(*) AS count, coalesce(sum(net_weight_mg),0) AS net_mg FROM jewelry_items WHERE stock_status = 'REVIEW'")
      const held = { count: Number(heldRow.count), netMg: Number(heldRow.net_mg) }
      const receiptItemRows = await q.all(
        `SELECT oi.karat_snapshot AS karat, count(*) AS count,
                coalesce(sum(oi.net_mg),0) AS net_mg, coalesce(sum(oi.gross_mg),0) AS gross_mg, coalesce(sum(oi.other_mg),0) AS other_mg
         FROM operation_items oi JOIN operations o ON o.id = oi.operation_id
         WHERE o.type = 'RECEIPT' AND o.status = 'POSTED' AND o.business_date = ?
           AND NOT EXISTS (SELECT 1 FROM operations rev WHERE rev.reversal_of_id = o.id AND rev.status = 'POSTED')
         GROUP BY oi.karat_snapshot ORDER BY oi.karat_snapshot`, [today],
      )
      const receiptBatchRows = await q.all(
        `SELECT o.id, o.number, o.business_date, s.name AS supplier_name,
                (SELECT count(*) FROM operation_items oi WHERE oi.operation_id = o.id) AS pieces,
                (SELECT coalesce(sum(oi.net_mg),0) FROM operation_items oi WHERE oi.operation_id = o.id) AS net_mg
         FROM operations o LEFT JOIN suppliers s ON s.id = o.supplier_id
         WHERE o.type = 'RECEIPT' AND o.status = 'POSTED' AND o.business_date = ?
           AND NOT EXISTS (SELECT 1 FROM operations rev WHERE rev.reversal_of_id = o.id AND rev.status = 'POSTED')
         ORDER BY o.post_sequence DESC`, [today],
      )
      const todayReceived = {
        items: receiptItemRows.map(row => ({ karat: Number(row.karat), count: Number(row.count), netMg: Number(row.net_mg), grossMg: Number(row.gross_mg), otherMg: Number(row.other_mg) })),
        batches: receiptBatchRows.map(row => ({ id: row.id, number: row.number, businessDate: row.business_date, supplierName: row.supplier_name || null, pieces: Number(row.pieces), netMg: Number(row.net_mg) })),
      }
      const todaySales = await salesBetween(q, today, today)
      const suppliers = await q.all(
        `SELECT s.id, s.name, sa.type, coalesce(sum(sl.amount_delta),0) AS balance
         FROM suppliers s JOIN supplier_accounts sa ON sa.supplier_id = s.id
         LEFT JOIN supplier_ledger sl ON sl.account_id = sa.id WHERE s.active = 1 GROUP BY s.id, sa.id`,
      )
      let suppliersGold24Mg = 0, suppliersFeeIqd = 0
      for (const row of suppliers) { if (row.type === 'GOLD') suppliersGold24Mg += Number(row.balance); else suppliersFeeIqd += Number(row.balance) }
      const activeStocktake = await q.get("SELECT id, number, status FROM stocktake_sessions WHERE open_key = 'OPEN'")
      const backups = await q.all("SELECT backup_id, created_at, status, path, scope FROM backup_history WHERE status = 'VERIFIED' ORDER BY created_at DESC LIMIT 20")
      const localBackup = backups.find(b => b.scope === 'LOCAL') || null
      const externalBackup = backups.find(b => b.scope === 'EXTERNAL') || null
      const recent = await q.all(
        `SELECT o.id, o.number, o.type, o.business_date, o.posted_at, o.result_json, u.display_name AS by_name,
                (SELECT count(*) FROM operation_items oi WHERE oi.operation_id = o.id) AS item_count,
                rev.id AS reversal_id
         FROM operations o JOIN users u ON u.id = o.created_by
         LEFT JOIN operations rev ON rev.reversal_of_id = o.id AND rev.status = 'POSTED'
         WHERE o.status = 'POSTED' ORDER BY o.post_sequence DESC LIMIT 8`,
      )
      const activeSellers = Number(await q.scalar('SELECT count(*) FROM users WHERE active = 1'))
      return {
        businessDate: today,
        receipts,
        held,
        todayReceived,
        available,
        scrapMg,
        scrapByKarat,
        pure24Mg,
        totalWithScrapMg,
        totalWithPureMg,
        karats,
        byCategory: [...catMap.values()].map(cat => ({
          ...cat,
          total: { count: cat.total.count, grossMg: cat.total.grossMg, netMg: cat.total.netMg, net: grams(cat.total.netMg) },
          byKarat: Object.fromEntries(karats.map(k => [k, { ...cat.byKarat[k], net: grams(cat.byKarat[k].netMg) }])),
        })),
        todaySales: { count: todaySales.totals.salesCount, totalIqd: todaySales.totals.totalIqd, totalWeightMg: todaySales.totals.totalWeightMg, byKarat: todaySales.totals.byKarat },
        suppliers: { gold24Mg: suppliersGold24Mg, feeIqd: suppliersFeeIqd },
        activeStocktake: activeStocktake ? { id: activeStocktake.id, number: activeStocktake.number, status: activeStocktake.status } : null,
        backup: {
          lastLocal: localBackup ? { backupId: localBackup.backup_id, createdAt: localBackup.created_at } : null,
          lastExternal: externalBackup ? { backupId: externalBackup.backup_id, createdAt: externalBackup.created_at } : null,
        },
        usersCount: activeSellers,
        recentOperations: recent.map(row => {
          let r = null; try { r = row.result_json ? JSON.parse(row.result_json) : null } catch { r = null }
          return {
            id: row.id, number: row.number, type: row.type, businessDate: row.business_date, postedAt: row.posted_at, byName: row.by_name, totalIqd: r?.totalIqd ?? null,
            itemCount: Number(row.item_count), weightMg: operationWeightMg(row.type, r), cashIqd: operationCashIqd(row.type, r),
            status: row.reversal_id ? 'REVERSED' : 'POSTED', typeLabel: OPERATION_TYPE_LABELS[row.type] || row.type,
          }
        }),
      }
    })
  }

  async function inventoryReport(actor, input = {}) {
    requirePermission(actor, 'reports.view')
    const status = input.status ? String(input.status) : 'AVAILABLE'
    const karat = input.karat ? Number(input.karat) : null
    return db.read(async q => {
      if (karat && !(await activeKarats(q)).includes(karat)) fail('INVALID_INPUT', 'العيار غير مفعّل في الإعدادات', { field: 'karat' })
      const karats = await activeKarats(q)
      const where = [], params = []
      if (status && status !== 'ALL') { where.push('ji.stock_status = ?'); params.push(status) }
      if (karat) { where.push('ji.karat = ?'); params.push(karat) }
      if (input.categoryId) { where.push('ji.category_id = ?'); params.push(String(input.categoryId)) }
      require('./inventory.cjs').inventorySearch(input.search, where, params)
      const clause = where.length ? 'WHERE ' + where.join(' AND ') : ''
      const rows = await q.all(
        `SELECT ji.*, c.name AS category_name, s.name AS supplier_name,
                (SELECT ib.value FROM item_barcodes ib WHERE ib.item_id = ji.id AND ib.active = 1 AND ib.scannable = 1
                 ORDER BY CASE WHEN ib.type = 'INTERNAL' THEN 0 ELSE 1 END, ib.created_at LIMIT 1) AS barcode
         FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id LEFT JOIN suppliers s ON s.id = ji.original_supplier_id
         ${clause} ORDER BY ji.item_code`, params,
      )
      const totals = { count: rows.length, grossMg: 0, otherMg: 0, netMg: 0, byKarat: Object.fromEntries(karats.map(k => [k, { count: 0, netMg: 0 }])) }
      for (const row of rows) {
        totals.grossMg += row.gross_weight_mg; totals.otherMg += row.other_weight_mg; totals.netMg += row.net_weight_mg
        const bucket = totals.byKarat[row.karat] || (totals.byKarat[row.karat] = { count: 0, netMg: 0 })
        bucket.count += 1; bucket.netMg += row.net_weight_mg
      }
      const scrapMg = await bucketBalance(q, 'SCRAP')
      const pure24Mg = await bucketBalance(q, 'PURE24')
      const statusLabels = { AVAILABLE: 'متاحة', SOLD: 'مباعة', RETURNED: 'معادة للمورد', VOID: 'ملغاة', REVIEW: 'قيد المراجعة', MISSING: 'مفقودة' }
      return {
        type: 'inventory', title: 'تقرير المصاغ', meta: { status, karat, businessDate: baghdadToday(ctx) },
        columns: [
          { key: 'itemCode', label: 'الرمز الداخلي', mono: true }, { key: 'barcode', label: 'الباركود', mono: true }, { key: 'categoryName', label: 'الصنف' },
          { key: 'karat', label: 'العيار', numeric: true }, { key: 'gross', label: 'الإجمالي (غ)', numeric: true }, { key: 'other', label: 'غير الذهب (غ)', numeric: true },
          { key: 'net', label: 'الصافي (غ)', numeric: true }, { key: 'statusLabel', label: 'الحالة' }, { key: 'supplierName', label: 'المورد' },
        ],
        rows: rows.map(row => ({
          itemCode: row.item_code, barcode: row.barcode || row.item_code, categoryName: row.category_name, karat: row.karat,
          gross: grams(row.gross_weight_mg), other: grams(row.other_weight_mg), net: grams(row.net_weight_mg),
          status: row.stock_status, statusLabel: statusLabels[row.stock_status] || row.stock_status, supplierName: row.supplier_name || '',
        })),
        totals: { ...totals, scrapMg, pure24Mg, totalWithScrapMg: totals.netMg + scrapMg + pure24Mg },
        summary: [`عدد القطع: ${totals.count}`, ...karats.map(k => `صافي عيار ${k}: ${grams(totals.byKarat[k]?.netMg || 0)} غ`), `إجمالي الصافي: ${grams(totals.netMg)} غ`, `الكسر: ${grams(scrapMg)} غ`, `الخالص 24: ${grams(pure24Mg)} غ`],
      }
    })
  }

  async function salesReport(actor, input = {}) {
    requirePermission(actor, 'reports.view')
    const from = input.from ? String(input.from) : null
    const to = input.to ? String(input.to) : null
    if (from && !isDateText(from)) fail('INVALID_INPUT', 'تاريخ البداية غير صالح', { field: 'from' })
    if (to && !isDateText(to)) fail('INVALID_INPUT', 'تاريخ النهاية غير صالح', { field: 'to' })
    if (from && to && from > to) fail('INVALID_INPUT', 'تاريخ البداية بعد تاريخ النهاية', { field: 'from' })
    return db.read(async q => {
      const active = await salesBetween(q, from, to, { excludeReversed: true })
      const all = await salesBetween(q, from, to, { excludeReversed: false })
      const karats = await activeKarats(q)
      return {
        type: 'sales', title: 'تقرير المبيعات', meta: { from, to, businessDate: baghdadToday(ctx) },
        columns: [
          { key: 'number', label: 'رقم البيع', mono: true }, { key: 'businessDate', label: 'التاريخ', numeric: true }, { key: 'sellerName', label: 'البائع' },
          { key: 'itemCount', label: 'عدد القطع', numeric: true },
          ...karats.map(k => ({ key: 'weight' + k, label: `وزن ${k} (غ)`, numeric: true })),
          { key: 'totalWeight', label: 'إجمالي الوزن (غ)', numeric: true }, { key: 'totalIqdLabel', label: 'المبلغ', numeric: true }, { key: 'statusLabel', label: 'الحالة' },
        ],
        rows: all.sales.map(sale => ({
          number: sale.number, businessDate: sale.businessDate, sellerName: sale.sellerName, itemCount: sale.itemCount,
          ...Object.fromEntries(karats.map(k => ['weight' + k, grams(sale.weightsByKarat[k] || 0)])),
          totalWeight: grams(sale.totalWeightMg),
          totalIqd: sale.totalIqd, totalIqdLabel: formatIqd(sale.totalIqd), currency: sale.currency,
          statusLabel: active.sales.some(a => a.id === sale.id) ? 'نافذة' : 'معكوسة',
        })),
        totals: active.totals,
        reversedTotals: {
          salesCount: all.totals.salesCount - active.totals.salesCount,
          totalIqd: all.totals.totalIqd - active.totals.totalIqd,
          totalWeightMg: all.totals.totalWeightMg - active.totals.totalWeightMg,
        },
        summary: [
          `عدد المبيعات النافذة: ${active.totals.salesCount}`,
          `إجمالي المبيعات النافذة: ${formatIqd(active.totals.totalIqd)}`,
          ...karats.map(k => `وزن مبيعات ${k}: ${grams(active.totals.byKarat[k]?.weightMg || 0)} غ (${active.totals.byKarat[k]?.count || 0} قطعة)`),
          `إجمالي الوزن المباع: ${grams(active.totals.totalWeightMg)} غ`,
        ],
      }
    })
  }

  async function suppliersReport(actor) {
    requirePermission(actor, 'reports.view')
    return db.read(async q => {
      const rows = await q.all(
        `SELECT s.id, s.supplier_code, s.name, s.phone, s.active, sa.type, coalesce(sum(sl.amount_delta),0) AS balance
         FROM suppliers s JOIN supplier_accounts sa ON sa.supplier_id = s.id LEFT JOIN supplier_ledger sl ON sl.account_id = sa.id
         GROUP BY s.id, sa.type ORDER BY s.supplier_code`,
      )
      const map = new Map()
      for (const row of rows) {
        if (!map.has(row.id)) map.set(row.id, { supplierCode: row.supplier_code, name: row.name, phone: row.phone || '', active: row.active ? 'فعال' : 'معطل', gold24Mg: 0, feeIqd: 0 })
        const entry = map.get(row.id)
        if (row.type === 'GOLD') entry.gold24Mg = Number(row.balance); else entry.feeIqd = Number(row.balance)
      }
      const list = [...map.values()]
      let gold24Mg = 0, feeIqd = 0
      for (const row of list) { gold24Mg += row.gold24Mg; feeIqd += row.feeIqd; row.gold24 = grams(row.gold24Mg); row.equivalent21 = grams(Number((BigInt(row.gold24Mg) * 24n + 10n) / 21n)); row.feeLabel = formatIqd(row.feeIqd); row.equivalent21Mg = Number((BigInt(row.gold24Mg) * 24n + 10n) / 21n) }
      return {
        type: 'suppliers', title: 'تقرير أرصدة الموردين', meta: { businessDate: baghdadToday(ctx) },
        columns: [
          { key: 'supplierCode', label: 'رمز المورد', mono: true }, { key: 'name', label: 'المورد' }, { key: 'gold24', label: 'الدين عيار 24 (غ)', numeric: true },
          { key: 'equivalent21', label: 'المكافئ عيار 21 (غ)', numeric: true }, { key: 'feeLabel', label: 'رصيد الأجر', numeric: true }, { key: 'active', label: 'الحالة' },
        ],
        rows: list, totals: { gold24Mg, feeIqd, suppliers: list.length },
        summary: [`عدد الموردين: ${list.length}`, `إجمالي الدين عيار 24: ${grams(gold24Mg)} غ`, `إجمالي الأجور: ${formatIqd(feeIqd)}`],
      }
    })
  }

  // The account statement of one supplier — the same rows the Suppliers page
  // shows — as an exportable report (Excel / CSV / PDF / Word).
  async function supplierStatementReport(actor, input = {}) {
    requirePermission(actor, 'suppliers.view')
    const supplierId = String(input.supplierId || '')
    if (!supplierId) fail('INVALID_INPUT', 'اختر المورد', { field: 'supplierId' })
    const from = input.from ? String(input.from) : null
    const to = input.to ? String(input.to) : null
    if (from && !isDateText(from)) fail('INVALID_INPUT', 'تاريخ البداية غير صالح', { field: 'from' })
    if (to && !isDateText(to)) fail('INVALID_INPUT', 'تاريخ النهاية غير صالح', { field: 'to' })
    if (from && to && from > to) fail('INVALID_INPUT', 'تاريخ البداية بعد تاريخ النهاية', { field: 'from' })
    const st = await ctx.suppliers.statement(actor, { supplierId, from: from || undefined, to: to || undefined })
    const businessDate = baghdadToday(ctx)
    const opening = st.opening || { gold24Mg: 0, feeIqd: 0 }
    const closing = st.closing || { gold24Mg: 0, feeIqd: 0 }
    const balances = st.balances || { gold24Mg: 0, feeIqd: 0 }
    const available = st.availableGold || { pure24Mg: 0, piecesGoldMg: 0, totalMg: 0 }
    const rows = []
    if (from || to) {
      rows.push({
        businessDate: from || '', movement: 'رصيد ما قبل الفترة', reference: '—',
        description: 'الرصيد الافتتاحي قبل أول حركة في الفترة',
        goldDelta: grams(opening.gold24Mg), goldBalance: grams(opening.gold24Mg),
        feeDelta: iqdNumber(opening.feeIqd), feeBalance: iqdNumber(opening.feeIqd),
      })
    }
    let goldDeltaMg = 0, feeDeltaIqd = 0
    for (const entry of st.entries) {
      goldDeltaMg += Number(entry.goldDeltaMg || 0)
      feeDeltaIqd += Number(entry.feeDeltaIqd || 0)
      rows.push({
        businessDate: entry.businessDate,
        movement: supplierEntryLabel(entry.entryType),
        reference: entry.operationNumber || '',
        description: entry.description || '',
        goldDelta: grams(entry.goldDeltaMg),
        goldBalance: grams(entry.goldBalanceMg),
        feeDelta: iqdNumber(entry.feeDeltaIqd),
        feeBalance: iqdNumber(entry.feeBalanceIqd),
      })
    }
    const summary = [
      `المورد: ${st.supplier.name} (${st.supplier.supplierCode})`,
      st.supplier.phone ? `الهاتف: ${st.supplier.phone}` : null,
      `الفترة: ${from || 'من البداية'} إلى ${to || 'اليوم'}`,
      `رصيد ما قبل الفترة: ${grams(opening.gold24Mg)} غ ذهب 24 و ${formatIqd(opening.feeIqd)}`,
      `حركة الفترة: ${signedMg(goldDeltaMg)} غ ذهب 24 و ${signedIqd(feeDeltaIqd)}`,
      `رصيد نهاية الفترة: ${grams(closing.gold24Mg)} غ ذهب 24 و ${formatIqd(closing.feeIqd)}`,
      `الرصيد الحالي للمورد: ${grams(balances.gold24Mg)} غ ذهب 24 و ${formatIqd(balances.feeIqd)}`,
      `الذهب المتاح للتسديد: ${grams(available.totalMg)} غ (خالص ${grams(available.pure24Mg)} غ + قطع المورد ${grams(available.piecesGoldMg)} غ)`,
    ].filter(Boolean)
    // The printed page shows the three figures as boxes; these are the facts
    // beside them (they are not repeated in the summary).
    const facts = [
      `المورد: ${st.supplier.name} (${st.supplier.supplierCode})`,
      st.supplier.phone ? `الهاتف: ${st.supplier.phone}` : null,
      `الفترة: ${from || 'من البداية'} إلى ${to || 'اليوم'}`,
      `الرصيد الحالي للمورد: ${grams(balances.gold24Mg)} غ ذهب 24 و ${formatIqd(balances.feeIqd)}`,
      `الذهب المتاح للتسديد: ${grams(available.totalMg)} غ (خالص ${grams(available.pure24Mg)} غ + قطع المورد ${grams(available.piecesGoldMg)} غ)`,
    ].filter(Boolean)
    return {
      type: 'supplierStatement',
      title: `كشف حساب المورد — ${st.supplier.name}`,
      sheetName: 'كشف حساب المورد',
      fileBase: `كشف-حساب-${st.supplier.supplierCode}-${businessDate}`,
      meta: {
        from, to, businessDate,
        supplierId: st.supplier.id, supplierName: st.supplier.name, supplierCode: st.supplier.supplierCode,
        supplierPhone: st.supplier.phone || '', periodLabel: `${from || 'من البداية'} — ${to || 'اليوم'}`,
      },
      // The three figures the shop reads first, printed as boxes above the rows.
      cards: [
        { label: 'رصيد ما قبل الفترة', value: `${grams(opening.gold24Mg)} غ ذهب 24`, sub: formatIqd(opening.feeIqd) },
        { label: 'حركة الفترة', value: `${signedMg(goldDeltaMg)} غ ذهب 24`, sub: signedIqd(feeDeltaIqd) },
        { label: 'رصيد نهاية الفترة', value: `${grams(closing.gold24Mg)} غ ذهب 24`, sub: formatIqd(closing.feeIqd) },
      ],
      columns: [
        { key: 'businessDate', label: 'التاريخ', numeric: true },
        { key: 'movement', label: 'الحركة' },
        { key: 'reference', label: 'المرجع', mono: true },
        { key: 'description', label: 'الوصف' },
        { key: 'goldDelta', label: 'تغيّر الذهب (غ)', numeric: true },
        { key: 'goldBalance', label: 'رصيد الذهب (غ)', numeric: true },
        { key: 'feeDelta', label: 'تغيّر النقد (د.ع)', numeric: true },
        { key: 'feeBalance', label: 'رصيد النقد (د.ع)', numeric: true },
      ],
      rows,
      // The last row of the printed table: the movement of the period and the
      // closing balance (print only — the CSV and the sheet keep the rows).
      totalsRow: {
        businessDate: '', movement: 'إجمالي الفترة', reference: '', description: '',
        goldDelta: signedMg(goldDeltaMg), goldBalance: grams(closing.gold24Mg),
        feeDelta: signedIqdNumber(feeDeltaIqd), feeBalance: iqdNumber(closing.feeIqd),
      },
      totals: {
        entries: st.entries.length, goldDeltaMg, feeDeltaIqd,
        openingGold24Mg: opening.gold24Mg, openingFeeIqd: opening.feeIqd,
        closingGold24Mg: closing.gold24Mg, closingFeeIqd: closing.feeIqd,
        balanceGold24Mg: balances.gold24Mg, balanceFeeIqd: balances.feeIqd,
      },
      facts,
      summary,
    }
  }

  async function scrapReport(actor, input = {}) {
    requirePermission(actor, 'reports.view')
    const from = input.from ? String(input.from) : null
    const to = input.to ? String(input.to) : null
    if (from && !isDateText(from)) fail('INVALID_INPUT', 'تاريخ البداية غير صالح', { field: 'from' })
    if (to && !isDateText(to)) fail('INVALID_INPUT', 'تاريخ النهاية غير صالح', { field: 'to' })
    return db.read(async q => {
      const where = ["o.status = 'POSTED'"], params = []
      if (from) { where.push('o.business_date >= ?'); params.push(from) }
      if (to) { where.push('o.business_date <= ?'); params.push(to) }
      const rows = await q.all(
        `SELECT wl.bucket, wl.karat, wl.delta_mg, wl.posted_at, wl.operation_id, o.number, o.type, o.business_date, o.notes
         FROM weight_ledger wl JOIN operations o ON o.id = wl.operation_id WHERE ${where.join(' AND ')} ORDER BY wl.seq`, params,
      )
      const melts = await q.all(
        `SELECT md.*, o.number, o.business_date FROM melt_details md JOIN operations o ON o.id = md.operation_id ORDER BY o.post_sequence`,
      )
      const typeLabels = { SCRAP: 'إدخال كسر', MELT: 'صهر', PURE_RECEIPT: 'إدخال خالص', SETTLEMENT: 'تسديد مورد', REVERSAL: 'عكس عملية' }
      let scrapIn = 0, scrapOut = 0, pureIn = 0, pureOut = 0
      const byKarat = new Map()
      for (const row of rows) {
        if (row.bucket === 'SCRAP') {
          if (row.delta_mg > 0) scrapIn += row.delta_mg; else scrapOut += -row.delta_mg
          const karat = Number(row.karat)
          const entry = byKarat.get(karat) || { karat, inMg: 0, outMg: 0 }
          if (row.delta_mg > 0) entry.inMg += row.delta_mg; else entry.outMg += -row.delta_mg
          byKarat.set(karat, entry)
        } else { if (row.delta_mg > 0) pureIn += row.delta_mg; else pureOut += -row.delta_mg }
      }
      const scrapBalance = await bucketBalance(q, 'SCRAP')
      const pureBalance = await bucketBalance(q, 'PURE24')
      const scrapByKarat = await scrapBalances(q)
      const totalLossMg = melts.reduce((sum, m) => sum + m.loss_mg, 0)
      return {
        type: 'scrap', title: 'تقرير الكسر والصهر والخالص', meta: { from, to, businessDate: baghdadToday(ctx) },
        columns: [
          { key: 'businessDate', label: 'التاريخ', numeric: true }, { key: 'number', label: 'العملية', mono: true }, { key: 'typeLabel', label: 'النوع' },
          { key: 'bucketLabel', label: 'الحساب' }, { key: 'karatLabel', label: 'العيار' }, { key: 'delta', label: 'الحركة (غ)', numeric: true }, { key: 'notes', label: 'ملاحظات' },
        ],
        rows: rows.map(row => ({
          businessDate: row.business_date, number: row.number, typeLabel: typeLabels[row.type] || row.type,
          bucketLabel: row.bucket === 'SCRAP' ? 'الكسر' : 'الخالص 24',
          karatLabel: row.bucket === 'SCRAP' ? ('عيار ' + row.karat) : 'عيار 24',
          karat: Number(row.karat),
          delta: (row.delta_mg > 0 ? '+' : '') + grams(row.delta_mg),
          deltaMg: row.delta_mg, operationId: row.operation_id, notes: row.notes || '',
        })),
        melts: melts.map(m => ({
          number: m.number, businessDate: m.business_date, inputMg: m.input_mg, outputMg: m.output_mg, lossMg: m.loss_mg,
          reason: m.reason, karat: Number(m.input_karat ?? 21), input: grams(m.input_mg), output: grams(m.output_mg), loss: grams(m.loss_mg),
        })),
        totals: { scrapInMg: scrapIn, scrapOutMg: scrapOut, scrapBalanceMg: scrapBalance, pureInMg: pureIn, pureOutMg: pureOut, pureBalanceMg: pureBalance, totalLossMg },
        byKarat: [...byKarat.values()].sort((a, b) => a.karat - b.karat),
        scrapByKarat,
        summary: [
          `رصيد الكسر الحالي: ${grams(scrapBalance)} غ`, `رصيد الخالص 24 الحالي: ${grams(pureBalance)} غ`,
          ...scrapByKarat.map(row => `رصيد الكسر عيار ${row.karat}: ${grams(row.mg)} غ`),
          `إجمالي الفاقد في الصهر: ${grams(totalLossMg)} غ`,
        ],
      }
    })
  }

  async function stocktakesReport(actor) {
    requirePermission(actor, 'reports.view')
    return db.read(async q => {
      const sessions = await q.all("SELECT * FROM stocktake_sessions WHERE status IN ('COMPLETED', 'CANCELLED') ORDER BY started_at DESC LIMIT 200")
      const rows = []
      for (const session of sessions) {
        const agg = await q.get(
          `SELECT count(*) AS total, sum(CASE WHEN match_status = 'MATCH' THEN 1 ELSE 0 END) AS matched,
                  sum(CASE WHEN match_status = 'DIFF' THEN 1 ELSE 0 END) AS diffs, sum(CASE WHEN match_status = 'PENDING' THEN 1 ELSE 0 END) AS pending,
                  coalesce(sum(CASE WHEN actual_gross_mg IS NOT NULL THEN (actual_gross_mg - actual_other_mg) - expected_net_mg ELSE 0 END),0) AS diff_net
           FROM stocktake_items WHERE session_id = ?`, [session.id],
        )
        rows.push({
          number: session.number, type: session.type, status: session.status === 'COMPLETED' ? 'مكتملة' : 'ملغاة',
          startedAt: session.started_at, completedAt: session.completed_at || '',
          total: Number(agg.total || 0), matched: Number(agg.matched || 0), differences: Number(agg.diffs || 0), pending: Number(agg.pending || 0),
          diffNet: grams(Number(agg.diff_net || 0)),
        })
      }
      return {
        type: 'stocktakes', title: 'تقرير الجرد', meta: { businessDate: baghdadToday(ctx) },
        columns: [
          { key: 'number', label: 'رقم الجلسة', mono: true }, { key: 'type', label: 'النوع' }, { key: 'status', label: 'الحالة' },
          { key: 'startedAt', label: 'البدء' }, { key: 'completedAt', label: 'الإكمال' }, { key: 'total', label: 'القطع المتوقعة', numeric: true },
          { key: 'matched', label: 'مطابقة', numeric: true }, { key: 'differences', label: 'فروق', numeric: true }, { key: 'pending', label: 'غير ممسوحة', numeric: true }, { key: 'diffNet', label: 'صافي فرق الوزن (غ)', numeric: true },
        ],
        rows, totals: { sessions: rows.length }, summary: [`عدد الجلسات المكتملة/الملغاة: ${rows.length}`],
      }
    })
  }

  async function operationsReport(actor, input = {}) {
    requirePermission(actor, 'reports.view')
    const from = input.from ? String(input.from) : null
    const to = input.to ? String(input.to) : null
    if (from && !isDateText(from)) fail('INVALID_INPUT', 'تاريخ البداية غير صالح', { field: 'from' })
    if (to && !isDateText(to)) fail('INVALID_INPUT', 'تاريخ النهاية غير صالح', { field: 'to' })
    return db.read(async q => {
      const where = ["o.status = 'POSTED'"], params = []
      if (from) { where.push('o.business_date >= ?'); params.push(from) }
      if (to) { where.push('o.business_date <= ?'); params.push(to) }
      const rows = await q.all(
        `SELECT o.id, o.number, o.type, o.business_date, o.posted_at, u.display_name AS by_name, s.name AS supplier_name, o.result_json, o.notes, rev.number AS revoked_by
         FROM operations o JOIN users u ON u.id = o.created_by LEFT JOIN suppliers s ON s.id = o.supplier_id
         LEFT JOIN operations rev ON rev.reversal_of_id = o.id AND rev.status = 'POSTED'
         WHERE ${where.join(' AND ')} ORDER BY o.post_sequence`, params,
      )
      const labels = ctx.operations.TYPE_LABELS
      const out = rows.map(row => {
        let result = null; try { result = row.result_json ? JSON.parse(row.result_json) : null } catch { result = null }
        return {
          number: row.number, typeLabel: labels[row.type] || row.type, businessDate: row.business_date, postedAt: row.posted_at,
          byName: row.by_name, supplierName: row.supplier_name || '', amount: result?.totalIqd ?? result?.feeIqd ?? result?.debt24Mg ?? '',
          status: row.revoked_by ? 'معكوسة بـ ' + row.revoked_by : (row.type === 'REVERSAL' ? 'عكس' : 'نافذة'), notes: row.notes || '', id: row.id,
        }
      })
      return {
        type: 'operations', title: 'سجل العمليات', meta: { from, to, businessDate: baghdadToday(ctx) },
        columns: [
          { key: 'number', label: 'الرقم' }, { key: 'typeLabel', label: 'النوع' }, { key: 'businessDate', label: 'التاريخ' },
          { key: 'byName', label: 'المستخدم' }, { key: 'supplierName', label: 'المورد' }, { key: 'amount', label: 'المبلغ/الوزن' },
          { key: 'status', label: 'الحالة' }, { key: 'notes', label: 'ملاحظات' },
        ],
        rows: out, totals: { count: out.length }, summary: [`عدد العمليات: ${out.length}`],
      }
    })
  }

  // The sales log: one row per sold piece, with the operation details
  // (date, time and the seller) beside the piece data (barcode, category,
  // weight and price). It is the log the shop reads and exports.
  async function salesLogReport(actor, input = {}) {
    if (!can(actor, 'sales.viewOwn') && !can(actor, 'sales.viewAllPrices')) {
      requirePermission(actor, 'sales.viewOwn', 'sales.viewAllPrices')
    }
    const from = input.from ? String(input.from) : null
    const to = input.to ? String(input.to) : null
    if (from && !isDateText(from)) fail('INVALID_INPUT', 'تاريخ البداية غير صالح', { field: 'from' })
    if (to && !isDateText(to)) fail('INVALID_INPUT', 'تاريخ النهاية غير صالح', { field: 'to' })
    if (from && to && from > to) fail('INVALID_INPUT', 'تاريخ البداية بعد تاريخ النهاية', { field: 'from' })
    const seeAll = can(actor, 'sales.viewAllPrices')
    const limit = Math.min(5000, Math.max(1, Number(input.limit) || 1000))
    return db.read(async q => {
      const where = ["o.type = 'SALE'", "o.status = 'POSTED'"], params = []
      if (!seeAll) { where.push('sd.seller_id = ?'); params.push(actor.id) }
      if (from) { where.push('o.business_date >= ?'); params.push(from) }
      if (to) { where.push('o.business_date <= ?'); params.push(to) }
      const rows = await q.all(
        `SELECT o.id AS operation_id, o.number, o.business_date, o.posted_at,
                u.display_name AS seller_name, oi.barcode_snapshot, oi.category_snapshot,
                oi.karat_snapshot, oi.gross_mg, oi.other_mg, oi.net_mg, sp.final_iqd,
                c.name AS customer_name, c.customer_code AS customer_code,
                EXISTS (SELECT 1 FROM operations r WHERE r.reversal_of_id = o.id AND r.status = 'POSTED') AS reversed
         FROM operations o
         JOIN sale_details sd ON sd.operation_id = o.id
         JOIN users u ON u.id = sd.seller_id
         LEFT JOIN customers c ON c.id = sd.customer_id
         JOIN operation_items oi ON oi.operation_id = o.id
         JOIN sale_prices sp ON sp.operation_item_id = oi.id
         WHERE ${where.join(' AND ')}
         ORDER BY o.post_sequence DESC, oi.rowid
         LIMIT ?`, [...params, limit])
      const operations = new Set()
      let totalIqd = 0, totalNetMg = 0
      const items = rows.map(row => {
        operations.add(row.operation_id)
        totalIqd += Number(row.final_iqd)
        totalNetMg += Number(row.net_mg)
        const stamp = baghdadDateTimeParts(row.posted_at)
        return {
          operationId: row.operation_id,
          time: stamp.time, date: stamp.date, number: row.number, sellerName: row.seller_name,
          customerName: row.customer_name || '', customerCode: row.customer_code || '',
          barcode: row.barcode_snapshot, categoryName: row.category_snapshot, karat: Number(row.karat_snapshot),
          net: grams(row.net_mg), gross: grams(row.gross_mg), other: grams(row.other_mg),
          price: formatIqd(row.final_iqd), priceValue: Number(row.final_iqd),
          statusLabel: row.reversed ? 'معكوسة' : 'نافذة', reversed: Boolean(row.reversed),
        }
      })
      return {
        type: 'salesLog', title: 'سجل المبيعات', exportable: true,
        meta: { from, to, businessDate: baghdadToday(ctx), scope: seeAll ? 'all' : 'own' },
        columns: [
          { key: 'time', label: 'الوقت', numeric: true },
          { key: 'date', label: 'التاريخ', numeric: true },
          { key: 'number', label: 'رقم البيع', mono: true },
          { key: 'sellerName', label: 'البائع' },
          { key: 'customerName', label: 'الزبون' },
          { key: 'barcode', label: 'الباركود', mono: true },
          { key: 'categoryName', label: 'الصنف' },
          { key: 'karat', label: 'العيار', numeric: true },
          { key: 'net', label: 'الصافي (غ)', numeric: true },
          { key: 'price', label: 'السعر', numeric: true },
          { key: 'statusLabel', label: 'الحالة' },
        ],
        rows: items,
        totals: { pieces: items.length, operations: operations.size, totalIqd, totalNetMg },
        summary: [
          `عدد العمليات: ${operations.size}`,
          `عدد القطع: ${items.length}`,
          `إجمالي المبيعات: ${formatIqd(totalIqd)}`,
          `إجمالي الوزن الصافي: ${grams(totalNetMg)} غ`,
        ],
      }
    })
  }
  async function generate(actor, input = {}) {
    const type = String(input.report || input.type || '')
    if (type === 'inventory') return inventoryReport(actor, input)
    if (type === 'sales') return salesReport(actor, input)
    if (type === 'salesLog') return salesLogReport(actor, input)
    if (type === 'suppliers') return suppliersReport(actor, input)
    if (type === 'supplierStatement') return supplierStatementReport(actor, input)
    if (type === 'scrap') return scrapReport(actor, input)
    if (type === 'stocktakes') return stocktakesReport(actor, input)
    if (type === 'operations') return operationsReport(actor, input)
    fail('INVALID_INPUT', 'نوع التقرير غير معروف', { field: 'report' })
  }

  async function auditLogs(actor, input = {}) {
    requirePermission(actor, 'audit.view')
    const from = input.from ? String(input.from) : null
    const to = input.to ? String(input.to) : null
    if (from && !isDateText(from)) fail('INVALID_INPUT', 'تاريخ البداية غير صالح', { field: 'from' })
    if (to && !isDateText(to)) fail('INVALID_INPUT', 'تاريخ النهاية غير صالح', { field: 'to' })
    return db.read(async q => {
      const where = ['1=1'], params = []
      if (from) { where.push('a.created_at >= ?'); params.push(from + 'T00:00:00.000Z') }
      if (to) { where.push('a.created_at <= ?'); params.push(to + 'T23:59:59.999Z') }
      if (input.action) { where.push('a.action LIKE ?'); params.push('%' + String(input.action) + '%') }
      if (input.entityType) { where.push('a.entity_type = ?'); params.push(String(input.entityType)) }
      const rows = await q.all(
        `SELECT a.*, u.display_name AS user_name FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
         WHERE ${where.join(' AND ')} ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?`,
        [...params, Math.min(500, Number(input.limit) || 200)],
      )
      return rows.map(row => ({
        id: row.id, createdAt: row.created_at, userId: row.user_id, userName: row.user_name || 'النظام', action: row.action,
        entityType: row.entity_type, entityId: row.entity_id, operationId: row.operation_id, reason: row.reason,
        before: row.before_snapshot ? safeParse(row.before_snapshot) : null, after: row.after_snapshot ? safeParse(row.after_snapshot) : null,
      }))
    })
  }

  function safeParse(text) { try { return JSON.parse(text) } catch { return text } }

  function buildClosingSummary(actor, dashboardData) {
    return {
      businessDate: dashboardData.businessDate,
      available: { count: dashboardData.available.count, netMg: dashboardData.available.netMg, byKarat: dashboardData.available.byKarat },
      scrapMg: dashboardData.scrapMg, pure24Mg: dashboardData.pure24Mg, scrapByKarat: dashboardData.scrapByKarat, totalWithScrapMg: dashboardData.totalWithScrapMg, totalWithPureMg: dashboardData.totalWithPureMg,
      todaySales: dashboardData.todaySales, suppliers: dashboardData.suppliers,
    }
  }

  async function dailyClose(actor, input = {}) {
    requirePermission(actor, 'dashboard.view', 'reports.view')
    return db.tx(async q => {
      const today = baghdadToday(ctx)
      const date = input.businessDate && isDateText(input.businessDate) ? input.businessDate : today
      if (date !== today) fail('INVALID_INPUT', 'الإغلاق اليومي يكون لتاريخ اليوم فقط', { field: 'businessDate' })
      const revision = Number(await q.scalar('SELECT coalesce(max(revision),0)+1 FROM daily_closings WHERE business_date = ?', [date]))
      // Build the summary inside the same transaction from committed figures.
      const available = await q.get(`SELECT count(*) AS count FROM jewelry_items WHERE stock_status = 'AVAILABLE'`)
      const availRows = await q.all(`SELECT karat, count(*) AS count, coalesce(sum(net_weight_mg),0) AS net_mg FROM jewelry_items WHERE stock_status = 'AVAILABLE' GROUP BY karat`)
      const availByKarat = {}
      let availNetMg = 0
      for (const row of availRows) {
        availByKarat[Number(row.karat)] = { count: Number(row.count), weightMg: Number(row.net_mg) }
        availNetMg += Number(row.net_mg)
      }
      const scrapMg = await bucketBalance(q, 'SCRAP'), pure24Mg = await bucketBalance(q, 'PURE24')
      const scrapByKarat = await scrapBalances(q)
      const todaySales = await salesBetween(q, date, date)
      const supplierAgg = await q.all(`SELECT sa.type, coalesce(sum(sl.amount_delta),0) AS balance FROM supplier_accounts sa LEFT JOIN supplier_ledger sl ON sl.account_id = sa.id GROUP BY sa.type`)
      let gold24Mg = 0, feeIqd = 0
      for (const row of supplierAgg) { if (row.type === 'GOLD') gold24Mg = Number(row.balance); else feeIqd = Number(row.balance) }
      const openStocktake = await q.get("SELECT id, number, status FROM stocktake_sessions WHERE open_key = 'OPEN'")
      const drafts = await q.get("SELECT count(*) AS count FROM operations WHERE status = 'DRAFT'")
      const summary = {
        businessDate: date,
        available: { count: Number(available.count), netMg: availNetMg, byKarat: availByKarat },
        scrapMg, pure24Mg, scrapByKarat, totalWithScrapMg: availNetMg + scrapMg, totalWithPureMg: availNetMg + scrapMg + pure24Mg,
        todaySales: { count: todaySales.totals.salesCount, totalIqd: todaySales.totals.totalIqd, totalWeightMg: todaySales.totals.totalWeightMg, byKarat: todaySales.totals.byKarat },
        suppliers: { gold24Mg, feeIqd },
        activeStocktake: openStocktake ? { id: openStocktake.id, number: openStocktake.number, status: openStocktake.status } : null,
        openDrafts: Number(drafts.count), notes: cleanText(input.notes, { max: 300 }),
      }
      const closingId = id(), now = ctx.now().toISOString()
      await q.run('INSERT INTO daily_closings(id, business_date, revision, summary_snapshot, created_by, created_at) VALUES (?,?,?,?,?,?)',
        [closingId, date, revision, JSON.stringify(summary), actor.id, now])
      await audit(q, ctx, { actorId: actor.id, action: 'DAILY_CLOSED', entityType: 'daily_closing', entityId: closingId, after: { businessDate: date, revision } })
      return { id: closingId, businessDate: date, revision, summary, createdBy: actor.displayName || actor.username, createdAt: now }
    })
  }

  async function closings(actor) {
    requirePermission(actor, 'reports.view', 'dashboard.view')
    return db.read(async q => {
      const rows = await q.all('SELECT dc.*, u.display_name AS created_by_name FROM daily_closings dc JOIN users u ON u.id = dc.created_by ORDER BY dc.created_at DESC LIMIT 60')
      return rows.map(row => ({ id: row.id, businessDate: row.business_date, revision: row.revision, summary: safeParse(row.summary_snapshot), createdBy: row.created_by_name, createdAt: row.created_at }))
    })
  }

  return { dashboard, generate, inventoryReport, salesReport, salesLogReport, suppliersReport, supplierStatementReport, scrapReport, stocktakesReport, operationsReport, auditLogs, dailyClose, closings, salesBetween }
}
