import { describe, it, expect, afterEach } from 'vitest'
import JSZip from 'jszip'
import { makeHarness, addSupplier, receive, key, expectCode } from './helpers.mjs'
import { renderInvoiceDocx, extractText, hasInvoiceToken } from '../infrastructure/wordInvoice.cjs'
import { normalizeSpec, renderInvoice, sampleData, PRESETS } from '../core/invoice.cjs'

const harnesses = []
async function harness() { const h = await makeHarness(); harnesses.push(h); return h }
afterEach(async () => { while (harnesses.length) await harnesses.pop().close() })

// مستند Word أدنى صالح يحمل رموز الفاتورة — بعضها مقسوم على أكثر من run
// كما يفعل Word فعلياً عند الكتابة حول الرمز.
async function templateDocx({ splitRuns = true } = {}) {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>')
  const numberRuns = splitRuns
    ? '<w:r><w:t xml:space="preserve">فاتورة رقم {{</w:t></w:r><w:r><w:t>number}}</w:t></w:r>'
    : '<w:r><w:t>فاتورة رقم {{number}}</w:t></w:r>'
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>{{shop}}</w:t></w:r></w:p>
<w:p>${numberRuns}</w:p>
<w:p><w:r><w:t>المبلغ: {{total}} — {{amount_words}}</w:t></w:r></w:p>
<w:p><w:r><w:t>{{items}}</w:t></w:r></w:p>
<w:p><w:r><w:t>{{totals}}</w:t></w:r></w:p>
<w:p><w:r><w:t>{{karat_summary}}</w:t></w:r></w:p>
<w:p><w:r><w:t>الزبون: {{customer}}</w:t></w:r></w:p>
<w:sectPr/></w:body></w:document>`)
  return zip.generateAsync({ type: 'nodebuffer' })
}

async function unzip(buffer) {
  const zip = await JSZip.loadAsync(buffer)
  return zip.file('word/document.xml').async('string')
}

describe('Word invoice renderer', () => {
  it('يستبدل الرموز المقسومة على عدة runs ويبني الجداول', async () => {
    const html = await unzip(await renderInvoiceDocx(await templateDocx(), sampleData()))
    expect(html).toContain('فاتورة رقم S-000123')
    expect(html).toContain('صياغة الأمانة')
    expect(html).toContain('أحمد كاظم')
    expect(html).toContain('مليونان وثمانمائة وخمسون ألف دينار عراقي')
    // جدول القطع
    expect(html).toContain('<w:tbl')
    expect(html).toContain('السعر النهائي')
    expect(html).toContain('خاتم')
    // صندوق الإجماليات وملخص العيارات
    expect(html).toContain('المبلغ الإجمالي')
    expect(html).toContain('عيار 21')
    // لا رموز متبقية
    expect(html).not.toMatch(/\{\{[a-z_]+\}\}/)
  })

  it('يحصّن النصوص المعادية في XML', async () => {
    const docx = await templateDocx()
    const hostile = sampleData({ shopName: 'محل <script>x</script> & "خطر"', items: [{ itemCode: 'A<&>1', categoryName: 'خاتم <b>مطعون</b>', karat: 21, grossMg: 1000, otherMg: 0, netMg: 1000, finalIqd: 50000 }] })
    const html = await unzip(await renderInvoiceDocx(docx, hostile))
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<b>مطعون</b>')
    expect(html).toContain('&amp;')
  })

  it('extractText يجمع نص المستند وhasInvoiceToken يتحقق من الرموز', async () => {
    const text = await extractText(await templateDocx())
    expect(hasInvoiceToken(text)).toBe(true)
    expect(text).toContain('{{shop}}')
    const plain = await extractText(await templateDocx({ splitRuns: false }).then(async buf => {
      // مستند بلا رموز
      const zip = new JSZip()
      zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
      zip.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>فاتورة عادية</w:t></w:r></w:p></w:body></w:document>')
      return zip.generateAsync({ type: 'nodebuffer' })
    }))
    expect(hasInvoiceToken(plain)).toBe(false)
  })
})

describe('invoice service — قوالب Word', () => {
  it('يرفع قالب docx ويطبع به بيعاً حقيقياً كتنزيل', async () => {
    const h = await harness()
    const { app } = h
    const owner = await h.setupOwner()
    const supplier = await addSupplier(app, owner)
    const rec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '5.500', other: '0.500' }] })
    const sale = await app.sales.post(owner, { key: key(), lines: [{ itemId: rec.result.items[0].id, finalIqd: 1250000 }] })

    const docx = await templateDocx()
    const saved = await app.invoices.uploadTemplate(owner, { name: 'وورد المحل', docx: docx.toString('base64'), docxName: 'قالب.docx' })
    expect(saved.kind).toBe('DOCX')
    expect(saved.docxBytes).toBeGreaterThan(100)

    // القائمة لا تُسررب بايتات الملف
    const list = await app.invoices.listTemplates(owner, {})
    const listed = list.find(t => t.id === saved.id)
    expect(listed.spec.docx).toBeUndefined()
    expect(listed.docxBytes).toBeGreaterThan(100)

    // المعاينة تصف القالب دون HTML
    const preview = await app.invoices.render(owner, { saleId: sale.saleId, templateId: saved.id, preview: true })
    expect(preview.docx).toBe(true)
    expect(preview.number).toBe(sale.number)

    // الطباعة الحقيقية تنزّل ملف Word ببيانات البيع
    const res = await app.invoices.render(owner, { saleId: sale.saleId, templateId: saved.id })
    expect(res.format).toBe('docx')
    expect(res.download).toBeTruthy()
    expect(res.filePath).toMatch(/^فاتورة-.*\.docx$/)
    const html = await unzip(Buffer.from(res.download, 'base64'))
    expect(html).toContain(sale.number)
    expect(html).toContain('خاتم')
    expect(html).not.toMatch(/\{\{[a-z_]+\}\}/)

    // عينة ببيانات تجريبية
    const sample = await app.invoices.sample(owner, { templateId: saved.id })
    expect(sample.download).toBeTruthy()
  })

  it('يرفض ملف Word بلا رموز وغير المالك', async () => {
    const h = await harness()
    const { app } = h
    const owner = await h.setupOwner()
    const seller = (await h.createUser(owner, { username: 'sale', displayName: 'بائع', roleIds: ['role_seller'] })).actor
    const zip = new JSZip()
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
    zip.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>لا رموز هنا</w:t></w:r></w:p></w:body></w:document>')
    const bytes = await zip.generateAsync({ type: 'nodebuffer' })
    await expectCode(app.invoices.uploadTemplate(owner, { name: 'بلا رموز', docx: bytes.toString('base64') }), 'INVALID_INPUT')
    const good = await templateDocx()
    await expectCode(app.invoices.uploadTemplate(seller, { name: 'بائع يرفع', docx: good.toString('base64') }), 'FORBIDDEN')
  })
})

describe('core/invoice — تفقيط وإعدادات مسبقة', () => {
  it('خيار showAmountWords يضيف المبلغ كتابةً إلى الفاتورة المصممة', () => {
    const withWords = renderInvoice({ kind: 'DESIGN', spec: { showAmountWords: true } }, sampleData())
    expect(withWords).toContain('المبلغ كتابةً')
    expect(withWords).toContain('مليونان وثمانمائة وخمسون ألف دينار عراقي')
    const without = renderInvoice({ kind: 'DESIGN', spec: {} }, sampleData())
    expect(without).not.toContain('المبلغ كتابةً')
  })

  it('رمز {{amount_words}} متاح لقوالب HTML المرفوعة', () => {
    const html = renderInvoice({ kind: 'HTML', spec: { html: '<p>المبلغ كتابةً: {{amount_words}}</p>' } }, sampleData())
    expect(html).toContain('مليونان وثمانمائة وخمسون ألف دينار عراقي')
    expect(html).not.toContain('{{amount_words}}')
  })

  it('normalizeSpec يقبل الهوامش ويضبطها والإعدادات المسبقة سليمة', () => {
    expect(normalizeSpec({ marginMm: 2 }).marginMm).toBe(4)
    expect(normalizeSpec({ marginMm: 30 }).marginMm).toBe(18)
    expect(normalizeSpec({}).marginMm).toBe(null)
    for (const preset of Object.values(PRESETS)) {
      const spec = normalizeSpec(preset)
      expect(spec.name).toBeTruthy()
      expect(spec.paper).toMatch(/^(a4|a5|roll80)$/)
    }
    expect(normalizeSpec(PRESETS.official).showAmountWords).toBe(true)
    // قالب قديم بلا showAmountWords يبقى مطبوعاً كما كان
    expect(normalizeSpec({}).showAmountWords).toBe(false)
  })
})
