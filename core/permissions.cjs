'use strict'

// Permission catalogue. Roles are customisable by the owner (RBAC-001..006).
const PERMISSIONS = [
  { code: 'dashboard.view', name: 'الرئيسية والإحصائيات وتقارير المحل', group: 'عرض' },
  { code: 'inventory.view', name: 'البحث عن قطعة وقراءة الوزن', group: 'عرض' },
  { code: 'sales.viewOwn', name: 'عرض عمليات البائع نفسه', group: 'مبيعات' },
  { code: 'sales.viewAllPrices', name: 'عرض تقارير أسعار جميع المبيعات', group: 'مبيعات' },
  { code: 'sales.create', name: 'إدخال السعر واعتماد البيع', group: 'مبيعات' },
  { code: 'receipt.create', name: 'إعداد وجبة الاستلام', group: 'استلام' },
  { code: 'receipt.post', name: 'اعتماد الاستلام', group: 'استلام' },
  { code: 'receipt.fee', name: 'تسجيل أجر الوجبة واعتماد الاستلام بأجر', group: 'استلام' },
  { code: 'supplier.return', name: 'إرجاع بضاعة المورد', group: 'موردون' },
  { code: 'labels.print', name: 'طباعة الملصقات', group: 'مخزون' },
  { code: 'scrap.record', name: 'تسجيل الكسر', group: 'مخزون' },
  { code: 'stocktake.manage', name: 'الجرد', group: 'مخزون' },
  { code: 'melt.post', name: 'اعتماد الصهر والفقد', group: 'مخزون' },
  { code: 'suppliers.view', name: 'عرض ديون الموردين والأجور', group: 'موردون' },
  { code: 'suppliers.manage', name: 'إدارة ملفات الموردين', group: 'موردون' },
  { code: 'customers.view', name: 'عرض ملفات الزبائن وسجل مشترياتهم', group: 'زبائن' },
  { code: 'customers.manage', name: 'إدارة ملفات الزبائن', group: 'زبائن' },
  { code: 'settlement.post', name: 'تسديد حساب المورد', group: 'موردون' },
  { code: 'operations.reverse', name: 'عكس قيد خاطئ', group: 'إدارة' },
  { code: 'adjustment.post', name: 'اعتماد التسويات والأرصدة الافتتاحية', group: 'إدارة' },
  { code: 'reports.view', name: 'عرض تقارير المحل', group: 'تقارير' },
  { code: 'reports.export', name: 'تصدير التقارير', group: 'تقارير' },
  { code: 'access.manage', name: 'إدارة المستخدمين والأدوار', group: 'إدارة' },
  { code: 'audit.view', name: 'عرض سجل التدقيق', group: 'إدارة' },
  { code: 'backup.manage', name: 'النسخ الاحتياطي والاستعادة', group: 'إدارة' },
  { code: 'settings.manage', name: 'إعدادات المحل والقوائم', group: 'إدارة' },
  { code: 'identity.manage', name: 'الهوية وقوالب الطباعة والملصقات', group: 'إدارة' },
]

const OWNER_ONLY = new Set(['dashboard.view','reports.view','reports.export','sales.viewAllPrices','access.manage','audit.view','backup.manage','settings.manage','identity.manage','operations.reverse','adjustment.post','melt.post'])
const ALL_CODES = PERMISSIONS.map(permission => permission.code)

const ROLE_DEFS = {
  owner: {
    name: 'المالك',
    description: 'كل الصلاحيات؛ الرئيسية والتقارير والإدارة',
    permissions: ALL_CODES,
  },
  seller: {
    name: 'البائع',
    description: 'البحث بالباركود وإدخال السعر واعتماد البيع وعرض مبيعاته',
    permissions: ['inventory.view', 'sales.create', 'sales.viewOwn'],
  },
  inventory: {
    name: 'مسؤول المخزون',
    description: 'الاستلام والطباعة والكسر والجرد',
    permissions: ['inventory.view', 'receipt.create', 'receipt.post', 'labels.print', 'scrap.record', 'stocktake.manage'],
  },
  suppliers: {
    name: 'مسؤول الموردون',
    description: 'الموردون والأجور والتسديد وإرجاع البضاعة',
    permissions: ['inventory.view', 'receipt.create', 'receipt.fee', 'supplier.return', 'suppliers.view', 'suppliers.manage', 'settlement.post'],
  },
}

const KARATS = [21, 24]
const CURRENCY = 'IQD'

module.exports = { OWNER_ONLY, PERMISSIONS, ALL_CODES, ROLE_DEFS, KARATS, CURRENCY }
