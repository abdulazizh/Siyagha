'use strict'

// قوالب التقارير المطبوعة: لكل تقرير تصميم مستقل يملكه المالك —
// الورق والاتجاه واللون والأقسام — يُخزَّن كمواصفة JSON في إعدادات
// المتجر (report_tpl_<type>) ويُستخدم عند طباعة/تصدير PDF.

const REPORT_DESIGNS = [
  { key: 'inventory', label: 'تقرير المصاغ' },
  { key: 'sales', label: 'تقرير المبيعات' },
  { key: 'suppliers', label: 'أرصدة الموردين' },
  { key: 'supplierStatement', label: 'كشف حساب مورد' },
  { key: 'scrap', label: 'الكسر والصهر والخالص' },
  { key: 'stocktakes', label: 'تقرير الجرد' },
  { key: 'operations', label: 'سجل حركة الذهب' },
  { key: 'salesLog', label: 'سجل المبيعات' },
]

function clean(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function isHexColor(value) {
  return /^#[0-9a-fA-F]{6}$/.test(String(value || ''))
}

// Validates a report design against the defaults; unknown fields fall back so
// a saved template never breaks when the designer gains new options.
function normalizeReportSpec(input = {}) {
  const scale = Number(input.fontScale)
  return {
    // '' → keep the report's own title
    title: clean(input.title, 60),
    accent: isHexColor(input.accent) ? String(input.accent).toLowerCase() : '#1f4e46',
    paper: input.paper === 'a5' ? 'a5' : 'a4',
    orientation: input.orientation === 'landscape' ? 'landscape' : 'portrait',
    fontScale: Number.isFinite(scale) ? Math.min(1.2, Math.max(0.85, scale)) : 1,
    showLogo: input.showLogo !== false,
    showShopName: input.showShopName !== false,
    showCards: input.showCards !== false,
    showSummary: input.showSummary !== false,
    showTotalsRow: input.showTotalsRow !== false,
    showStamp: input.showStamp !== false,
    showFooter: input.showFooter !== false,
    footerText: clean(input.footerText, 120),
  }
}

function reportDesignLabel(key) {
  const design = REPORT_DESIGNS.find(d => d.key === String(key || ''))
  return design ? design.label : String(key || '')
}

module.exports = { REPORT_DESIGNS, normalizeReportSpec, reportDesignLabel }
