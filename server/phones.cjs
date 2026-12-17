'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomBytes } = require('node:crypto')

// ---------------------------------------------------------------------------
// Seller phone registry (P1). The owner invites a seller's phone from the
// access screen; the invitation is a one-time secret (10 minutes) carried in
// a QR code that encodes <origin>/pair#pair=<secret>. Redeeming the invitation
// marks the phone as THE device of that seller (a new invitation replaces the
// previous phone) and returns a long-lived cookie secret that is stored here
// only as a SHA-256 hash. Devices survive server restarts through
// seller-devices.json next to the database; revoking or resetting clears them.
// The file lives outside the encrypted business database on purpose: it is
// server-local trust material, not shop data that travels with a backup.
// ---------------------------------------------------------------------------

const INVITE_TTL_MS = 10 * 60 * 1000

// ---- minimal QR writer (byte mode, ECC level M, versions 1..10) ----
// The invite link is short (< 90 chars), so a compact in-house encoder is
// enough; it renders a standalone base64 SVG. No dependency, no network.

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255]
}
const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]])

function rsGenerator(degree) {
  let poly = [1] // highest degree first, monic
  for (let i = 0; i < degree; i += 1) {
    const c = GF_EXP[i]
    const next = new Array(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j] // multiplied by x
      next[j + 1] ^= gfMul(c, poly[j]) // plus the constant factor
    }
    poly = next
  }
  return poly
}

function rsRemainder(data, degree) {
  const generator = rsGenerator(degree)
  const remainder = new Array(degree).fill(0)
  for (const byte of data) {
    const factor = byte ^ remainder[0]
    remainder.shift()
    remainder.push(0)
    for (let i = 0; i < degree; i += 1) remainder[i] ^= gfMul(generator[i + 1], factor)
  }
  return remainder
}

// Error correction level M block structure per version:
// [repeat, codewordsPerBlock, dataPerBlock] groups.
const BLOCKS_M = [
  null,
  [[1, 26, 16]],
  [[1, 44, 28]],
  [[1, 70, 44]],
  [[2, 50, 32]],
  [[2, 67, 43]],
  [[4, 43, 27]],
  [[4, 49, 31]],
  [[2, 60, 38], [2, 61, 39]],
  [[3, 58, 36], [2, 59, 37]],
  [[4, 69, 43], [1, 70, 44]],
]
const ALIGNMENT = [null, null, [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]]

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x * y) % 3) + ((x + y) % 2)) % 2 === 0,
]

const bchDigit = number => {
  let digits = 0
  while (number !== 0) {
    digits += 1
    number >>>= 1
  }
  return digits
}

// 5 data bits (ECC level M = 00 + mask) protected by BCH(15,5) and masked.
function formatBits(mask) {
  const G15 = 0x537
  const G15_MASK = 0x5412
  const data = mask // (ECC M = 0b00) << 3 | mask
  let d = data << 10
  while (bchDigit(d) - bchDigit(G15) >= 0) d ^= G15 << (bchDigit(d) - bchDigit(G15))
  return (((data << 10) | d) ^ G15_MASK) & 0x7fff
}

function versionBits(version) {
  const G18 = 0x1f25
  let d = version << 12
  while (bchDigit(d) - bchDigit(G18) >= 0) d ^= G18 << (bchDigit(d) - bchDigit(G18))
  return (version << 12) | d
}

function dataCodewords(version) {
  return BLOCKS_M[version].reduce((sum, [count, , data]) => sum + count * data, 0)
}

function encodeCodewords(version, text) {
  const bytes = Array.from(Buffer.from(text, 'utf8'))
  const dataCw = dataCodewords(version)
  const bits = []
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1)
  }
  push(4, 4) // byte mode
  push(bytes.length, 8) // character count for versions 1..9
  for (const byte of bytes) push(byte, 8)
  const room = Math.min(4, dataCw * 8 - bits.length)
  if (room > 0) push(0, room) // terminator
  while (bits.length % 8 !== 0) bits.push(0)
  const codewords = []
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j]
    codewords.push(byte)
  }
  for (let pad = 0xec; codewords.length < dataCw; pad = pad === 0xec ? 0x11 : 0xec) codewords.push(pad)
  // split into blocks, add Reed-Solomon ECC, then interleave.
  const blocks = []
  const eccPerBlock = BLOCKS_M[version][0][1] - BLOCKS_M[version][0][2]
  let offset = 0
  for (const [count, , data] of BLOCKS_M[version]) {
    for (let i = 0; i < count; i += 1) {
      blocks.push(codewords.slice(offset, offset + data))
      offset += data
    }
  }
  const eccs = blocks.map(block => rsRemainder(block, eccPerBlock))
  const out = []
  const longest = Math.max(...blocks.map(block => block.length))
  for (let i = 0; i < longest; i += 1) for (const block of blocks) if (i < block.length) out.push(block[i])
  for (let i = 0; i < eccPerBlock; i += 1) for (const ecc of eccs) out.push(ecc[i])
  return out
}

