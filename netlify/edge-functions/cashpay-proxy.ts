/* ══════════════════════════════════════════════════════════════════════════
   CASHPAY PROXY — Netlify Edge Function (runtime Deno)
   ──────────────────────────────────────────────────────────────────────────
   ✅ Toute l'authentification OAuth2 CashPay (SEMOA) reste 100 % côté serveur
   ✅ Le navigateur n'envoie que { action, payload, orderReference } à /api/cashpay-proxy
   ✅ Aucune clé CashPay ni Supabase n'est exposée au client
   ✅ Vérification des prix et sauvegarde immédiate de la commande dans Supabase
      via SUPABASE_SERVICE_ROLE_KEY
   ✅ Vérification croisée du statut (CashPay API + table `orders` Supabase)
   ══════════════════════════════════════════════════════════════════════════ */

import type { Config, Context } from "https://edge.netlify.com"

export const config: Config = {
  path: "/api/cashpay-proxy",
}

// Cache du token OAuth2 CashPay en mémoire de l'instance Edge
let cachedToken: string | null = null
let tokenExpiresAt = 0
let tokenPromise: Promise<string> | null = null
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
    } catch {}
  }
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

async function buildJweResponse(
  data: unknown,
  status: number,
  headers: Record<string, string>,
  pubKeyB64Url: string | null
): Promise<Response> {
  const publicKey = await resolveRecipientPublicKey(pubKeyB64Url)
  const protectedHeaderB64 = "eyJhbGciOiJSU0EtT0FFUC0yNTYiLCJlbmMiOiJBMjU2R0NNIn0"
  const aad = new TextEncoder().encode(protectedHeaderB64)
  const cek = crypto.getRandomValues(new Uint8Array(32))
  const iv = crypto.getRandomValues(new Uint8Array(12))

  const encryptedKeyBuf = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, publicKey, cek)
  const encryptedKeyB64 = bytesToBase64Url(new Uint8Array(encryptedKeyBuf))

  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"])
  const plaintextBytes = new TextEncoder().encode(JSON.stringify(data))
  const encryptedBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad, tagLength: 128 },
    aesKey,
    plaintextBytes
  )
  const encryptedBytes = new Uint8Array(encryptedBuf)
  const ciphertextBytes = encryptedBytes.slice(0, encryptedBytes.length - 16)
  const tagBytes = encryptedBytes.slice(encryptedBytes.length - 16)

  const jwe = `${protectedHeaderB64}.${encryptedKeyB64}.${bytesToBase64Url(iv)}.${bytesToBase64Url(ciphertextBytes)}.${bytesToBase64Url(tagBytes)}`

  return new Response(
    JSON.stringify({ success: true, encrypted: true, jwe }, null, 4),
    { status, headers }
  )
}

function getEnv(key: string): string | undefined {
  try {
    const val = (globalThis as any).Netlify?.env?.get?.(key)
    if (val) return val
  } catch {}
  try {
    const val = (globalThis as any).Deno?.env?.get?.(key)
    if (val) return val
  } catch {}
  try {
    const val = (globalThis as any).process?.env?.[key]
    if (val) return val
  } catch {}
  return undefined
}

async function getServerToken(baseUrl: string): Promise<string> {
  if (cachedToken && Date.now() < tokenExpiresAt - 60_000) {
    return cachedToken
  }
  if (tokenPromise) return tokenPromise

  tokenPromise = (async () => {
    try {
      const apiKey = getEnv("CASHPAY_API_KEY")
      const username = getEnv("CASHPAY_USERNAME")
      const password = getEnv("CASHPAY_PASSWORD")
      const clientId = getEnv("CASHPAY_CLIENT_ID")
      const clientSecret = getEnv("CASHPAY_CLIENT_SECRET")

      if (!username || !password || !clientId || !clientSecret) {
        throw new Error(
          "Identifiants CashPay incomplets côté serveur (CASHPAY_USERNAME, CASHPAY_PASSWORD, CASHPAY_CLIENT_ID, CASHPAY_CLIENT_SECRET)."
        )
      }

      const authHeaders: Record<string, string> = {
        "Content-Type": "application/json",
      }
      if (apiKey) {
        authHeaders["apikey"] = apiKey
        authHeaders["x-api-key"] = apiKey
      }

      const authBody: Record<string, string> = {
        username,
        password,
        client_id: clientId,
        client_secret: clientSecret,
      }
      if (apiKey) {
        authBody.apikey = apiKey
      }

      const resp = await fetch(`${baseUrl}/auth`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(authBody),
        signal: AbortSignal.timeout(12_000),
      })

      if (!resp.ok) {
        throw new Error(`Authentification CashPay échouée (HTTP ${resp.status})`)
      }

      const data = await resp.json()
      if (!data?.access_token) {
        throw new Error("Token CashPay manquant dans la réponse d'authentification")
      }
      cachedToken = data.access_token
      tokenExpiresAt = Date.now() + Number(data.expires_in || 300) * 1000
      return cachedToken as string
    } finally {
      tokenPromise = null
    }
  })()

  return tokenPromise
}

// Rate limiting en mémoire différencié par action
// create_order : 8 req/min | check_status : 30 req/min
const rateMap = new Map<string, { start: number; count: number }>()

