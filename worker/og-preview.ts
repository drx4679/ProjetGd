import {
  type Env,
  COMMON_SECURITY_HEADERS,
  SlidingWindowLimiter,
  getClientIp,
} from "./shared"

const SECURITY_HEADERS: Record<string, string> = {
  ...COMMON_SECURITY_HEADERS,
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https://wsrv.nl https://jhybjpetiotzbtkfbxkr.supabase.co; frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
  Vary: "User-Agent",
}

const rateLimiter = new SlidingWindowLimiter()

function escapeHtmlAttr(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

async function loadSnapshot(env: Env, requestUrl: string, configuredSiteUrl: string): Promise<any | null> {
  if (env.ASSETS) {
    try {
      const assetRes = await env.ASSETS.fetch(
        new Request(new URL("/products-snapshot.json", requestUrl))
      )
      if (assetRes.ok) {
        return await assetRes.json()
      }
    } catch {
      // Fallback HTTP ci-dessous
    }
  }
  try {
    const res = await fetch(`${configuredSiteUrl}/products-snapshot.json`)
    if (res.ok) return await res.json()
  } catch {
    // Ignorer erreur réseau snapshot
  }
  return null
}

export async function handleOgPreview(request: Request, env: Env): Promise<Response> {
  if (!rateLimiter.allow(getClientIp(request), 30)) {
    return new Response("Too many requests", {
      status: 429,
      headers: { ...SECURITY_HEADERS, "Retry-After": "60" },
    })
  }

  const url = new URL(request.url)

  // Extraire le productId (/p/C2-138 -> C2-138)
  const cleanPath = url.pathname.replace(/\/+$/, "")
  const pathParts = cleanPath.split("/")
  const rawProductId = pathParts[pathParts.length - 1]
  const productId = (rawProductId || "").replace(/[^a-zA-Z0-9\-_]/g, "").slice(0, 80)

  if (!productId || productId === "p") {
    return new Response(null, { status: 302, headers: { ...SECURITY_HEADERS, Location: "/" } })
  }

  const configuredSiteUrl = (env.SITE_URL || env.URL || url.origin).replace(/\/+$/, "")
  const redirectUrl = `${configuredSiteUrl}/?product=${encodeURIComponent(productId)}`

  const ua = request.headers.get("user-agent") || ""
  const isBot =
    /facebookexternalhit|facebot|telegrambot|twitterbot|linkedinbot|slackbot|discordbot|googlebot|bingbot|pinterest|embedly|quora link preview|yandex|duckduckbot/i.test(
      ua
    ) || (/^WhatsApp\//i.test(ua.trim()) && !ua.includes("Mozilla"))

  if (!isBot && ua.length > 0) {
    return new Response(null, {
      status: 302,
      headers: {
        ...SECURITY_HEADERS,
        Location: redirectUrl,
        "Cache-Control": "no-cache, no-store, must-revalidate",
      },
    })
  }

  try {
    let product: any = null

    // 1. Chercher dans le snapshot statique (via ASSETS binding ou URL publique)
    const snapshot = await loadSnapshot(env, request.url, configuredSiteUrl)
    if (snapshot) {
      const catalog2Items = snapshot.catalog2 || []
      const publicItems = snapshot.public || snapshot.publicProducts || []

      const isCatalog2 = productId.startsWith("C2-")
      const isPublic = productId.startsWith("PB-")
      const rawId = parseInt(productId.replace(/^(C2-|PB-)/i, ""), 10)

      if (isCatalog2) {
        product = catalog2Items.find(
          (p: any) =>
            p.id === rawId ||
            p._original_id === rawId ||
            (p.id >= 1000000 && p.id - 1000000 === rawId) ||
            (rawId >= 1000000 && p.id === rawId - 1000000)
        )
      } else if (isPublic) {
        product = publicItems.find((p: any) => p.id === rawId || p._original_id === rawId)
      } else {
        const all = [...catalog2Items, ...publicItems]
        product = all.find(
          (p: any) =>
            p.id === rawId ||
            p._original_id === rawId ||
            String(p.id) === productId ||
            String(p._original_id) === productId
        )
      }

      if (!product) {
        const all = [...catalog2Items, ...publicItems]
        const slug = productId.toLowerCase()
        product = all.find((p: any) => {
          const pSlug = (p.name || "")
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/(^-|-$)/g, "")
          return pSlug === slug
        })
      }
    }

    // 2. Si non trouvé dans le snapshot, interroger Supabase
    if (!product) {
      try {
        const supabaseUrl = (env.SUPABASE_URL || env.VITE_SUPABASE_URL || "").replace(/\/+$/, "")
        const supabaseKey = env.SUPABASE_SERVICE_ROLE_KEY

        if (supabaseUrl && supabaseKey) {
          const rawId = parseInt(productId.replace(/^(C2-|PB-)/i, ""), 10)
          const [c2Res, pbRes] = await Promise.all([
            fetch(`${supabaseUrl}/rest/v1/rpc/get_catalog2_articles`, {
              method: "POST",
              headers: {
                apikey: supabaseKey,
                Authorization: `Bearer ${supabaseKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({}),
            }).catch(() => null),
            fetch(`${supabaseUrl}/rest/v1/rpc/get_public_products`, {
              method: "POST",
              headers: {
                apikey: supabaseKey,
                Authorization: `Bearer ${supabaseKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({}),
            }).catch(() => null),
          ])

          if (c2Res && c2Res.ok) {
            const items = await c2Res.json()
            product = items.find((p: any) => p.id === rawId || String(p.id) === productId)
          }
          if (!product && pbRes && pbRes.ok) {
            const items = await pbRes.json()
            product = items.find((p: any) => p.id === rawId || String(p.id) === productId)
          }
        }
      } catch {
        // Ignorer l'erreur Supabase
      }
    }

    if (!product) {
      return new Response(null, { status: 302, headers: { ...SECURITY_HEADERS, Location: redirectUrl } })
    }

    const price = Number(product.price) || 0
    const priceText = price > 0 ? `${price.toLocaleString("fr-FR")} FCFA` : ""
    const title = priceText
      ? `${product.name} — ${priceText} | GoodDoctor's Shop`
      : `${product.name} | GoodDoctor's Shop`

    const rawDesc = (product.description || "").replace(/<[^>]*>/g, "").trim()
    const description = rawDesc
      ? rawDesc.substring(0, 200)
      : `${product.name} — Uniformes, dispositifs et accessoires médicaux certifiés sur GoodDoctor's Shop.`

    let imageUrl = ""
    if (product.images && Array.isArray(product.images) && product.images.length > 0) {
      const first = product.images[0]
      imageUrl = typeof first === "string" ? first : first?.url || ""
    } else if (typeof product.image_url === "string") {
      imageUrl = product.image_url
    }

    const validHttpsImage = /^https:\/\/[^\s"'<>]+$/i.test(imageUrl) ? imageUrl : ""
    const ogImageUrl = validHttpsImage
      ? `https://wsrv.nl/?url=${encodeURIComponent(validHttpsImage)}&w=800&h=800&fit=contain&bg=ffffff&output=jpg&q=80`
      : `${configuredSiteUrl}/logo.png`

    const shareUrl = `${configuredSiteUrl}/p/${productId}`
    const safeTitle = escapeHtmlAttr(title)
    const safeDesc = escapeHtmlAttr(description.substring(0, 200))

    const html = `<!DOCTYPE html>
<html lang="fr" prefix="og: https://ogp.me/ns#">
<head>
  <meta charset="UTF-8">
  <title>${safeTitle}</title>

  <!-- Balises Open Graph pour WhatsApp, Facebook, LinkedIn, Telegram -->
  <meta property="og:type" content="product" />
  <meta property="og:site_name" content="GoodDoctor's Shop" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDesc}" />
  <meta property="og:image" content="${ogImageUrl}" />
  <meta property="og:image:secure_url" content="${ogImageUrl}" />
  <meta property="og:image:type" content="image/jpeg" />
  <meta property="og:image:width" content="800" />
  <meta property="og:image:height" content="800" />
  <meta property="og:image:alt" content="${safeTitle}" />
  <meta property="og:url" content="${shareUrl}" />
  <meta property="og:locale" content="fr_FR" />
  ${
    price > 0
      ? `<meta property="product:price:amount" content="${price}" />
  <meta property="product:price:currency" content="XOF" />`
      : ""
  }

  <!-- Twitter Cards -->
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${safeTitle}">
  <meta name="twitter:description" content="${safeDesc}">
  <meta name="twitter:image" content="${ogImageUrl}">

  <!-- Redirection pour navigateurs humains -->
  <script>window.location.replace("${redirectUrl}");</script>
  <noscript><meta http-equiv="refresh" content="0; url=${redirectUrl}"></noscript>
</head>
<body>
  <p>Redirection vers l'article... <a href="${redirectUrl}">Cliquez ici si la redirection ne démarre pas</a>.</p>
</body>
</html>`

    return new Response(html, {
      headers: {
        ...SECURITY_HEADERS,
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
      },
    })
  } catch (err) {
    console.error("[OG-Preview Worker] Erreur:", err)
    return new Response(null, { status: 302, headers: { ...SECURITY_HEADERS, Location: redirectUrl } })
  }
}