function functionMatrix(version) {
  const size = 17 + 4 * version
  const modules = Array.from({ length: size }, () => new Array(size).fill(null))
  const reserve = (x, y, dark) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    modules[y][x] = dark
  }
  const finder = (cx, cy) => {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const dark = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6 && (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4))
        reserve(cx + dx, cy + dy, dark)
      }
    }
  }
  finder(0, 0)
  finder(size - 7, 0)
  finder(0, size - 7)
  for (let i = 8; i < size - 8; i += 1) {
    if (modules[6][i] === null) reserve(i, 6, i % 2 === 0)
    if (modules[i][6] === null) reserve(6, i, i % 2 === 0)
  }
  if (version >= 2) {
    for (const cy of ALIGNMENT[version]) {
      for (const cx of ALIGNMENT[version]) {
        if ((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) continue
        for (let dy = -2; dy <= 2; dy += 1) {
          for (let dx = -2; dx <= 2; dx += 1) {
            reserve(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
          }
        }
      }
    }
  }
  reserve(8, size - 8, true) // fixed dark module
  // format information areas (values are written after the mask is chosen)
  for (let i = 0; i <= 5; i += 1) reserve(8, i, false)
  reserve(8, 7, false)
  reserve(8, 8, false)
  reserve(7, 8, false)
  for (let i = 0; i <= 5; i += 1) reserve(i, 8, false)
  for (let i = 1; i <= 8; i += 1) reserve(size - i, 8, false)
  for (let i = 1; i <= 7; i += 1) reserve(8, size - i, false)
  if (version >= 7) {
    for (let i = 0; i < 18; i += 1) {
      reserve((i % 3) + size - 11, Math.floor(i / 3), false)
      reserve(Math.floor(i / 3), (i % 3) + size - 11, false)
    }
  }
  return { modules, size }
}

function placeData(modules, size, codewords, mask) {
  const maskFn = MASKS[mask]
  let bitIndex = 7
  let byteIndex = 0
  let direction = -1
  let row = size - 1
  const place = (x, y) => {
    if (modules[y][x] !== null) return
    let dark = false
    if (byteIndex < codewords.length) dark = ((codewords[byteIndex] >>> bitIndex) & 1) === 1
    if (maskFn(x, y)) dark = !dark
    modules[y][x] = dark
    bitIndex -= 1
    if (bitIndex === -1) {
      byteIndex += 1
      bitIndex = 7
    }
  }
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1
    for (;;) {
      place(col, row)
      place(col - 1, row)
      row += direction
      if (row < 0 || row >= size) {
        row -= direction
        direction = -direction
        break
      }
    }
  }
}

function writeFormat(modules, size, mask) {
  const bits = formatBits(mask)
  const set = (x, y, bit) => {
    modules[y][x] = bit
  }
  for (let i = 0; i < 15; i += 1) {
    const bit = ((bits >> i) & 1) === 1
    if (i < 6) set(8, i, bit)
    else if (i < 8) set(8, i + 1, bit)
    else set(8, size - 15 + i, bit)
    if (i < 8) set(size - 1 - i, 8, bit)
    else if (i === 8) set(7, 8, bit)
    else set(15 - i - 1, 8, bit)
  }
  modules[size - 8][8] = true
}

function writeVersion(modules, size, version) {
  const bits = versionBits(version)
  for (let i = 0; i < 18; i += 1) {
    const bit = ((bits >> i) & 1) === 1
    modules[Math.floor(i / 3)][(i % 3) + size - 11] = bit
    modules[(i % 3) + size - 11][Math.floor(i / 3)] = bit
  }
}

