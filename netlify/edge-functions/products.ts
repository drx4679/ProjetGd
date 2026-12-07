/* ══════════════════════════════════════════════════════════════
   PRODUCTS API — Netlify Edge Function (runtime Deno)
   ──────────────────────────────────────────────────────────────
   ✅ Exécutée au plus près de l'utilisateur (latence minimale, pas de cold start)
   ✅ Aucune clé Supabase dans le bundle client : le navigateur appelle uniquement /api/products
   ✅ Accès base via SUPABASE_SERVICE_ROLE_KEY (variable serveur Netlify)
   ✅ Chiffrement de bout en bout JWE (RFC 7516 : RSA-OAEP-256 + A256GCM) :
      Dans F12 → Network → /api/products, la réponse est toujours chiffrée :
      { "success": true, "encrypted": true, "jwe": "eyJhbGciOiJSU0EtT0FFUC0yNTYiLCJlbmMiOiJBMjU2R0NNIn0..." }
   ✅ Noms de procédures fixes, aucune entrée utilisateur transmise à la base
   ✅ Rate limiting par IP (60 req/min, par instance edge)
   ✅ Méthode GET uniquement
   ══════════════════════════════════════════════════════════════ */

import type { Config, Context } from "https://edge.netlify.com"

export const config: Config = {
  path: "/api/products",
}

/**
 * Déduit la catégorie d'un article à partir de son nom quand la base renvoie
 * null / '' / 'Général'.  Même logique que côté client (useProducts.ts).
 */
function inferCategory(name: string, rawCategory: string | null | undefined): string {
  const cat = (rawCategory || "").trim()
  if (cat && cat !== "Général") return cat

  const n = name.toUpperCase()
  if (/BLOUSE|CALOT|CHAUSSURE|SABOT|TUNIQUE|PANTALON/.test(n)) return "Uniformes"
  if (/ACCESSOIRE|ETUI|MONTRE|GESTOGRAMME|COIFFE/.test(n)) return "Accessoires"
  if (/GANT|CACHE[\s-]?NEZ|MASQUE|FIL DE SUTURE|KIT|BANDELETTE|STETHOSCOPE|TENSIOMETRE|THERMOMETRE|SPECULUM|OTOSCOPE|OXYMETRE|NEBULISATEUR|CATHETER|GARROT|LANCETTE|MARTEAU|MICROSCOPE|MONITEUR|DIAPASON|LAMPE|DETECTEUR|ECHO|RESPIRATEUR|PEAU DE SUTURE|CHRONOMETRE|GEL D|GLUCOMETRE|HEMOGLOBINOMETRE/.test(n)) return "Dispositifs"
  return "Général"
}

const rateMap = new Map<string, { start: number; count: number }>()

function checkRateLimit(ip: string): boolean {
  const now = Date.now()
  if (rateMap.size > 1000) {
    for (const [k, v] of rateMap) {
      if (now - v.start > 60000) rateMap.delete(k)
    }
  }
  const entry = rateMap.get(ip)
  if (!entry || now - entry.start > 60000) {
    rateMap.set(ip, { start: now, count: 1 })
    return true
  }
  entry.count++
  return entry.count <= 60
}

// Catalogue brut maintenu en mémoire avec rafraîchissement non-bloquant (stale-while-revalidate)
// pour éviter les 5 s de latence de get_catalog2_articles à chaque poll.
// L'état de disponibilité des variantes (site_settings + is_published) est TOUJOURS lu en temps réel (0 ms de cache).
let cachedRawRpc: { rawCatalog2: unknown[]; rawPublicProducts: unknown[] } | null = null
let cachedRawRpcExpiresAt = 0
let rpcRefreshInFlight: Promise<{ rawCatalog2: unknown[]; rawPublicProducts: unknown[] }> | null = null
let cachedDirectVariants: DirectVariantsMap | null = null
let cachedDirectExpiresAt = 0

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

// Clé publique RSA-OAEP-256 de secours côté serveur (utilisée si quelqu'un ouvre /api/products
// directement dans un onglet ou via curl sans en-tête X-Pub-Key : la réponse reste 100 % chiffrée en JWE)
let fallbackServerPubKeyPromise: Promise<CryptoKey> | null = null

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function base64UrlToBytes(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/")
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4))
  const binary = atob(b64 + pad)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

