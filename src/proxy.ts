import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { verifySessionToken, isSetupComplete, getJwtSecret, COOKIE_NAME } from "@/lib/auth"
import {
  INTERNAL_PROXY_HEADER,
  createInternalProxyToken,
  safeForwardedProto,
} from "@/lib/request-security"

const PUBLIC_PATHS = [
  "/auth",
  "/api/auth",
  "/surge-rules",
  "/_next",
  "/favicon.ico",
  // 仅返回 {ok} 的存活探针:portal 自身 /api/health 聚合器经 loopback 探它。
  // 全站要登录后,这条若不放行会让 serenity 卡片误报 down。非敏感、可公开。
  "/api/serenity/health",
  "/api/ai-chain/health",
]

// Host → internal proxy route key (configured via PROXIED_HOSTS env, format: host=key,host=key)
const PROXIED_HOSTS = new Map<string, string>(
  (process.env.PROXIED_HOSTS || "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => {
      const i = e.indexOf("=")
      return i > 0 ? [e.slice(0, i).trim().toLowerCase(), e.slice(i + 1).trim()] as [string, string] : null
    })
    .filter((pair): pair is [string, string] => pair !== null && Boolean(pair[0]) && Boolean(pair[1]))
)

function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.some((p) =>
    p === "/favicon.ico" ? pathname === p : pathname === p || pathname.startsWith(`${p}/`)
  )
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl
  const host = (request.headers.get("host")?.split(":")[0] || "").toLowerCase()

  // ── Proxied service domains ──
  const serviceKey = PROXIED_HOSTS.get(host)
  if (serviceKey) {
    // Always allow Next.js internals
    if (pathname.startsWith("/_next")) return NextResponse.next()

    // Check JWT cookie
    const token = request.cookies.get(COOKIE_NAME)?.value
    if (token) {
      const valid = await verifySessionToken(token)
      if (valid) {
        const jwtSecret = await getJwtSecret()
        if (!jwtSecret) return new NextResponse("Service Unavailable", { status: 503 })
        const requestHeaders = new Headers(request.headers)
        requestHeaders.set(INTERNAL_PROXY_HEADER, createInternalProxyToken(jwtSecret, serviceKey))
        // Rewrite to internal proxy route, preserve original path
        return NextResponse.rewrite(
          new URL(`/api/service-proxy/${serviceKey}${pathname}${request.nextUrl.search}`, request.url),
          { request: { headers: requestHeaders } }
        )
      }
    }

    // Not authenticated → redirect to portal login with return URL
    const proto = safeForwardedProto(request.headers.get("x-forwarded-proto"))
    const originalUrl = `${proto}://${host}${pathname}${request.nextUrl.search}`
    const portalOrigin = process.env.PORTAL_ORIGIN || request.nextUrl.origin
    const loginUrl = new URL("/auth/login", portalOrigin)
    loginUrl.searchParams.set("redirect", originalUrl)
    return NextResponse.redirect(loginUrl)
  }

  // Block direct external access to internal service-proxy routes on portal origin
  if (pathname === "/api/service-proxy" || pathname.startsWith("/api/service-proxy/")) {
    return new NextResponse("Not Found", { status: 404 })
  }

  // Early reject obviously oversized declared bodies on portal /api/* write routes
  // before Next.js clones/buffers the stream (1 MiB ceiling covers all portal APIs)
  if (
    pathname.startsWith("/api/") &&
    request.method !== "GET" &&
    request.method !== "HEAD" &&
    request.method !== "OPTIONS"
  ) {
    const cl = Number(request.headers.get("content-length"))
    if (Number.isFinite(cl) && cl > 1024 * 1024) {
      return NextResponse.json({ error: "请求体过大" }, { status: 413 })
    }
  }

  // Strip any client-spoofed internal proxy header on portal routes
  const cleanHeaders = request.headers.has(INTERNAL_PROXY_HEADER)
    ? (() => {
        const h = new Headers(request.headers)
        h.delete(INTERNAL_PROXY_HEADER)
        return h
      })()
    : null
  const nextResponse = () =>
    cleanHeaders ? NextResponse.next({ request: { headers: cleanHeaders } }) : NextResponse.next()

  // ── Portal routes ──

  // Always allow public paths
  if (isPublicPath(pathname)) {
    return nextResponse()
  }

  // 全站一律要登录(2026-06-27)。原「内网 isInternalRequest 免登录」已删:
  // isInternalRequest 取最左 x-forwarded-for,CF(灰云)→NPM 链路下最左段可被
  // 外网伪造成私网 IP,实测 `X-Forwarded-For: 192.168.0.1` 即可无登录读 portal
  // (surge 规则/token 成本/持仓等)。改为公网/内网统一 JWT 会话。

  // Check JWT session cookie
  const token = request.cookies.get(COOKIE_NAME)?.value
  if (token) {
    const valid = await verifySessionToken(token)
    if (valid) {
      return nextResponse()
    }
  }

  // Not authenticated — redirect to login or setup
  const setupDone = await isSetupComplete()
  const redirectTo = setupDone ? "/auth/login" : "/auth/setup"
  return NextResponse.redirect(new URL(redirectTo, request.url))
}

export const config = {
  matcher: [
    // Match all paths except static files
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
}
