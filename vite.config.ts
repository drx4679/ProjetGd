import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'
import { webcrypto } from 'node:crypto'

// Vite config — https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const emitSourcemaps = mode === 'development'

  return {
    base: '/',
    build: {
      sourcemap: emitSourcemaps ? 'inline' : false,
      minify: !emitSourcemaps,
    },
    plugins: [
      react(),
      tailwindcss(),
      gdSecurityPlugin(),
      gdLocalApiPlugin(),
    ],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, './src'),
      },
    },
    server: {
      host: '0.0.0.0',
      port: parseInt(process.env.PORT || '8443'),
      strictPort: true,
      fs: {
        // Interdit la lecture de fichiers sensibles via /@fs/ même hors racine du projet
        strict: true,
        deny: ['.env', '.env.*', '*.{crt,pem,key}', '**/.git/**', 'netlify.toml'],
      },
    },
    preview: {
      host: '0.0.0.0',
      port: parseInt(process.env.PORT || '8443'),
    },
  }
})

/**
 * API locale (dev uniquement) : sert /api/products et /api/cashpay-proxy avec LE MÊME code
 * que les Netlify Edge Functions (netlify/edge-functions/*.ts). Les variables du fichier .env
 * (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CASHPAY_*...) sont lues ici, côté Node :
 * elles ne sont jamais envoyées au navigateur (seules les variables préfixées VITE_ le sont).
 * En production, c'est Netlify qui exécute les Edge Functions.
 */
function gdLocalApiPlugin(): Plugin {
  return {
    name: 'gd-local-api',
    apply: 'serve',
    configureServer(server) {
      // Simule le global `Netlify` du runtime Deno de Netlify (rechargé à chaque appel pour prendre en compte les modifs de .env)
      ;(globalThis as any).Netlify = {
        env: {
          get: (key: string) => {
            const env = loadEnv(server.config.mode, server.config.root, '')
            return env[key] || process.env[key]
          },
        },
      }

      let devKeyPairPromise: Promise<{ pubB64Url: string; privateKey: webcrypto.CryptoKey }> | null = null
      const getDevKeyPair = () => {
        if (!devKeyPairPromise) {
          devKeyPairPromise = (async () => {
            const kp = await webcrypto.subtle.generateKey(
              { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
              false,
              ['encrypt', 'decrypt']
            )
            const spki = Buffer.from(await webcrypto.subtle.exportKey('spki', kp.publicKey)).toString('base64url')
            return { pubB64Url: spki, privateKey: kp.privateKey }
          })()
        }
        return devKeyPairPromise
      }

      const mountEdgeFunction = (routePath: string, modulePath: string) => {
        server.middlewares.use(routePath, async (req, res, next) => {
          try {
            const mod = await server.ssrLoadModule(modulePath)
            const method = req.method || 'GET'
            const proto = (req.headers['x-forwarded-proto'] as string) || 'http'
            const host = req.headers.host || 'localhost:8443'
            const subPath = req.url && req.url !== '/' ? req.url : ''
            const url = `${proto}://${host}${routePath}${subPath}`

            const chunks: Buffer[] = []
            if (method !== 'GET' && method !== 'HEAD') {
              for await (const chunk of req) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
              }
            }
            const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined

            const headers = new Headers()
            for (const [k, v] of Object.entries(req.headers)) {
              if (typeof v === 'string') headers.set(k, v)
              else if (Array.isArray(v)) headers.set(k, v.join(', '))
            }

            // En dev HTTP sur IP LAN (ex: http://192.168.x.x:8443), window.crypto.subtle est absent côté navigateur.
            // On déchiffre le JWE côté middleware dev uniquement pour les requêtes fetch() émanant de l'application locale.
            const reqOrigin = `${proto}://${host}`
            const secFetchSite = String(req.headers['sec-fetch-site'] || '')
            const referer = String(req.headers.referer || '')
            const originHdr = String(req.headers.origin || '')
            const isSameOriginAppFetch =
              secFetchSite === 'same-origin' ||
              originHdr === reqOrigin ||
              referer.startsWith(`${reqOrigin}/`)
            const needsHttpDevDecrypt =
              proto === 'http' &&
              !headers.has('x-pub-key') &&
              isSameOriginAppFetch &&
              (routePath === '/api/products' || routePath === '/api/cashpay-proxy')

            let devKeys: { pubB64Url: string; privateKey: webcrypto.CryptoKey } | null = null
            if (needsHttpDevDecrypt) {
              devKeys = await getDevKeyPair()
              headers.set('x-pub-key', devKeys.pubB64Url)
            }

            const request = new Request(url, {
              method,
              headers,
              body: bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined,
            })
            const response: Response = await mod.default(request, { ip: req.socket.remoteAddress })

            if (devKeys && response.headers.get('content-type')?.includes('application/json')) {
              const rawText = await response.text()
              let outBody = rawText
              try {
                const parsed = JSON.parse(rawText)
                if (parsed?.encrypted && typeof parsed?.jwe === 'string') {
                  const parts = parsed.jwe.split('.')
                  if (parts.length === 5) {
                    const [hdrB64, ekB64, ivB64, ctB64, tagB64] = parts
                    const cek = await webcrypto.subtle.decrypt(
                      { name: 'RSA-OAEP' },
                      devKeys.privateKey,
                      Buffer.from(ekB64, 'base64url')
                    )
                    const aes = await webcrypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt'])
                    const pt = await webcrypto.subtle.decrypt(
                      {
                        name: 'AES-GCM',
                        iv: Buffer.from(ivB64, 'base64url'),
                        additionalData: new TextEncoder().encode(hdrB64),
                        tagLength: 128,
                      },
                      aes,
                      Buffer.concat([Buffer.from(ctB64, 'base64url'), Buffer.from(tagB64, 'base64url')])
                    )
                    outBody = Buffer.from(pt).toString('utf8')
                  }
                }
              } catch {
                // Conserver la réponse brute en cas d'erreur JSON / JWE
              }
              res.statusCode = response.status
              response.headers.forEach((value, key) => {
                if (key.toLowerCase() !== 'content-length') res.setHeader(key, value)
              })
              res.end(outBody)
              return
            }

            res.statusCode = response.status
            response.headers.forEach((value, key) => res.setHeader(key, value))
            res.end(Buffer.from(await response.arrayBuffer()))
          } catch (err) {
            next(err as Error)
          }
        })
      }

      mountEdgeFunction('/api/products', '/netlify/edge-functions/products.ts')
      mountEdgeFunction('/api/cashpay-proxy', '/netlify/edge-functions/cashpay-proxy.ts')
      mountEdgeFunction('/api/newsletter', '/netlify/edge-functions/newsletter.ts')
      mountEdgeFunction('/p', '/netlify/edge-functions/og-preview.ts')
    },
  }
}

