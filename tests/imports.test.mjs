import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const require = createRequire(import.meta.url)

const DIRS = ['core', 'services', 'database', 'infrastructure', 'electron']
const PATTERN = /const\s*\{([^}]+)\}\s*=\s*require\(['"]([^'"]+)['"]\)/g

function collectFiles() {
  const files = []
  for (const dir of DIRS) {
    const full = path.join(root, dir)
    if (!fs.existsSync(full)) continue
    for (const name of fs.readdirSync(full)) {
      if (name.endsWith('.cjs')) files.push(path.join(full, name))
    }
  }
  return files
}

// Guards a class of runtime bug: destructuring a name that the target module
// never exports (it only fails when that exact call path runs).
describe('module imports', () => {
  // Loading every module (native SQLCipher included) can take longer than the
  // default 5s when the whole suite runs in parallel.
  it('every destructured relative require resolves to a real export', () => {
    const problems = []
    for (const file of collectFiles()) {
      const source = fs.readFileSync(file, 'utf8')
      PATTERN.lastIndex = 0
      let match
      while ((match = PATTERN.exec(source))) {
        const [, namesRaw, request] = match
        if (!request.startsWith('.')) continue
        const target = path.resolve(path.dirname(file), request)
        if (!fs.existsSync(target)) {
          problems.push(`${path.relative(root, file)}: missing module ${request}`)
          continue
        }
        let mod
        try { mod = require(target) } catch (error) {
          problems.push(`${path.relative(root, file)}: cannot load ${request} (${error.message})`)
          continue
        }
        if ((typeof mod !== 'object' && typeof mod !== 'function') || mod === null) {
          problems.push(`${path.relative(root, file)}: ${request} does not export an object`)
          continue
        }
        for (const raw of namesRaw.split(',')) {
          const name = raw.split(':').pop().trim()
          if (!name) continue
          if (!(name in mod)) problems.push(`${path.relative(root, file)}: ${request} does not export "${name}"`)
        }
      }
    }
    expect(problems).toEqual([])
  }, 30000)

  it('the Electron main imports the permission helper from a module that exports can()', () => {
    const source = fs.readFileSync(path.join(root, 'electron', 'main.cjs'), 'utf8')
    const match = source.match(/const\s*\{([^}]+)\}\s*=\s*require\(['"]\.\.\/services\/helpers\.cjs['"]\)/)
    expect(match).toBeTruthy()
    const names = match[1].split(',').map(part => part.trim())
    expect(names).toContain('can')
    const helpers = require(path.join(root, 'services', 'helpers.cjs'))
    expect(typeof helpers.can).toBe('function')
    expect(helpers.can({ roleCodes:['owner'], permissions: ['backup.manage'] }, 'backup.manage')).toBe(true)
    expect(helpers.can({ permissions: ['sales.create'] }, 'backup.manage')).toBe(false)
  })
})
