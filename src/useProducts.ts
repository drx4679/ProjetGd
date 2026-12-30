import { useState, useEffect } from 'react'

export type Product = {
  id: string
  name: string
  description: string
  price: number
  maxPrice?: number | null
  variantPrices?: Record<string, number>
  variantImages?: Record<string, string>
  variantImageLists?: Record<string, string[]>
  sizesByColor?: Record<string, string[]>
  colorsByModel?: Record<string, string[]>
  sizesByModelColor?: Record<string, string[]>
  originalPrice: number | null
  promoBadge: string | null
  category: string
  images: { url: string }[]
  inStock: boolean
  isFeatured: boolean
  variantColors: string | null
  variantSizes: string | null
  modelsList: string[]
  sizesList: string[]
  colorsList: string[]
  sizesCount: number
  colorsCount: number
}

export function getAvailableColorsForModel(product: Product, model?: string): string[] {
  if (model && product.colorsByModel) {
    const trimmed = model.trim()
    if (Object.prototype.hasOwnProperty.call(product.colorsByModel, trimmed)) {
      return product.colorsByModel[trimmed]
    }
    const matchKey = Object.keys(product.colorsByModel).find(
      k => k.toLowerCase() === trimmed.toLowerCase()
    )
    if (matchKey) return product.colorsByModel[matchKey]
  }
  return product.colorsList
}

export function getAvailableSizesForColor(product: Product, color?: string, model?: string): string[] {
  if (model && product.sizesByModelColor) {
    const mKey = model.trim().toUpperCase()
    const cKey = (color || 'Standard').trim().toUpperCase()
    const fullKey = `${mKey}|${cKey}`
    if (Object.prototype.hasOwnProperty.call(product.sizesByModelColor, fullKey)) {
      return product.sizesByModelColor[fullKey]
    }
  }
  if (color && product.sizesByColor) {
    const trimmed = color.trim()
    if (product.sizesByColor[trimmed]?.length) return product.sizesByColor[trimmed]
    const matchKey = Object.keys(product.sizesByColor).find(
      k => k.toLowerCase() === trimmed.toLowerCase()
    )
    if (matchKey && product.sizesByColor[matchKey]?.length) return product.sizesByColor[matchKey]
  }
  return product.sizesList
}

export function resolveVariantPrice(product: Product, size?: string, color?: string, model?: string): number {
  const map = product.variantPrices
  if (!map) return product.price
  const m = (model || '').trim().toUpperCase()
  const s = (size || '').trim().toUpperCase()
  const c = (color || '').trim().toUpperCase()
  if (m && c && s && map[`${m}|${c}|${s}`] > 0) return map[`${m}|${c}|${s}`]
  if (m && c && map[`${m}|${c}`] > 0) return map[`${m}|${c}`]
  if (s && c && map[`${s}|${c}`] > 0) return map[`${s}|${c}`]
  if (s && map[`S:${s}`] > 0) return map[`S:${s}`]
  if (c && map[`C:${c}`] > 0) return map[`C:${c}`]
  if (m && map[`M:${m}`] > 0) return map[`M:${m}`]
  if (m && map[`S:${m}`] > 0) return map[`S:${m}`]
  return product.price
}

export function resolveVariantImage(product: Product, size?: string, color?: string, model?: string): string {
  const fallback = product.images[0]?.url || ''
  const map = product.variantImages
  if (!map) return fallback
  const m = (model || '').trim().toUpperCase()
  const s = (size || '').trim().toUpperCase()
  const c = (color || '').trim().toUpperCase()
  if (m && c && s && map[`${m}|${c}|${s}`]) return map[`${m}|${c}|${s}`]
  if (m && c && c !== 'STANDARD' && map[`${m}|${c}`]) return map[`${m}|${c}`]
  if (s && c && c !== 'STANDARD' && map[`${s}|${c}`]) return map[`${s}|${c}`]
  if (c && c !== 'STANDARD' && map[`C:${c}`]) return map[`C:${c}`]
  if (s && s !== 'UNIQUE' && map[`S:${s}`]) return map[`S:${s}`]
  if (m && (map[`M:${m}`] || map[`S:${m}`])) return map[`M:${m}`] || map[`S:${m}`]
  return fallback
}

