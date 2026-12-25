'use strict'
const { id, requirePermission, can, fail, cleanText, audit, getSetting } = require('./helpers.cjs')
const { normalizeSpec, sanitizeUploadedHtml, hasKnownToken, renderInvoice, sampleData } = require('../core/invoice.cjs')
const { renderInvoiceDocx, extractText, hasInvoiceToken } = require('../infrastructure/wordInvoice.cjs')
const { baghdadDateTimeParts } = require('../core/dates.cjs')

// Customer invoices: the template registry (designer specs + uploaded HTML
// files) and the renderer that turns a posted sale into the printable
// invoice. Printing an invoice is allowed for whoever may already see that
// sale (the seller who posted it or the owner); designing, uploading and
// choosing the default template stay with the owner (identity.manage).

module.exports = function createInvoices(ctx) {
  const { db } = ctx

  function mapTemplate(row) {
    let spec = null
    try { spec = JSON.parse(row.spec) } catch { spec = null }
    return {
      id: row.id, name: row.name, kind: row.kind, version: Number(row.version),
      isDefault: Boolean(row.is_default), active: Boolean(row.active),
      spec, createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  // The public shape that travels to the screens: a Word template reports the
  // size of its file, never the bytes themselves.
  function publicTemplate(template) {
    if (template.kind !== 'DOCX') return template
    const bytes = template.spec && template.spec.docx ? Buffer.byteLength(String(template.spec.docx), 'base64') : 0
    return { ...template, spec: { docxName: (template.spec && template.spec.docxName) || '' }, docxBytes: bytes }
  }

  function paperOf(template) {
    if (template.kind === 'HTML') return null
    return (template.spec && template.spec.paper) || 'a5'
  }

  async function loadTemplate(q, templateId) {
    const row = templateId
      ? await q.get('SELECT * FROM invoice_templates WHERE id = ? AND active = 1', [String(templateId)])
      : await q.get('SELECT * FROM invoice_templates WHERE active = 1 ORDER BY is_default DESC, name LIMIT 1')
    if (!row) fail('NOT_FOUND', templateId ? 'قالب الفاتورة غير موجود' : 'لا يوجد قالب فاتورة. أنشئ قالباً من شاشة الفواتير.', { field: 'templateId' })
    return mapTemplate(row)
  }

  async function listTemplates(actor) {
    requirePermission(actor, 'sales.viewOwn', 'sales.viewAllPrices', 'identity.manage')
    return db.read(async q => {
      const rows = await q.all('SELECT * FROM invoice_templates WHERE active = 1 ORDER BY is_default DESC, name')
      return rows.map(row => publicTemplate(mapTemplate(row)))
    })
  }

  async function saveTemplate(actor, input = {}) {
    requirePermission(actor, 'identity.manage')
    const spec = normalizeSpec({ ...(input.spec || {}), name: input.name || (input.spec && input.spec.name) })
    const setDefault = Boolean(input.setDefault)
    return db.tx(async q => {
      const now = ctx.now().toISOString()
      let templateId = input.id || null
      let version = 1
      if (templateId) {
        const existing = await q.get('SELECT * FROM invoice_templates WHERE id = ?', [templateId])
        if (!existing) fail('NOT_FOUND', 'القالب غير موجود', { field: 'id' })
        if (existing.kind !== 'DESIGN') fail('INVALID_INPUT', 'القوالب المرفوعة تُعدل برفع نسخة جديدة منها', { field: 'id' })
        if (input.version !== undefined && Number(input.version) !== Number(existing.version)) {
          fail('STALE_VERSION', 'تغيّر القالب منذ فتحه. أعد فتحه وراجع التعديل.', { field: 'version' })
        }
        version = Number(existing.version) + 1
        await q.run('UPDATE invoice_templates SET name = ?, spec = ?, version = ?, updated_at = ? WHERE id = ?', [spec.name, JSON.stringify(spec), version, now, templateId])
        await audit(q, ctx, { actorId: actor.id, action: 'INVOICE_TEMPLATE_UPDATED', entityType: 'invoice_template', entityId: templateId, before: { name: existing.name, version: existing.version }, after: { ...spec, version } })
      } else {
        templateId = 'inv_' + id().slice(0, 8)
        await q.run('INSERT INTO invoice_templates(id, name, kind, spec, version, is_default, active, created_at, updated_at) VALUES (?,?,?,?,1,0,1,?,?)', [templateId, spec.name, 'DESIGN', JSON.stringify(spec), now, now])
        await audit(q, ctx, { actorId: actor.id, action: 'INVOICE_TEMPLATE_CREATED', entityType: 'invoice_template', entityId: templateId, after: spec })
      }
      if (setDefault) {
        await q.run('UPDATE invoice_templates SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END', [templateId])
        await audit(q, ctx, { actorId: actor.id, action: 'INVOICE_TEMPLATE_DEFAULT', entityType: 'invoice_template', entityId: templateId })
      }
      const row = await q.get('SELECT * FROM invoice_templates WHERE id = ?', [templateId])
      return mapTemplate(row)
    })
  }

  async function uploadTemplate(actor, input = {}) {
    requirePermission(actor, 'identity.manage')
    const name = cleanText(input.name, { max: 60 })
    if (!name) fail('INVALID_INPUT', 'أدخل اسم القالب', { field: 'name' })
    // A Word template: keep the bytes as uploaded after checking it really
    // carries at least one invoice token.
    if (input.docx) {
      const bytes = Buffer.from(String(input.docx), 'base64')
      if (!bytes.length || bytes.length > 1536 * 1024) fail('INVALID_INPUT', 'حجم قالب Word يجب أن يكون بين 1 بايت و 1.5 ميغابايت', { field: 'docx' })
      let text = ''
      try { text = await extractText(bytes) } catch { fail('INVALID_INPUT', 'تعذّرت قراءة ملف Word — تأكد أنه مستند ‎.docx‎ سليم', { field: 'docx' }) }
      if (!hasInvoiceToken(text)) fail('INVALID_INPUT', 'قالب الفاتورة يجب أن يحتوي رمزاً واحداً على الأقل مثل {{items}} أو {{total}}', { field: 'docx' })
      return db.tx(async q => {
        const now = ctx.now().toISOString()
        const templateId = 'inv_' + id().slice(0, 8)
        await q.run('INSERT INTO invoice_templates(id, name, kind, spec, version, is_default, active, created_at, updated_at) VALUES (?,?,?,?,1,0,1,?,?)', [templateId, name, 'DOCX', JSON.stringify({ docx: String(input.docx), docxName: String(input.docxName || '') }), now, now])
        await audit(q, ctx, { actorId: actor.id, action: 'INVOICE_TEMPLATE_UPLOADED', entityType: 'invoice_template', entityId: templateId, after: { name, kind: 'DOCX', bytes: bytes.length } })
        if (input.setDefault) {
          await q.run('UPDATE invoice_templates SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END', [templateId])
          await audit(q, ctx, { actorId: actor.id, action: 'INVOICE_TEMPLATE_DEFAULT', entityType: 'invoice_template', entityId: templateId })
        }
        const row = await q.get('SELECT * FROM invoice_templates WHERE id = ?', [templateId])
        return publicTemplate(mapTemplate(row))
      })
    }
    const html = sanitizeUploadedHtml(input.html)
    if (!hasKnownToken(html)) fail('INVALID_INPUT', 'قالب الفاتورة يجب أن يحتوي رمزاً واحداً على الأقل مثل {{items}} أو {{total}}', { field: 'html' })
    return db.tx(async q => {
      const now = ctx.now().toISOString()
      const templateId = 'inv_' + id().slice(0, 8)
      await q.run('INSERT INTO invoice_templates(id, name, kind, spec, version, is_default, active, created_at, updated_at) VALUES (?,?,?,?,1,0,1,?,?)', [templateId, name, 'HTML', JSON.stringify({ html }), now, now])
      await audit(q, ctx, { actorId: actor.id, action: 'INVOICE_TEMPLATE_UPLOADED', entityType: 'invoice_template', entityId: templateId, after: { name, bytes: Buffer.byteLength(html, 'utf8') } })
      if (input.setDefault) {
        await q.run('UPDATE invoice_templates SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END', [templateId])
        await audit(q, ctx, { actorId: actor.id, action: 'INVOICE_TEMPLATE_DEFAULT', entityType: 'invoice_template', entityId: templateId })
      }
      const row = await q.get('SELECT * FROM invoice_templates WHERE id = ?', [templateId])
      return mapTemplate(row)
    })
  }

  async function setDefault(actor, input = {}) {
    requirePermission(actor, 'identity.manage')
    return db.tx(async q => {
      const row = await q.get('SELECT * FROM invoice_templates WHERE id = ? AND active = 1', [String(input.id || '')])
      if (!row) fail('NOT_FOUND', 'قالب الفاتورة غير موجود', { field: 'id' })
      await q.run('UPDATE invoice_templates SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END', [row.id])
      await audit(q, ctx, { actorId: actor.id, action: 'INVOICE_TEMPLATE_DEFAULT', entityType: 'invoice_template', entityId: row.id })
      return { id: row.id, isDefault: true }
    })
  }

  async function deleteTemplate(actor, input = {}) {
    requirePermission(actor, 'identity.manage')
    return db.tx(async q => {
      const row = await q.get('SELECT * FROM invoice_templates WHERE id = ? AND active = 1', [String(input.id || '')])
      if (!row) fail('NOT_FOUND', 'قالب الفاتورة غير موجود', { field: 'id' })
      if (row.is_default) fail('DEPENDENCY_EXISTS', 'لا يمكن حذف القالب الافتراضي. عيّن قالباً آخر افتراضياً أولاً.')
      await q.run('UPDATE invoice_templates SET active = 0, updated_at = ? WHERE id = ?', [ctx.now().toISOString(), row.id])
      await audit(q, ctx, { actorId: actor.id, action: 'INVOICE_TEMPLATE_DELETED', entityType: 'invoice_template', entityId: row.id, before: { name: row.name, kind: row.kind } })
      return true
    })
  }

  async function identity(q) {
    return {
      shopName: await getSetting(q, 'shop_name', 'محل الصياغة'),
      logoDataUrl: await getSetting(q, 'logo_data_url', ''),
    }
  }

  // The render data of a posted sale (the sale shape of services/sales.cjs).
  function dataOf(sale, shopIdentity) {
    const stamp = baghdadDateTimeParts(sale.postedAt)
    return {
      shopName: shopIdentity.shopName,
      logoDataUrl: shopIdentity.logoDataUrl,
      number: sale.number,
      date: sale.businessDate || stamp.date,
      time: stamp.time,
      sellerName: sale.sellerName || '',
      customer: sale.customer ? { name: sale.customer.name, code: sale.customer.code, phone: sale.customer.phone } : null,
      items: sale.items || [],
      count: sale.count,
      totalIqd: sale.totalIqd,
      totalWeightMg: sale.totalWeightMg,
      byKarat: sale.byKarat || {},
      notes: sale.notes || '',
      currency: sale.currency || 'IQD',
    }
  }

  // Renders the invoice of a posted sale with the chosen (or the default)
  // template. `preview` returns the same HTML for the on-screen iframe without
  // opening the print dialog and without auditing a print. A Word template
  // has no on-screen page: the preview describes it and the real render
  // downloads the filled ‎.docx‎ instead.
  async function render(actor, input = {}) {
    const saleId = String(input.saleId || input.id || '')
    if (!saleId) fail('INVALID_INPUT', 'اختر عملية البيع', { field: 'saleId' })
    // sales.get enforces the seller-owns-his-sale rule for us.
    const sale = await ctx.sales.get(actor, { id: saleId })
    if (input.preview) {
      return db.read(async q => {
        const template = await loadTemplate(q, input.templateId)
        if (template.kind === 'DOCX') {
          return { docx: true, templateName: template.name, number: sale.number }
        }
        const html = renderInvoice(template, dataOf(sale, await identity(q)))
        return { html, paper: paperOf(template), templateName: template.name, number: sale.number }
      })
    }
    return db.tx(async q => {
      const template = await loadTemplate(q, input.templateId)
      if (template.kind === 'DOCX') {
        const bytes = Buffer.from(String((template.spec && template.spec.docx) || ''), 'base64')
        const docx = await renderInvoiceDocx(bytes, dataOf(sale, await identity(q)))
        await audit(q, ctx, { actorId: actor.id, action: 'INVOICE_PRINTED', entityType: 'operation', entityId: sale.id, operationId: sale.id, after: { templateId: template.id, templateName: template.name, number: sale.number, format: 'docx' } })
        return { download: docx.toString('base64'), format: 'docx', filePath: `فاتورة-${sale.number}.docx`, templateName: template.name, number: sale.number }
      }
      const html = renderInvoice(template, dataOf(sale, await identity(q)))
      await audit(q, ctx, { actorId: actor.id, action: 'INVOICE_PRINTED', entityType: 'operation', entityId: sale.id, operationId: sale.id, after: { templateId: template.id, templateName: template.name, number: sale.number } })
      return { printHtml: html, format: 'pdf', filePath: `فاتورة-${sale.number}.pdf`, templateName: template.name, number: sale.number }
    })
  }

  // The designer preview: renders the in-progress spec (or any saved
  // template) with sample data — no database write happens here.
  async function preview(actor, input = {}) {
    requirePermission(actor, 'identity.manage')
    return db.read(async q => {
      let template
      if (input.spec) template = { kind: 'DESIGN', spec: normalizeSpec(input.spec) }
      else template = await loadTemplate(q, input.templateId)
      const data = sampleData(await identity(q))
      const html = renderInvoice(template, data)
      return { html, spec: template.spec, paper: paperOf(template), templateName: template.name }
    })
  }

  // A Word sample with demo data: downloads the filled ‎.docx‎ so the owner
  // can check the template in Word before making it the default.
  async function sample(actor, input = {}) {
    requirePermission(actor, 'identity.manage')
    return db.read(async q => {
      const template = await loadTemplate(q, input.templateId)
      if (template.kind !== 'DOCX') fail('INVALID_INPUT', 'العينة متاحة لقوالب Word المرفوعة', { field: 'templateId' })
      const bytes = Buffer.from(String((template.spec && template.spec.docx) || ''), 'base64')
      const docx = await renderInvoiceDocx(bytes, sampleData(await identity(q)))
      const fileName = `عينة-${template.name}.docx`.replace(/\s+/g, '-')
      return { download: docx.toString('base64'), format: 'docx', filePath: fileName, templateName: template.name }
    })
  }

  return { listTemplates, saveTemplate, uploadTemplate, setDefault, deleteTemplate, render, preview, sample }
}
