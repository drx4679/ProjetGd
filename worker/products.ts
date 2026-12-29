import {
  type Env,
  type WorkerExecutionContext,
  SlidingWindowLimiter,
  buildApiSecurityHeaders,
  buildJweResponse,
  getClientIp,
} from "./shared"

function inferCategory(name: string, rawCategory: string | null | undefined): string {
  const cat = (rawCategory || "").trim()
  if (cat && cat !== "Général") return cat

  const n = name.toUpperCase()
  if (/BLOUSE|CALOT|CHAUSSURE|SABOT|TUNIQUE|PANTALON/.test(n)) return "Uniformes"
  if (/ACCESSOIRE|ETUI|MONTRE|GESTOGRAMME|COIFFE/.test(n)) return "Accessoires"
  if (/GANT|CACHE[\s-]?NEZ|MASQUE|FIL DE SUTURE|KIT|BANDELETTE|STETHOSCOPE|TENSIOMETRE|THERMOMETRE|SPECULUM|OTOSCOPE|OXYMETRE|NEBULISATEUR|CATHETER|GARROT|LANCETTE|MARTEAU|MICROSCOPE|MONITEUR|DIAPASON|LAMPE|DETECTEUR|ECHO|RESPIRATEUR|PEAU DE SUTURE|CHRONOMETRE|GEL D|GLUCOMETRE|HEMOGLOBINOMETRE/.test(n)) return "Dispositifs"
  return "Général"
}

const rateLimiter = new SlidingWindowLimiter()

let cachedRawRpc: { rawCatalog2: unknown[]; rawPublicProducts: unknown[] } | null = null
let cachedRawRpcExpiresAt = 0
let rpcRefreshInFlight: Promise<{ rawCatalog2: unknown[]; rawPublicProducts: unknown[] }> | null = null
let cachedDirectExpiresAt = 0
let cachedRawDirectRows: { artModels: any[]; artColors: any[]; artSizes: any[] } | null = null
let directRefreshInFlight: Promise<void> | null = null

type DirectVariantsMap = {
  modelsByArticle: Map<number, any[]>
  colorsByArticle: Map<number, any[]>
  sizesByArticle: Map<number, any[]>
}

async function callRpc(url: string, key: string, fn: string): Promise<unknown[]> {
  const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) return []
  const data = await res.json()
  return Array.isArray(data) ? data : []
}

function triggerBackgroundRpcRefresh(supabaseUrl: string, supabaseKey: string) {
  if (rpcRefreshInFlight) return rpcRefreshInFlight
  rpcRefreshInFlight = Promise.all([
    callRpc(supabaseUrl, supabaseKey, "get_catalog2_articles").catch(() => []),
    callRpc(supabaseUrl, supabaseKey, "get_public_products").catch(() => []),
  ])
    .then(([rawCatalog2, rawPublicProducts]) => {
      if (rawCatalog2.length > 0 || rawPublicProducts.length > 0) {
        cachedRawRpc = { rawCatalog2, rawPublicProducts }
        cachedRawRpcExpiresAt = Date.now() + 10_000
      }
      return cachedRawRpc || { rawCatalog2, rawPublicProducts }
    })
    .finally(() => {
      rpcRefreshInFlight = null
    })
  return rpcRefreshInFlight
}

function isVariantHidden(
  hiddenSet: Set<string>,
  articleId: number,
  level: "model" | "color" | "size",
  id: number | string | null | undefined
): boolean {
  if (id == null) return false
  const sid = String(id).trim().toLowerCase()
  if (!sid) return false

  const prefixes =
    level === "model"
      ? ["model", "models", "article_model", "article_models", "model_only"]
      : level === "color"
      ? ["color", "colors", "model_color", "model_colors", "article_color", "article_colors", "color_only"]
      : ["size", "sizes", "color_size", "color_sizes", "article_size", "article_sizes", "size_only", "model_size"]

  for (const p of prefixes) {
    if (
      hiddenSet.has(`${p}:${sid}`) ||
      hiddenSet.has(`${p}-${sid}`) ||
      (Number.isFinite(articleId) &&
        (hiddenSet.has(`${articleId}:${p}:${sid}`) ||
          hiddenSet.has(`${articleId}-${p}-${sid}`) ||
          hiddenSet.has(`article:${articleId}:${p}:${sid}`)))
    ) {
      return true
    }
  }
  return false
}