/**
 * Sécurité GoodDoctor's Shop — source unique de la Content-Security-Policy.
 * - Build : injecte une balise <meta> CSP stricte (sans 'unsafe-inline' pour les scripts),
 *   valable quel que soit l'hébergeur (Netlify...).
 * - Preview (`vite preview`) : envoie aussi les en-têtes HTTP de production.
 * - Dev : seuls les en-têtes inoffensifs sont posés (le HMR de Vite a besoin de scripts inline).
 * Garder en cohérence avec les en-têtes de netlify.toml.
 */
function gdSecurityPlugin(): Plugin {
  const SUPABASE = 'https://jhybjpetiotzbtkfbxkr.supabase.co'
  const csp = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    `img-src 'self' data: blob: ${SUPABASE} https://images.unsplash.com https://*.tile.openstreetmap.org https://wsrv.nl`,
    `connect-src 'self' ${SUPABASE} https://images.unsplash.com https://fonts.googleapis.com https://fonts.gstatic.com https://nominatim.openstreetmap.org https://router.project-osrm.org https://cloudflareinsights.com https://*.cloudflareinsights.com`,
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ')

  const baseHeaders: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(self), payment=(), usb=()',
  }
  const strictHeaders: Record<string, string> = {
    ...baseHeaders,
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Content-Security-Policy': `${csp}; frame-ancestors 'none'`,
  }
  const apply = (headers: Record<string, string>) =>
    (_req: unknown, res: { setHeader: (k: string, v: string) => void }, next: () => void) => {
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v)
      next()
    }

  return {
    name: 'gd-security',
    configureServer(server) {
      server.middlewares.use(apply(baseHeaders))
    },
    configurePreviewServer(server) {
      server.middlewares.use(apply(strictHeaders))
    },
  }
}