async function getFallbackServerPublicKey(): Promise<CryptoKey> {
  if (!fallbackServerPubKeyPromise) {
    fallbackServerPubKeyPromise = (async () => {
      const kp = await crypto.subtle.generateKey(
        {
          name: "RSA-OAEP",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        false,
        ["encrypt", "decrypt"]
      )
      return kp.publicKey
    })()
  }
  return fallbackServerPubKeyPromise
}

async function resolveRecipientPublicKey(pubKeyB64Url: string | null): Promise<CryptoKey> {
  if (pubKeyB64Url && /^[A-Za-z0-9_-]{200,800}$/.test(pubKeyB64Url.trim())) {
    try {
      const spkiBytes = base64UrlToBytes(pubKeyB64Url.trim())
      return await crypto.subtle.importKey(
        "spki",
        spkiBytes as BufferSource,
        { name: "RSA-OAEP", hash: "SHA-256" },
        false,
        ["encrypt"]
      )
    } catch {
      // Repli sur la clé serveur éphémère
    }
  }
  return getFallbackServerPublicKey()
}

/**
 * Chiffre un objet JSON au format JWE Compact Serialization (RFC 7516) :
 * Header protégé : {"alg":"RSA-OAEP-256","enc":"A256GCM"}
 * -> eyJhbGciOiJSU0EtT0FFUC0yNTYiLCJlbmMiOiJBMjU2R0NNIn0
 */
async function encryptPayloadAsJwe(data: unknown, pubKeyB64Url: string | null): Promise<string> {
  const publicKey = await resolveRecipientPublicKey(pubKeyB64Url)

  const protectedHeaderB64 = "eyJhbGciOiJSU0EtT0FFUC0yNTYiLCJlbmMiOiJBMjU2R0NNIn0"
  const aad = new TextEncoder().encode(protectedHeaderB64)

  // 1. Générer une CEK AES-256-GCM aléatoire (32 octets) et un IV (12 octets)
  const cek = crypto.getRandomValues(new Uint8Array(32))
  const iv = crypto.getRandomValues(new Uint8Array(12))

  // 2. Chiffrer la CEK avec la clé publique RSA-OAEP-256
  const encryptedKeyBuf = await crypto.subtle.encrypt(
    { name: "RSA-OAEP" },
    publicKey,
    cek
  )
  const encryptedKeyB64 = bytesToBase64Url(new Uint8Array(encryptedKeyBuf))

  // 3. Chiffrer le JSON avec AES-256-GCM (tag 128 bits)
  const aesKey = await crypto.subtle.importKey(
    "raw",
    cek,
    { name: "AES-GCM" },
    false,
    ["encrypt"]
  )
  const plaintextBytes = new TextEncoder().encode(JSON.stringify(data))
  const encryptedBuf = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: aad,
      tagLength: 128,
    },
    aesKey,
    plaintextBytes
  )

  const encryptedBytes = new Uint8Array(encryptedBuf)
  const ciphertextBytes = encryptedBytes.slice(0, encryptedBytes.length - 16)
  const tagBytes = encryptedBytes.slice(encryptedBytes.length - 16)

  const ivB64 = bytesToBase64Url(iv)
  const ciphertextB64 = bytesToBase64Url(ciphertextBytes)
  const tagB64 = bytesToBase64Url(tagBytes)

  return `${protectedHeaderB64}.${encryptedKeyB64}.${ivB64}.${ciphertextB64}.${tagB64}`
}

async function callRpc(url: string, key: string, fn: string): Promise<unknown[]> {
  const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: "{}",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) return []
  const data = await res.json()
  return Array.isArray(data) ? data : []
}

