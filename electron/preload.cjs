'use strict'
const { contextBridge, ipcRenderer } = require('electron')

// Explicit, allowlisted bridge: one function per operation, no generic invoke.
const call = channel => input => ipcRenderer.invoke(channel, input || {})
const bridge = {}
const group = (namespace, entries) => {
  bridge[namespace] = {}
  for (const [fn, channel] of Object.entries(entries)) bridge[namespace][fn] = call(channel)
}

group('auth', {
  status: 'auth:status', session: 'auth:session', setup: 'auth:setup', login: 'auth:login', logout: 'auth:logout',
  lock: 'auth:lock', unlock: 'auth:unlock', reauth: 'auth:reauth', changePassword: 'auth:change-password',
})
group('settings', {
  publicInfo: 'settings:public', get: 'settings:get', save: 'settings:save', catalog: 'settings:catalog',
  addCountry: 'settings:add-country', setCountryActive: 'settings:set-country-active',
  addCategory: 'settings:add-category', setCategoryActive: 'settings:set-category-active',
  addKarat: 'settings:add-karat', setKaratActive: 'settings:set-karat-active',
  wordTemplates: 'settings:word-templates', wordSave: 'settings:word-save',
})
group('reports', {
  dashboard: 'reports:dashboard', generate: 'reports:generate', audit: 'reports:audit', dailyClose: 'reports:daily-close',
  closings: 'reports:closings', export: 'reports:export',
  template: 'reports:template', saveTemplate: 'reports:save-template', templatePreview: 'reports:template-preview',
})
group('inventory', { list: 'inventory:list', get: 'inventory:get', adjust: 'inventory:adjust', voidItem: 'inventory:void', printCard: 'inventory:print-card' })
group('barcode', { resolve: 'barcode:resolve' })
group('suppliers', {
  list: 'suppliers:list', save: 'suppliers:save', setActive: 'suppliers:set-active',
  statement: 'suppliers:statement', opening: 'suppliers:opening',
})
group('settlements', { preview: 'settlements:preview', post: 'settlements:post' })
group('returns', { candidates: 'returns:candidates', preview: 'returns:preview', post: 'returns:post' })
group('receiving', {
  list: 'receiving:list', create: 'receiving:create', get: 'receiving:get', addLine: 'receiving:add-line',
  removeLine: 'receiving:remove-line', setFee: 'receiving:set-fee', setExpected: 'receiving:set-expected',
  review: 'receiving:review', discard: 'receiving:discard', post: 'receiving:post', pickImport: 'receiving:pick-import',
})
group('customers', { list: 'customers:list', save: 'customers:save', setActive: 'customers:set-active', history: 'customers:history' })
group('invoices', { list: 'invoices:list', saveTemplate: 'invoices:save-template', uploadTemplate: 'invoices:upload-template', setDefault: 'invoices:set-default', deleteTemplate: 'invoices:delete-template', render: 'invoices:render', preview: 'invoices:preview', sample: 'invoices:sample' })
group('sales', { post: 'sales:post', list: 'sales:list', get: 'sales:get', status: 'sales:status' })
group('scrap', { state: 'scrap:state', post: 'scrap:post', addContainer: 'scrap:add-container' })
group('pure', { post: 'pure:post' })
group('melting', { preview: 'melting:preview', post: 'melting:post' })
group('stocktake', {
  list: 'stocktake:list', start: 'stocktake:start', get: 'stocktake:get', scan: 'stocktake:scan',
  weighContainer: 'stocktake:weigh-container', weighPure: 'stocktake:weigh-pure', pause: 'stocktake:pause',
  resume: 'stocktake:resume', review: 'stocktake:review', complete: 'stocktake:complete', cancel: 'stocktake:cancel',
  resolve: 'stocktake:resolve',
})
group('operations', { list: 'operations:list', get: 'operations:get', reverse: 'operations:reverse' })
group('access', {
  phone: 'access:phone', overview: 'access:overview', createUser: 'access:create-user', updateUser: 'access:update-user', saveRole: 'access:save-role',
})
group('labels', {
  templates: 'labels:templates', saveTemplate: 'labels:save-template', setDefault: 'labels:set-default',
  deleteTemplate: 'labels:delete-template', printBatch: 'labels:print-batch', batches: 'labels:batches',
  batch: 'labels:batch', jobStatus: 'labels:job-status', print: 'labels:print',
})
group('backup', {
  history: 'backup:history', autoStatus: 'backup:auto-status', create: 'backup:create', verify: 'backup:verify',
  pickFile: 'backup:pick-file', chooseDir: 'backup:choose-dir', setExternalDir: 'backup:set-external-dir',
  clearExternalDir: 'backup:clear-external-dir', revealSecret: 'backup:reveal-secret',
  restorePreview: 'backup:restore-preview', restore: 'backup:restore',
  initialVerify: 'backup:initial-verify', initialRestore: 'backup:initial-restore',
})

contextBridge.exposeInMainWorld('siyagha', bridge)