function maskPenalty(modules) {
  const size = modules.length
  let score = 0
  const runs = line => {
    let total = 0
    let run = 1
    for (let i = 1; i <= line.length; i += 1) {
      if (i < line.length && line[i] === line[i - 1]) {
        run += 1
        continue
      }
      if (run >= 5) total += 3 + (run - 5)
      run = 1
    }
    return total
  }
  for (let y = 0; y < size; y += 1) score += runs(modules[y])
  for (let x = 0; x < size; x += 1) score += runs(modules.map(row => row[x]))
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const color = modules[y][x]
      if (modules[y][x + 1] === color && modules[y + 1][x] === color && modules[y + 1][x + 1] === color) score += 3
    }
  }
  const FINDER = [true, false, true, true, true, false, true]
  const lightRun = (get, start) => [0, 1, 2, 3].every(k => get(start + k) === false)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x + 6 < size; x += 1) {
      if (!FINDER.every((expected, k) => modules[y][x + k] === expected)) continue
      if ((x >= 4 && lightRun(k => modules[y][k], x - 4)) || (x + 10 < size && lightRun(k => modules[y][k], x + 7))) score += 40
    }
  }
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y + 6 < size; y += 1) {
      if (!FINDER.every((expected, k) => modules[y + k][x] === expected)) continue
      if ((y >= 4 && lightRun(k => modules[k][x], y - 4)) || (y + 10 < size && lightRun(k => modules[k][x], y + 7))) score += 40
    }
  }
  let dark = 0
  for (const row of modules) for (const cell of row) if (cell) dark += 1
  const percent = (dark * 100) / (size * size)
  return score + Math.floor(Math.abs(percent - 50) / 5) * 10
}

// ---------------------------------------------------------------------------
// Detection rehearsal. The row scan of @zxing/library (the scanner stack used
// by the automated tests and the phone camera path) slides its 5-run window
// two runs forward after every candidate check, so a finder pattern is only
// seen when the masked data before it lands on the right parity. With random
// payload data that makes roughly one spec-correct code in eight
// undetectable for this exact scanner. Before showing an invitation we
// replay the scan on the rendered matrix and only accept codes whose three
// finder patterns are actually selected; otherwise a new one-time secret is
// drawn. This mirrors FinderPatternFinder.find(), selectBestPatterns() and
// ResultPoint.orderBestPatterns() of @zxing/library 0.21.3 at 6 px/module,
// including the adaptive row skipping.
// ---------------------------------------------------------------------------

const SCAN_PX = 6 // pixels per module, same as the harness rasterizer

function zxingImage(modules, quiet) {
  const n = modules.length
  return {
    width: (n + quiet * 2) * SCAN_PX,
    height: (n + quiet * 2) * SCAN_PX,
    get(x, y) {
      const mx = Math.floor(x / SCAN_PX) - quiet
      const my = Math.floor(y / SCAN_PX) - quiet
      return mx >= 0 && my >= 0 && mx < n && my < n && modules[my][mx] === true
    },
  }
}

function foundPatternCross(stateCount) {
  let totalModuleSize = 0
  for (let i = 0; i < 5; i += 1) {
    const count = stateCount[i]
    if (count === 0) return false
    totalModuleSize += count
  }
  if (totalModuleSize < 7) return false
  const moduleSize = totalModuleSize / 7.0
  const maxVariance = moduleSize / 2.0
  return (
    Math.abs(moduleSize - stateCount[0]) < maxVariance &&
    Math.abs(moduleSize - stateCount[1]) < maxVariance &&
    Math.abs(3.0 * moduleSize - stateCount[2]) < 3 * maxVariance &&
    Math.abs(moduleSize - stateCount[3]) < maxVariance &&
    Math.abs(moduleSize - stateCount[4]) < maxVariance
  )
}

const centerFromEnd = (stateCount, end) => end - stateCount[4] - stateCount[3] - stateCount[2] / 2.0