function checkRateLimit(ip: string, action: string): boolean {
  const now = Date.now()
  const maxReqs =
    action === "check_status" || action === "track_orders"
      ? 30
      : action === "delete_order"
      ? 15
      : 8
  const key = `${ip}:${action || "default"}`

  if (rateMap.size > 1000) {
    for (const [k, v] of rateMap) {
      if (now - v.start > 60_000) rateMap.delete(k)
    }
  }

  const entry = rateMap.get(key)
  if (!entry || now - entry.start > 60_000) {
    rateMap.set(key, { start: now, count: 1 })
    return true
  }
  entry.count++
  return entry.count <= maxReqs
}

const HQ_LAT = 6.193097
const HQ_LNG = 1.203188

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

function feeForDistanceKm(distKm: number): number {
  if (distKm <= 10) return 1000
  if (distKm <= 15) return 1500
  if (distKm <= 20) return 2000
  return 0
}

async function computeServerDeliveryFee(
  phone: string,
  rawLat: unknown,
  rawLng: unknown,
  clientDeliveryFee: number
): Promise<number> {
  const normalizedPhone = String(phone || "").trim()
  if (!normalizedPhone.startsWith("+228")) {
    return 0
  }

  const lat = Number(rawLat)
  const lng = Number(rawLng)
  const hasValidCoords =
    rawLat !== null &&
    rawLat !== undefined &&
    rawLng !== null &&
    rawLng !== undefined &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180

  if (!hasValidCoords) {
    return 1000
  }

  const straightKm = haversineKm(HQ_LAT, HQ_LNG, lat, lng)
  if (straightKm > 20) {
    return 0
  }

  try {
    const osrmResp = await fetch(
      `https://router.project-osrm.org/route/v1/driving/${HQ_LNG},${HQ_LAT};${lng},${lat}?overview=false`,
      { signal: AbortSignal.timeout(2500) }
    )
    if (osrmResp.ok) {
      const osrmData = await osrmResp.json()
      const distMeters = Number(osrmData?.routes?.[0]?.distance)
      if (Number.isFinite(distMeters) && distMeters >= 0) {
        return feeForDistanceKm(distMeters / 1000)
      }
    }
  } catch {
    // Repli sur Haversine si OSRM est indisponible
  }

  const haversineFee = feeForDistanceKm(straightKm)
  return Math.max(haversineFee, clientDeliveryFee)
}

type CatalogPriceEntry = {
  basePrice: number
  minPrice: number
  maxPrice: number
  variantPrices: Record<string, number>
}

function resolveCatalogItemPrice(
  entry: CatalogPriceEntry,
  item: { selectedSize?: string | null; selectedColor?: string | null; variant?: string | null }
): number | null {
  const m = String(item.variant || "").trim().toUpperCase()
  const rawSize = String(item.selectedSize || "").trim().toUpperCase()
  const s = rawSize && rawSize !== "UNIQUE" ? rawSize : m
  const c = String(item.selectedColor || "").trim().toUpperCase()
  const vp = entry.variantPrices

  if (m && c && s && vp[`${m}|${c}|${s}`] > 0) return vp[`${m}|${c}|${s}`]
  if (m && c && vp[`${m}|${c}`] > 0) return vp[`${m}|${c}`]
  if (s && c && vp[`${s}|${c}`] > 0) return vp[`${s}|${c}`]
  if (s && vp[`S:${s}`] > 0) return vp[`S:${s}`]
  if (c && vp[`C:${c}`] > 0) return vp[`C:${c}`]
  if (m && vp[`M:${m}`] > 0) return vp[`M:${m}`]
  if (m && vp[`S:${m}`] > 0) return vp[`S:${m}`]

  if (Object.keys(vp).length > 0 && entry.minPrice < entry.maxPrice) {
    return null
  }
  return entry.basePrice > 0 ? entry.basePrice : entry.minPrice
}

async function checkDuplicateOrder(
  supabaseUrl: string | undefined,
  supabaseKey: string | undefined,
  merchantRef: string
): Promise<boolean> {
  if (!supabaseUrl || !supabaseKey || !merchantRef) return false
  try {
    const resp = await fetch(
      `${supabaseUrl}/rest/v1/orders?order_number=eq.${encodeURIComponent(merchantRef)}&select=id&limit=1`,
      {
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
        },
        signal: AbortSignal.timeout(6000),
      }
    )
    if (resp.ok) {
      const rows = await resp.json()
      return Array.isArray(rows) && rows.length > 0
    }
  } catch {
    // Mode dégradé silencieux
  }
  return false
}

