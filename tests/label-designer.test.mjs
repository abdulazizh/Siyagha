import { describe, it, expect, afterEach } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { makeHarness, addSupplier, receive, expectCode } from './helpers.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const L = require(path.join(root, 'core', 'labels.cjs'))
const { labelsHtml } = require(path.join(root, 'infrastructure', 'print.cjs'))

const harnesses = []
async function harness() { const h = await makeHarness(); harnesses.push(h); return h }
afterEach(async () => { while (harnesses.length) await harnesses.pop().close() })

// Geometry of the five prototype presets (core/labels.cjs PRESETS).
const BUTTERFLY = { baseTemplateId: 'butterfly_56x13', widthMm: 56, heightMm: 13, tailMm: 12, faceCount: 2 }
const BOX = { baseTemplateId: 'box_50x25', widthMm: 50, heightMm: 25, tailMm: 0, faceCount: 1 }

// A design of the element model: every item is an element placed in
// millimetres from the top-left corner of the label before folding.
function design(geometry = BUTTERFLY, patches = {}, extra = {}) {
  const elements = L.defaultElements(geometry).map(element => (
    patches[element.key] ? { ...element, ...patches[element.key] } : element
  ))
  return {
    baseTemplateId: geometry.baseTemplateId,
    name: 'تصميم اختبار',
    widthMm: geometry.widthMm,
    heightMm: geometry.heightMm,
    tailMm: geometry.tailMm,
    faceCount: geometry.faceCount,
    fields: {
      showShop: true, showCategory: true, showKarat: true, showWeight: true, showLogo: false,
      weightType: 'net', barcodeFace: 0, fontScale: 1, layout: 'top',
    },
    elements,
    ...extra,
  }
}

// A piece on hand, ready to be printed.
async function onePiece(app, owner) {
  const supplier = await addSupplier(app, owner, 'مورد الاختبار')
  const rec = await receive(app, owner, { supplierId: supplier.id, lines: [{ karat: 21, gross: '5.000' }] })
  return rec.result.items[0]
}