async function fetchDirectVariantsIfNeeded(
  url: string,
  c2Headers: Record<string, string>,
  fetchJson: (fullUrl: string, headers: Record<string, string>) => Promise<any[]>
): Promise<{ artModels: any[]; artColors: any[]; artSizes: any[] }> {
  const [artModels, artColors, artSizes] = await Promise.all([
    fetchJson(`${url}/rest/v1/article_models?deleted_at=is.null&select=id,article_id,name,sale_price,is_published`, c2Headers),
    fetchJson(`${url}/rest/v1/article_colors?deleted_at=is.null&select=id,article_id,name,hex,sale_price,is_published`, c2Headers),
    fetchJson(`${url}/rest/v1/article_sizes?deleted_at=is.null&select=id,article_id,name,sale_price,is_published`, c2Headers),
  ])
  return { artModels, artColors, artSizes }
}

async function fetchVariantAvailabilityState(
  url: string,
  key: string,
  ctx: WorkerExecutionContext
): Promise<{ hiddenSet: Set<string>; direct: DirectVariantsMap }> {
  const hiddenSet = new Set<string>()
  const direct: DirectVariantsMap = {
    modelsByArticle: new Map(),
    colorsByArticle: new Map(),
    sizesByArticle: new Map(),
  }

  const baseHeaders = { apikey: key, Authorization: `Bearer ${key}` }
  const c2Headers = { ...baseHeaders, "Accept-Profile": "catalog2" }

  const fetchJson = async (fullUrl: string, headers: Record<string, string>): Promise<any[]> => {
    try {
      const r = await fetch(fullUrl, { headers, signal: AbortSignal.timeout(5000) })
      if (!r.ok) return []
      const d = await r.json()
      return Array.isArray(d) ? d : []
    } catch {
      return []
    }
  }

  if (!cachedRawDirectRows) {
    cachedRawDirectRows = await fetchDirectVariantsIfNeeded(url, c2Headers, fetchJson)
    cachedDirectExpiresAt = Date.now() + 5_000
  } else if (Date.now() >= cachedDirectExpiresAt && !directRefreshInFlight) {
    directRefreshInFlight = fetchDirectVariantsIfNeeded(url, c2Headers, fetchJson)
      .then((rows) => {
        cachedRawDirectRows = rows
        cachedDirectExpiresAt = Date.now() + 5_000
      })
      .finally(() => {
        directRefreshInFlight = null
      })
    ctx.waitUntil(directRefreshInFlight)
  }

  const [settingsRows, unpubModels, unpubColors, unpubSizes] = await Promise.all([
    fetchJson(`${url}/rest/v1/site_settings?setting_key=eq.hidden_variants_catalog2&select=setting_value`, baseHeaders),
    fetchJson(`${url}/rest/v1/models?is_published=eq.false&select=id`, c2Headers),
    fetchJson(`${url}/rest/v1/model_colors?is_published=eq.false&select=id`, c2Headers),
    fetchJson(`${url}/rest/v1/color_sizes?is_published=eq.false&select=id`, c2Headers),
  ])

  for (const row of settingsRows) {
    try {
      const raw = typeof row?.setting_value === "string" ? JSON.parse(row.setting_value) : row?.setting_value
      if (Array.isArray(raw)) {
        for (const entry of raw) {
          if (typeof entry === "string" && entry.trim()) {
            hiddenSet.add(entry.trim().toLowerCase())
          } else if (entry && typeof entry === "object") {
            const lvl = String(entry.level || entry.type || "").trim().toLowerCase()
            const eid = entry.id ?? entry.variantId ?? entry.variant_id
            if (lvl && eid != null) hiddenSet.add(`${lvl}:${String(eid).toLowerCase()}`)
          }
        }
      } else if (raw && typeof raw === "object") {
        for (const [k, v] of Object.entries(raw)) {
          if (v === true || v === false) {
            hiddenSet.add(k.trim().toLowerCase())
          } else if (Array.isArray(v)) {
            for (const item of v) {
              if (typeof item === "string" || typeof item === "number") {
                hiddenSet.add(`${k.trim().toLowerCase()}:${String(item).toLowerCase()}`)
                hiddenSet.add(String(item).trim().toLowerCase())
              }
            }
          }
        }
      }
    } catch {
      // Ignore malformed JSON in site_settings
    }
  }

  for (const r of unpubModels) {
    if (r?.id != null) hiddenSet.add(`model:${r.id}`)
  }
  for (const r of unpubColors) {
    if (r?.id != null) hiddenSet.add(`color:${r.id}`)
  }
  for (const r of unpubSizes) {
    if (r?.id != null) hiddenSet.add(`size:${r.id}`)
  }

  const { artModels, artColors, artSizes } = cachedRawDirectRows || { artModels: [], artColors: [], artSizes: [] }

  for (const r of artModels) {
    if (r?.id == null) continue
    const aid = Number(r.article_id)
    if (r.is_published === false || isVariantHidden(hiddenSet, aid, "model", r.id)) {
      hiddenSet.add(`article_model:${r.id}`)
      continue
    }
    if (Number.isFinite(aid)) {
      const list = direct.modelsByArticle.get(aid) || []
      list.push(r)
      direct.modelsByArticle.set(aid, list)
    }
  }

  for (const r of artColors) {
    if (r?.id == null) continue
    const aid = Number(r.article_id)
    if (r.is_published === false || isVariantHidden(hiddenSet, aid, "color", r.id)) {
      hiddenSet.add(`article_color:${r.id}`)
      continue
    }
    if (Number.isFinite(aid)) {
      const list = direct.colorsByArticle.get(aid) || []
      list.push(r)
      direct.colorsByArticle.set(aid, list)
    }
  }

  for (const r of artSizes) {
    if (r?.id == null) continue
    const aid = Number(r.article_id)
    if (r.is_published === false || isVariantHidden(hiddenSet, aid, "size", r.id)) {
      hiddenSet.add(`article_size:${r.id}`)
      continue
    }
    if (Number.isFinite(aid)) {
      const list = direct.sizesByArticle.get(aid) || []
      list.push(r)
      direct.sizesByArticle.set(aid, list)
    }
  }

  return { hiddenSet, direct }
}