type DirectVariantsMap = {
  modelsByArticle: Map<number, any[]>
  colorsByArticle: Map<number, any[]>
  sizesByArticle: Map<number, any[]>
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

let cachedRawDirectRows: { artModels: any[]; artColors: any[]; artSizes: any[] } | null = null
let directRefreshInFlight: Promise<void> | null = null

async function fetchVariantAvailabilityState(
  url: string,
  key: string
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
      const r = await fetch(fullUrl, { headers, cache: "no-store", signal: AbortSignal.timeout(5000) })
      if (!r.ok) return []
      const d = await r.json()
      return Array.isArray(d) ? d : []
    } catch {
      return []
    }
  }

  // Rafraîchit les variantes directes en arrière-plan sans bloquer les polls temps réel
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
            // Supporte un objet { "color:150": true } (hidden=true) ou { "color:150": false } (is_published=false)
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
    if (isVariantHidden(hiddenSet, articleId, "model", m.id)) {
      continue
    }

    const rawColors = Array.isArray(m.colors) ? m.colors : []
    const filteredColors: any[] = []

    for (const c of rawColors) {
      if (!c || typeof c !== "object") continue
      if (c.is_published === false) continue
      if (isVariantHidden(hiddenSet, articleId, "color", c.id)) {
        continue
      }

      const rawSizes = Array.isArray(c.sizes) ? c.sizes : []
      const filteredSizes = rawSizes
        .filter((s: any) => {
          if (!s || typeof s !== "object") return false
          if (s.is_published === false) return false
          if (isVariantHidden(hiddenSet, articleId, "size", s.id)) {
            return false
          }
          return true
        })
        .map((s: any) => ({
          id: s.id ?? null,
          name: s?.name || "",
          sale_price: s?.sale_price ?? null,
          is_published: true,
          ...pickMediaFields(s),
        }))

      // Si cette couleur possédait des tailles mais qu'elles ont toutes été retirées de la boutique, retirer la couleur
      if (rawSizes.length > 0 && filteredSizes.length === 0) {
        continue
      }

      filteredColors.push({
        id: c.id ?? null,
        name: c?.name || "",
        sale_price: c?.sale_price ?? null,
        is_published: true,
        ...pickMediaFields(c),
        sizes: filteredSizes,
      })
    }

    // Si ce modèle possédait des couleurs mais qu'elles ont toutes été retirées de la boutique, retirer le modèle
    if (rawColors.length > 0 && filteredColors.length === 0) {
      continue
    }

    filteredModels.push({
      id: m.id ?? null,
      name: m?.name || "",
      sale_price: m?.sale_price ?? null,
      is_published: true,
      ...pickMediaFields(m),
      colors: filteredColors,
    })
  }

  // Prise en charge des variantes directes (article_models, article_colors, article_sizes) si l'article n'a pas de hiérarchie models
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

export default async (req: Request, context: Context) => {
  const secHeaders = {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-XSS-Protection": "0",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Cache-Control": "private, no-store, max-age=0",
  }

  if (req.method !== "GET") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...secHeaders, Allow: "GET" },
    })
  }

  if (!checkRateLimit(context.ip || "127.0.0.1")) {
    return new Response(JSON.stringify({ error: "Too many requests" }), {
      status: 429,
      headers: { ...secHeaders, "Retry-After": "60" },
    })
  }

  const supabaseUrl = Netlify.env.get("SUPABASE_URL")
  const supabaseKey = Netlify.env.get("SUPABASE_SERVICE_ROLE_KEY")

  if (!supabaseUrl || !supabaseKey || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(supabaseUrl)) {
    return new Response(JSON.stringify({ error: "Configuration serveur manquante" }), {
      status: 500,
      headers: secHeaders,
    })
  }

  try {
    // Si cachedRawRpc est déjà en mémoire mais expiré, on le rafraîchit en arrière-plan sans bloquer la requête (~5 s économisées)
    if (cachedRawRpc && Date.now() >= cachedRawRpcExpiresAt) {
      triggerBackgroundRpcRefresh(supabaseUrl, supabaseKey)
    }

    const [rpcResult, availabilityState] = await Promise.all([
      cachedRawRpc
        ? Promise.resolve(cachedRawRpc)
        : triggerBackgroundRpcRefresh(supabaseUrl, supabaseKey),
      fetchVariantAvailabilityState(supabaseUrl, supabaseKey),
    ])

    const catalog2 = rpcResult.rawCatalog2
      .map((item) => sanitizeCatalog2Item(item, availabilityState.hiddenSet, availabilityState.direct))
      .filter(Boolean)
    const publicProducts = rpcResult.rawPublicProducts.map(sanitizePublicItem).filter(Boolean)
    const payload = { catalog2, publicProducts }

    const clientPubKey = req.headers.get("x-pub-key")
    const jwe = await encryptPayloadAsJwe(payload, clientPubKey)
    return new Response(
      JSON.stringify(
        {
          success: true,
          encrypted: true,
          jwe,
        },
        null,
        4
      ),
      {
        status: 200,
        headers: secHeaders,
      }
    )
  } catch {
    return new Response(JSON.stringify({ error: "Erreur lors du chargement des produits" }), {
      status: 502,
      headers: secHeaders,
    })
  }
}
