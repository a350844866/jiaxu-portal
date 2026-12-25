import { describe, it, expect, vi, afterEach } from "vitest"
import { NextRequest } from "next/server"
import { isSafeRedirectTarget, safeRedirectHref } from "@/lib/redirect-safe"
import {
  stripCookieFromHeader,
  safeForwardedProto,
  isSafeRuleFileName,
  assertSameOriginWrite,
  readTextBounded,
  createInternalProxyToken,
  verifyInternalProxyToken,
  copyProxyResponseHeaders,
} from "@/lib/request-security"
import { setProxyHostAuth } from "@/lib/npm-client"
import { PUT as putNpmAuth } from "@/app/api/npm/proxy-hosts/[id]/auth/route"

afterEach(() => {
  vi.restoreAllMocks()
})

describe("isSafeRedirectTarget", () => {
  it("allows same base domain and subdomains", () => {
    expect(isSafeRedirectTarget("https://surge.liulin.work/traffic", "portal.liulin.work")).toBe(true)
    expect(isSafeRedirectTarget("https://liulin.work/", "portal.liulin.work")).toBe(true)
    expect(isSafeRedirectTarget("http://portal.liulin.work/settings", "portal.liulin.work")).toBe(true)
  })

  it("rejects suffix spoofing, public-suffix confusion, HTTPS downgrade, non-http schemes, and userinfo", () => {
    expect(isSafeRedirectTarget("https://evilliulin.work/steal", "portal.liulin.work")).toBe(false)
    expect(isSafeRedirectTarget("https://not-liulin.work/", "portal.liulin.work")).toBe(false)
    expect(isSafeRedirectTarget("https://other.co.uk/", "portal.example.co.uk")).toBe(false)
    expect(safeRedirectHref("http://surge.liulin.work/", "portal.liulin.work", "https:")).toBeNull()
    expect(safeRedirectHref("https://surge.liulin.work/a", "portal.liulin.work", "https:")).toBe("https://surge.liulin.work/a")
    expect(isSafeRedirectTarget("javascript:alert(1)", "portal.liulin.work")).toBe(false)
    expect(isSafeRedirectTarget("data:text/html,<script>alert(1)</script>", "portal.liulin.work")).toBe(false)
    expect(isSafeRedirectTarget("https://liulin.work@evil.com/", "portal.liulin.work")).toBe(false)
    expect(isSafeRedirectTarget("https://user:pass@surge.liulin.work/", "portal.liulin.work")).toBe(false)
  })

  it("requires exact host match for localhost and IP addresses", () => {
    expect(isSafeRedirectTarget("http://192.168.1.10:8080/ui", "192.168.1.10")).toBe(true)
    expect(isSafeRedirectTarget("http://192.168.1.11:8080/ui", "192.168.1.10")).toBe(false)
    expect(isSafeRedirectTarget("http://localhost:3200/", "localhost")).toBe(true)
    expect(isSafeRedirectTarget("http://evil.localhost:3200/", "localhost")).toBe(false)
  })
})

describe("stripCookieFromHeader & safeForwardedProto & isSafeRuleFileName", () => {
  it("strips only the exact cookie name", () => {
    expect(
      stripCookieFromHeader("foo=1; portal_session=secretjwt; portal_session_v2=keep; bar=2", "portal_session")
    ).toBe("foo=1; portal_session_v2=keep; bar=2")
    expect(stripCookieFromHeader("portal_session=only", "portal_session")).toBeNull()
    expect(stripCookieFromHeader(null, "portal_session")).toBeNull()
  })

  it("normalizes forwarded proto strictly to http or https", () => {
    expect(safeForwardedProto("http, https")).toBe("http")
    expect(safeForwardedProto("https")).toBe("https")
    expect(safeForwardedProto("javascript")).toBe("https")
    expect(safeForwardedProto(null)).toBe("https")
  })

  it("validates Surge rule filenames strictly", () => {
    expect(isSafeRuleFileName("custom.list")).toBe(true)
    expect(isSafeRuleFileName("my_rule-01.list")).toBe(true)
    expect(isSafeRuleFileName("../etc/passwd")).toBe(false)
    expect(isSafeRuleFileName("a..b.list")).toBe(false)
    expect(isSafeRuleFileName(".hidden.list")).toBe(false)
    expect(isSafeRuleFileName("sub/a.list")).toBe(false)
    expect(isSafeRuleFileName("custom.txt")).toBe(false)
    expect(isSafeRuleFileName("")).toBe(false)
  })
})

