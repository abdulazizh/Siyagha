'use strict'
// Generates the Windows icon and installer artwork from the Siyagha brand SVGs.
const fs = require('node:fs')
const path = require('node:path')
const { PNG } = require('pngjs')
const { brandFile, render, bmpBuffer } = require('./brand.cjs')

const sizes = [16, 24, 32, 48, 64, 128, 256]
const iconSource = brandFile('icon-512-square.svg')
const images = sizes.map(size => render(iconSource, size, size))
const blobs = images.map(img => PNG.sync.write(img))

const dir = Buffer.alloc(6)
dir.writeUInt16LE(0, 0) // reserved
dir.writeUInt16LE(1, 2) // type: icon
dir.writeUInt16LE(blobs.length, 4)
let offset = 6 + blobs.length * 16
const entries = blobs.map((blob, i) => {
  const size = sizes[i]
  const entry = Buffer.alloc(16)
  entry.writeUInt8(size >= 256 ? 0 : size, 0) // width (0 means 256)
  entry.writeUInt8(size >= 256 ? 0 : size, 1) // height (0 means 256)
  entry.writeUInt8(0, 2) // palette colors
  entry.writeUInt8(0, 3) // reserved
  entry.writeUInt16LE(1, 4) // color planes
  entry.writeUInt16LE(32, 6) // bits per pixel
  entry.writeUInt32LE(blob.length, 8)
  entry.writeUInt32LE(offset, 12)
  offset += blob.length
  return entry
})
const ico = Buffer.concat([dir, ...entries, ...blobs])

const buildDir = path.join(__dirname, '..', 'build')
fs.mkdirSync(buildDir, { recursive: true })
fs.writeFileSync(path.join(buildDir, 'icon.ico'), ico)
fs.writeFileSync(path.join(buildDir, 'icon.png'), PNG.sync.write(images[images.length - 1]))

// Installer wizard graphics (assisted installer). Sidebar is 164x314, header 150x57.
const sidebar = render(brandFile('logo-mark-dark.svg'), 164, 314, { background: '#14213D', padding: 34 })
const header = render(brandFile('logo-mark-dark.svg'), 150, 57, { background: '#14213D', padding: 10 })
fs.writeFileSync(path.join(buildDir, 'installerSidebar.bmp'), bmpBuffer(sidebar))
fs.writeFileSync(path.join(buildDir, 'installerHeader.bmp'), bmpBuffer(header))
console.log('Icon:', sizes.join('/') + ' → build/icon.ico (' + ico.length + ' bytes) + build/icon.png + installer sidebar/header')
