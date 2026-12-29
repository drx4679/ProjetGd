import { handleCashpayProxy } from "./cashpay-proxy"
import { handleNewsletter } from "./newsletter"
import { handleOgPreview } from "./og-preview"
import { handleProducts } from "./products"
import type { Env, WorkerExecutionContext } from "./shared"

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: WorkerExecutionContext
  ): Promise<Response> {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, "") || "/"

    if (pathname === "/api/cashpay-proxy") {
      return handleCashpayProxy(request, env)
    }

    if (pathname === "/api/products") {
      return handleProducts(request, env, ctx)
    }

    if (pathname === "/api/newsletter") {
      return handleNewsletter(request, env)
    }

    if (pathname === "/p" || pathname.startsWith("/p/")) {
      return handleOgPreview(request, env)
    }

    return env.ASSETS.fetch(request)
  },
}