const pickMediaFields = (v: any) => ({
  image_url: typeof v?.image_url === "string" && v.image_url.trim() ? v.image_url.trim() : null,
  images: Array.isArray(v?.images) ? v.images.filter((u: any) => typeof u === "string" && u.trim()) : [],
})

function sanitizeCatalog2Item(item: any, hiddenSet: Set<string>, direct: DirectVariantsMap) {
  if (!item || typeof item !== "object") return null
  const articleId = Number(item._original_id || item.id)

  const rawModels = Array.isArray(item.models) ? item.models : []
  const filteredModels: any[] = []

  for (const m of rawModels) {
    if (!m || typeof m !== "object") continue
    if (m.is_published === false) continue
    if (isVariantHidden(hiddenSet, articleId, "model", m.id)) continue

    const rawColors = Array.isArray(m.colors) ? m.colors : []
    const filteredColors: any[] = []

    for (const c of rawColors) {
      if (!c || typeof c !== "object") continue
      if (c.is_published === false) continue
      if (isVariantHidden(hiddenSet, articleId, "color", c.id)) continue

      const rawSizes = Array.isArray(c.sizes) ? c.sizes : []
      const filteredSizes = rawSizes
        .filter((s: any) => {
          if (!s || typeof s !== "object") return false
          if (s.is_published === false) return false
          if (isVariantHidden(hiddenSet, articleId, "size", s.id)) return false
          return true
        })
        .map((s: any) => ({
          id: s.id ?? null,
          name: s?.name || "",
          sale_price: s?.sale_price ?? null,
          is_published: true,
          ...pickMediaFields(s),
        }))

      if (rawSizes.length > 0 && filteredSizes.length === 0) continue

      filteredColors.push({
        id: c.id ?? null,
        name: c?.name || "",
        sale_price: c?.sale_price ?? null,
        is_published: true,
        ...pickMediaFields(c),
        sizes: filteredSizes,
      })
    }

    if (rawColors.length > 0 && filteredColors.length === 0) continue

    filteredModels.push({
      id: m.id ?? null,
      name: m?.name || "",
      sale_price: m?.sale_price ?? null,
      is_published: true,
      ...pickMediaFields(m),
      colors: filteredColors,
    })
  }

  if (rawModels.length === 0 && Number.isFinite(articleId)) {
    const dModels = direct.modelsByArticle.get(articleId) || []
    const dColors = direct.colorsByArticle.get(articleId) || []
    const dSizes = direct.sizesByArticle.get(articleId) || []

    if (dModels.length > 0 || dColors.length > 0 || dSizes.length > 0) {
      const mappedSizes = dSizes.map((s: any) => ({
        id: s.id,
        name: s.name || "",
        sale_price: s.sale_price ?? null,
        is_published: true,
        ...pickMediaFields(s),
      }))
      const mappedColors =
        dColors.length > 0
          ? dColors.map((c: any) => ({
              id: c.id,
              name: c.name || "",
              sale_price: c.sale_price ?? null,
              is_published: true,
              ...pickMediaFields(c),
              sizes: mappedSizes,
            }))
          : mappedSizes.length > 0
          ? [{ id: null, name: "Standard", sale_price: null, is_published: true, sizes: mappedSizes }]
          : []

      if (dModels.length > 0) {
        for (const dm of dModels) {
          filteredModels.push({
            id: dm.id,
            name: dm.name || "",
            sale_price: dm.sale_price ?? null,
            is_published: true,
            ...pickMediaFields(dm),
            colors: mappedColors,
          })
        }
      } else if (mappedColors.length > 0) {
        filteredModels.push({
          id: null,
          name: "Standard",
          sale_price: null,
          is_published: true,
          colors: mappedColors,
        })
      }
    }
  }

  return {
    id: item._original_id || item.id,
    name: item.name || "",
    description: item.description || "",
    price: item.price || 0,
    category: inferCategory(item.name || "", item.category),
    in_stock: Boolean(item.in_stock),
    is_featured: Boolean(item.is_featured),
    promotion_type: item.promotion_type || null,
    promotion_value: item.promotion_value || 0,
    image_url: item.image_url || "",
    images: Array.isArray(item.images) ? item.images : [],
    models: filteredModels,
  }
}

