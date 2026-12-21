'use strict'
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomBytes, randomUUID } = require('node:crypto')
const ExcelJS = require('exceljs')
const { openDatabase, generateDbKey } = require('../database/connection.cjs')
const { createApp } = require('../services/app.cjs')
const { setSetting, getSetting, can } = require('../services/helpers.cjs')
const { AppError, fail, publicError } = require('../core/errors.cjs')
const { inspectBackupFile } = require('../infrastructure/backup.cjs')
const { labelsHtml, reportHtml, escapeHtml } = require('../infrastructure/print.cjs')
const { exportRows, csvText, xlsxBuffer, pdfHtml } = require('../infrastructure/export.cjs')

const { spawnSync } = require('node:child_process')
const { AsyncLocalStorage } = require('node:async_hooks')
const winShell=path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
function powershell(script,input=''){