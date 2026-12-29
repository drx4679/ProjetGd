import {
  type Env,
  SlidingWindowLimiter,
  buildApiSecurityHeaders,
  buildCorsPreflightResponse,
  getClientIp,
  getRequestOrigin,
  validatePostOrigin,
} from "./shared"

const rateLimiter = new SlidingWindowLimiter()

export async function handleNewsletter(req: Request, env: Env): Promise<Response> {
  const reqOrigin = getRequestOrigin(req)
  const configuredSiteUrl = (env.SITE_URL || "https://gooddoctorsshop.com").replace(/\/+$/, "")
  const secHeaders = buildApiSecurityHeaders("no-store")

  if (req.method === "OPTIONS") {
    return buildCorsPreflightResponse(reqOrigin, configuredSiteUrl, secHeaders, "Content-Type")
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Méthode non autorisée" }), {
      status: 405,
      headers: { ...secHeaders, Allow: "POST, OPTIONS" },
    })
  }

  const originError = validatePostOrigin(req, reqOrigin, configuredSiteUrl, secHeaders)
  if (originError) return originError

  if (!rateLimiter.allow(getClientIp(req), 10)) {
    return new Response(
      JSON.stringify({ error: "Trop de tentatives. Veuillez patienter une minute." }),
      { status: 429, headers: secHeaders }
    )
  }

  try {
    const raw = await req.text()
    if (raw.length > 4096) {
      return new Response(JSON.stringify({ error: "Requête trop volumineuse." }), {
        status: 413,
        headers: secHeaders,
      })
    }
    const body = raw ? JSON.parse(raw) : {}
    const rawEmail = String(body?.email || "").trim().toLowerCase()

    if (!rawEmail || rawEmail.length > 254 || !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(rawEmail)) {
      return new Response(
        JSON.stringify({ error: "Veuillez saisir une adresse e-mail valide." }),
        { status: 400, headers: secHeaders }
      )
    }

    const supabaseUrl = (env.SUPABASE_URL || env.VITE_SUPABASE_URL || "").replace(/\/+$/, "")
    const supabaseKey = env.SUPABASE_SERVICE_ROLE_KEY

    if (supabaseUrl && supabaseKey) {
      const sbResp = await fetch(`${supabaseUrl}/rest/v1/newsletter_subscribers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          Prefer: "return=minimal",
        },
        body: JSON.stringify({ email: rawEmail }),
      })

      // Code 409 : L'e-mail existe déjà — réponse identique pour empêcher l'énumération d'adresses
      if (sbResp.status === 409) {
        return new Response(
          JSON.stringify({ success: true, message: "Merci ! Votre inscription a bien été prise en compte." }),
          { status: 200, headers: secHeaders }
        )
      }

      if (!sbResp.ok && sbResp.status !== 201) {
        const errText = await sbResp.text()
        console.error("[Newsletter Worker] Erreur Supabase:", sbResp.status, errText)
        return new Response(
          JSON.stringify({ error: "Impossible d'enregistrer l'adresse pour le moment." }),
          { status: 500, headers: secHeaders }
        )
      }
    }

    return new Response(
      JSON.stringify({ success: true, message: "Merci ! Votre inscription a bien été prise en compte." }),
      { status: 200, headers: secHeaders }
    )
  } catch (err: any) {
    console.error("[Newsletter Worker] Exception:", err)
    return new Response(
      JSON.stringify({ error: "Une erreur est survenue lors de l'enregistrement." }),
      { status: 500, headers: secHeaders }
    )
  }
}