function sanitizePublicItem(item: any) {
  if (!item || typeof item !== "object") return null
  return {
    id: item.id,
    name: item.name || "",
    description: item.description || "",
    price: item.price || 0,
    promo_price: item.promo_price ?? null,
    promotion_type: item.promotion_type || null,
    promotion_value: item.promotion_value || 0,
    category: inferCategory(item.name || "", item.category),
    in_stock: Boolean(item.in_stock),
    is_featured: Boolean(item.is_featured),
    image_url: item.image_url || "",
    images: Array.isArray(item.images) ? item.images : [],
    color: Array.isArray(item.color) ? item.color : [],
    size: Array.isArray(item.size) ? item.size : [],
  }
}

export async function handleProducts(
  req: Request,
  env: Env,
  ctx: WorkerExecutionContext
): Promise<Response> {
  const secHeaders = buildApiSecurityHeaders("private, no-store, max-age=0")

  if (req.method !== "GET") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...secHeaders, Allow: "GET" },
    })
  }

  if (!rateLimiter.allow(getClientIp(req), 60)) {
    return new Response(JSON.stringify({ error: "Too many requests" }), {
      status: 429,
      headers: { ...secHeaders, "Retry-After": "60" },
    })
  }

  const supabaseUrl = (env.SUPABASE_URL || env.VITE_SUPABASE_URL || "").replace(/\/+$/, "")
  const supabaseKey = env.SUPABASE_SERVICE_ROLE_KEY

  if (!supabaseUrl || !supabaseKey || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(supabaseUrl)) {
    return new Response(JSON.stringify({ error: "Configuration serveur manquante" }), {
      status: 500,
      headers: secHeaders,
    })
  }

  try {
    if (cachedRawRpc && Date.now() >= cachedRawRpcExpiresAt) {
      ctx.waitUntil(triggerBackgroundRpcRefresh(supabaseUrl, supabaseKey))
    }

    const [rpcResult, availabilityState] = await Promise.all([
      cachedRawRpc
        ? Promise.resolve(cachedRawRpc)
        : triggerBackgroundRpcRefresh(supabaseUrl, supabaseKey),
      fetchVariantAvailabilityState(supabaseUrl, supabaseKey, ctx),
    ])

    const catalog2 = rpcResult.rawCatalog2
      .map((item) => sanitizeCatalog2Item(item, availabilityState.hiddenSet, availabilityState.direct))
      .filter(Boolean)
    const publicProducts = rpcResult.rawPublicProducts.map(sanitizePublicItem).filter(Boolean)
    const payload = { catalog2, publicProducts }

    const clientPubKey = req.headers.get("x-pub-key")
    return await buildJweResponse(payload, 200, secHeaders, clientPubKey)
  } catch {
    return new Response(JSON.stringify({ error: "Erreur lors du chargement des produits" }), {
      status: 502,
      headers: secHeaders,
    })
  }
}
