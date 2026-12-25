import { NextRequest } from "next/server"
import { COOKIE_NAME, getJwtSecret, verifySessionToken } from "@/lib/auth"
import {
  INTERNAL_PROXY_HEADER,
  assertSameOriginWrite,
  copyProxyResponseHeaders,
  stripCookieFromHeader,
  verifyInternalProxyToken,
} from "@/lib/request-security"

export const dynamic = "force-dynamic"

const PROXY_TIMEOUT_MS = 30_000

const SERVICE_BACKENDS = new Map<string, string>([
  ["surge-traffic", `http://${process.env.DOCKER_HOST_INTERNAL || "host.docker.internal"}:8866`],
  ["plex-manage", `http://${process.env.DOCKER_HOST_INTERNAL || "host.docker.internal"}:3210`],
])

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
  "content-encoding",
  "content-length",
])

async function proxyToService(request: NextRequest, service: string, pathSegments?: string[]): Promise<Response> {
  const backend = SERVICE_BACKENDS.get(service)
  if (!backend) {
    return new Response("Unknown service", { status: 404 })
  }

  // Defense-in-depth: only accept requests rewritten by proxy.ts with valid HMAC + session JWT
  const jwtSecret = await getJwtSecret()
  if (!jwtSecret || !verifyInternalProxyToken(jwtSecret, service, request.headers.get(INTERNAL_PROXY_HEADER))) {
    return new Response("Not Found", { status: 404 })
  }
  const sessionToken = request.cookies.get(COOKIE_NAME)?.value
  if (!sessionToken || !(await verifySessionToken(sessionToken))) {
    return new Response("Unauthorized", { status: 401 })
  }

  if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS") {
    const originErr = assertSameOriginWrite(request)
    if (originErr) return originErr
  }

  const url = new URL(request.url)
  const targetPath =
    pathSegments && pathSegments.length > 0
      ? `/${pathSegments.map((seg) => encodeURIComponent(seg)).join("/")}`
      : "/"
  const targetUrl = `${backend}${targetPath}${url.search}`

  const headers = new Headers()
  for (const [key, value] of request.headers.entries()) {
    if (!SKIP_REQUEST_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value)
    }
  }
  // Never forward portal's 30-day master session JWT to downstream services
  const filteredCookie = stripCookieFromHeader(request.headers.get("cookie"), COOKIE_NAME)
  if (filteredCookie) {
    headers.set("cookie", filteredCookie)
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

  let res: Response
  try {
    res = await fetch(targetUrl, init)
  } catch (e) {
    console.error(`[service-proxy] ${service} upstream fetch failed:`, e)
    return new Response("Bad Gateway", { status: 502 })
  }

  const responseHeaders = copyProxyResponseHeaders(
    res.headers,
    SKIP_RESPONSE_HEADERS,
    new Set([COOKIE_NAME])
  )

  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: responseHeaders,
  })
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ service: string; path?: string[] }> }) {
  const { service, path } = await params
  return proxyToService(request, service, path)
}
export async function POST(request: NextRequest, { params }: { params: Promise<{ service: string; path?: string[] }> }) {
  const { service, path } = await params
  return proxyToService(request, service, path)
}
export async function PUT(request: NextRequest, { params }: { params: Promise<{ service: string; path?: string[] }> }) {
  const { service, path } = await params
  return proxyToService(request, service, path)
}
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ service: string; path?: string[] }> }) {
  const { service, path } = await params
  return proxyToService(request, service, path)
}
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ service: string; path?: string[] }> }) {
  const { service, path } = await params
  return proxyToService(request, service, path)
}
export async function OPTIONS(request: NextRequest, { params }: { params: Promise<{ service: string; path?: string[] }> }) {
  const { service, path } = await params
  return proxyToService(request, service, path)
}
export async function HEAD(request: NextRequest, { params }: { params: Promise<{ service: string; path?: string[] }> }) {
  const { service, path } = await params
  return proxyToService(request, service, path)
}
