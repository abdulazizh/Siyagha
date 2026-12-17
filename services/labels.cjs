'use strict'
const { id, requirePermission, can, fail, cleanText, audit } = require('./helpers.cjs')
const { normalize, PRESETS, elementFits, ELEMENT_LABELS } = require('../core/labels.cjs')
const { grams } = require('../core/gold.cjs')
const { getSetting } = require('./helpers.cjs')

module.exports = function createLabels(ctx) {
  const { db } = ctx
  const STATUSES = ['QUEUED', 'SENT', 'CONFIRMED', 'FAILED', 'UNKNOWN']

  async function mapTemplate(q, row) {
    let spec = null
    try { spec = JSON.parse(row.layout_spec) } catch { spec = null }
    return {
      id: row.id, name: row.name, baseTemplateId: row.base_template_id, widthMm: row.width_mm, heightMm: row.height_mm,
      tailMm: row.tail_mm, faceCount: row.face_count, isDefault: Boolean(row.is_default), active: Boolean(row.active),
      version: Number(row.version), layoutSpec: spec, createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  async function listTemplates(actor) {
    requirePermission(actor, 'labels.print', 'inventory.view', 'identity.manage', 'receipt.post')
    return db.read(async q => {
      const rows = await q.all('SELECT * FROM label_templates WHERE active = 1 ORDER BY is_default DESC, name')
      return { presets: PRESETS, templates: await Promise.all(rows.map(row => mapTemplate(q, row))) }
    })
  }

  async function saveTemplate(actor, input = {}) {
    requirePermission(actor, 'identity.manage')
    const normalized = normalize({
      baseTemplateId: input.baseTemplateId, name: input.name, widthMm: input.widthMm, heightMm: input.heightMm,
      tailMm: input.tailMm, faceCount: input.faceCount, fields: input.fields, elements: input.elements,
    })
    const setDefault = Boolean(input.setDefault)
    return db.tx(async q => {
      const now = ctx.now().toISOString()
      let templateId = input.id || null
      let version = 1
      if (templateId) {
        const existing = await q.get('SELECT * FROM label_templates WHERE id = ?', [templateId])
        if (!existing) fail('NOT_FOUND', 'التصميم غير موجود', { field: 'id' })
        if (input.version !== undefined && Number(input.version) !== Number(existing.version)) {
          fail('STALE_VERSION', 'تغيّر التصميم منذ فتحه. أعد فتحه وراجع التعديل.', { field: 'version' })
        }
        version = Number(existing.version) + 1
        await q.run(
          `UPDATE label_templates SET name = ?, base_template_id = ?, width_mm = ?, height_mm = ?, tail_mm = ?, face_count = ?, layout_spec = ?, version = ?, updated_at = ? WHERE id = ?`,
          [normalized.name, normalized.baseTemplateId, normalized.widthMm, normalized.heightMm, normalized.tailMm, normalized.faceCount, JSON.stringify(normalized), version, now, templateId],
        )
        await audit(q, ctx, { actorId: actor.id, action: 'LABEL_TEMPLATE_UPDATED', entityType: 'label_template', entityId: templateId, before: { name: existing.name, widthMm: existing.width_mm, heightMm: existing.height_mm, tailMm: existing.tail_mm, version: existing.version }, after: { ...normalized, version } })
      } else {
        templateId = 'tpl_' + id().slice(0, 8)
        await q.run(
          `INSERT INTO label_templates(id, name, base_template_id, width_mm, height_mm, tail_mm, face_count, layout_spec, version, is_default, active, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,1,0,1,?,?)`,
          [templateId, normalized.name, normalized.baseTemplateId, normalized.widthMm, normalized.heightMm, normalized.tailMm, normalized.faceCount, JSON.stringify(normalized), now, now],
        )
        await audit(q, ctx, { actorId: actor.id, action: 'LABEL_TEMPLATE_CREATED', entityType: 'label_template', entityId: templateId, after: normalized })
      }
      if (setDefault) {
        await q.run('UPDATE label_templates SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END', [templateId])
        await audit(q, ctx, { actorId: actor.id, action: 'LABEL_TEMPLATE_DEFAULT', entityType: 'label_template', entityId: templateId })
      }
      const row = await q.get('SELECT * FROM label_templates WHERE id = ?', [templateId])
      return mapTemplate(q, row)
    })
  }

  async function setDefault(actor, input = {}) {
    requirePermission(actor, 'identity.manage')
    return db.tx(async q => {
      const row = await q.get('SELECT * FROM label_templates WHERE id = ? AND active = 1', [input.id])
      if (!row) fail('NOT_FOUND', 'التصميم غير موجود', { field: 'id' })
      await q.run('UPDATE label_templates SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END', [row.id])
      await audit(q, ctx, { actorId: actor.id, action: 'LABEL_TEMPLATE_DEFAULT', entityType: 'label_template', entityId: row.id })
      return { id: row.id, isDefault: true }
    })
  }

  async function deleteTemplate(actor, input = {}) {
    requirePermission(actor, 'identity.manage')
    return db.tx(async q => {
      const row = await q.get('SELECT * FROM label_templates WHERE id = ? AND active = 1', [input.id])
      if (!row) fail('NOT_FOUND', 'التصميم غير موجود', { field: 'id' })
      if (row.is_default) fail('DEPENDENCY_EXISTS', 'لا يمكن حذف التصميم الافتراضي. عيّن تصميماً آخر افتراضياً أولاً.')
      await q.run('UPDATE label_templates SET active = 0, updated_at = ? WHERE id = ?', [ctx.now().toISOString(), row.id])
      await audit(q, ctx, { actorId: actor.id, action: 'LABEL_TEMPLATE_DELETED', entityType: 'label_template', entityId: row.id, before: { name: row.name } })
      return true
    })
  }

  async function createPrintBatch(actor, input = {}) {
    requirePermission(actor, 'labels.print')
    const ids = [...new Set((Array.isArray(input.itemIds) ? input.itemIds : []).map(String).filter(Boolean))]
    if (!ids.length) fail('INVALID_INPUT', 'اختر قطعة واحدة على الأقل للطباعة', { field: 'itemIds' })
    if (ids.length > 500) fail('INVALID_INPUT', 'الحد الأقصى 500 ملصق في المهمة الواحدة', { field: 'itemIds' })
    const copies = Math.min(20, Math.max(1, Number(input.copies) || 1))
    return db.tx(async q => {
      let template
      if (input.templateId) {
        const row = await q.get('SELECT * FROM label_templates WHERE id = ? AND active = 1', [String(input.templateId)])
        if (!row) fail('NOT_FOUND', 'قالب الملصق غير موجود', { field: 'templateId' })
        template = await mapTemplate(q, row)
      } else {
        const row = await q.get('SELECT * FROM label_templates WHERE active = 1 ORDER BY is_default DESC, name LIMIT 1')
        if (!row) fail('NOT_FOUND', 'لا يوجد قالب ملصق فعال')
        template = await mapTemplate(q, row)
      }
      const shopName = await getSetting(q, 'shop_name', 'محل الصياغة')
      const shopLogo = await getSetting(q, 'logo_data_url', '')
      const now = ctx.now().toISOString()
      const batchId = id()
      await q.run('INSERT INTO print_batches(id, template_id, template_version, layout_snapshot, printer_name, created_by, created_at) VALUES (?,?,?,?,?,?,?)',
        [batchId, template.id, template.version, JSON.stringify(template.layoutSpec), cleanText(input.printerName, { max: 120 }), actor.id, now])
      const jobs = []
      for (const itemId of ids) {
        const item = await q.get(
          `SELECT ji.*, c.name AS category_name, (SELECT ib.value FROM item_barcodes ib WHERE ib.item_id = ji.id AND ib.type = 'INTERNAL' AND ib.active = 1 LIMIT 1) AS internal_barcode
           FROM jewelry_items ji JOIN categories c ON c.id = ji.category_id WHERE ji.id = ?`, [itemId],
        )
        if (!item) fail('NOT_FOUND', 'القطعة غير موجودة', { field: 'itemIds', details: { itemId } })
        const barcode = item.internal_barcode || item.item_code
        // LBL-006: before a bulk print every element is re-checked with this
        // piece's own data. A field that does not fit blocks the print and
        // names the piece and the field; the barcode is never cut and the
        // piece data is never changed to make it fit.
        const elements = Array.isArray(template.layoutSpec && template.layoutSpec.elements) ? template.layoutSpec.elements : []
        if (elements.length) {
          const check = {
            shopName, categoryName: item.category_name, karat: item.karat,
            net: grams(item.net_weight_mg), gross: grams(item.gross_weight_mg), barcode,
          }
          for (const element of elements) {
            if (element.visible === false) continue
            const fit = elementFits(element, check)
            if (!fit.fits) {
              fail('INVALID_INPUT', 'لا يتسع العنصر «' + (ELEMENT_LABELS[element.key] || element.key) + '» لنص القطعة ' + item.item_code, {
                field: 'itemIds',
                details: { itemCode: item.item_code, itemId: item.id, element: element.key, lines: fit.lines },
              })
            }
          }
        }
        const payload = {
          shopName, logoDataUrl: shopLogo || null, barcode, itemCode: item.item_code, categoryName: item.category_name,
          karat: item.karat, net: grams(item.net_weight_mg), gross: grams(item.gross_weight_mg), other: grams(item.other_weight_mg),
          netMg: item.net_weight_mg, grossMg: item.gross_weight_mg, otherMg: item.other_weight_mg, layout: template.layoutSpec, copies,
        }
        const jobId = id()
        await q.run(
          'INSERT INTO print_jobs(id, batch_id, item_id, barcode_snapshot, label_payload_snapshot, copies, status) VALUES (?,?,?,?,?,?,?)',
          [jobId, batchId, item.id, barcode, JSON.stringify(payload), copies, 'QUEUED'],
        )
        jobs.push({ id: jobId, itemId: item.id, itemCode: item.item_code, barcode, copies, status: 'QUEUED', payload })
      }
      await audit(q, ctx, { actorId: actor.id, action: 'PRINT_BATCH_CREATED', entityType: 'print_batch', entityId: batchId, after: { templateId: template.id, templateVersion: template.version, count: jobs.length, copies, itemIds: ids } })
      return { batchId, template, shopName, jobs, createdAt: now }
    })
  }

  async function listBatches(actor, input = {}) {
    requirePermission(actor, 'labels.print', 'identity.manage')
    return db.read(async q => {
      const rows = await q.all(
        `SELECT pb.*, u.display_name AS created_by_name, (SELECT count(*) FROM print_jobs pj WHERE pj.batch_id = pb.id) AS job_count
         FROM print_batches pb JOIN users u ON u.id = pb.created_by ORDER BY pb.created_at DESC LIMIT ?`, [Math.min(200, Number(input.limit) || 50)],
      )
      return rows.map(row => ({
        id: row.id, templateId: row.template_id, templateVersion: row.template_version, printerName: row.printer_name,
        createdByName: row.created_by_name, createdAt: row.created_at, jobCount: Number(row.job_count),
      }))
    })
  }

  async function updateJobStatus(actor, input = {}) {
    requirePermission(actor, 'labels.print')
    const status = String(input.status || '')
    if (!STATUSES.includes(status)) fail('INVALID_INPUT', 'حالة الطباعة غير صالحة', { field: 'status' })
    return db.tx(async q => {
      const job = await q.get('SELECT * FROM print_jobs WHERE id = ?', [input.jobId])
      if (!job) fail('NOT_FOUND', 'مهمة الطباعة غير موجودة', { field: 'jobId' })
      const now = ctx.now().toISOString()
      await q.run('UPDATE print_jobs SET status = ?, sent_at = CASE WHEN ? = ? THEN ? ELSE sent_at END, confirmed_at = CASE WHEN ? = ? THEN ? ELSE confirmed_at END, error_code = ? WHERE id = ?',
        [status, status, 'SENT', now, status, 'CONFIRMED', now, cleanText(input.errorCode, { max: 80 }), job.id])
      return { id: job.id, status }
    })
  }

  async function getBatch(actor, input = {}) {
    requirePermission(actor, 'labels.print', 'identity.manage')
    return db.read(async q => {
      const batch = await q.get('SELECT * FROM print_batches WHERE id = ?', [input.batchId])
      if (!batch) fail('NOT_FOUND', 'مهمة الطباعة غير موجودة', { field: 'batchId' })
      const jobs = await q.all('SELECT * FROM print_jobs WHERE batch_id = ? ORDER BY rowid', [batch.id])
      return {
        id: batch.id, templateId: batch.template_id, templateVersion: batch.template_version, printerName: batch.printer_name,
        createdAt: batch.created_at, jobs: jobs.map(job => ({
          id: job.id, itemId: job.item_id, barcode: job.barcode_snapshot, copies: job.copies, status: job.status,
          sentAt: job.sent_at, confirmedAt: job.confirmed_at, errorCode: job.error_code, payload: JSON.parse(job.label_payload_snapshot),
        })),
      }
    })
  }

  return { listTemplates, saveTemplate, setDefault, deleteTemplate, createPrintBatch, listBatches, updateJobStatus, getBatch }
}