export function getProductGalleryImages(product: Product | null | undefined): Array<{ url: string; label?: string }> {
  if (!product) return []
  const list: Array<{ url: string; label?: string }> = []
  const seen = new Set<string>()
  const pushImg = (rawUrl?: string | null, label?: string) => {
    const u = (rawUrl || '').trim()
    if (!u || seen.has(u)) return
    seen.add(u)
    list.push({ url: u, label })
  }

  for (const img of product.images) {
    pushImg(img.url)
  }

  const pushKey = (key: string, label: string) => {
    const urls = product.variantImageLists?.[key]
    if (urls && urls.length > 0) {
      for (const u of urls) pushImg(u, label)
      return
    }
    const single = product.variantImages?.[key]
    if (single) pushImg(single, label)
  }

  for (const mod of product.modelsList || []) {
    const mKey = mod.trim().toUpperCase()
    pushKey(`M:${mKey}`, mod)
    for (const col of getAvailableColorsForModel(product, mod)) {
      const cKey = col.trim().toUpperCase()
      pushKey(`${mKey}|${cKey}`, `${mod} · ${col}`)
      for (const sz of getAvailableSizesForColor(product, col, mod)) {
        pushKey(`${mKey}|${cKey}|${sz.trim().toUpperCase()}`, `${mod} · ${col} · ${sz}`)
      }
    }
    for (const sz of getAvailableSizesForColor(product, 'Standard', mod)) {
      pushKey(`${mKey}|STANDARD|${sz.trim().toUpperCase()}`, `${mod} · ${sz}`)
    }
  }
  for (const col of product.colorsList) {
    const cKey = col.trim().toUpperCase()
    pushKey(`C:${cKey}`, col)
    for (const sz of getAvailableSizesForColor(product, col)) {
      pushKey(`${sz.trim().toUpperCase()}|${cKey}`, `${col} · ${sz}`)
    }
  }
  for (const sz of product.sizesList) {
    pushKey(`S:${sz.trim().toUpperCase()}`, sz)
  }
  for (const [k, urls] of Object.entries(product.variantImageLists || {})) {
    const label = k.replace(/^(S:|C:|M:)/, '').replace(/\|/g, ' · ')
    for (const u of urls) pushImg(u, label)
  }
  for (const [k, u] of Object.entries(product.variantImages || {})) {
    const label = k.replace(/^(S:|C:|M:)/, '').replace(/\|/g, ' · ')
    pushImg(u, label)
  }
  return list
}

function pickVariantImages(node: any): string[] {
  if (!node || typeof node !== 'object') return []
  const urls: string[] = []
  const seen = new Set<string>()
  const add = (raw: unknown) => {
    const clean = sanitizeImageUrl(raw)
    if (clean?.url && !seen.has(clean.url)) {
      seen.add(clean.url)
      urls.push(clean.url)
    }
  }
  if (Array.isArray(node.images)) {
    for (const raw of node.images) add(raw)
  }
  if (node.image_url) add(node.image_url)
  return urls
}

function sanitizeImageUrl(raw: unknown): { url: string } | null {
  if (!raw) return null
  const u = typeof raw === 'string' ? raw.trim() : typeof (raw as any)?.url === 'string' ? (raw as any).url.trim() : ''
  if (!u) return null
  // Uniquement https:// ou chemin relatif du site ("//hote" = URL relative au protocole, refusée).
  // http:// (contenu mixte) et data: (SVG/HTML embarqué) sont refusés.
  if (/^https:\/\/[^\s]+$/i.test(u) || (u.startsWith('/') && !u.startsWith('//') && !u.includes('\\'))) {
    return { url: u }
  }
  return null
}

/**
 * Déduit la catégorie d'un article à partir de son nom quand la base renvoie
 * null / '' / 'Général'.  Les mots-clés sont tirés du catalogue GoodDoctor's Shop.
 */
