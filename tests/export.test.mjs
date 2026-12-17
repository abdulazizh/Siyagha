import { describe, it, expect } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { csvText, xlsxBuffer, pdfHtml } = require(path.join(root, 'infrastructure', 'export.cjs'))
const ExcelJS = require('exceljs')

const report = {
  type: 'salesLog',
  title: 'سجل المبيعات',
  meta: { businessDate: '2026-12-16' },
  columns: [
    { key: 'time', label: 'الوقت' }, { key: 'barcode', label: 'الباركود' }, { key: 'price', label: 'السعر' },
  ],
  rows: [
    { time: '10:44', barcode: 'SG0000001', price: '650,000 د.ع' },
    { time: '11:02', barcode: '=cmd|/c calc', price: '500,000 د.ع' },
  ],
  summary: ['عدد القطع: 2'],
}

describe('report export', () => {
  it('writes a CSV for Excel and neutralises any cell that would run as a formula', () => {
    const csv = csvText(report)
    expect(csv.charCodeAt(0)).toBe(0xFEFF)
    expect(csv.replace(/^\uFEFF/, '').split('\r\n')[0]).toBe('"الوقت","الباركود","السعر"')
    expect(csv).toContain('"10:44","SG0000001","650,000 د.ع"')
    // A leading = would make Excel run the cell; the export prefixes it.
    expect(csv).toContain("'=cmd|/c calc")
    expect(csv).not.toContain(',"=cmd')
  })

  it('writes an Excel sheet that opens again with the header, the rows and the summary', async () => {
    const buffer = await xlsxBuffer(report)
    expect(Buffer.isBuffer(buffer)).toBe(true)
    expect(buffer.subarray(0, 2).toString('latin1')).toBe('PK')
    const book = new ExcelJS.Workbook()
    await book.xlsx.load(buffer)
    const sheet = book.worksheets[0]
    expect(sheet.name).toBe('سجل المبيعات')
    expect(sheet.views[0].rightToLeft).toBe(true)
    expect(sheet.views[0].state).toBe('frozen')
    expect(sheet.getRow(1).values.slice(1)).toEqual(['الوقت', 'الباركود', 'السعر'])
    expect(sheet.getRow(2).values.slice(1)).toEqual(['10:44', 'SG0000001', '650,000 د.ع'])
    // row 4 is the empty spacer, the summary follows it
    expect(sheet.getRow(5).values.slice(1)).toEqual(['عدد القطع: 2'])
  })

  it('writes the A4 page that the printer turns into a PDF', () => {
    const html = pdfHtml(report, { generatedAt: '2026-12-16T12:00:00.000Z', shopName: 'محل الصياغة' })
    expect(html).toContain('<!doctype html>')
    expect(html).toContain('dir="rtl"')
    expect(html).toContain('@page{size:A4')
    expect(html).toContain('سجل المبيعات')
    expect(html).toContain('الباركود')
    expect(html).toContain('SG0000001')
    expect(html).toContain('650,000 د.ع')
  })

  it('prints the shop logo, the summary boxes, the totals row and the numbers from the left', () => {
    const statement = {
      type: 'supplierStatement',
      title: 'كشف حساب المورد — مجوهرات الرافدين',
      meta: { businessDate: '2026-12-16' },
      cards: [{ label: 'رصيد ما قبل الفترة', value: '7 غ ذهب 24', sub: '25,000 د.ع' }],
      columns: [
        { key: 'businessDate', label: 'التاريخ', numeric: true },
        { key: 'movement', label: 'الحركة' },
        { key: 'reference', label: 'المرجع', mono: true },
        { key: 'goldBalance', label: 'رصيد الذهب (غ)', numeric: true },
      ],
      rows: [{ businessDate: '2026-12-16', movement: 'دين استلام (24)', reference: 'REC-000001', goldBalance: '7' }],
      totalsRow: { businessDate: '', movement: 'إجمالي الفترة', reference: '', goldBalance: '7' },
    }
    const logo = 'data:image/png;base64,iVBORw0KGgo='
    const html = pdfHtml(statement, { generatedAt: '2026-12-16T12:00:00.000Z', shopName: 'محل الصياغة', logoDataUrl: logo })
    expect(html).toContain('<img class="logo" src="' + logo + '"')
    expect(html).toContain('رصيد ما قبل الفترة')
    expect(html).toContain('7 غ ذهب 24')
    expect(html).toContain('إجمالي الفترة')
    // The numbers and the dates read from the left, the text from the right.
    expect(html).toContain('class="num"')
    expect(html).toContain('.num{direction:ltr')
    expect(html).toContain('thead{display:table-header-group}')
    // A broken logo never reaches the page.
    const withoutLogo = pdfHtml(statement, { shopName: 'محل الصياغة', logoDataUrl: 'javascript:alert(1)' })
    expect(withoutLogo).not.toContain('<img class="logo"')
  })
})
