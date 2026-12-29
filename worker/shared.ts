export interface AssetsFetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void
  passThroughOnException(): void
}

export interface Env {
  ASSETS: AssetsFetcher
  SUPABASE_URL?: string
  VITE_SUPABASE_URL?: string
  SUPABASE_SERVICE_ROLE_KEY?: string
  CASHPAY_BASE_URL?: string
  CASHPAY_API_KEY?: string
  CASHPAY_USERNAME?: string
  CASHPAY_PASSWORD?: string
  CASHPAY_CLIENT_ID?: string
  CASHPAY_CLIENT_SECRET?: string
  SITE_URL?: string
  URL?: string
}

export const COMMON_SECURITY_HEADERS: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "X-XSS-Protection": "0",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(self), payment=(), usb=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload",
  "Cross-Origin-Opener-Policy": "same-origin",
  "X-Permitted-Cross-Domain-Policies": "none",
}

export function buildApiSecurityHeaders(cacheControl = "no-store"): Record<string, string> {
  return {
    ...COMMON_SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": cacheControl,
  }
}

export function getClientIp(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim()
  if (cfIp) return cfIp
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
  if (forwarded) return forwarded
  return "127.0.0.1"
}

export class SlidingWindowLimiter {
  private readonly store = new Map<string, { start: number; count: number }>()

  allow(key: string, maxReqs: number, windowMs = 60_000): boolean {
    const now = Date.now()
    if (this.store.size > 1000) {
      for (const [k, v] of this.store) {
        if (now - v.start > windowMs) this.store.delete(k)
      }
    }
    const entry = this.store.get(key)
    if (!entry || now - entry.start > windowMs) {
      this.store.set(key, { start: now, count: 1 })
      return true
    }
    entry.count++
    return entry.count <= maxReqs
  }
}

export function getRequestOrigin(request: Request): string {
  try {
    return new URL(request.url).origin
  } catch {
    return ""
  }
}

export function buildCorsPreflightResponse(
  reqOrigin: string,
  configuredSiteUrl: string,
  secHeaders: Record<string, string>,
  allowedHeaders: string
): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...secHeaders,
      "Access-Control-Allow-Origin": reqOrigin || configuredSiteUrl,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": allowedHeaders,
    },
  })
}

export function validatePostOrigin(
  request: Request,
  reqOrigin: string,
  configuredSiteUrl: string,
  secHeaders: Record<string, string>
): Response | null {
  const originHeader = (request.headers.get("origin") || "").replace(/\/+$/, "")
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
  return null
}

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
    } catch {
      // Repli sur la clé serveur éphémère
    }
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

export async function buildJweResponse(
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