function inferCategory(name: string, rawCategory: string | null | undefined): string {
  const cat = (rawCategory || '').trim()
  if (cat && cat !== 'Général') return cat

  const n = name.toUpperCase()

  // Uniformes : vêtements / chaussures médicaux
  if (/BLOUSE|CALOT|CHAUSSURE|SABOT|TUNIQUE|PANTALON/.test(n)) return 'Uniformes'

  // Accessoires : étuis, montres, gestogrammes, coiffes, littmann accessoires
  if (/ACCESSOIRE|ETUI|MONTRE|GESTOGRAMME|COIFFE/.test(n)) return 'Accessoires'

  // Tout le reste → Dispositifs (gants, masques, cache-nez, kits, instruments…)
  if (/GANT|CACHE[\s-]?NEZ|MASQUE|FIL DE SUTURE|KIT|BANDELETTE|STETHOSCOPE|TENSIOMETRE|THERMOMETRE|SPECULUM|OTOSCOPE|OXYMETRE|NEBULISATEUR|CATHETER|GARROT|LANCETTE|MARTEAU|MICROSCOPE|MONITEUR|DIAPASON|LAMPE|DETECTEUR|ECHO|RESPIRATEUR|PEAU DE SUTURE|CHRONOMETRE|GEL D|GLUCOMETRE|HEMOGLOBINOMETRE/.test(n)) return 'Dispositifs'

  return 'Général'
}

const CLOTHING_SIZE_ORDER: Record<string, number> = {
  XXXS: 1, XXS: 2, XS: 3, S: 4, M: 5, L: 6,
  XL: 7, XXL: 8, '2XL': 8, XXXL: 9, '3XL': 9, '4XL': 10, '5XL': 11, '6XL': 12,
}

function sortVariantLabels(items: string[], treatAsSizes = false): string[] {
  const unique = Array.from(new Set(items.map(s => s.trim()).filter(Boolean)))
  if (unique.length <= 1) return unique
  if (treatAsSizes && unique.every(s => Object.prototype.hasOwnProperty.call(CLOTHING_SIZE_ORDER, s.toUpperCase()))) {
    return unique.sort((a, b) => CLOTHING_SIZE_ORDER[a.toUpperCase()] - CLOTHING_SIZE_ORDER[b.toUpperCase()])
  }
  return unique.sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base', numeric: true }))
}

function sortVariantRecord(record: Record<string, string[]> | undefined, treatAsSizes = false): Record<string, string[]> | undefined {
  if (!record || typeof record !== 'object') return undefined
  return Object.fromEntries(
    Object.entries(record).map(([k, v]) => [k, Array.isArray(v) ? sortVariantLabels(v.map(String), treatAsSizes) : []])
  )
}

function enrichProduct(
  base: Omit<Product, 'modelsList' | 'sizesList' | 'colorsList' | 'sizesCount' | 'colorsCount'> & {
    modelsList?: string[]
    sizesCount?: number
    colorsCount?: number
  }
): Product {
  const modelsList = sortVariantLabels(Array.isArray(base.modelsList) ? base.modelsList : [])
  const sizesList = base.variantSizes
    ? sortVariantLabels(base.variantSizes.split(', '), true)
    : []
  const colorsList = base.variantColors
    ? sortVariantLabels(base.variantColors.split(', ').filter(c => c.trim().toLowerCase() !== 'standard'))
    : []
  const sizesCount = typeof base.sizesCount === 'number' ? base.sizesCount : sizesList.length
  const colorsCount = typeof base.colorsCount === 'number' ? base.colorsCount : colorsList.length
  return { ...base, modelsList, sizesList, colorsList, sizesCount, colorsCount }
}

