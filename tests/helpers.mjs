import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import appPkg from '../services/app.cjs'
import connPkg from '../database/connection.cjs'

const { createApp } = appPkg
const { openDatabase } = connPkg

export const today = '2026-12-15T10:00:00.000Z'
export const key = () => 'k-' + randomUUID()

// Opens a temporary encrypted database and returns the wired app plus helpers.
export async function makeHarness({ clockStart = today } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siyagha-test-'))
  const dbKey = randomBytes(32)
  const db = await openDatabase({ file: path.join(dir, 'app.db'), key: dbKey })
  let clock = new Date(clockStart)
  const localBackupDir = path.join(dir, 'backups')
  const externalBackupDir = path.join(dir, 'external')
  const app = createApp({
    db, localBackupDir, now: () => clock, installationId: 'test-install',
    getExternalBackupDir: async () => externalBackupDir,
  })
  const h = {
    dir, db, dbKey, app, localBackupDir, externalBackupDir,
    setClock(iso) { clock = new Date(iso) },
    now: () => clock,
    async close() {
      await db.close().catch(() => {})
      fs.rmSync(dir, { recursive: true, force: true })
    },
    // First-run owner setup, returns actor and password.
    async setupOwner(password = 'owner-pass-1234') {
      const res = await app.auth.setup({ shopName: 'محل الاختبار', username: 'owner', displayName: 'المالك', password })
      return { ...res.actor, password }
    },
    async login(username, password) {
      const res = await app.auth.login({ username, password })
      return { ...res.actor, password }
    },
    async createUser(owner, { username, displayName, password = 'user-pass-1234', roleIds }) {
      const user = await app.access.createUser(owner, { username, displayName, password, roleIds })
      return { userId: user.id, actor: await app.auth.loadActor(user.id), password }
    },
  }
  return h
}

export async function addSupplier(app, owner, name = 'مورد الاختبار') {
  return app.suppliers.save(owner, { name, phone: '07700000000' })
}

// Creates and posts a GOLD receipt quickly. lines: [{karat, gross, other?, categoryId?}]
export async function receive(app, actor, { supplierId, lines, feeIqd, categoryId, dealType = 'GOLD', key: idemKey = key() }) {
  const cats = await app.settings.catalog(actor)
  const catId = categoryId || cats.categories[0].id
  const draft = await app.receiving.create(actor, { supplierId, dealType, feeIqd })
  for (const line of lines) {
    await app.receiving.addLine(actor, {
      id: draft.id, categoryId: line.categoryId || catId, karat: line.karat,
      grossText: line.gross, otherText: line.other === undefined ? '0' : String(line.other),
      externalBarcode: line.externalBarcode,
    })
  }
  const result = await app.receiving.post(actor, { id: draft.id, key: idemKey })
  return { draftId: draft.id, result }
}

export function errCode(fn) {
  try {
    const out = fn()
    if (out && typeof out.then === 'function') {
      return out.then(() => null, error => error.code || error.message)
    }
    return null
  } catch (error) {
    return error.code || error.message
  }
}

export async function expectCode(promise, code) {
  try {
    await promise
  } catch (error) {
    if (error.code !== code) {
      throw new Error(`Expected error code ${code} but got ${error.code}: ${error.message}`)
    }
    return error
  }
  throw new Error(`Expected rejection with ${code} but the call succeeded`)
}