describe('TC-LBL label designer', () => {
  it('TC-LBL-001: opens the five presets and saves modified copies under independent names', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app

    const listed = await app.labels.listTemplates(owner)
    expect(listed.presets.map(preset => preset.id)).toEqual([
      'box_50x25', 'small_40x20', 'butterfly_56x13', 'dumbbell_75x13', 'tail_72x10',
    ])
    // The database seeds one default design; the five presets are separate.
    expect(listed.templates.map(template => template.id)).toEqual(['tpl_default'])

    const first = await app.labels.saveTemplate(owner, design(BUTTERFLY, {}, { name: 'تصميم أول' }))
    const second = await app.labels.saveTemplate(owner, design(BOX, {}, { name: 'تصميم ثانٍ' }))
    expect(first.id).not.toBe(second.id)

    const after = await app.labels.listTemplates(owner)
    // The five prototype presets stay available after saving.
    expect(after.presets).toHaveLength(5)
    expect(after.templates.map(template => template.name).sort()).toEqual(['الافتراضي', 'تصميم أول', 'تصميم ثانٍ'].sort())
    expect(after.templates.map(template => template.id).sort()).toEqual([first.id, second.id, 'tpl_default'].sort())
  })

  it('TC-LBL-002: keeps the millimetre position of every element after reopening the design', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app

    const saved = await app.labels.saveTemplate(owner, design(BUTTERFLY, {
      logo: { visible: true, x: 35, y: 5, w: 4, h: 2 },
      code: { x: 1, y: 9.5 },
      category: { x: 35, y: 4.5 },
    }))
    expect(saved.layoutSpec.elements).toHaveLength(7)

    const reopened = (await app.labels.listTemplates(owner)).templates.find(template => template.id === saved.id)
    const byKey = Object.fromEntries(reopened.layoutSpec.elements.map(element => [element.key, element]))
    expect(byKey.logo).toMatchObject({ x: 35, y: 5, w: 4, h: 2, visible: true })
    expect(byKey.code).toMatchObject({ x: 1, y: 9.5 })
    expect(byKey.category).toMatchObject({ x: 35, y: 4.5 })
    // Each element keeps its own place.
    expect(byKey.shop.x).not.toBe(byKey.category.x)
    expect(byKey.shop.x).not.toBe(byKey.code.x)
  })

  it('TC-LBL-002b: names and units of the elements are free and printed as written', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app

    const saved = await app.labels.saveTemplate(owner, design(BUTTERFLY, {
      karat: { prefix: '', suffix: 'k' },
      weight: { prefix: 'wt:', suffix: '', unit: 'g' },
    }))
    const byKey = Object.fromEntries(saved.layoutSpec.elements.map(element => [element.key, element]))
    expect(byKey.karat).toMatchObject({ prefix: '', suffix: 'k' })
    expect(byKey.weight).toMatchObject({ prefix: 'wt:', suffix: '', unit: 'g' })

    const payload = {
      shopName: 'محل الصياغة', categoryName: 'خاتم', karat: 21,
      net: '5.000', gross: '5.000', barcode: 'SG0000001',
    }
    // The wording is exactly what the owner wrote.
    expect(L.elementText(byKey.karat, payload)).toBe('21k')
    expect(L.elementText(byKey.weight, payload)).toBe('wt: 5.000 g')

    // The printed label carries the same wording.
    const html = labelsHtml([{ copies: 1, payload: { ...payload, layout: saved.layoutSpec } }])
    expect(html).toContain('21k')
    expect(html).toContain('wt: 5.000 g')
    expect(html).not.toContain('عيار 21')
    expect(html).not.toContain('صافي 5.000 غ')

    // The default wording stays the classic one.
    const defaults = L.normalizeElements(design(BUTTERFLY).elements, BUTTERFLY)
    expect(L.elementText(defaults.find(element => element.key === 'karat'), payload)).toBe('عيار 21')
    expect(L.elementText(defaults.find(element => element.key === 'weight'), payload)).toBe('صافي 5.000 غ')

    // A word longer than the limit is refused.
    await expectCode(
      app.labels.saveTemplate(owner, design(BUTTERFLY, { category: { prefix: 'x'.repeat(30) } })),
      'INVALID_INPUT',
    )
  })

  it('TC-LBL-003: changes only the selected element and never the piece data', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const item = await onePiece(app, owner)

    const first = await app.labels.saveTemplate(owner, design(BUTTERFLY))
    const elements = first.layoutSpec.elements.map(element => (
      element.key === 'shop' ? { ...element, x: 36, y: 0.5, w: 18, h: 3, fontSize: 12, align: 'center' } : element
    ))
    const second = await app.labels.saveTemplate(owner, {
      ...design(BUTTERFLY), id: first.id, version: first.version, elements,
    })

    expect(second.layoutSpec.elements.find(element => element.key === 'shop')).toMatchObject({
      x: 36, y: 0.5, w: 18, h: 3, fontSize: 12, align: 'center',
    })
    // Every other element is untouched.
    for (const before of first.layoutSpec.elements) {
      if (before.key === 'shop') continue
      expect(second.layoutSpec.elements.find(element => element.key === before.key)).toEqual(before)
    }
    // The piece data did not move.
    const card = await app.inventory.getItem(owner, { itemId: item.id })
    expect(card.netMg).toBe(item.netMg)
    expect(card.grossMg).toBe(item.grossMg)
    expect(card.karat).toBe(21)
    expect(card.status).toBe('AVAILABLE')
  })

  it('TC-LBL-004: keeps the printed size, prints no guide and restores the exact positions', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app

    const saved = await app.labels.saveTemplate(owner, design(BUTTERFLY, {
      logo: { visible: true, x: 35, y: 5, w: 4, h: 2 },
    }))
    const html = labelsHtml([{
      copies: 1,
      payload: {
        barcode: 'SG0000001', itemCode: 'SG0000001', shopName: 'محل الصياغة', categoryName: 'خاتم',
        karat: 21, net: '5.000', gross: '5.000', other: '0', netMg: 5000, grossMg: 5000, otherMg: 0,
        layout: saved.layoutSpec,
      },
    }])

    // The zoom of the designer never reaches the printed size.
    expect(html).toContain('width:56mm')
    expect(html).toContain('height:13mm')
    expect(html).not.toContain('zoom')
    // The alignment guides are preview only.
    expect(html).not.toContain('lp-face-guide')
    expect(html).not.toContain('lp-neck-guide')
    expect(html).not.toContain('snap-guide')
    // The element position is printed in millimetres.
    expect(html).toContain('left:35mm')
    expect(html).toContain('top:5mm')

    // Undo and redo land on the same millimetres.
    const again = await app.labels.saveTemplate(owner, {
      ...design(BUTTERFLY, { logo: { visible: true, x: 35, y: 5, w: 4, h: 2 } }),
      id: saved.id,
      version: saved.version,
    })
    expect(again.layoutSpec.elements.find(element => element.key === 'logo')).toMatchObject({ x: 35, y: 5, w: 4, h: 2 })
  })

  it('TC-LBL-005: rotates an element inside a face and refuses the fold and the label edge', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app

    for (const rotation of [0, 90, 180, 270]) {
      const saved = await app.labels.saveTemplate(owner, design(BUTTERFLY, {
        logo: { visible: true, x: 35, y: 5, w: 4, h: 2, rotation },
      }))
      const logo = saved.layoutSpec.elements.find(element => element.key === 'logo')
      expect(logo.rotation).toBe(rotation)
      const box = L.elementBox(logo)
      if (rotation === 90 || rotation === 270) {
        expect(box.w).toBeCloseTo(2, 5)
        expect(box.h).toBeCloseTo(4, 5)
      } else {
        expect(box).toMatchObject({ w: 4, h: 2 })
      }
    }

    // On the connector between the two faces.
    const onFold = await expectCode(
      app.labels.saveTemplate(owner, design(BUTTERFLY, { logo: { visible: true, x: 23, y: 2, w: 6, h: 3 } })),
      'INVALID_INPUT',
    )
    expect(onFold.message).toContain('الوصلة')
    expect(onFold.field).toBe('elements')

    // Outside the label.
    const outside = await expectCode(
      app.labels.saveTemplate(owner, design(BUTTERFLY, { logo: { visible: true, x: 50, y: 10, w: 10, h: 2 } })),
      'INVALID_INPUT',
    )
    expect(outside.message).toContain('خارج حدود الملصق')

    // Over the quiet zone of the barcode.
    const overCode = await expectCode(
      app.labels.saveTemplate(owner, design(BUTTERFLY, { shop: { x: 2, y: 4, w: 8, h: 2 } })),
      'INVALID_INPUT',
    )
    expect(overCode.message).toContain('هامش رمز الباركود')
  })

  it('TC-LBL-006: names the element and the piece and blocks the invalid print', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const item = await onePiece(app, owner)

    // A barcode number box too small for the code of the piece.
    const saved = await app.labels.saveTemplate(owner, design(BUTTERFLY, {
      code: { x: 1, y: 11, w: 1.5, h: 1 },
    }))
    const error = await expectCode(
      app.labels.createPrintBatch(owner, { itemIds: [item.id], templateId: saved.id }),
      'INVALID_INPUT',
    )
    expect(error.message).toContain('رقم الباركود')
    expect(error.message).toContain(item.itemCode)
    expect(error.details).toMatchObject({ element: 'code', itemCode: item.itemCode, itemId: item.id })

    // Nothing was queued: the transaction is rolled back.
    expect(await app.labels.listBatches(owner)).toHaveLength(0)

    // A field over the quiet zone of the barcode is refused before it is saved.
    const overCode = await expectCode(
      app.labels.saveTemplate(owner, design(BUTTERFLY, { shop: { x: 2, y: 4, w: 8, h: 2 } })),
      'INVALID_INPUT',
    )
    expect(overCode.message).toContain('هامش رمز الباركود')
  })

  it('TC-LBL-007: keeps the design and the default template for the owner and the print for the authorised', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const seller = (await h.createUser(owner, { username: 'seller1', displayName: 'بائع', roleIds: ['role_seller'] })).actor
    const stock = (await h.createUser(owner, { username: 'stock1', displayName: 'مخزون', roleIds: ['role_inventory'] })).actor
    const item = await onePiece(app, owner)

    const saved = await app.labels.saveTemplate(owner, design(BUTTERFLY))
    await app.labels.setDefault(owner, { id: saved.id })

    // A seller may not design, save or set the default template.
    await expectCode(app.labels.saveTemplate(seller, design(BUTTERFLY, {}, { name: 'تصميم البائع' })), 'FORBIDDEN')
    await expectCode(app.labels.setDefault(seller, { id: saved.id }), 'FORBIDDEN')
    await expectCode(app.labels.deleteTemplate(seller, { id: saved.id }), 'FORBIDDEN')

    // The authorised role still prints the default template.
    const batch = await app.labels.createPrintBatch(stock, { itemIds: [item.id] })
    expect(batch.template.id).toBe(saved.id)
    expect(batch.jobs).toHaveLength(1)
    expect(batch.jobs[0].barcode).toBe(item.itemCode)
  })

  it('TC-LBL-008: prints a sample, then changes the template and keeps the original job', async () => {
    const h = await harness()
    const owner = await h.setupOwner()
    const app = h.app
    const item = await onePiece(app, owner)

    const saved = await app.labels.saveTemplate(owner, design(BUTTERFLY))
    const batch = await app.labels.createPrintBatch(owner, { itemIds: [item.id], copies: 2, templateId: saved.id })
    const before = await app.labels.getBatch(owner, { batchId: batch.batchId })
    expect(before.jobs[0].barcode).toBe(item.itemCode)
    expect(before.jobs[0].copies).toBe(2)

    // The template changes after the job was queued.
    const moved = saved.layoutSpec.elements.map(element => (
      element.key === 'shop' ? { ...element, x: 36, y: 0.5, w: 18, h: 3 } : element
    ))
    await app.labels.saveTemplate(owner, { ...design(BUTTERFLY), id: saved.id, version: saved.version, elements: moved })

    const after = await app.labels.getBatch(owner, { batchId: batch.batchId })
    expect(after.jobs[0].barcode).toBe(before.jobs[0].barcode)
    expect(after.jobs[0].barcode).toBe(item.itemCode)
    // The job keeps the layout of the moment it was queued.
    const snapshotShop = after.jobs[0].payload.layout.elements.find(element => element.key === 'shop')
    expect(snapshotShop.x).toBe(40.16)
    expect(snapshotShop.w).toBe(14.52)

    // The stock did not change.
    const card = await app.inventory.getItem(owner, { itemId: item.id })
    expect(card.netMg).toBe(item.netMg)
    expect(card.grossMg).toBe(item.grossMg)
    expect(card.status).toBe('AVAILABLE')
    expect(card.history).toHaveLength(1)
  })
})