function transformCatalog2Product(item: any): Product {
  let price = item.price || 0
  let maxPrice: number | null = null
  const variantPrices: Record<string, number> = {}
  const variantImages: Record<string, string> = {}
  const variantImageLists: Record<string, string[]> = {}
  const sizesByColor: Record<string, string[]> = {}
  const colorsByModel: Record<string, string[]> = {}
  const sizesByModelColor: Record<string, string[]> = {}

  const applyPromo = (p: number): number => {
    if (item.promotion_type && item.promotion_value > 0 && p > 0) {
      if (item.promotion_type === 'percent') {
        return Math.round(p * (1 - item.promotion_value / 100))
      } else if (item.promotion_type === 'amount') {
        return Math.max(0, p - item.promotion_value)
      }
    }
    return p
  }

  // Filtrer les variantes retirées de la boutique (is_published === false) avec cascade
  const publishedModels = Array.isArray(item.models)
    ? item.models
        .filter((m: any) => m && m.is_published !== false)
        .map((m: any) => {
          const rawColors = Array.isArray(m.colors) ? m.colors : []
          const pubColors = rawColors
            .filter((c: any) => c && c.is_published !== false)
            .map((c: any) => {
              const rawSizes = Array.isArray(c.sizes) ? c.sizes : []
              const pubSizes = rawSizes.filter((s: any) => s && s.is_published !== false)
              if (rawSizes.length > 0 && pubSizes.length === 0) return null
              return { ...c, sizes: pubSizes }
            })
            .filter(Boolean)
          if (rawColors.length > 0 && pubColors.length === 0) return null
          return { ...m, colors: pubColors }
        })
        .filter(Boolean)
    : []

  if (!price && publishedModels.length) {
    const collectedPrices: number[] = []
    for (const m of publishedModels) {
      const mName = typeof m?.name === 'string' ? m.name.trim().toUpperCase() : ''
      const mPrice = m?.sale_price > 0 ? applyPromo(Number(m.sale_price)) : 0
      if (mPrice > 0) {
        collectedPrices.push(mPrice)
        if (mName) {
          variantPrices[`S:${mName}`] = mPrice
          variantPrices[`M:${mName}`] = mPrice
        }
      }
      for (const c of m?.colors || []) {
        const cName = typeof c?.name === 'string' ? c.name.trim().toUpperCase() : ''
        const cPrice = c?.sale_price > 0 ? applyPromo(Number(c.sale_price)) : mPrice
        if (c?.sale_price > 0) {
          collectedPrices.push(cPrice)
        }
        if (cPrice > 0 && cName) {
          variantPrices[`C:${cName}`] = cPrice
          if (mName) variantPrices[`${mName}|${cName}`] = cPrice
        }
        for (const s of c?.sizes || []) {
          const sName = typeof s?.name === 'string' ? s.name.trim().toUpperCase() : ''
          const sPrice = s?.sale_price > 0 ? applyPromo(Number(s.sale_price)) : cPrice
          if (s?.sale_price > 0) {
            collectedPrices.push(sPrice)
          }
          if (sPrice > 0 && sName) {
            variantPrices[`S:${sName}`] = sPrice
            if (cName) variantPrices[`${sName}|${cName}`] = sPrice
            if (mName && cName) variantPrices[`${mName}|${cName}|${sName}`] = sPrice
          }
        }
      }
    }
    if (collectedPrices.length > 0) {
      const minP = Math.min(...collectedPrices)
      const maxP = Math.max(...collectedPrices)
      price = minP
      if (maxP > minP) {
        maxPrice = maxP
      }
    }
  }

  let originalPrice: number | null = null
  let promoBadge: string | null = null
  if (item.promotion_type && item.promotion_value > 0 && price > 0) {
    if (item.price > 0) {
      originalPrice = item.price
      price = applyPromo(item.price)
    }
    if (item.promotion_type === 'percent') {
      promoBadge = `-${item.promotion_value}%`
    } else if (item.promotion_type === 'amount') {
      promoBadge = `-${item.promotion_value} FCFA`
    }
  }

  let images: { url: string }[] = []
  if (item.images && Array.isArray(item.images) && item.images.length > 0) {
    images = item.images.map(sanitizeImageUrl).filter((x: { url: string } | null): x is { url: string } => Boolean(x))
  } else if (item.image_url) {
    const clean = sanitizeImageUrl(item.image_url)
    if (clean) images = [clean]
  }

  const name = item.name || 'Article sans nom'
  const category = inferCategory(name, item.category)

  const addVariantImgList = (key: string, urls: string[], overwrite = true) => {
    if (urls.length === 0) return
    if (overwrite || !variantImages[key]) {
      variantImages[key] = urls[0]
      variantImageLists[key] = urls
    }
  }

  for (const m of publishedModels) {
    const mNameRaw = typeof m?.name === 'string' ? m.name.trim() : ''
    const mName = mNameRaw.toUpperCase()
    const isRealModel = Boolean(mName && mName !== 'STANDARD' && mName !== 'SANS')
    const mImgs = pickVariantImages(m)
    if (mImgs.length > 0 && isRealModel) {
      addVariantImgList(`M:${mName}`, mImgs)
      addVariantImgList(`S:${mName}`, mImgs)
    }
    const modelColorList: string[] = []
    for (const c of m?.colors || []) {
      const cNameRaw = typeof c?.name === 'string' ? c.name.trim() : ''
      const cName = cNameRaw.toUpperCase()
      const isRealColor = Boolean(cName && cName !== 'STANDARD')
      const cOwnImgs = pickVariantImages(c)
      const cImgs = cOwnImgs.length > 0 ? cOwnImgs : mImgs

      if (cImgs.length > 0 && isRealColor) {
        addVariantImgList(`C:${cName}`, cImgs, cOwnImgs.length > 0)
        if (isRealModel) {
          addVariantImgList(`${mName}|${cName}`, cImgs)
        }
      }

      if (isRealColor && !modelColorList.includes(cNameRaw)) {
        modelColorList.push(cNameRaw)
      }

      const cSizes = (c.sizes || [])
        .map((s: any) => (typeof s?.name === 'string' ? s.name.trim() : ''))
        .filter(Boolean) as string[]

      if (isRealModel) {
        const mcKey = `${mName}|${isRealColor ? cName : 'STANDARD'}`
        const prevMc = sizesByModelColor[mcKey] || []
        sizesByModelColor[mcKey] = Array.from(new Set([...prevMc, ...cSizes]))
      }

      if (isRealColor && cSizes.length > 0) {
        const prev = sizesByColor[cNameRaw] || []
        sizesByColor[cNameRaw] = Array.from(new Set([...prev, ...cSizes]))
      }

      for (const s of c?.sizes || []) {
        const sName = typeof s?.name === 'string' ? s.name.trim().toUpperCase() : ''
        if (!sName) continue
        const sOwnImgs = pickVariantImages(s)
        const sImgs = sOwnImgs.length > 0 ? sOwnImgs : cImgs
        if (sImgs.length === 0) continue
        if (isRealModel) {
          addVariantImgList(`${mName}|${isRealColor ? cName : 'STANDARD'}|${sName}`, sImgs)
        }
        if (isRealColor) {
          addVariantImgList(`${sName}|${cName}`, sImgs)
        } else {
          addVariantImgList(`S:${sName}`, sImgs, sOwnImgs.length > 0)
        }
      }
    }
    if (isRealModel) {
      colorsByModel[mNameRaw] = modelColorList
    }
  }

  const allColorNames = publishedModels
    .flatMap((m: any) => (m.colors || []).map((c: any) => (typeof c?.name === 'string' ? c.name.trim() : '')))
    .filter((c: string) => c && c.toLowerCase() !== 'standard') as string[]

  const allColorSizes = publishedModels
    .flatMap((m: any) => (m.colors || []).flatMap((c: any) => (c.sizes || []).map((s: any) => (typeof s?.name === 'string' ? s.name.trim() : ''))))
    .filter(Boolean) as string[]

  const allNonStandardModels = publishedModels
    .map((m: any) => (typeof m?.name === 'string' ? m.name.trim() : ''))
    .filter((n: string) => n && n.toLowerCase() !== 'standard' && n.toLowerCase() !== 'sans') as string[]

  const modelColors = Array.from(new Set(allColorNames))
  const colorSizes = Array.from(new Set(allColorSizes))
  const nonStandardModels = Array.from(new Set(allNonStandardModels))
  const isPureSizeModels =
    colorSizes.length === 0 &&
    nonStandardModels.length > 0 &&
    nonStandardModels.every(n => /^(XXS|XS|S|M|L|XL|XXL|XXXL|[2-5]XL)$/i.test(n.trim()))
  const hasSeparateModelAxis = nonStandardModels.length > 0 && !isPureSizeModels
  const combinedSizes = colorSizes.length > 0 ? colorSizes : (isPureSizeModels ? nonStandardModels : [])
  const sizesCount = allColorSizes.length > 0 ? allColorSizes.length : (isPureSizeModels ? allNonStandardModels.length : 0)
  const colorsCount = allColorNames.length

  return enrichProduct({
    id: `C2-${item._original_id || item.id}`,
    name,
    description: (item.description || '').replace(/<[^>]*>/g, '').trim() || name,
    price,
    maxPrice,
    variantPrices: Object.keys(variantPrices).length > 0 ? variantPrices : undefined,
    variantImages: Object.keys(variantImages).length > 0 ? variantImages : undefined,
    variantImageLists: Object.keys(variantImageLists).length > 0 ? variantImageLists : undefined,
    sizesByColor: Object.keys(sizesByColor).length > 0 ? sortVariantRecord(sizesByColor, true) : undefined,
    colorsByModel: hasSeparateModelAxis && Object.keys(colorsByModel).length > 0 ? sortVariantRecord(colorsByModel, false) : undefined,
    sizesByModelColor: hasSeparateModelAxis && Object.keys(sizesByModelColor).length > 0 ? sortVariantRecord(sizesByModelColor, true) : undefined,
    originalPrice,
    promoBadge,
    category,
    images,
    inStock: item.in_stock ?? true,
    isFeatured: item.is_featured || false,
    variantColors: modelColors.join(', ') || null,
    variantSizes: combinedSizes.join(', ') || null,
    modelsList: hasSeparateModelAxis ? nonStandardModels : [],
    sizesCount,
    colorsCount,
  })
}