describe("assertSameOriginWrite", () => {
  it("rejects sibling-subdomain same-site and cross-origin requests", () => {
    const sameSiteReq = new Request("https://portal.liulin.work/api/test", {
      method: "POST",
      headers: {
        host: "portal.liulin.work",
        "sec-fetch-site": "same-site",
        origin: "https://surge.liulin.work",
      },
    })
    expect(assertSameOriginWrite(sameSiteReq)?.status).toBe(403)

    const crossOriginReq = new Request("https://portal.liulin.work/api/test", {
      method: "POST",
      headers: {
        host: "portal.liulin.work",
        origin: "https://evil.liulin.work",
      },
    })
    expect(assertSameOriginWrite(crossOriginReq)?.status).toBe(403)

    const crossRefererReq = new Request("https://portal.liulin.work/api/test", {
      method: "POST",
      headers: {
        host: "portal.liulin.work",
        referer: "https://evil.example/page",
      },
    })
    expect(assertSameOriginWrite(crossRefererReq)?.status).toBe(403)
  })

  it("allows matching same-origin (including :443 port normalization), rejects headerless/downgraded/spoofed XFH, and enforces requireJson", () => {
    const okReq = new Request("https://portal.liulin.work/api/test", {
      method: "POST",
      headers: {
        host: "portal.liulin.work:443",
        "x-forwarded-proto": "https",
        "sec-fetch-site": "same-origin",
        origin: "https://portal.liulin.work",
        "content-type": "application/json; charset=utf-8",
      },
    })
    expect(assertSameOriginWrite(okReq, { requireJson: true })).toBeNull()

    const headerlessReq = new Request("https://portal.liulin.work/api/test", {
      method: "POST",
      headers: { host: "portal.liulin.work" },
    })
    expect(assertSameOriginWrite(headerlessReq)?.status).toBe(403)

    const downgradeReq = new Request("https://portal.liulin.work/api/test", {
      method: "POST",
      headers: {
        host: "portal.liulin.work",
        "x-forwarded-proto": "https",
        origin: "http://portal.liulin.work",
      },
    })
    expect(assertSameOriginWrite(downgradeReq)?.status).toBe(403)

    const spoofedXfhReq = new Request("https://portal.liulin.work/api/test", {
      method: "POST",
      headers: {
        host: "portal.liulin.work",
        "x-forwarded-host": "evil.example",
        origin: "https://evil.example",
      },
    })
    expect(assertSameOriginWrite(spoofedXfhReq)?.status).toBe(403)

    const badCtReq = new Request("https://portal.liulin.work/api/test", {
      method: "POST",
      headers: {
        host: "portal.liulin.work",
        "sec-fetch-site": "same-origin",
        origin: "https://portal.liulin.work",
        "content-type": "application/json+evil",
      },
    })
    expect(assertSameOriginWrite(badCtReq, { requireJson: true })?.status).toBe(415)
  })
})

describe("readTextBounded", () => {
  it("rejects oversized chunked bodies without Content-Length", async () => {
    let emitted = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        emitted += 1
        if (emitted <= 10) {
          controller.enqueue(new Uint8Array(64).fill(65))
        } else {
          controller.close()
        }
      },
    })
    const req = new Request("http://localhost/api/test", {
      method: "POST",
      body: stream,
      // @ts-expect-error duplex for Node Request streaming body
      duplex: "half",
    })
    const res = await readTextBounded(req, 100)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.status).toBe(413)
    expect(emitted).toBeLessThan(10)
  })

  it("reads normal bodies within limit", async () => {
    const req = new Request("http://localhost/api/test", {
      method: "POST",
      body: '{"ok":true}',
    })
    const res = await readTextBounded(req, 1024)
    expect(res).toEqual({ ok: true, text: '{"ok":true}' })
  })
})

