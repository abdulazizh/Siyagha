'use strict'
const { baghdadDate } = require('../core/dates.cjs')
const createAuth = require('./auth.cjs')
const createAccess = require('./access.cjs')
const createSettings = require('./settings.cjs')
const createSuppliers = require('./suppliers.cjs')
const createCustomers = require('./customers.cjs')
const createSettlements = require('./settlements.cjs')
const createReturns = require('./returns.cjs')
const createReceiving = require('./receiving.cjs')
const createInventory = require('./inventory.cjs')
const createSales = require('./sales.cjs')
const createInvoices = require('./invoices.cjs')
const createScrap = require('./scrap.cjs')
const createStocktake = require('./stocktake.cjs')
const createOperations = require('./operations.cjs')
const createReports = require('./reports.cjs')
const createLabels = require('./labels.cjs')
const createBackup = require('./backup.cjs')

// Builds the application context: one database connection, injected clock, and
// all domain services sharing the same transaction queues and RBAC rules.
function createApp(options = {}) {
  const { db } = options
  if (!db) throw new Error('createApp requires an open database')
  const ctx = {
    db,
    installationId: options.installationId || 'local-installation',
    now: options.now || (() => new Date()),
    localBackupDir: options.localBackupDir || null,
    getExternalBackupDir: options.getExternalBackupDir || (async () => null),
    appVersion: options.appVersion || '0.7.0',
  }
  ctx.date = () => baghdadDate(ctx.now())
  const services = {}
  services.auth = createAuth(ctx)
  ctx.auth = services.auth
  services.access = createAccess(ctx, services.auth)
  ctx.access = services.access
  services.settings = createSettings(ctx)
  services.suppliers = createSuppliers(ctx)
  ctx.suppliers = services.suppliers
  services.customers = createCustomers(ctx)
  ctx.customers = services.customers
  services.settlements = createSettlements(ctx)
  services.returns = createReturns(ctx)
  services.receiving = createReceiving(ctx)
  services.inventory = createInventory(ctx)
  services.sales = createSales(ctx)
  ctx.sales = services.sales
  services.invoices = createInvoices(ctx)
  ctx.invoices = services.invoices
  services.scrap = createScrap(ctx)
  services.stocktake = createStocktake(ctx)
  services.operations = createOperations(ctx)
  ctx.operations = services.operations
  services.reports = createReports(ctx)
  services.labels = createLabels(ctx)
  services.backup = createBackup(ctx)
  return { ctx, ...services }
}

module.exports = { createApp }
