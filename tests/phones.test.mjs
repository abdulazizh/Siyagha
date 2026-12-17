import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zx from '@zxing/library'
import createPhones from '../server/phones.cjs'

// Same rasterizer as the web.test.mjs oracle: SVG modules at 6px, decoded
// with a single-attempt zxing scan (the strictest scanner in the stack).
function decodeInvite(invite, origin) {
  const svg = Buffer.from(invite.image.split(',')[1], 'base64').toString()
  const size = Number(svg.match(/viewBox="0 0 (\d+)"/)[1]) * 6
  const pixels = new Uint8ClampedArray(size * size).fill(255)
  for (const [, x, y] of svg.matchAll(/M(\d+) (\d+)h1/g)) {
    for (let i = 0; i < 6; i++) {
      const pos = (Number(y) * 6 + i) * size + Number(x) * 6
      pixels.fill(0, pos, pos + 6)
    }
  }
  const source = new zx.RGBLuminanceSource(pixels, size, size)
  const url = new zx.QRCodeReader().decode(new zx.BinaryBitmap(new zx.HybridBinarizer(source))).getText()
  expect(url.startsWith(origin + '/pair#pair=')).toBe(true)
  return url.split('#pair=')[1]
}

const year = 365 * 86400000

// Unit coverage for the device registry on top of the end-to-end run in
// web.test.mjs: the owner-screen status shape, persistence across a service
// restart, the seen() throttle, expiry, and revocation.
describe('seller phone registry', () => {
  it('links one device per seller and keeps it across a service restart', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-phones-'))
    try {
      let now = 5000
      const origin = 'https://10.0.0.5:8443'
      const phones = createPhones(dir, origin, () => now)
      const invite = phones.invite('u1', 'sale')
      expect(invite.username).toBe('sale')
      expect(invite.origin).toBe(origin)
      expect(invite.expires).toBe(5000 + 600000)
      expect(invite.issued).toBe(5000)
      expect(invite.image.startsWith('data:image/svg+xml;base64,')).toBe(true)
      expect(phones.redeem('not-a-secret')).toBeUndefined()
      const secret = phones.redeem(decodeInvite(invite, origin))
      expect(secret).toMatch(/^[a-f0-9]{48}$/)
      expect(phones.lookup(secret)).toMatchObject({ id: 'u1', username: 'sale' })
      expect(phones.status('u1')).toMatchObject({ linked: 5000, lastSeen: 5000 })
      // the persisted registry stores hashes only, never the device secret
      expect(fs.readFileSync(path.join(dir, 'seller-devices.json'), 'utf8')).not.toContain(secret)

      // a fresh registry over the same directory (service restart) keeps the
      // paired device working with the same cookie secret
      const reopened = createPhones(dir, origin, () => now)
      expect(reopened.lookup(secret).id).toBe('u1')
      expect(reopened.status('u1').linked).toBe(5000)
      // seen() refreshes the last-seen stamp only after the 60s throttle
      reopened.seen(secret)
      expect(reopened.status('u1').lastSeen).toBe(5000)
      now += 61000
      reopened.seen(secret)
      expect(reopened.status('u1').lastSeen).toBe(now)

      // the device secret expires after a year without a new invitation
      now = 5000 + year + 1
      expect(reopened.lookup(secret)).toBeUndefined()
      expect(reopened.status('u1')).toBeNull()

      // revoking clears the device and any pending invitation
      const fresh = phones.invite('u1', 'sale')
      now += 600000
      expect(phones.redeem(decodeInvite(fresh, origin))).toBeUndefined()
      phones.invite('u2', 'other')
      phones.revoke('u2')
      expect(phones.status('u2')).toBeNull()
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })

  it('renders scannable invitations for different shop network origins', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-phones-qr-'))
    try {
      for (const origin of ['https://192.168.0.99:8443', 'https://10.1.1.1:8443', 'https://172.20.30.40:8443', 'https://192.168.100.101:8443']) {
        const phones = createPhones(dir, origin, () => 1000)
        const secret = decodeInvite(phones.invite('user-x', 'boss'), origin)
        expect(secret).toMatch(/^[a-f0-9]{48}$/)
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })

  it('issues invitations that the strict single-attempt scanner always detects', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-phones-reliable-'))
    try {
      const phones = createPhones(dir, 'https://192.168.0.99:8443', () => 1000)
      for (let i = 0; i < 25; i += 1) {
        const pin = decodeInvite(phones.invite('user-' + i, 'sale'), 'https://192.168.0.99:8443')
        // the decoded pin must actually redeem: the QR content matches the registry
        expect(phones.redeem(pin)).toMatch(/^[a-f0-9]{48}$/)
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
})