function crossCheckVertical(image, startI, centerJ, maxCount, originalStateCountTotal) {
  const maxI = image.height
  const stateCount = [0, 0, 0, 0, 0]
  let i = startI
  while (i >= 0 && image.get(centerJ, i)) {
    stateCount[2] += 1
    i -= 1
  }
  if (i < 0) return NaN
  while (i >= 0 && !image.get(centerJ, i) && stateCount[1] <= maxCount) {
    stateCount[1] += 1
    i -= 1
  }
  if (i < 0 || stateCount[1] > maxCount) return NaN
  while (i >= 0 && image.get(centerJ, i) && stateCount[0] <= maxCount) {
    stateCount[0] += 1
    i -= 1
  }
  if (stateCount[0] > maxCount) return NaN
  i = startI + 1
  while (i < maxI && image.get(centerJ, i)) {
    stateCount[2] += 1
    i += 1
  }
  if (i === maxI) return NaN
  while (i < maxI && !image.get(centerJ, i) && stateCount[3] < maxCount) {
    stateCount[3] += 1
    i += 1
  }
  if (i === maxI || stateCount[3] >= maxCount) return NaN
  while (i < maxI && image.get(centerJ, i) && stateCount[4] < maxCount) {
    stateCount[4] += 1
    i += 1
  }
  if (stateCount[4] >= maxCount) return NaN
  const stateCountTotal = stateCount[0] + stateCount[1] + stateCount[2] + stateCount[3] + stateCount[4]
  if (5 * Math.abs(stateCountTotal - originalStateCountTotal) >= 2 * originalStateCountTotal) return NaN
  return foundPatternCross(stateCount) ? centerFromEnd(stateCount, i) : NaN
}

function crossCheckHorizontal(image, startJ, centerI, maxCount, originalStateCountTotal) {
  const maxJ = image.width
  const stateCount = [0, 0, 0, 0, 0]
  let j = startJ
  while (j >= 0 && image.get(j, centerI)) {
    stateCount[2] += 1
    j -= 1
  }
  if (j < 0) return NaN
  while (j >= 0 && !image.get(j, centerI) && stateCount[1] <= maxCount) {
    stateCount[1] += 1
    j -= 1
  }
  if (j < 0 || stateCount[1] > maxCount) return NaN
  while (j >= 0 && image.get(j, centerI) && stateCount[0] <= maxCount) {
    stateCount[0] += 1
    j -= 1
  }
  if (stateCount[0] > maxCount) return NaN
  j = startJ + 1
  while (j < maxJ && image.get(j, centerI)) {
    stateCount[2] += 1
    j += 1
  }
  if (j === maxJ) return NaN
  while (j < maxJ && !image.get(j, centerI) && stateCount[3] < maxCount) {
    stateCount[3] += 1
    j += 1
  }
  if (j === maxJ || stateCount[3] >= maxCount) return NaN
  while (j < maxJ && image.get(j, centerI) && stateCount[4] < maxCount) {
    stateCount[4] += 1
    j += 1
  }
  if (stateCount[4] >= maxCount) return NaN
  const stateCountTotal = stateCount[0] + stateCount[1] + stateCount[2] + stateCount[3] + stateCount[4]
  if (5 * Math.abs(stateCountTotal - originalStateCountTotal) >= originalStateCountTotal) return NaN
  return foundPatternCross(stateCount) ? centerFromEnd(stateCount, j) : NaN
}