describe("internal proxy HMAC & copyProxyResponseHeaders", () => {
  it("verifies HMAC token strictly per serviceKey", () => {
    const tok = createInternalProxyToken("super-secret", "surge-traffic")
    expect(verifyInternalProxyToken("super-secret", "surge-traffic", tok)).toBe(true)
    expect(verifyInternalProxyToken("super-secret", "plex-manage", tok)).toBe(false)
    expect(verifyInternalProxyToken("other-secret", "surge-traffic", tok)).toBe(false)
    expect(verifyInternalProxyToken("super-secret", "surge-traffic", "short")).toBe(false)
    expect(verifyInternalProxyToken("super-secret", "surge-traffic", null)).toBe(false)
  })

  it("drops skipped headers and reserved cookies while preserving multiple Set-Cookie headers", () => {
    const upstream = new Headers()
    upstream.set("content-type", "text/html")
    upstream.set("content-encoding", "gzip")
    upstream.set("content-length", "123")
    upstream.append("set-cookie", "a=1; Path=/")
    upstream.append("set-cookie", "portal_session=hijack; Path=/")
    upstream.append("set-cookie", "b=2; Path=/")

    const copied = copyProxyResponseHeaders(
      upstream,
      new Set(["content-encoding", "content-length", "transfer-encoding"]),
      new Set(["portal_session"])
    )
    expect(copied.get("content-type")).toBe("text/html")
    expect(copied.get("content-encoding")).toBeNull()
    expect(copied.get("content-length")).toBeNull()
    expect(copied.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"])
  })
})

describe("NPM auth toggle preservation & route validation", () => {
  it("preserves advanced_config and locations when toggling proxy host auth", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = []
    const existingHost = {
      id: 7,
      domain_names: ["ha.liulin.work"],
      forward_scheme: "http",
      forward_host: "192.168.1.10",
      forward_port: 8123,
      certificate_id: 3,
      ssl_forced: true,
      http2_support: false,
      block_exploits: false,
      allow_websocket_upgrade: true,
      caching_enabled: true,
      hsts_enabled: true,
      hsts_subdomains: true,
      advanced_config: "auth_request /_portal_verify;\nproxy_set_header X-Test 1;",
      locations: [{ path: "/ws", forward_host: "192.168.1.10", forward_port: 8123 }],
      enabled: true,
      access_list_id: 0,
      meta: { letsencrypt_agree: true },
    }

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input)
      calls.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined })
      if (url.endsWith("/api/tokens")) {
        return new Response(
          JSON.stringify({ token: "tok-1", expires: new Date(Date.now() + 3600_000).toISOString() }),
          { status: 200 }
        )
      }
      if (url.endsWith("/api/nginx/proxy-hosts/7") && !init?.method) {
        return new Response(JSON.stringify(existingHost), { status: 200 })
      }
      if (url.endsWith("/api/nginx/proxy-hosts/7") && init?.method === "PUT") {
        const sent = JSON.parse(String(init.body))
        return new Response(JSON.stringify({ ...existingHost, ...sent }), { status: 200 })
      }
      return new Response("unexpected", { status: 500 })
    })

    const updated = await setProxyHostAuth(7, true)
    const putCall = calls.find((c) => c.method === "PUT")
    expect(putCall).toBeDefined()
    const payload = JSON.parse(putCall!.body!)
    expect(payload.advanced_config).toBe(existingHost.advanced_config)
    expect(payload.locations).toEqual(existingHost.locations)
    expect(payload.http2_support).toBe(false)
    expect(payload.hsts_enabled).toBe(true)
    expect(payload.caching_enabled).toBe(true)
    expect("enabled" in payload).toBe(false)
    expect(updated.access_list_id).toBe(1)
  })

  it("rejects invalid id, non-boolean enabled, and cross-origin on PUT /api/npm/proxy-hosts/[id]/auth", async () => {
    const makeReq = (body: string, extraHeaders: Record<string, string> = {}) =>
      new NextRequest("https://portal.liulin.work/api/npm/proxy-hosts/1/auth", {
        method: "PUT",
        headers: {
          host: "portal.liulin.work",
          origin: "https://portal.liulin.work",
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          ...extraHeaders,
        },
        body,
      })

    for (const badId of ["0", "-1", "1.5", "1abc", "NaN"]) {
      const res = await putNpmAuth(makeReq('{"enabled":true}'), { params: Promise.resolve({ id: badId }) })
      expect(res.status).toBe(400)
    }

    const nonBool = await putNpmAuth(makeReq('{"enabled":"true"}'), { params: Promise.resolve({ id: "5" }) })
    expect(nonBool.status).toBe(400)

    const crossOrigin = await putNpmAuth(
      makeReq('{"enabled":true}', { origin: "https://evil.liulin.work", "sec-fetch-site": "same-site" }),
      { params: Promise.resolve({ id: "5" }) }
    )
    expect(crossOrigin.status).toBe(403)
  })
})
