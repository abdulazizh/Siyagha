'use strict'
const { id, requireActor, requirePermission, fail, cleanText, audit, getSetting, setSetting, activeKarats } = require('./helpers.cjs')

module.exports = function createSettings(ctx) {
  const { db } = ctx

  async function publicInfo() {
    return db.read(async q => ({
      shopName: await getSetting(q, 'shop_name', 'محل الصياغة'),
      logoDataUrl: await getSetting(q, 'logo_data_url', '') || null,
    }))
  }

  async function get(actor) {
    requireActor(actor)
    return db.read(async q => ({
      shopName: await getSetting(q, 'shop_name', 'محل الصياغة'),
      logoDataUrl: await getSetting(q, 'logo_data_url', '') || null,
      theme: await getSetting(q, 'theme', 'light'),
      lockMinutes: Number(await getSetting(q, 'lock_minutes', '10')),
      categoryCount: Number(await q.scalar('SELECT count(*) FROM categories WHERE active = 1')),
    }))
  }

  async function save(actor, input = {}) {
    requirePermission(actor, 'settings.manage')
    return db.tx(async q => {
      const before = {
        shopName: await getSetting(q, 'shop_name', ''), logoDataUrl: await getSetting(q, 'logo_data_url', ''),
        theme: await getSetting(q, 'theme', 'light'), lockMinutes: Number(await getSetting(q, 'lock_minutes', '10')),
      }
      if (input.shopName !== undefined) {
        const shopName = cleanText(input.shopName, { max: 80, optional: false })
        await setSetting(q, 'shop_name', shopName)
      }
      if (input.logoDataUrl !== undefined) {
        const logo = input.logoDataUrl === null ? '' : String(input.logoDataUrl)
        if (logo && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(logo)) fail('INVALID_INPUT', 'الشعار يجب أن يكون صورة PNG أو JPEG أو WebP', { field: 'logoDataUrl' })
        if (logo.length > 7_000_000) fail('INVALID_INPUT', 'حجم الشعار يتجاوز 5 ميغابايت', { field: 'logoDataUrl' })
        await setSetting(q, 'logo_data_url', logo)
      }
      if (input.theme !== undefined) {
        const theme = String(input.theme || '')
        if (!['light', 'dark'].includes(theme)) fail('INVALID_INPUT', 'المظهر غير صالح', { field: 'theme' })
        await setSetting(q, 'theme', theme)
      }
      if (input.lockMinutes !== undefined) {
        const minutes = Number(input.lockMinutes)
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) fail('INVALID_INPUT', 'مدة القفل التلقائي بين 1 و120 دقيقة', { field: 'lockMinutes' })
        await setSetting(q, 'lock_minutes', String(minutes))
      }
      const after = {
        shopName: await getSetting(q, 'shop_name', ''), logoDataUrl: await getSetting(q, 'logo_data_url', ''),
        theme: await getSetting(q, 'theme', 'light'), lockMinutes: Number(await getSetting(q, 'lock_minutes', '10')),
      }
      await audit(q, ctx, {
        actorId: actor.id, action: 'SETTINGS_UPDATED', entityType: 'settings', entityId: 'shop',
        before: { ...before, logoDataUrl: before.logoDataUrl ? '[image]' : '' },
        after: { ...after, logoDataUrl: after.logoDataUrl ? '[image]' : '' },
      })
      return { shopName: after.shopName, logoDataUrl: after.logoDataUrl || null, theme: after.theme, lockMinutes: after.lockMinutes }
    })
  }

  async function catalog(actor) {
    requireActor(actor)
    return db.read(async q => ({
      categories: (await q.all('SELECT id, name, active, sort_order FROM categories ORDER BY sort_order, name')).map(row => ({ id: row.id, name: row.name, active: Boolean(row.active), sortOrder: row.sort_order })),
      karats: (await q.all('SELECT id, karat, name, active, sort_order FROM karats ORDER BY sort_order, karat')).map(row => ({ id: row.id, karat: Number(row.karat), name: row.name, active: Boolean(row.active), sortOrder: row.sort_order })),
      countries: (await q.all('SELECT id, name, active FROM countries ORDER BY sort_order, name')).map(row => ({ ...row, active: Boolean(row.active) })),
    }))
  }


  async function addCategory(actor, input = {}) {
    requirePermission(actor, 'settings.manage')
    const name = cleanText(input.name, { max: 40, optional: false })
    return db.tx(async q => {
      const existing = await q.get('SELECT id, active FROM categories WHERE name = ?', [name])
      if (existing) {
        if (existing.active) fail('CONFLICT', 'الصنف موجود مسبقاً', { field: 'name' })
        await q.run('UPDATE categories SET active = 1 WHERE id = ?', [existing.id])
        await audit(q, ctx, { actorId: actor.id, action: 'CATEGORY_ENABLED', entityType: 'category', entityId: existing.id, after: { name } })
        return { id: existing.id, name, active: true }
      }
      const categoryId = 'cat_' + id().slice(0, 8)
      const sort = Number(await q.scalar('SELECT coalesce(max(sort_order),0)+1 FROM categories'))
      await q.run('INSERT INTO categories(id, name, active, sort_order, created_at) VALUES (?,?,1,?,?)', [categoryId, name, sort, ctx.now().toISOString()])
      await audit(q, ctx, { actorId: actor.id, action: 'CATEGORY_ADDED', entityType: 'category', entityId: categoryId, after: { name } })
      return { id: categoryId, name, active: true }
    })
  }

  async function setCategoryActive(actor, input = {}) {
    requirePermission(actor, 'settings.manage')
    const categoryId = String(input.id || '')
    return db.tx(async q => {
      const category = await q.get('SELECT id, name, active FROM categories WHERE id = ?', [categoryId])
      if (!category) fail('NOT_FOUND', 'الصنف غير موجود', { field: 'id' })
      const active = input.active ? 1 : 0
      await q.run('UPDATE categories SET active = ? WHERE id = ?', [active, categoryId])
      await audit(q, ctx, { actorId: actor.id, action: active ? 'CATEGORY_ENABLED' : 'CATEGORY_DISABLED', entityType: 'category', entityId: categoryId, before: { active: Boolean(category.active) }, after: { active: Boolean(active) } })
      return { id: categoryId, name: category.name, active: Boolean(active) }
    })
  }

  async function addCountry(actor, input = {}) {
    requirePermission(actor, 'settings.manage')
    const name = cleanText(input.name, { max: 40, optional: false })
    return db.tx(async q => {
      const existing = await q.get('SELECT id, active FROM countries WHERE name = ?', [name])
      if (existing?.active) fail('CONFLICT', 'بلد المنشأ موجود مسبقاً', { field: 'name' })
      const countryId = existing?.id || id()
      if (existing) {
        await q.run('UPDATE countries SET active = 1 WHERE id = ?', [countryId])
      } else {
        const sort = Number(await q.scalar('SELECT coalesce(max(sort_order),0)+1 FROM countries'))
        await q.run('INSERT INTO countries(id, name, active, sort_order) VALUES (?,?,1,?)', [countryId, name, sort])
      }
      await audit(q, ctx, { actorId: actor.id, action: existing ? 'COUNTRY_ENABLED' : 'COUNTRY_ADDED', entityType: 'country', entityId: countryId, after: { name, active: true } })
      return { id: countryId, name, active: true }
    })
  }

  async function setCountryActive(actor, input = {}) {
    requirePermission(actor, 'settings.manage')
    const active = Boolean(input.active)
    return db.tx(async q => {
      const country = await q.get('SELECT id, name, active FROM countries WHERE id = ?', [input.id || ''])
      if (!country) fail('NOT_FOUND', 'بلد المنشأ غير موجود', { field: 'id' })
      await q.run('UPDATE countries SET active = ? WHERE id = ?', [Number(active), country.id])
      await audit(q, ctx, { actorId: actor.id, action: active ? 'COUNTRY_ENABLED' : 'COUNTRY_DISABLED', entityType: 'country', entityId: country.id, before: { active: Boolean(country.active) }, after: { active } })
      return { id: country.id, name: country.name, active }
    })
  }

  async function setKaratActive(actor, input = {}) {
    requirePermission(actor, 'settings.manage')
    const karatId = String(input.id || '')
    return db.tx(async q => {
      const row = await q.get('SELECT id, karat, name, active FROM karats WHERE id = ?', [karatId])
      if (!row) fail('NOT_FOUND', 'العيار غير موجود', { field: 'id' })
      const active = input.active ? 1 : 0
      if (!active) {
        const activeCount = Number(await q.scalar('SELECT count(*) FROM karats WHERE active = 1'))
        if (activeCount <= 1 && row.active) fail('CONFLICT', 'يجب أن يبقى عيار واحد على الأقل مفعّلًا')
      }
      await q.run('UPDATE karats SET active = ? WHERE id = ?', [active, karatId])
      await audit(q, ctx, { actorId: actor.id, action: active ? 'KARAT_ENABLED' : 'KARAT_DISABLED', entityType: 'karat', entityId: karatId, before: { karat: row.karat, active: Boolean(row.active) }, after: { karat: row.karat, active: Boolean(active) } })
      return { id: karatId, karat: Number(row.karat), name: row.name, active: Boolean(active) }
    })
  }

  async function addKarat(actor, input = {}) {
    requirePermission(actor, 'settings.manage')
    const karat = Number(input.karat)
    if (!Number.isInteger(karat) || karat < 1 || karat > 24) fail('INVALID_INPUT', 'العيار يجب أن يكون رقمًا بين 1 و 24', { field: 'karat' })
    return db.tx(async q => {
      const existing = await q.get('SELECT id, karat, active FROM karats WHERE karat = ?', [karat])
      if (existing) {
        if (existing.active) fail('CONFLICT', 'العيار موجود مسبقًا', { field: 'karat' })
        await q.run('UPDATE karats SET active = 1 WHERE id = ?', [existing.id])
        await audit(q, ctx, { actorId: actor.id, action: 'KARAT_ENABLED', entityType: 'karat', entityId: existing.id, after: { karat } })
        return { id: existing.id, karat, name: 'عيار ' + karat, active: true }
      }
      const karatId = 'k' + karat
      const sort = Number(await q.scalar('SELECT coalesce(max(sort_order),0)+1 FROM karats'))
      await q.run('INSERT INTO karats(id, karat, name, active, sort_order) VALUES (?,?,?,1,?)', [karatId, karat, 'عيار ' + karat, sort])
      await audit(q, ctx, { actorId: actor.id, action: 'KARAT_ADDED', entityType: 'karat', entityId: karatId, after: { karat } })
      return { id: karatId, karat, name: 'عيار ' + karat, active: true }
    })
  }

  return { publicInfo, get, save, catalog, addCategory, setCategoryActive, addCountry, setCountryActive, setKaratActive, addKarat }
}