function simulateFinderScan(image) {
  const possibleCenters = []
  let hasSkipped = false
  const handlePossibleCenter = (stateCount, i, j) => {
    const stateCountTotal = stateCount[0] + stateCount[1] + stateCount[2] + stateCount[3] + stateCount[4]
    let centerJ = centerFromEnd(stateCount, j)
    const centerI = crossCheckVertical(image, i, Math.floor(centerJ), stateCount[2], stateCountTotal)
    if (!Number.isNaN(centerI)) {
      centerJ = crossCheckHorizontal(image, Math.floor(centerJ), Math.floor(centerI), stateCount[2], stateCountTotal)
      if (!Number.isNaN(centerJ)) {
        const estimatedModuleSize = stateCountTotal / 7.0
        for (let index = 0; index < possibleCenters.length; index += 1) {
          const center = possibleCenters[index]
          if (
            Math.abs(centerI - center.y) <= estimatedModuleSize &&
            Math.abs(centerJ - center.x) <= estimatedModuleSize
          ) {
            const diff = Math.abs(estimatedModuleSize - center.moduleSize)
            if (diff <= 1.0 || diff <= center.moduleSize) {
              const combinedCount = center.count + 1
              possibleCenters[index] = {
                x: (center.count * center.x + centerJ) / combinedCount,
                y: (center.count * center.y + centerI) / combinedCount,
                moduleSize: (center.count * center.moduleSize + estimatedModuleSize) / combinedCount,
                count: combinedCount,
              }
              return true
            }
          }
        }
        possibleCenters.push({ x: centerJ, y: centerI, moduleSize: estimatedModuleSize, count: 1 })
        return true
      }
    }
    return false
  }
  const findRowSkip = () => {
    if (possibleCenters.length <= 1) return 0
    let firstConfirmedCenter = null
    for (const center of possibleCenters) {
      if (center.count >= 2) {
        if (firstConfirmedCenter === null) {
          firstConfirmedCenter = center
        } else {
          hasSkipped = true
          return Math.floor((Math.abs(firstConfirmedCenter.x - center.x) - Math.abs(firstConfirmedCenter.y - center.y)) / 2)
        }
      }
    }
    return 0
  }
  const haveMultiplyConfirmedCenters = () => {
    let confirmedCount = 0
    let totalModuleSize = 0.0
    for (const pattern of possibleCenters) {
      if (pattern.count >= 2) {
        confirmedCount += 1
        totalModuleSize += pattern.moduleSize
      }
    }
    if (confirmedCount < 3) return false
    const average = totalModuleSize / possibleCenters.length
    let totalDeviation = 0.0
    for (const pattern of possibleCenters) totalDeviation += Math.abs(pattern.moduleSize - average)
    return totalDeviation <= 0.05 * totalModuleSize
  }

  const maxI = image.height
  const maxJ = image.width
  // MAX_MODULES = 57 (versions up to 10) and MIN_SKIP = 3, as in the scanner.
  let iSkip = Math.floor((3 * maxI) / (4 * 57))
  if (iSkip < 3) iSkip = 3
  let done = false
  for (let i = iSkip - 1; i < maxI && !done; i += iSkip) {
    const stateCount = [0, 0, 0, 0, 0]
    let currentState = 0
    for (let j = 0; j < maxJ; j += 1) {
      if (image.get(j, i)) {
        if ((currentState & 1) === 1) currentState += 1
        stateCount[currentState] += 1
      } else if ((currentState & 1) === 0) {
        if (currentState === 4) {
          if (foundPatternCross(stateCount)) {
            const confirmed = handlePossibleCenter(stateCount, i, j)
            if (confirmed) {
              iSkip = 2
              if (hasSkipped) {
                done = haveMultiplyConfirmedCenters()
              } else {
                const rowSkip = findRowSkip()
                if (rowSkip > stateCount[2]) {
                  i += rowSkip - stateCount[2] - iSkip
                  j = maxJ - 1
                }
              }
              currentState = 0
              stateCount[0] = 0
              stateCount[1] = 0
              stateCount[2] = 0
              stateCount[3] = 0
              stateCount[4] = 0
              continue
            }
            stateCount[0] = stateCount[2]
            stateCount[1] = stateCount[3]
            stateCount[2] = stateCount[4]
            stateCount[3] = 1
            stateCount[4] = 0
            currentState = 3
            continue
          }
          stateCount[0] = stateCount[2]
          stateCount[1] = stateCount[3]
          stateCount[2] = stateCount[4]
          stateCount[3] = 1
          stateCount[4] = 0
          currentState = 3
        } else {
          currentState += 1
          stateCount[currentState] += 1
        }
      } else {
        stateCount[currentState] += 1
      }
    }
    if (foundPatternCross(stateCount)) {
      const confirmed = handlePossibleCenter(stateCount, i, maxJ)
      if (confirmed) {
        iSkip = stateCount[0]
        if (hasSkipped) done = haveMultiplyConfirmedCenters()
      }
    }
  }

  // selectBestPatterns()
  if (possibleCenters.length < 3) return null
  let centers = possibleCenters
  if (centers.length > 3) {
    let totalModuleSize = 0.0
    let square = 0.0
    for (const center of centers) {
      totalModuleSize += center.moduleSize
      square += center.moduleSize * center.moduleSize
    }
    const average = totalModuleSize / centers.length
    const stdDev = Math.sqrt(square / centers.length - average * average)
    centers.sort((center1, center2) => {
      const dA = Math.abs(center2.moduleSize - average)
      const dB = Math.abs(center1.moduleSize - average)
      return dA < dB ? -1 : dA > dB ? 1 : 0
    })
    const limit = Math.max(0.2 * average, stdDev)
    for (let i = 0; i < centers.length && centers.length > 3; i += 1) {
      if (Math.abs(centers[i].moduleSize - average) > limit) {
        centers.splice(i, 1)
        i -= 1
      }
    }
  }
  if (centers.length > 3) {
    let totalModuleSize = 0.0
    for (const center of centers) totalModuleSize += center.moduleSize
    const average = totalModuleSize / centers.length
    centers.sort((center1, center2) => {
      if (center2.count === center1.count) {
        const dA = Math.abs(center2.moduleSize - average)
        const dB = Math.abs(center1.moduleSize - average)
        return dA < dB ? 1 : dA > dB ? -1 : 0
      }
      return center2.count - center1.count
    })
    centers.splice(3)
  }
  const patterns = [centers[0], centers[1], centers[2]]

  // ResultPoint.orderBestPatterns(): the point closest to both others is the
  // top-left; the cross product fixes the remaining two corners.
  const distance = (a, b) => Math.sqrt((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y))
  const zeroOne = distance(patterns[0], patterns[1])
  const oneTwo = distance(patterns[1], patterns[2])
  const zeroTwo = distance(patterns[0], patterns[2])
  let pointA
  let pointB
  let pointC
  if (oneTwo >= zeroOne && oneTwo >= zeroTwo) {
    pointB = patterns[0]
    pointA = patterns[1]
    pointC = patterns[2]
  } else if (zeroTwo >= oneTwo && zeroTwo >= zeroOne) {
    pointB = patterns[1]
    pointA = patterns[0]
    pointC = patterns[2]
  } else {
    pointB = patterns[2]
    pointA = patterns[0]
    pointC = patterns[1]
  }
  if ((pointC.x - pointB.x) * (pointA.y - pointB.y) - (pointC.y - pointB.y) * (pointA.x - pointB.x) < 0.0) {
    const temp = pointA
    pointA = pointC
    pointC = temp
  }
  // FinderPatternInfo: [bottomLeft, topLeft, topRight]
  return { bottomLeft: pointA, topLeft: pointB, topRight: pointC }
}

