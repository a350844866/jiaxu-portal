import { createHmac, timingSafeEqual } from "node:crypto"
import { NextResponse } from "next/server"

export const INTERNAL_PROXY_HEADER = "x-portal-internal-proxy"

/**
 * Strip a specific cookie (e.g. portal_session) from a Cookie header before
 * forwarding requests to downstream/external backends.
 */
export function stripCookieFromHeader(cookieHeader: string | null, cookieName: string): string | null {
  if (!cookieHeader) return null
  const kept: string[] = []
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf("=")
    const name = (eq >= 0 ? trimmed.slice(0, eq) : trimmed).trim()
    if (name === cookieName) continue
    kept.push(trimmed)
  }
  return kept.length > 0 ? kept.join("; ") : null
}

/**
 * Normalize x-forwarded-proto to an allowlisted scheme.
 */
export function safeForwardedProto(raw: string | null): "http" | "https" {
  const first = (raw || "").split(",")[0].trim().toLowerCase()
  return first === "http" ? "http" : "https"
}

/**
 * Strict filename allowlist for Surge .list rule files (no traversal, no hidden files).
 */
const SAFE_RULE_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.list$/

export function isSafeRuleFileName(raw: string | null | undefined): raw is string {
  if (!raw || typeof raw !== "string") return false
  if (raw.includes("..")) return false
  return SAFE_RULE_FILE_RE.test(raw)
}

function expectedRequestOrigin(req: Request): string | null {
  // Trust Host (set by NPM/ingress), never client-spoofable X-Forwarded-Host
  const rawHost = (req.headers.get("host") || "").split(",")[0].trim().toLowerCase()
  const protoHeader = (req.headers.get("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase()
  let proto: "http" | "https"
  if (protoHeader === "http" || protoHeader === "https") {
    proto = protoHeader
  } else {
    try {
      proto = new URL(req.url).protocol === "https:" ? "https" : "http"
    } catch {
      proto = "http"
    }
  }
  if (rawHost) {
    try {
      // URL normalization strips default ports (:80 for http, :443 for https)
      return new URL(`${proto}://${rawHost}`).origin.toLowerCase()
    } catch {
      return null
    }
  }
  try {
    const parsed = new URL(req.url)
    return `${proto}://${parsed.host}`.toLowerCase()
  } catch {
    return null
  }
}

/**
 * Enforce strict same-origin checks on mutating portal routes (blocks cross-site,
 * sibling-subdomain CSRF, protocol downgrade, and headerless simple-request CSRF).
 */
export function assertSameOriginWrite(
  req: Request,
  opts?: { requireJson?: boolean }
): NextResponse | null {
  const noStore = { headers: { "Cache-Control": "no-store" } }
  if (opts?.requireJson) {
    const mediaType = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
    if (mediaType !== "application/json") {
      return NextResponse.json({ error: "只收 JSON" }, { status: 415, ...noStore })
    }
  }

  const fetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase()
  if (fetchSite && fetchSite !== "same-origin") {
    return NextResponse.json({ error: "只收同源请求" }, { status: 403, ...noStore })
  }

  const expectedOrigin = expectedRequestOrigin(req)
  const origin = req.headers.get("origin")?.trim()
  const referer = req.headers.get("referer")?.trim()

  if (origin) {
    try {
      const parsed = new URL(origin)
      if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        !expectedOrigin ||
        parsed.origin.toLowerCase() !== expectedOrigin
      ) {
        return NextResponse.json({ error: "跨源请求被拒绝" }, { status: 403, ...noStore })
      }
    } catch {
      return NextResponse.json({ error: "非法 Origin" }, { status: 403, ...noStore })
    }
    return null
  }

  if (referer) {
    try {
      const parsed = new URL(referer)
      if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        !expectedOrigin ||
        parsed.origin.toLowerCase() !== expectedOrigin
      ) {
        return NextResponse.json({ error: "跨源 Referer 被拒绝" }, { status: 403, ...noStore })
      }
    } catch {
      return NextResponse.json({ error: "非法 Referer" }, { status: 403, ...noStore })
    }
    return null
  }

  // Neither Origin nor Referer present: accept only explicit Sec-Fetch-Site: same-origin
  if (fetchSite === "same-origin") {
    return null
  }
  return NextResponse.json({ error: "缺少同源校验头" }, { status: 403, ...noStore })
}

/**
 * Stream-read request body text with a hard byte ceiling (guards against chunked
 * transfer-encoding without Content-Length exhausting heap memory).
 */
export async function readTextBounded(
  req: Request,
  maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false; status: 413; error: string }> {
  const clHeader = req.headers.get("content-length")
  if (clHeader !== null) {
    const declared = Number(clHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, error: `请求体过大（上限 ${maxBytes} 字节）` }
    }
  }

  if (!req.body) {
    return { ok: true, text: "" }
  }

  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return { ok: false, status: 413, error: `请求体过大（上限 ${maxBytes} 字节）` }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const merged = Buffer.concat(chunks, total)
  return { ok: true, text: merged.toString("utf8") }
}

/**
 * HMAC token proving a /api/service-proxy/* request originated from proxy.ts rewrite.
 */
export function createInternalProxyToken(secret: string, serviceKey: string): string {
  return createHmac("sha256", secret)
    .update(`internal-service-proxy:${serviceKey}`)
    .digest("hex")
}

export function verifyInternalProxyToken(
  secret: string,
  serviceKey: string,
  token: string | null
): boolean {
  if (!secret || !serviceKey || !token) return false
  const expected = createInternalProxyToken(secret, serviceKey)
  const a = Buffer.from(token, "utf8")
  const b = Buffer.from(expected, "utf8")
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * Copy upstream proxy response headers safely:
 * - Drops hop-by-hop + content-encoding + content-length (fetch auto-decompresses)
 * - Preserves multiple Set-Cookie headers via getSetCookie() + append()
 * - Filters out reserved cookie names (e.g. portal_session) so upstreams cannot
 *   overwrite or expire the portal's master session cookie.
 */
function setCookieName(headerVal: string): string {
  const firstPart = headerVal.split(";")[0] ?? ""
  const eq = firstPart.indexOf("=")
  return (eq >= 0 ? firstPart.slice(0, eq) : firstPart).trim().toLowerCase()
}

export function copyProxyResponseHeaders(
  upstream: Headers,
  skipSet: Set<string>,
  blockedCookies?: Set<string>
): Headers {
  const out = new Headers()
  for (const [key, value] of upstream.entries()) {
    const lower = key.toLowerCase()
    if (lower === "set-cookie" || skipSet.has(lower)) continue
    out.append(key, value)
  }
  const blocked = blockedCookies
    ? new Set(Array.from(blockedCookies, (n) => n.toLowerCase()))
    : null
  const getSetCookie = (upstream as Headers & { getSetCookie?: () => string[] }).getSetCookie
  const cookies =
    typeof getSetCookie === "function"
      ? getSetCookie.call(upstream)
      : upstream.get("set-cookie")
        ? [upstream.get("set-cookie") as string]
        : []
  for (const cookie of cookies) {
    if (blocked && blocked.has(setCookieName(cookie))) continue
    out.append("set-cookie", cookie)
  }
  return out
}