function transformPublicProduct(item: any): Product {
  let price = item.price || 0
  let originalPrice: number | null = null
  let promoBadge: string | null = null

  if (item.promo_price && item.promo_price > 0 && item.promo_price < price) {
    originalPrice = price
    price = item.promo_price
    if (item.promotion_type === 'percent') promoBadge = `-${item.promotion_value}%`
    else if (item.promotion_type === 'amount') promoBadge = `-${item.promotion_value} FCFA`
  } else if (item.promotion_type && item.promotion_value > 0 && price > 0) {
    originalPrice = price
    if (item.promotion_type === 'percent') {
      price = Math.round(price * (1 - item.promotion_value / 100))
      promoBadge = `-${item.promotion_value}%`
    } else if (item.promotion_type === 'amount') {
      price = Math.max(0, price - item.promotion_value)
      promoBadge = `-${item.promotion_value} FCFA`
    }
  }

  let images: { url: string }[] = []
  if (item.images && Array.isArray(item.images) && item.images.length > 0) {
    images = item.images.map(sanitizeImageUrl).filter((x: { url: string } | null): x is { url: string } => Boolean(x))
  } else if (item.image_url) {
    const clean = sanitizeImageUrl(item.image_url)
    if (clean) images = [clean]
  }

  const colors = Array.isArray(item.color) ? item.color.filter(Boolean) : []
  const sizes = Array.isArray(item.size) ? item.size.filter(Boolean) : []
  const name = item.name || 'Article sans nom'
  const category = inferCategory(name, item.category)

  return enrichProduct({
    id: `PB-${item.id}`,
    name,
    description: (item.description || '').replace(/<[^>]*>/g, '').trim() || name,
    price,
    originalPrice,
    promoBadge,
    category,
    images,
    inStock: item.in_stock ?? true,
    isFeatured: item.is_featured || false,
    variantColors: colors.length > 0 ? colors.join(', ') : null,
    variantSizes: sizes.length > 0 ? sizes.join(', ') : null,
  })
}