export default async (req: Request, context: Context) => {
  const reqOrigin = (() => {
    try {
      return new URL(req.url).origin
    } catch {
      return ""
    }
  })()
  const configuredSiteUrl = (getEnv("SITE_URL") || "https://gooddoctorsshop.com").replace(/\/+$/, "")

  const secHeaders: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  }

  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...secHeaders,
        "Access-Control-Allow-Origin": reqOrigin || configuredSiteUrl,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-Pub-Key",
      },
    })
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...secHeaders, Allow: "POST, OPTIONS" },
    })
  }

  // Vérification CSRF / Origin : bloque les appels POST depuis un site tiers
  const originHeader = (req.headers.get("origin") || "").replace(/\/+$/, "")
  const isLocalHostTarget = /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+)(:\d+)?$/i.test(reqOrigin)
  if (!originHeader && !isLocalHostTarget) {
    return new Response(JSON.stringify({ error: "Origin manquante" }), {
      status: 403,
      headers: secHeaders,
    })
  }
  if (originHeader) {
    const isAllowedOrigin =
      originHeader === reqOrigin ||
      originHeader === configuredSiteUrl ||
      /^https:\/\/[a-z0-9-]+--wegd\.netlify\.app$/i.test(originHeader) ||
      originHeader === "https://wegd.netlify.app" ||
      (isLocalHostTarget && /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+)(:\d+)?$/i.test(originHeader))
    if (!isAllowedOrigin) {
      return new Response(JSON.stringify({ error: "Origin non autorisée" }), {
        status: 403,
        headers: secHeaders,
      })
    }
  }

  try {
    const rawBody = await req.text()
    if (rawBody.length > 65536) {
      return new Response(JSON.stringify({ error: "Payload trop volumineux" }), {
        status: 413,
        headers: secHeaders,
      })
    }
    if (/"(__proto__|constructor|prototype)"\s*:/.test(rawBody)) {
      return new Response(JSON.stringify({ error: "Requête invalide" }), {
        status: 400,
        headers: secHeaders,
      })
    }
    const body = rawBody ? JSON.parse(rawBody) : {}
    const { action, payload, orderReference, merchantRef: statusMerchantRef } = body || {}
    const baseUrl = (getEnv("CASHPAY_BASE_URL") || "https://api.semoa-payments.ovh/prod").replace(/\/+$/, "")
    const supabaseUrl = (getEnv("SUPABASE_URL") || getEnv("VITE_SUPABASE_URL") || "").replace(/\/+$/, "")
    const supabaseKey = getEnv("SUPABASE_SERVICE_ROLE_KEY")
    const apiKey = getEnv("CASHPAY_API_KEY")

    const clientIp = context?.ip || "127.0.0.1"
    if (!checkRateLimit(clientIp, String(action || ""))) {
      return new Response(
        JSON.stringify({ error: "Trop de requêtes. Patientez 1 minute avant de réessayer." }),
        { status: 429, headers: secHeaders }
      )
    }

    // ══════════════════════════════════════════════════════════════
    // ACTION 1 : CRÉER UNE COMMANDE CASHPAY (Link2Pay) + SUPABASE
    // ══════════════════════════════════════════════════════════════
    if (action === "create_order") {
      if (!payload || typeof payload !== "object") {
        return new Response(JSON.stringify({ error: "Payload invalide" }), {
          status: 400,
          headers: secHeaders,
        })
      }

      const { amount, merchant_reference, client } = payload
      if (!amount || typeof amount !== "number" || amount <= 0 || amount > 10_000_000) {
        return new Response(JSON.stringify({ error: "Montant invalide" }), {
          status: 400,
          headers: secHeaders,
        })
      }

      if (
        !merchant_reference ||
        typeof merchant_reference !== "string" ||
        merchant_reference.length > 80 ||
        !/^[\w-]+$/.test(merchant_reference)
      ) {
        return new Response(JSON.stringify({ error: "Référence de commande invalide" }), {
          status: 400,
          headers: secHeaders,
        })
      }

      const existingOrderNumber =
        payload.existing_order_number &&
        String(payload.existing_order_number).length <= 80 &&
        /^[\w-]+$/.test(String(payload.existing_order_number))
          ? String(payload.existing_order_number)
          : null

      if (client) {
        const cleanedPhone = String(client.phone || "").replace(/[\s\-().]/g, "")
        if (!existingOrderNumber && !/^\+?\d{8,15}$/.test(cleanedPhone)) {
          return new Response(JSON.stringify({ error: "Numéro de téléphone invalide" }), {
            status: 400,
            headers: secHeaders,
          })
        }
        if (/^\+?\d{8,15}$/.test(cleanedPhone)) {
          client.phone = cleanedPhone.startsWith("+") ? cleanedPhone : `+${cleanedPhone}`
        }
        if (client.firstname) client.firstname = String(client.firstname).replace(/[<>]/g, "").trim().substring(0, 100)
        if (client.lastname) client.lastname = String(client.lastname).replace(/[<>]/g, "").trim().substring(0, 100)
        if (client.address1) client.address1 = String(client.address1).replace(/[<>]/g, "").trim().substring(0, 300)
        if (client.city) client.city = String(client.city).replace(/[<>]/g, "").trim().substring(0, 80)
        if (client.country) client.country = String(client.country).replace(/[<>]/g, "").trim().substring(0, 80)
      }

      if (payload.description) {
        payload.description = String(payload.description).replace(/[<>]/g, "").substring(0, 200)
      }

      // Paralléliser l'obtention du token OAuth2 CashPay et la vérification anti-doublon
      const [token, isDuplicate] = await Promise.all([
        getServerToken(baseUrl),
        checkDuplicateOrder(supabaseUrl, supabaseKey, merchant_reference),
      ])

      if (isDuplicate) {
        return new Response(JSON.stringify({ error: "Commande déjà enregistrée" }), {
          status: 409,
          headers: secHeaders,
        })
      }

      // Vérification du prix côté serveur (articles catalog2 + products ou commande existante)
      let verifiedAmount = Math.round(amount)

      if (existingOrderNumber && supabaseUrl && supabaseKey) {
        const encExisting = encodeURIComponent(existingOrderNumber)
        const checkResp = await fetch(
          `${supabaseUrl}/rest/v1/orders?or=(order_number.eq.${encExisting},merchant_reference.eq.${encExisting})&select=id,customer_phone,total_amount,final_amount,payment_status&limit=1`,
          {
            headers: {
              apikey: supabaseKey,
              Authorization: `Bearer ${supabaseKey}`,
            },
            signal: AbortSignal.timeout(6000),
          }
        )
        const existingRows = checkResp.ok ? await checkResp.json() : []
        const existingOrder = Array.isArray(existingRows) ? existingRows[0] : null
        if (!existingOrder) {
          return new Response(JSON.stringify({ error: "Commande introuvable" }), {
            status: 404,
            headers: secHeaders,
          })
        }
        if (String(existingOrder.payment_status || "").toLowerCase() === "paid") {
          return new Response(JSON.stringify({ error: "Cette commande a déjà été réglée" }), {
            status: 409,
            headers: secHeaders,
          })
        }
        const callerDigits = String(client?.phone || "").replace(/\D/g, "")
        const ownerDigits = String(existingOrder.customer_phone || "").replace(/\D/g, "")
        const isMaskedPhone = /[•*]/.test(String(client?.phone || ""))
        if (isMaskedPhone) {
          return new Response(JSON.stringify({ error: "Veuillez saisir votre numéro de téléphone complet pour relancer le paiement" }), {
            status: 403,
            headers: secHeaders,
          })
        }
        if (
          ownerDigits.length < 8 ||
          callerDigits.length < 8 ||
          callerDigits.slice(-8) !== ownerDigits.slice(-8)
        ) {
          return new Response(JSON.stringify({ error: "Non autorisé : le numéro ne correspond pas à la commande" }), {
            status: 403,
            headers: secHeaders,
          })
        }
        if (client && existingOrder.customer_phone) {
          client.phone = String(existingOrder.customer_phone)
        }
        const dbTotal = Math.round(Number(existingOrder.final_amount || existingOrder.total_amount || 0))
        if (dbTotal > 0) {
          verifiedAmount = Math.max(verifiedAmount, dbTotal)
        }
      } else {
        if (!Array.isArray(payload.items) || payload.items.length === 0 || payload.items.length > 50) {
          return new Response(JSON.stringify({ error: "Le panier est vide ou invalide" }), {
            status: 400,
            headers: secHeaders,
          })
        }

        // Nettoyer et normaliser chaque article du panier (liste blanche de champs)
        payload.items = payload.items.map((rawItem: any) => {
          const cleanStr = (v: unknown, max: number) =>
            typeof v === "string" ? v.replace(/[<>]/g, "").trim().substring(0, max) : ""
          const cleanOpt = (v: unknown, max: number) => {
            const s = cleanStr(v, max)
            return s || null
          }
          return {
            ...(rawItem?.id ? { id: cleanStr(rawItem.id, 80) } : {}),
            name: cleanStr(rawItem?.name, 160) || "Article",
            quantity: Math.min(99, Math.max(1, Math.round(Number(rawItem?.quantity) || 1))),
            price: Math.max(0, Math.round(Number(rawItem?.price) || 0)),
            ...(rawItem?.selectedColor ? { selectedColor: cleanOpt(rawItem.selectedColor, 60) } : {}),
            ...(rawItem?.selectedSize ? { selectedSize: cleanOpt(rawItem.selectedSize, 40) } : {}),
            ...(rawItem?.variant ? { variant: cleanOpt(rawItem.variant, 80) } : {}),
          }
        })

        if (!supabaseUrl || !supabaseKey) {
          return new Response(
            JSON.stringify({ error: "Configuration serveur manquante pour la vérification des prix." }),
            { status: 503, headers: secHeaders }
          )
        }

        const baseSbHeaders = {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          "Content-Type": "application/json",
        }
        const c2Headers = {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          "Accept-Profile": "catalog2",
        }

        let cat2Ok = false
        let pubOk = false
        const priceMap = new Map<string, CatalogPriceEntry>()

        try {
          const [cat2Res, pubRes, artModelsRes, artColorsRes, artSizesRes] = await Promise.all([
            fetch(`${supabaseUrl}/rest/v1/rpc/get_catalog2_articles`, {
              method: "POST",
              headers: baseSbHeaders,
              body: "{}",
              signal: AbortSignal.timeout(6000),
            }).catch(() => null),
            fetch(`${supabaseUrl}/rest/v1/rpc/get_public_products`, {
              method: "POST",
              headers: baseSbHeaders,
              body: "{}",
              signal: AbortSignal.timeout(6000),
            }).catch(() => null),
            fetch(`${supabaseUrl}/rest/v1/article_models?deleted_at=is.null&is_published=neq.false&select=id,article_id,name,sale_price`, {
              headers: c2Headers,
              signal: AbortSignal.timeout(5000),
            }).catch(() => null),
            fetch(`${supabaseUrl}/rest/v1/article_colors?deleted_at=is.null&is_published=neq.false&select=id,article_id,name,sale_price`, {
              headers: c2Headers,
              signal: AbortSignal.timeout(5000),
            }).catch(() => null),
            fetch(`${supabaseUrl}/rest/v1/article_sizes?deleted_at=is.null&is_published=neq.false&select=id,article_id,name,sale_price`, {
              headers: c2Headers,
              signal: AbortSignal.timeout(5000),
            }).catch(() => null),
          ])

          const groupByArticle = (rows: any[]): Map<number, any[]> => {
            const m = new Map<number, any[]>()
            for (const r of rows) {
              const aid = Number(r?.article_id)
              if (!Number.isFinite(aid)) continue
              const list = m.get(aid) || []
              list.push(r)
              m.set(aid, list)
            }
            return m
          }

          const directModels = artModelsRes?.ok ? groupByArticle(await artModelsRes.json().catch(() => [])) : new Map<number, any[]>()
          const directColors = artColorsRes?.ok ? groupByArticle(await artColorsRes.json().catch(() => [])) : new Map<number, any[]>()
          const directSizes = artSizesRes?.ok ? groupByArticle(await artSizesRes.json().catch(() => [])) : new Map<number, any[]>()

          if (cat2Res?.ok) {
            cat2Ok = true
            const cat2 = await cat2Res.json()
            if (Array.isArray(cat2)) {
              for (const row of cat2) {
                const applyPromo = (p: number): number => {
                  if (row.promotion_type && Number(row.promotion_value) > 0 && p > 0) {
                    if (row.promotion_type === "percent") {
                      return Math.round(p * (1 - Number(row.promotion_value) / 100))
                    } else if (row.promotion_type === "amount") {
                      return Math.max(0, p - Number(row.promotion_value))
                    }
                  }
                  return p
                }

                const rawBase = Number(row.price || row.unit_price || 0)
                const basePrice = rawBase > 0 ? applyPromo(rawBase) : 0
                const variantPrices: Record<string, number> = {}
                const collectedPrices: number[] = []
                const rawModels = Array.isArray(row.models) ? row.models : []
                const rawId = row._original_id || row.id
                const articleId = Number(rawId)

                let modelsToInspect = rawModels
                if (rawModels.length === 0 && Number.isFinite(articleId)) {
                  const dm = directModels.get(articleId) || []
                  const dc = directColors.get(articleId) || []
                  const ds = directSizes.get(articleId) || []
                  if (dm.length > 0 || dc.length > 0 || ds.length > 0) {
                    const mappedColors =
                      dc.length > 0
                        ? dc.map((c: any) => ({ ...c, sizes: ds }))
                        : ds.length > 0
                        ? [{ name: "Standard", sale_price: null, sizes: ds }]
                        : []
                    modelsToInspect =
                      dm.length > 0
                        ? dm.map((m: any) => ({ ...m, colors: mappedColors }))
                        : [{ name: "Standard", sale_price: null, colors: mappedColors }]
                  }
                }

                if (!basePrice && modelsToInspect.length > 0) {
                  for (const m of modelsToInspect) {
                    if (!m || m.is_published === false) continue
                    const mName = typeof m?.name === "string" ? m.name.trim().toUpperCase() : ""
                    const mPrice = Number(m?.sale_price) > 0 ? applyPromo(Number(m.sale_price)) : 0
                    if (mPrice > 0) {
                      collectedPrices.push(mPrice)
                      if (mName) {
                        variantPrices[`S:${mName}`] = mPrice
                        variantPrices[`M:${mName}`] = mPrice
                      }
                    }
                    for (const c of m?.colors || []) {
                      if (!c || c.is_published === false) continue
                      const cName = typeof c?.name === "string" ? c.name.trim().toUpperCase() : ""
                      const cPrice = Number(c?.sale_price) > 0 ? applyPromo(Number(c.sale_price)) : mPrice
                      if (Number(c?.sale_price) > 0) {
                        collectedPrices.push(cPrice)
                      }
                      if (cPrice > 0 && cName) {
                        variantPrices[`C:${cName}`] = cPrice
                        if (mName) variantPrices[`${mName}|${cName}`] = cPrice
                      }
                      for (const s of c?.sizes || []) {
                        if (!s || s.is_published === false) continue
                        const sName = typeof s?.name === "string" ? s.name.trim().toUpperCase() : ""
                        const sPrice = Number(s?.sale_price) > 0 ? applyPromo(Number(s.sale_price)) : cPrice
                        if (Number(s?.sale_price) > 0) {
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
                }

                const minP = basePrice > 0 ? basePrice : collectedPrices.length > 0 ? Math.min(...collectedPrices) : 0
                const maxP = basePrice > 0 ? basePrice : collectedPrices.length > 0 ? Math.max(...collectedPrices) : 0
                if (minP > 0) {
                  const entry: CatalogPriceEntry = {
                    basePrice: minP,
                    minPrice: minP,
                    maxPrice: maxP,
                    variantPrices,
                  }
                  const name = String(row.title || row.name || "").trim().toLowerCase()
                  if (name) priceMap.set(name, entry)
                  if (rawId !== undefined) priceMap.set(`c2-${String(rawId).toLowerCase()}`, entry)
                }
              }
            }
          }

          if (pubRes?.ok) {
            pubOk = true
            const pub = await pubRes.json()
            if (Array.isArray(pub)) {
              for (const row of pub) {
                let price = Number(row.price || 0)
                if (row.promo_price && Number(row.promo_price) > 0 && Number(row.promo_price) < price) {
                  price = Number(row.promo_price)
                } else if (row.promotion_type && Number(row.promotion_value) > 0 && price > 0) {
                  if (row.promotion_type === "percent") {
                    price = Math.round(price * (1 - Number(row.promotion_value) / 100))
                  } else if (row.promotion_type === "amount") {
                    price = Math.max(0, price - Number(row.promotion_value))
                  }
                }
                const name = String(row.name || row.title || "").trim().toLowerCase()
                const rawId = row.id
                if (price > 0) {
                  const entry: CatalogPriceEntry = {
                    basePrice: price,
                    minPrice: price,
                    maxPrice: price,
                    variantPrices: {},
                  }
                  if (name) priceMap.set(name, entry)
                  if (rawId !== undefined) priceMap.set(`pb-${String(rawId).toLowerCase()}`, entry)
                }
              }
            }
          }
        } catch {
          return new Response(
            JSON.stringify({ error: "Service catalogue momentanément indisponible. Veuillez réessayer." }),
            { status: 503, headers: secHeaders }
          )
        }

        if ((!cat2Ok && !pubOk) || priceMap.size === 0) {
          return new Response(
            JSON.stringify({ error: "Service catalogue momentanément indisponible. Veuillez réessayer." }),
            { status: 503, headers: secHeaders }
          )
        }

        let serverItemsTotal = 0
        for (const item of payload.items) {
          const itemId = String(item?.id || "").trim().toLowerCase()
          const itemName = String(item?.name || "").trim().toLowerCase()
          const entry = (itemId && priceMap.get(itemId)) ?? priceMap.get(itemName)
          if (!entry) {
            return new Response(
              JSON.stringify({ error: "Un ou plusieurs articles du panier sont introuvables ou invalides." }),
              { status: 400, headers: secHeaders }
            )
          }
          const resolvedPrice = resolveCatalogItemPrice(entry, item)
          if (resolvedPrice === null || resolvedPrice <= 0) {
            return new Response(
              JSON.stringify({ error: "Variante d'article invalide ou manquante dans le panier." }),
              { status: 400, headers: secHeaders }
            )
          }
          const qty = Math.min(99, Math.max(1, Math.round(Number(item.quantity) || 1)))
          item.price = resolvedPrice
          item.quantity = qty
          serverItemsTotal += resolvedPrice * qty
        }

        const clientDeliveryFee =
          typeof payload.delivery_fee === "number" && payload.delivery_fee > 0
            ? Math.round(payload.delivery_fee)
            : 0
        const serverDeliveryFee = await computeServerDeliveryFee(
          String(client?.phone || ""),
          payload.delivery_lat,
          payload.delivery_lng,
          clientDeliveryFee
        )
        payload.delivery_fee = serverDeliveryFee

        const expectedSubtotalWithDelivery = serverItemsTotal + serverDeliveryFee
        const expectedOperatorFee = Math.round(expectedSubtotalWithDelivery * 0.015)
        const expectedTotal = expectedSubtotalWithDelivery + expectedOperatorFee
        verifiedAmount = Math.max(verifiedAmount, expectedTotal)
      }

      // Déterminer l'URL de redirection après paiement (privilégie le domaine HTTPS courant)
      const redirectOrigin =
        reqOrigin && reqOrigin.startsWith("https://") ? reqOrigin : configuredSiteUrl

      const safePayload = {
        ...payload,
        amount: verifiedAmount,
        currency: "XOF",
        callback_url: supabaseUrl
          ? `${supabaseUrl}/functions/v1/cashpay-callback`
          : `${configuredSiteUrl}/api/cashpay-callback`,
        redirect_url: `${redirectOrigin}/success`,
      }

      const orderHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      }
      if (apiKey) {
        orderHeaders["apikey"] = apiKey
        orderHeaders["x-api-key"] = apiKey
      }

      const cpResponse = await fetch(`${baseUrl}/orders`, {
        method: "POST",
        headers: orderHeaders,
        body: JSON.stringify(safePayload),
        signal: AbortSignal.timeout(15_000),
      })

      const responseText = await cpResponse.text()

      // Parser la réponse CashPay (nécessaire dans tous les cas pour buildJweResponse)
      let cashpayData: Record<string, any> = {}
      try {
        cashpayData = JSON.parse(responseText)
      } catch {
        if (!cpResponse.ok) {
          return new Response(
            JSON.stringify({ error: `Service de paiement momentanément indisponible (HTTP ${cpResponse.status}).` }),
            { status: cpResponse.status, headers: secHeaders }
          )
        }
      }

      // Si CashPay n'a pas créé la commande, renvoyer un message propre
      if (!cpResponse.ok) {
        return new Response(
          JSON.stringify({
            error: `Impossible d'initialiser le paiement CashPay (HTTP ${cpResponse.status}). Veuillez vérifier vos informations et réessayer.`,
          }),
          { status: cpResponse.status, headers: secHeaders }
        )
      }

      // Si CashPay a créé la commande, l'enregistrer immédiatement dans Supabase
      if (supabaseUrl && supabaseKey) {
        try {
          const existingOrderNumber =
            payload.existing_order_number &&
            String(payload.existing_order_number).length <= 80 &&
            /^[\w-]+$/.test(String(payload.existing_order_number))
              ? String(payload.existing_order_number)
              : null

          if (existingOrderNumber) {
            const encExisting = encodeURIComponent(existingOrderNumber)
            const checkResp = await fetch(
              `${supabaseUrl}/rest/v1/orders?or=(order_number.eq.${encExisting},merchant_reference.eq.${encExisting})&select=id,customer_phone&limit=1`,
              {
                headers: {
                  apikey: supabaseKey,
                  Authorization: `Bearer ${supabaseKey}`,
                },
              }
            )
            const existingRows = checkResp.ok ? await checkResp.json() : []
            const existingOrder = Array.isArray(existingRows) ? existingRows[0] : null
            const callerDigits = String(client?.phone || "").replace(/\D/g, "")
            const ownerDigits = String(existingOrder?.customer_phone || "").replace(/\D/g, "")

            if (
              existingOrder &&
              callerDigits.length >= 8 &&
              ownerDigits.length >= 8 &&
              callerDigits.slice(-8) === ownerDigits.slice(-8)
            ) {
              await fetch(
                `${supabaseUrl}/rest/v1/orders?id=eq.${encodeURIComponent(existingOrder.id)}`,
                {
                  method: "PATCH",
                  headers: {
                    "Content-Type": "application/json",
                    apikey: supabaseKey,
                    Authorization: `Bearer ${supabaseKey}`,
                    Prefer: "return=minimal",
                  },
                  body: JSON.stringify({
                    cashpay_bill_url: cashpayData.bill_url || "",
                    cashpay_order_ref: cashpayData.order_reference || merchant_reference,
                  }),
                }
              )
            }
          } else {
            const customerName =
              `${client?.firstname || ""} ${client?.lastname || ""}`.trim() || "Client"
            const deliveryFeeVal =
              typeof payload.delivery_fee === "number" && payload.delivery_fee > 0
                ? Math.round(payload.delivery_fee)
                : 0
            const rawLat = Number(payload.delivery_lat)
            const rawLng = Number(payload.delivery_lng)
            const validLat =
              Number.isFinite(rawLat) && rawLat >= -90 && rawLat <= 90 ? rawLat : null
            const validLng =
              Number.isFinite(rawLng) && rawLng >= -180 && rawLng <= 180 ? rawLng : null

            const orderRecord = {
              order_number: merchant_reference,
              customer_name: customerName,
              customer_phone: client?.phone || "",
              customer_address: client?.address1 || "",
              delivery_address: client?.address1 || "",
              delivery_city: client?.city || "Lomé",
              delivery_country: client?.country || "Togo",
              items: payload.items || [],
              total_amount: verifiedAmount,
              delivery_fee: deliveryFeeVal,
              final_amount: verifiedAmount,
              currency: "XOF",
              payment_method: "cash",
              cashpay_order_ref: cashpayData.order_reference || merchant_reference,
              cashpay_bill_url: cashpayData.bill_url || "",
              merchant_reference: merchant_reference,
              payment_status: "pending",
              status: "pending",
              delivery_latitude: validLat,
              delivery_longitude: validLng,
              delivery_lat: validLat,
              delivery_lng: validLng,
            }

            await fetch(`${supabaseUrl}/rest/v1/orders`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                apikey: supabaseKey,
                Authorization: `Bearer ${supabaseKey}`,
                Prefer: "return=minimal",
              },
              body: JSON.stringify(orderRecord),
            })
          }
        } catch (sbErr) {
          console.error("[CashPay Proxy] Erreur sauvegarde Supabase:", sbErr)
        }
      }

      const safeResponsePayload = {
        order_reference: cashpayData.order_reference || merchant_reference,
        bill_url: cashpayData.bill_url || "",
        state: cashpayData.state || "pending",
        status: cashpayData.status || "pending",
      }

      return await buildJweResponse(safeResponsePayload, cpResponse.status, secHeaders, req.headers.get("x-pub-key"))
    }

    // ══════════════════════════════════════════════════════════════
    // ACTION 2 : VÉRIFIER LE STATUT D'UNE COMMANDE (CashPay + Supabase)
    // ══════════════════════════════════════════════════════════════
    if (action === "check_status") {
      const ref = String(orderReference || statusMerchantRef || "").trim()
      if (!ref || ref.length > 80 || !/^[\w-]+$/.test(ref)) {
        return new Response(JSON.stringify({ error: "Référence invalide" }), {
          status: 400,
          headers: secHeaders,
        })
      }

      let cpData: Record<string, any> = {}
      let cpPaid = false

      // 1. Vérifier auprès de l'API CashPay si les identifiants sont présents
      try {
        const token = await getServerToken(baseUrl)
        const statusHeaders: Record<string, string> = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        }
        if (apiKey) {
          statusHeaders["apikey"] = apiKey
          statusHeaders["x-api-key"] = apiKey
        }

        const cpResp = await fetch(`${baseUrl}/orders/${encodeURIComponent(ref)}`, {
          method: "GET",
          headers: statusHeaders,
          signal: AbortSignal.timeout(10_000),
        })

        if (cpResp.ok) {
          cpData = await cpResp.json()
          const obj = cpData?.order || cpData || {}
          const st = String(obj.state || obj.status || obj.payment_status || "").toLowerCase()
          if (["paid", "excess", "completed", "success", "approved", "confirmed", "validated"].includes(st)) {
            cpPaid = true
          }
        }
      } catch {
        // Fallback sur la vérification Supabase ci-dessous
      }

      // 2. Vérifier (et synchroniser si payé) dans Supabase
      let dbPaid = false
      let dbPaymentStatus = "pending"
      if (supabaseUrl && supabaseKey) {
        try {
          const encRef = encodeURIComponent(ref)
          const encMerch =
            statusMerchantRef && /^[\w-]+$/.test(String(statusMerchantRef))
              ? encodeURIComponent(String(statusMerchantRef))
              : encRef

          const sbResp = await fetch(
            `${supabaseUrl}/rest/v1/orders?or=(cashpay_order_ref.eq.${encRef},order_number.eq.${encMerch},merchant_reference.eq.${encMerch})&select=id,order_number,payment_status,status&limit=1`,
            {
              headers: {
                apikey: supabaseKey,
                Authorization: `Bearer ${supabaseKey}`,
              },
              signal: AbortSignal.timeout(6000),
            }
          )
          if (sbResp.ok) {
            const rows = await sbResp.json()
            const order = Array.isArray(rows) ? rows[0] : null
            if (order) {
              dbPaymentStatus = String(order.payment_status || "pending")
              if (dbPaymentStatus.toLowerCase() === "paid") {
                dbPaid = true
              } else if (cpPaid && order.id) {
                // CashPay confirme le paiement : synchroniser immédiatement Supabase
                dbPaid = true
                dbPaymentStatus = "paid"
                await fetch(`${supabaseUrl}/rest/v1/orders?id=eq.${encodeURIComponent(order.id)}`, {
                  method: "PATCH",
                  headers: {
                    "Content-Type": "application/json",
                    apikey: supabaseKey,
                    Authorization: `Bearer ${supabaseKey}`,
                    Prefer: "return=minimal",
                  },
                  body: JSON.stringify({
                    payment_status: "paid",
                    cashpay_callback_received_at: new Date().toISOString(),
                  }),
                })
              }
            }
          }
        } catch {}
      }

      const isPaid = cpPaid || dbPaid
      return await buildJweResponse(
        {
          paid: isPaid,
          payment_status: isPaid ? "paid" : dbPaymentStatus,
          status: isPaid ? "paid" : dbPaymentStatus,
          order_reference: ref,
        },
        200,
        secHeaders,
        req.headers.get("x-pub-key")
      )
    }

    // ══════════════════════════════════════════════════════════════
    // ACTION 3 : SUIVI DE COMMANDES (référence requise ; PII réservées si téléphone concordant)
    // ══════════════════════════════════════════════════════════════
    if (action === "track_orders") {
      if (!supabaseUrl || !supabaseKey) {
        return new Response(JSON.stringify({ error: "Configuration serveur manquante" }), {
          status: 500,
          headers: secHeaders,
        })
      }

      const rawPhone = String(body?.phone || "").trim()
      const rawRef = String(body?.orderRef || body?.orderNumber || "").trim()

      const digitsOnly = rawPhone.replace(/\D/g, "")
      const cleanRef = rawRef.replace(/[^a-zA-Z0-9\-]/g, "")

      if (cleanRef.length < 8) {
        return new Response(
          JSON.stringify({
            error: "Veuillez renseigner votre référence de commande (ex : GDS-...) pour consulter le suivi.",
          }),
          { status: 400, headers: secHeaders }
        )
      }

      const selectCols = [
        "id",
        "order_number",
        "merchant_reference",
        "cashpay_order_ref",
        "cashpay_bill_url",
        "customer_name",
        "customer_phone",
        "customer_address",
        "delivery_address",
        "delivery_city",
        "delivery_country",
        "items",
        "total_amount",
        "delivery_fee",
        "final_amount",
        "currency",
        "status",
        "payment_status",
        "is_processing",
        "is_shipped",
        "is_delivered",
        "created_at",
        "updated_at",
        "paid_at",
        "shipped_at",
        "delivered_at",
      ].join(",")

      const encRef = encodeURIComponent(cleanRef)
      const queryUrl = `${supabaseUrl}/rest/v1/orders?select=${selectCols}&or=(order_number.ilike.${encRef},merchant_reference.ilike.${encRef},cashpay_order_ref.ilike.${encRef})&order=created_at.desc&limit=5`

      const sbResp = await fetch(queryUrl, {
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
        },
        signal: AbortSignal.timeout(8000),
      })

      if (!sbResp.ok) {
        return new Response(
          JSON.stringify({ error: "Impossible de consulter les commandes pour le moment." }),
          { status: 502, headers: secHeaders }
        )
      }

      const rows = await sbResp.json()
      const rawOrders = Array.isArray(rows) ? rows : []

      const last8 = digitsOnly.length >= 8 ? digitsOnly.slice(-8) : ""
      const phoneMatches = (orderPhone: unknown): boolean => {
        if (last8.length !== 8) return false
        const dbDigits = String(orderPhone || "").replace(/\D/g, "")
        if (dbDigits.length < 8) return false
        if (dbDigits.slice(-8) !== last8) return false
        if (digitsOnly.length >= 10 && dbDigits.length >= 10) {
          return dbDigits === digitsOnly
        }
        return true
      }

      // Les PII (nom, téléphone, adresse, articles, montants, lien de paiement) ne sont renvoyées
      // que si le numéro de téléphone fourni correspond exactement à la commande.
      // Sans téléphone concordant, seul le statut logistique anonymisé est retourné.
      const orders = rawOrders.map((o: any) => {
        if (phoneMatches(o?.customer_phone)) {
          return { ...o, pii_restricted: false }
        }
        return {
          id: o.id,
          order_number: o.order_number,
          merchant_reference: o.merchant_reference,
          currency: o.currency,
          status: o.status,
          payment_status: o.payment_status,
          is_processing: o.is_processing,
          is_shipped: o.is_shipped,
          is_delivered: o.is_delivered,
          created_at: o.created_at,
          updated_at: o.updated_at,
          paid_at: o.paid_at,
          shipped_at: o.shipped_at,
          delivered_at: o.delivered_at,
          pii_restricted: true,
        }
      })

      return await buildJweResponse({ orders }, 200, secHeaders, req.headers.get("x-pub-key"))
    }

    return new Response(JSON.stringify({ error: "Action inconnue" }), {
      status: 400,
      headers: secHeaders,
    })
  } catch (err: any) {
    console.error("[CashPay Proxy] Erreur:", err?.message || err)
    return new Response(
      JSON.stringify({
        error: "Erreur interne du serveur de paiement",
      }),
      { status: 500, headers: secHeaders }
    )
  }
}
