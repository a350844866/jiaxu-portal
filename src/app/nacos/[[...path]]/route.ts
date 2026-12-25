import { NextRequest } from "next/server"
import { getInsecureDispatcher } from "@/lib/insecure-tls"
import { COOKIE_NAME, verifySessionToken } from "@/lib/auth"
import {
  INTERNAL_PROXY_HEADER,
  assertSameOriginWrite,
  copyProxyResponseHeaders,
  stripCookieFromHeader,
} from "@/lib/request-security"

export const dynamic = "force-dynamic"

const NACOS_BACKEND = (process.env.NACOS_BACKEND_URL || "").trim()
const PROXY_SECRET = process.env.NACOS_PROXY_SECRET || ""
const PROXY_TIMEOUT_MS = 30_000

const SKIP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "accept-encoding",
  "cookie",
  INTERNAL_PROXY_HEADER,
])
const SKIP_RESPONSE_HEADERS = new Set([
  "transfer-encoding",
  "connection",
  "keep-alive",
  "content-encoding",          // fetch() auto-decompresses, so strip this to avoid double-decode
  "content-length",            // body size changes after auto-decompression
  "content-security-policy",   // Nacos CSP blocks scripts when served from a different origin
])

function buildNacosTargetUrl(backend: string, reqUrl: URL): { targetUrl: string; backendOrigin: string } {
  const parsedBackend = new URL(backend)
  const base = backend.replace(/\/+$/, "")
  const pathname =
    base.endsWith("/nacos") && (reqUrl.pathname === "/nacos" || reqUrl.pathname.startsWith("/nacos/"))
      ? reqUrl.pathname.slice("/nacos".length) || "/"
      : reqUrl.pathname
  return {
    targetUrl: `${base}${pathname}${reqUrl.search}`,
    backendOrigin: parsedBackend.origin,
  }
}

async function proxyToNacos(request: NextRequest): Promise<Response> {
  // Defense-in-depth: require valid portal session before injecting X-Portal-Proxy secret
  const sessionToken =
    request.cookies?.get?.(COOKIE_NAME)?.value ??
    request.headers
      .get("cookie")
      ?.split(";")
      .map((p) => p.trim())
      .find((p) => p.startsWith(`${COOKIE_NAME}=`))
      ?.slice(COOKIE_NAME.length + 1)
  if (!sessionToken || !(await verifySessionToken(sessionToken))) {
    return new Response("Unauthorized", { status: 401 })
  }
  if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS") {
    const originErr = assertSameOriginWrite(request)
    if (originErr) return originErr
  }

  if (!NACOS_BACKEND) {
    return new Response("NACOS_BACKEND_URL not configured", { status: 503 })
  }

  let targetUrl: string
  let backendOrigin: string
  try {
    ;({ targetUrl, backendOrigin } = buildNacosTargetUrl(NACOS_BACKEND, new URL(request.url)))
  } catch {
    return new Response("Invalid NACOS_BACKEND_URL", { status: 503 })
  }

  const headers = new Headers()
  for (const [key, value] of request.headers.entries()) {
    if (!SKIP_REQUEST_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value)
    }
  }
  // Never forward portal's 30-day master session JWT to external Nacos backend
  const filteredCookie = stripCookieFromHeader(request.headers.get("cookie"), COOKIE_NAME)
  if (filteredCookie) {
    headers.set("cookie", filteredCookie)
  }
  if (PROXY_SECRET) {
    headers.set("X-Portal-Proxy", PROXY_SECRET)
  }

  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body
    // @ts-expect-error duplex needed for streaming body
    init.duplex = "half"
  }

  // Skip TLS verification for self-signed certs — per request via dispatcher,
  // never via process.env.NODE_TLS_REJECT_UNAUTHORIZED (process-wide + racy)
  if (targetUrl.startsWith("https")) {
    // @ts-expect-error dispatcher is an undici extension of RequestInit
    init.dispatcher = await getInsecureDispatcher()
  }

  let res: Response
  try {
    res = await fetch(targetUrl, init)
  } catch (e) {
    console.error("[nacos-proxy] upstream fetch failed:", e)
    return new Response("Bad Gateway", { status: 502 })
  }

  const responseHeaders = copyProxyResponseHeaders(
    res.headers,
    SKIP_RESPONSE_HEADERS,
    new Set([COOKIE_NAME])
  )

  // Rewrite redirects to stay on portal domain (resolve against targetUrl, exact origin match,
  // collapse leading // to block protocol-relative open redirects)
  const location = responseHeaders.get("location")
  if (location) {
    let rewritten = location
    try {
      const parsedLoc = new URL(location, targetUrl)
      if (
        parsedLoc.origin.toLowerCase() === backendOrigin.toLowerCase() ||
        ((parsedLoc.protocol === "http:" || parsedLoc.protocol === "https:") &&
          /^nacos(?:-prod)?\.company\.liulin\.work$/i.test(parsedLoc.hostname))
      ) {
        const safePath = parsedLoc.pathname.replace(/^\/+/, "/") || "/"
        rewritten = `${safePath}${parsedLoc.search}${parsedLoc.hash}`
      } else {
        // Unexpected external redirect from Nacos proxy — keep navigation on portal root
        rewritten = "/nacos/"
      }
    } catch {
      rewritten = "/nacos/"
    }
    responseHeaders.set("location", rewritten)
  }

  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: responseHeaders,
  })
}

export async function GET(request: NextRequest) { return proxyToNacos(request) }
export async function POST(request: NextRequest) { return proxyToNacos(request) }
export async function PUT(request: NextRequest) { return proxyToNacos(request) }
export async function DELETE(request: NextRequest) { return proxyToNacos(request) }
export async function PATCH(request: NextRequest) { return proxyToNacos(request) }
export async function OPTIONS(request: NextRequest) { return proxyToNacos(request) }
export async function HEAD(request: NextRequest) { return proxyToNacos(request) }