const CACHE_KEY = 'gds_products_cache_v7'

function getInitialCache(): { products: Product[]; categories: string[]; ageMs: number } | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return null
    const { data, ts } = JSON.parse(raw)
    const ageMs = Date.now() - Number(ts || 0)
    if (Array.isArray(data) && data.length > 0 && ageMs < 60 * 60 * 1000) {
      const sanitized: Product[] = data
        .filter((p: any) => p && typeof p.id === 'string' && typeof p.name === 'string' && Number.isFinite(Number(p.price)) && Number(p.price) >= 0)
        .map((p: any) => {
          const sizesList = sortVariantLabels(Array.isArray(p.sizesList) ? p.sizesList.map((s: any) => String(s).slice(0, 40)) : [], true)
          const colorsList = sortVariantLabels(Array.isArray(p.colorsList) ? p.colorsList.map((c: any) => String(c).slice(0, 40)) : [], false)
          const modelsList = sortVariantLabels(Array.isArray(p.modelsList) ? p.modelsList.map((m: any) => String(m).slice(0, 80)) : [], false)
          return {
            ...p,
            name: String(p.name).replace(/[<>]/g, '').slice(0, 200),
            description: String(p.description || '').replace(/[<>]/g, '').slice(0, 1000),
            price: Math.round(Number(p.price)),
            maxPrice: Number.isFinite(Number(p.maxPrice)) && Number(p.maxPrice) > Number(p.price) ? Math.round(Number(p.maxPrice)) : null,
            variantPrices: p.variantPrices && typeof p.variantPrices === 'object' ? p.variantPrices : undefined,
            variantImages: p.variantImages && typeof p.variantImages === 'object'
              ? Object.fromEntries(
                  Object.entries(p.variantImages)
                    .map(([k, v]) => [k, sanitizeImageUrl(v)?.url || ''])
                    .filter(([, v]) => Boolean(v))
                )
              : undefined,
            variantImageLists: p.variantImageLists && typeof p.variantImageLists === 'object'
              ? Object.fromEntries(
                  Object.entries(p.variantImageLists)
                    .map(([k, arr]) => [
                      k,
                      Array.isArray(arr)
                        ? arr.map(sanitizeImageUrl).filter((x: { url: string } | null): x is { url: string } => Boolean(x)).map(x => x.url)
                        : [],
                    ])
                    .filter(([, arr]) => (arr as string[]).length > 0)
                )
              : undefined,
            sizesByColor: sortVariantRecord(p.sizesByColor, true),
            colorsByModel: sortVariantRecord(p.colorsByModel, false),
            sizesByModelColor: sortVariantRecord(p.sizesByModelColor, true),
            images: Array.isArray(p.images)
              ? p.images.map(sanitizeImageUrl).filter((x: { url: string } | null): x is { url: string } => Boolean(x))
              : [],
            modelsList,
            sizesList,
            colorsList,
            sizesCount: Number.isFinite(Number(p.sizesCount)) ? Number(p.sizesCount) : sizesList.length,
            colorsCount: Number.isFinite(Number(p.colorsCount)) ? Number(p.colorsCount) : colorsList.length,
          }
        })
      if (sanitized.length === 0) return null
      const cats = new Set(sanitized.map(p => p.category))
      return {
        products: sanitized,
        categories: ['Tout', ...(Array.from(cats).sort() as string[])],
        ageMs,
      }
    }
  } catch { /* ignore */ }
  return null
}