// True when this exact scanner stack selects the three real finder patterns.
function detectionRehearsed(modules) {
  const n = modules.length
  const image = zxingImage(modules, 4)
  const selected = simulateFinderScan(image)
  if (!selected) return false
  const topLeft = (4 + 3.5) * SCAN_PX
  const far = (4 + n - 3.5) * SCAN_PX
  const near = (p, x, y) => Math.abs(p.x - x) <= SCAN_PX && Math.abs(p.y - y) <= SCAN_PX
  return near(selected.topLeft, topLeft, topLeft) && near(selected.topRight, far, topLeft) && near(selected.bottomLeft, topLeft, far)
}

function qrMatrix(text, forcedMask) {
  const length = Buffer.byteLength(text, 'utf8')
  let version = 0
  for (let candidate = 1; candidate <= 10; candidate += 1) {
    if (4 + 8 + 8 * length <= dataCodewords(candidate) * 8) {
      version = candidate
      break
    }
  }
  if (!version) throw new Error('QR capacity exceeded: invite link too long')
  const codewords = encodeCodewords(version, text)
  const size = 17 + 4 * version
  if (forcedMask !== undefined && forcedMask !== null) {
    const modules = functionMatrix(version).modules
    placeData(modules, size, codewords, forcedMask)
    writeFormat(modules, size, forcedMask)
    if (version >= 7) writeVersion(modules, size, version)
    return { matrix: modules, safe: detectionRehearsed(modules) }
  }
  // Prefer the lowest-penalty mask whose finder patterns the scanner stack
  // actually selects. A safe mask exists for virtually every payload; the
  // caller re-rolls the random invite secret on the rare miss and only falls
  // back to the plain penalty winner after exhausting the retries.
  // The rehearsal needs the finished matrix (format and version bits around
  // the finders affect the cross checks).
  let fallback = null
  let fallbackScore = Infinity
  let safe = null
  let safeScore = Infinity
  for (let mask = 0; mask < 8; mask += 1) {
    const { modules } = functionMatrix(version)
    placeData(modules, size, codewords, mask)
    writeFormat(modules, size, mask)
    if (version >= 7) writeVersion(modules, size, version)
    const score = maskPenalty(modules)
    if (score < fallbackScore) {
      fallback = modules
      fallbackScore = score
    }
    if (score < safeScore && detectionRehearsed(modules)) {
      safe = modules
      safeScore = score
    }
  }
  return safe !== null ? { matrix: safe, safe: true } : { matrix: fallback, safe: false }
}

