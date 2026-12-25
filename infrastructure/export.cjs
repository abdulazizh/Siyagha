'use strict'
const ExcelJS = require('exceljs')
const { reportHtml } = require('./print.cjs')

// One export builder for every host (the Electron main and the local web
// server): the rows of a report become a CSV file, an Excel sheet, a Word
// document or the A4 HTML that the printer turns into a PDF.

function exportRows(report) { return report.rows || [] }

// CSV with a BOM for Excel, and a leading apostrophe on any cell that would
// otherwise run as a formula (=, +, @, -).
function csvText(report) {
  const cols = report.columns || []
  const quote = value => '"' + String(value ?? '').replace(/^(\s*[=+@\t-])/, "'$1").replaceAll('"', '""') + '"'
  const lines = [cols.map(c => quote(c.label)).join(','), ...exportRows(report).map(row => cols.map(c => quote(row[c.key] ?? '')).join(','))]
  return '\uFEFF' + lines.join('\r\n')
}

// An Excel sheet: right-to-left, a frozen header row and the report summary
// under the rows.
async function xlsxBuffer(report) {
  const book = new ExcelJS.Workbook()
  book.creator = 'Siyagha'
  // Excel allows 31 characters for a sheet name; the report may carry a long
  // title, so it names the sheet itself when it needs one.
  const sheetName = String(report.sheetName || report.title || 'تقرير').slice(0, 31)
  const sheet = book.addWorksheet(sheetName, { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] })
  const cols = report.columns || []
  sheet.addRow(cols.map(c => c.label))
  const header = sheet.getRow(1)
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } }
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF142E33' } }
  sheet.columns.forEach((column, index) => { column.width = Math.max(14, String(cols[index]?.label || '').length + 6) })
  for (const row of exportRows(report)) sheet.addRow(cols.map(c => row[c.key] ?? ''))
  if ((report.summary || []).length) {
    sheet.addRow([])
    for (const line of report.summary) sheet.addRow([line])
  }
  return book.xlsx.writeBuffer()
}

// The A4 page the printer (or the PDF writer of the Electron main) turns
// into a PDF file.
function pdfHtml(report, meta, spec = null) {
  return reportHtml(report, meta, spec)
}

module.exports = { exportRows, csvText, xlsxBuffer, pdfHtml }
