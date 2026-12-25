'use strict'
// Renders the simple geometric Siyagha brand SVGs (rect + polygons) to PNG/BMP
// without external native dependencies, so builds stay reproducible on Windows CI.
const fs = require('node:fs')
const path = require('node:path')
const { PNG } = require('pngjs')

const BRAND_DIR = path.join(__dirname, '..', 'brand')
const BRAND = {
  navy: '#14213D',
  slate: '#425B84',
  slateLight: '#8EA6CC',
  copper: '#C85A3A',
  copperLight: '#D96B4A',
  stone: '#F7F6F3',
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i'))
  return m ? m[1] : null
}

function color(value) {
  if (!value) return [0, 0, 0, 255]
  const hex = value.trim().replace(/^#/, '')
  if (!/^[0-9a-f]{6}$/i.test(hex)) return [0, 0, 0, 255]
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16), 255]
}

function parseTransform(text) {
  const transform = { tx: 0, ty: 0, sx: 1, sy: 1 }
  if (!text) return transform
  const translate = text.match(/translate\(([^)]+)\)/i)
  if (translate) {
    const parts = translate[1].trim().split(/[ ,]+/).map(Number)
    transform.tx = parts[0] || 0
    transform.ty = Number.isFinite(parts[1]) ? parts[1] : 0
  }
  const scale = text.match(/scale\(([^)]+)\)/i)
  if (scale) {
    const parts = scale[1].trim().split(/[ ,]+/).map(Number)
    transform.sx = parts[0] || 1
    transform.sy = Number.isFinite(parts[1]) ? parts[1] : transform.sx
  }
  return transform
}

function parsePolygon(tag, transform) {
  const points = (attr(tag, 'points') || '').trim().split(/\s+/).map(pair => pair.split(',').map(Number))
  if (!points.length || points.some(p => p.length < 2 || p.some(n => !Number.isFinite(n)))) return null
  return {
    type: 'polygon',
    points: points.map(([x, y]) => [x * transform.sx + transform.tx, y * transform.sy + transform.ty]),
    rgb: color(attr(tag, 'fill')),
  }
}

function parseSvg(file) {
  const source = fs.readFileSync(file, 'utf8')
  const viewBox = attr(source, 'viewBox')
  const [vx, vy, vw, vh] = viewBox
    ? viewBox.trim().split(/[ ,]+/).map(Number)
    : [0, 0, Number(attr(source, 'width')) || 512, Number(attr(source, 'height')) || 512]
  const shapes = []
  for (const match of source.matchAll(/<rect\b[^>]*\/?>/gi)) {
    const tag = match[0]
    shapes.push({
      type: 'rect',
      x: Number(attr(tag, 'x') || 0),
      y: Number(attr(tag, 'y') || 0),
      w: Number(attr(tag, 'width') || 0),
      h: Number(attr(tag, 'height') || 0),
      rx: Number(attr(tag, 'rx') || 0),
      rgb: color(attr(tag, 'fill')),
    })
  }
  // Polygons can live inside a transformed group or directly under <svg>.
  let remaining = source
  for (const group of source.matchAll(/<g\b([^>]*)>([\s\S]*?)<\/g>/gi)) {
    remaining = remaining.replace(group[0], '')
    const transform = parseTransform(attr(`<g ${group[1]}>`, 'transform'))
    for (const polygon of group[2].matchAll(/<polygon\b[^>]*\/?>/gi)) {
      const shape = parsePolygon(polygon[0], transform)
      if (shape) shapes.push(shape)
    }
  }
  for (const polygon of remaining.matchAll(/<polygon\b[^>]*\/?>/gi)) {
    const shape = parsePolygon(polygon[0], { tx: 0, ty: 0, sx: 1, sy: 1 })
    if (shape) shapes.push(shape)
  }
  return { vx, vy, vw, vh, shapes }
}

function insideRoundedRect(shape, x, y) {
  if (x < shape.x || y < shape.y || x > shape.x + shape.w || y > shape.y + shape.h) return false
  if (!shape.rx) return true
  const r = Math.min(shape.rx, shape.w / 2, shape.h / 2)
  const cx = x < shape.x + r ? shape.x + r : x > shape.x + shape.w - r ? shape.x + shape.w - r : x
  const cy = y < shape.y + r ? shape.y + r : y > shape.y + shape.h - r ? shape.y + shape.h - r : y
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
}

function insidePolygon(points, x, y) {
  let inside = false
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i]
    const [xj, yj] = points[j]
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function parseBackground(value) {
  if (!value) return null
  return color(value)
}

// Renders an SVG file into an RGBA PNG buffer. The brand SVGs only use opaque
// rect/polygon fills, so ordered painting with supersampling is exact enough.
function render(file, width, height, { background = null, padding = 0 } = {}) {
  const svg = parseSvg(file)
  const png = new PNG({ width, height })
  const bg = parseBackground(background)
  const scale = Math.min((width - 2 * padding) / svg.vw, (height - 2 * padding) / svg.vh)
  const offX = (width - svg.vw * scale) / 2 - svg.vx * scale
  const offY = (height - svg.vh * scale) / 2 - svg.vy * scale
  const samples = 4
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      let r = 0, g = 0, b = 0, a = 0
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const tx = (px + (sx + 0.5) / samples - offX) / scale
          const ty = (py + (sy + 0.5) / samples - offY) / scale
          let hit = bg
          for (const shape of svg.shapes) {
            const inside = shape.type === 'rect' ? insideRoundedRect(shape, tx, ty) : insidePolygon(shape.points, tx, ty)
            if (inside) hit = shape.rgb
          }
          if (hit) { r += hit[0]; g += hit[1]; b += hit[2]; a += hit[3] }
        }
      }
      const total = samples * samples
      const o = (py * width + px) * 4
      png.data[o] = Math.round(r / total)
      png.data[o + 1] = Math.round(g / total)
      png.data[o + 2] = Math.round(b / total)
      png.data[o + 3] = Math.round(a / total)
    }
  }
  return png
}

function pngBuffer(file, width, height, options) {
  return PNG.sync.write(render(file, width, height, options))
}

// 24-bit bottom-up BMP for NSIS installer sidebar/header graphics.
function bmpBuffer(png) {
  const { width, height, data } = png
  const rowSize = Math.ceil((width * 3) / 4) * 4
  const pixelBytes = rowSize * height
  const out = Buffer.alloc(54 + pixelBytes)
  out.write('BM', 0, 'ascii')
  out.writeUInt32LE(54 + pixelBytes, 2)
  out.writeUInt32LE(54, 10)
  out.writeUInt32LE(40, 14)
  out.writeInt32LE(width, 18)
  out.writeInt32LE(height, 22)
  out.writeUInt16LE(1, 26)
  out.writeUInt16LE(24, 28)
  out.writeUInt32LE(pixelBytes, 34)
  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * width * 4
    const dstRow = 54 + y * rowSize
    for (let x = 0; x < width; x++) {
      const i = srcRow + x * 4
      const o = dstRow + x * 3
      out[o] = data[i + 2]
      out[o + 1] = data[i + 1]
      out[o + 2] = data[i]
    }
  }
  return out
}

function brandFile(name) {
  return path.join(BRAND_DIR, name)
}

module.exports = { BRAND_DIR, BRAND, brandFile, render, pngBuffer, bmpBuffer }