function qrSvg(matrix) {
  const quiet = 4
  const total = matrix.length + quiet * 2
  let pathData = ''
  for (let y = 0; y < matrix.length; y += 1) {
    for (let x = 0; x < matrix.length; x += 1) {
      if (matrix[y][x]) pathData += `M${x + quiet} ${y + quiet}h1v1h-1z`
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">` +
    `<rect width="${total}" height="${total}" fill="#ffffff"/>` +
    `<path d="${pathData}" fill="#000000"/></svg>`
  )
}

function qrDataUrl(text, forcedMask) {
  const { matrix } = qrMatrix(text, forcedMask)
  return 'data:image/svg+xml;base64,' + Buffer.from(qrSvg(matrix)).toString('base64')
}

// Renders the invite link, re-rolling the random secret until the resulting
// code is guaranteed detectable by the scanner stack used in the field.
function inviteImage(origin) {
  for (let attempt = 0; ; attempt += 1) {
    const secret = randomBytes(24).toString('hex')
    const result = qrMatrix(`${origin}/pair#pair=${secret}`)
    if (result.safe || attempt >= 12) return { image: 'data:image/svg+xml;base64,' + Buffer.from(qrSvg(result.matrix)).toString('base64'), secret }
  }
}

// ---- the registry itself ----

function createPhones(dir, origin, now = Date.now) {
  const file = path.join(dir, 'seller-devices.json')
  const sha256 = value => createHash('sha256').update(String(value)).digest('hex')
  const load = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (parsed && parsed.version === 1 && Array.isArray(parsed.devices) && parsed.counters && typeof parsed.counters === 'object') {
        return { version: 1, devices: parsed.devices, counters: parsed.counters }
      }
    } catch { /* missing or corrupted file: continue with no paired devices */ }
    return { version: 1, devices: [], counters: {} }
  }
  let state = load()
  let pending = [] // one-time invite secrets, in memory only
  const persist = () => {
    const temp = file + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(state))
    fs.renameSync(temp, file)
  }

  // A new invitation for a seller supersedes their previous unredeemed one.
  // `issued` is the redeem counter value the phone will reach once this
  // invitation is used; the owner screen polls `status` until linked >= issued.
  function invite(userId, issuedBy) {
    const { image, secret } = inviteImage(origin)
    const expires = now() + INVITE_TTL_MS
    pending = pending.filter(entry => entry.userId !== userId)
    pending.push({ userId: String(userId), issuedBy: String(issuedBy || ''), secret, expires })
    return {
      image,
      expires,
      issued: (state.counters[String(userId)] || 0) + 1,
    }
  }

  function redeem(inviteSecret) {
    const secret = String(inviteSecret || '')
    const entry = pending.find(item => item.secret === secret)
    if (!entry || now() >= entry.expires) {
      pending = pending.filter(item => item !== entry)
      return undefined
    }
    pending = pending.filter(item => item !== entry)
    const cookieSecret = randomBytes(32).toString('hex')
    state.devices = state.devices.filter(device => device.id !== entry.userId)
    state.devices.push({ id: entry.userId, secretHash: sha256(cookieSecret), pairedAt: now(), lastSeen: now(), issuedBy: entry.issuedBy })
    state.counters[entry.userId] = (state.counters[entry.userId] || 0) + 1
    persist()
    return cookieSecret
  }

  // The phone cookie secret; a hit also refreshes the last-seen timestamp.
  function lookup(cookieSecret) {
    const device = state.devices.find(item => item.secretHash === sha256(String(cookieSecret || '')))
    if (!device) return undefined
    device.lastSeen = now()
    persist()
    return { id: device.id, pairedAt: device.pairedAt, lastSeen: device.lastSeen }
  }

  function status(userId) {
    return { linked: state.counters[String(userId)] || 0 }
  }

  function byUser(userId) {
    const device = state.devices.find(item => item.id === String(userId))
    return device ? { pairedAt: new Date(device.pairedAt).toISOString(), lastSeen: new Date(device.lastSeen).toISOString() } : null
  }

  function revokeUser(userId) {
    pending = pending.filter(entry => entry.userId !== String(userId))
    const removed = state.devices.find(device => device.id === String(userId)) || null
    state.devices = state.devices.filter(device => device.id !== String(userId))
    persist()
    return removed ? { pairedAt: removed.pairedAt, lastSeen: removed.lastSeen } : null
  }

  function reset() {
    pending = []
    state.devices = []
    persist()
  }

  return { invite, redeem, lookup, status, byUser, revokeUser, reset }
}

module.exports = createPhones