function parseSnapshotProducts(snap: any): Product[] {
  try {
    const c2 = (snap?.catalog2 || []).map(transformCatalog2Product)
    const pb = (snap?.public || snap?.publicProducts || []).map(transformPublicProduct)
    return [...pb, ...c2]
  } catch {
    return []
  }
}

export function useProducts() {
  const [initialCache] = useState(() => getInitialCache())
  const [products, setProducts] = useState<Product[]>(() => initialCache?.products || [])
  const [categories, setCategories] = useState<string[]>(() => initialCache?.categories || ['Tout'])
  const [loading, setLoading] = useState<boolean>(() => !initialCache || initialCache.products.length === 0)

  useEffect(() => {
    let cancelled = false
    let hasLiveProducts = false
    let inFlight = false
    let pendingReload = false
    let lastSig = initialCache?.products ? JSON.stringify(initialCache.products) : ''

    const applyProducts = (merged: Product[], persist = true) => {
      if (cancelled || merged.length === 0) return
      const nextSig = JSON.stringify(merged)
      if (nextSig !== lastSig) {
        lastSig = nextSig
        const cats = new Set(merged.map(p => p.category))
        setProducts(merged)
        setCategories(['Tout', ...(Array.from(cats).sort() as string[])])
      }
      setLoading(false)
      if (persist) {
        try {
          localStorage.setItem(CACHE_KEY, JSON.stringify({ data: merged, ts: Date.now() }))
        } catch { /* storage full */ }
      }
    }

    // Si aucun cache localStorage n'est présent (1re visite), charge le chunk snapshot en ~15ms sans gonfler le bundle principal
    if (!initialCache || initialCache.products.length === 0) {
      import('./products-snapshot.json')
        .then((mod) => {
          if (cancelled || hasLiveProducts) return
          const snapProducts = parseSnapshotProducts(mod.default || mod)
          if (snapProducts.length > 0) {
            applyProducts(snapProducts, false)
          }
        })
        .catch(() => {})
    }

    let lastFetchAt = 0
    const MIN_REFETCH_GAP_MS = 15_000
    const POLL_INTERVAL_MS = 60_000
    let backoffUntil = 0

    async function loadFromApi(force = false) {
      if (cancelled) return
      const now = Date.now()
      if (now < backoffUntil) return
      if (!force && lastFetchAt > 0 && now - lastFetchAt < MIN_REFETCH_GAP_MS) {
        return
      }
      if (inFlight) {
        pendingReload = true
        return
      }
      inFlight = true
      lastFetchAt = now
      try {
        let catalog2: any[] = []
        let publicData: any[] = []

        const { getJweRequestHeaders, parseAndDecryptJwe } = await import('./jweClient')
        const headers = await getJweRequestHeaders({ Accept: 'application/json' })
        const res = await fetch('/api/products', { headers, cache: 'no-store' })
        if (res.status === 429) {
          const retrySec = Number(res.headers.get('retry-after'))
          backoffUntil = Date.now() + (Number.isFinite(retrySec) && retrySec > 0 ? retrySec * 1000 : 60_000)
          return
        }
        if (res.ok) {
          const rawJson = await res.json()
          const json = await parseAndDecryptJwe<{ catalog2?: any[]; publicProducts?: any[] }>(rawJson)
          catalog2 = Array.isArray(json?.catalog2) ? json.catalog2 : []
          publicData = Array.isArray(json?.publicProducts) ? json.publicProducts : []
        }

        const merged = [
          ...publicData.map(transformPublicProduct),
          ...catalog2.map(transformCatalog2Product),
        ]
        if (merged.length > 0) {
          hasLiveProducts = true
          applyProducts(merged, true)
        }
      } catch (err) {
        console.error('[Products] Erreur réseau:', err)
      } finally {
        inFlight = false
        if (!cancelled) setLoading(false)
        if (!cancelled && pendingReload) {
          pendingReload = false
          loadFromApi()
        }
      }
    }

    // Rafraîchissement immédiat au chargement + au retour sur l'onglet (anti-rebond 15 s) + synchronisation toutes les 60 s
    loadFromApi(true)

    const onVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        loadFromApi()
      }
    }

    window.addEventListener('focus', onVisibilityOrFocus)
    document.addEventListener('visibilitychange', onVisibilityOrFocus)
    window.addEventListener('online', onVisibilityOrFocus)

    const pollInterval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        loadFromApi(true)
      }
    }, POLL_INTERVAL_MS)

    return () => {
      cancelled = true
      window.removeEventListener('focus', onVisibilityOrFocus)
      document.removeEventListener('visibilitychange', onVisibilityOrFocus)
      window.removeEventListener('online', onVisibilityOrFocus)
      window.clearInterval(pollInterval)
    }
  }, [initialCache])

  return { products, categories, loading }
}
