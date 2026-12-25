import { describe, it, expect } from 'vitest'
import { normalizeReportSpec, REPORT_DESIGNS, reportDesignLabel } from '../core/reportTemplate.cjs'
import { reportHtml } from '../infrastructure/print.cjs'
import { pdfHtml } from '../infrastructure/export.cjs'

const REPORT = {
  type: 'sales',
  title: 'تقرير المبيعات',
  columns: [{ key: 'name', label: 'الصنف' }, { key: 'iqd', label: 'المبلغ', numeric: true }],
  rows: [{ name: 'خاتم', iqd: '500,000' }],
  summary: ['إجمالي 500,000 د.ع'],
  cards: [{ label: 'المبيعات', value: '500,000 د.ع' }],
  totalsRow: { name: 'الإجمالي', iqd: '500,000' },
  meta: { businessDate: '2026-12-25' },
}
const META = { shopName: 'صياغة الأمانة', generatedAt: '2026-12-25T10:00:00.000Z' }

describe('report design specs', () => {
  it('الافتراضيات: A4 طولي، لون أخضر، كل الأقسام ظاهرة', () => {
    const spec = normalizeReportSpec()
    expect(spec.paper).toBe('a4')
    expect(spec.orientation).toBe('portrait')
    expect(spec.accent).toBe('#1f4e46')
    expect(spec.title).toBe('')
    expect(spec.showCards && spec.showSummary && spec.showTotalsRow && spec.showFooter).toBe(true)
  })

  it('يضبط القيم الشاردة ويقبل التعديلات', () => {
    expect(normalizeReportSpec({ paper: 'zz', orientation: 'diagonal', accent: 'red', fontScale: 9 }).paper).toBe('a4')
    expect(normalizeReportSpec({ fontScale: 9 }).fontScale).toBe(1.2)
    expect(normalizeReportSpec({ fontScale: 0.1 }).fontScale).toBe(0.85)
    expect(normalizeReportSpec({ accent: '#A06A2E' }).accent).toBe('#a06a2e')
    expect(normalizeReportSpec({ title: '  حركة الذهب اليومية  ' }).title).toBe('حركة الذهب اليومية')
  })

  it('كل مفاتيح التصميم معروفة ومقروءة', () => {
    expect(REPORT_DESIGNS.map(d => d.key)).toEqual(expect.arrayContaining(['inventory', 'sales', 'suppliers', 'scrap', 'stocktakes', 'operations']))
    expect(reportDesignLabel('sales')).toBe('تقرير المبيعات')
    expect(reportDesignLabel('nope')).toBe('nope')
  })
})

describe('reportHtml بالمواصفة', () => {
  it('بدون مواصفة: العنوان الأصلي والتذييل الافتراضي والختم', () => {
    const html = reportHtml(REPORT, META)
    expect(html).toContain('تقرير المبيعات')
    expect(html).toContain('صياغة الأمانة')
    expect(html).toContain('2026-12-25 10:00')
    expect(html).toContain('A4')
    expect(html).toContain('المبيعات')   // البطاقات
    expect(html).toContain('الإجمالي')   // صف الإجماليات
  })

  it('عنوان مخصص ولون مميز وورق A5 عرضي', () => {
    const spec = normalizeReportSpec({ title: 'مبيعات الأسبوع', accent: '#8a6a2e', paper: 'a5', orientation: 'landscape' })
    const html = reportHtml(REPORT, META, spec)
    expect(html).toContain('مبيعات الأسبوع')
    expect(html).not.toContain('<h1>تقرير المبيعات</h1>')
    expect(html).toContain('#8a6a2e')
    expect(html).toContain('A5 landscape')
  })

  it('إخفاء الأقسام يحذفها من الصفحة', () => {
    const spec = normalizeReportSpec({ showCards: false, showSummary: false, showTotalsRow: false, showStamp: false, showFooter: false, showShopName: false })
    const html = reportHtml(REPORT, META, spec)
    expect(html).not.toContain('class="cards"')
    expect(html).not.toContain('class="summary"')
    expect(html).not.toContain('class="totals"')
    expect(html).not.toContain('<footer>')
    expect(html).not.toContain('10:00')
    expect(html).not.toContain('صياغة الأمانة')
    // الجدول نفسه يبقى
    expect(html).toContain('خاتم')
  })

  it('تذييل مخصص يطبع بدل الافتراضي', () => {
    const html = reportHtml(REPORT, META, normalizeReportSpec({ footerText: 'وثيقة داخلية' }))
    expect(html).toContain('وثيقة داخلية')
  })

  it('حجم الخط يتبع fontScale', () => {
    const html = reportHtml(REPORT, META, normalizeReportSpec({ fontScale: 1.15 }))
    expect(html).toContain('11.50pt')
  })

  it('pdfHtml يمرر المواصفة كما هي', () => {
    const html = pdfHtml(REPORT, META, normalizeReportSpec({ title: 'عبر المصدّر', accent: '#123456' }))
    expect(html).toContain('عبر المصدّر')
    expect(html).toContain('#123456')
  })

  it('يهرّب النصوص المعادية', () => {
    const hostile = { ...REPORT, title: 'تقرير <script>alert(1)</script>', rows: [{ name: '<b>خطير</b>', iqd: 1 }] }
    const html = reportHtml(hostile, META)
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<b>خطير</b>')
  })
})
