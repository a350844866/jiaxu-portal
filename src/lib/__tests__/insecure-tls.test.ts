import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest"
import https from "node:https"
import type { AddressInfo } from "node:net"
import type { ServiceDefinition } from "@/config/services"
import { checkAllServices } from "@/lib/health-checker"
import { getInsecureDispatcher } from "@/lib/insecure-tls"

// 测试专用自签证书(CN=localhost, SAN=127.0.0.1),只给本测试的临时 HTTPS 服务用,不是任何真实凭证。
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIDJzCCAg+gAwIBAgIUOfLxrkMbHW87aMXX0XIOylq+t4IwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTEyODA3MTExOVoYDzIxMjYx
MTA0MDcxMTE5WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQDe9glOVR/NHhH2R9D/gRvHIeTXs8l4cmIYili+xsSI
y17fWo/w6E5TCL1WKAhxphW1oy8TFamwt472U/FNuMuL05ByaQKbG3YF7pXiyHLm
uNyijfI9Yp0wH7+K8vm804grb+CUgvSx8t3tFKn/yuj4CnUpMdUmFOzaXCCF6vd1
xE2sc64bTm5Uv7+WVCSS8bs+ssAUtYheR8fB1H82UPKYwFNmFELaCUdnXlHGRoQl
o4eM58nr/qDvTprR+0YEM/oNcfG0BGPpM5DuCcD5qadeRTscTiWGjopFWhXCuZLX
bRirJ7KOQwhjrK+qC3OXIubX71Y2g2oJBDqXiiBAXORPAgMBAAGjbzBtMB0GA1Ud
DgQWBBQhxB23BLJIn+/bDuN5X0t3BUW3DjAfBgNVHSMEGDAWgBQhxB23BLJIn+/b
DuN5X0t3BUW3DjAPBgNVHRMBAf8EBTADAQH/MBoGA1UdEQQTMBGHBH8AAAGCCWxv
Y2FsaG9zdDANBgkqhkiG9w0BAQsFAAOCAQEAphTjyDg0JS/L6kWoEPNLwP0/DTB3
YanMNoQHT3wuYYvoTVgKg68lFPOclnNC8glp9n99sgvTFjfcxdxWU6lf2igaZyQ7
hzYd08GdmRNcZSNrZEgBH6x/pvDO5XfbS5uxy/9JdlafotiJNU7GXdsNolHYHe9B
ihCL+4Ia9mcOQcW3VD4f+kgh4Ev5glNiCKKeC/SNhfR8T2PPmY5F/YhiRKbRfNQE
El+MqsHtadiRP6ooAS5gJ0CwPicH2wjt23+cfGSAwlq+aeTGAc7b3XgNyKnrUIBG
dvvoJTQXSEm7BHHixSo5hxpFRBSaTZQX5hM0u2QbwQfIQJqoEZXBn4RYZw==
-----END CERTIFICATE-----`
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDe9glOVR/NHhH2
R9D/gRvHIeTXs8l4cmIYili+xsSIy17fWo/w6E5TCL1WKAhxphW1oy8TFamwt472
U/FNuMuL05ByaQKbG3YF7pXiyHLmuNyijfI9Yp0wH7+K8vm804grb+CUgvSx8t3t
FKn/yuj4CnUpMdUmFOzaXCCF6vd1xE2sc64bTm5Uv7+WVCSS8bs+ssAUtYheR8fB
1H82UPKYwFNmFELaCUdnXlHGRoQlo4eM58nr/qDvTprR+0YEM/oNcfG0BGPpM5Du
CcD5qadeRTscTiWGjopFWhXCuZLXbRirJ7KOQwhjrK+qC3OXIubX71Y2g2oJBDqX
iiBAXORPAgMBAAECggEAUo7R9VJp2x7WUdZX2jQpX/v567Ej2dio4CNiJwocvfZo
I9Y51F+AmRh0W1GphsOT6FULWkq8MbZWVnnQsRHLNPRa2TJvB5YMhrfIglfsy+gJ
sptS5k38nFQ1LbM4rCW7lzHu+67eAoJGkMIFDLVKvIXKyj0sitRWu6g/VrcheFZN
0eJticee//S7PZ4L/VIM8Uj5qmgOezgl9bXW5vdG1Fg5Syxn1qsYIM8JEKTSK7E9
jgqKytJ60XXkjB1ptfkk4awGYqVQovQjwhZWbf4dw8WDU8kx+yUzqsFaO++C4VFP
Mtc+2Z373q7/Y3JGzhWaxNzHpUjQygTDumh/i/cOMQKBgQDnJP6HEGuppRR5cqb4
f3e529hq+hYOj9TlUbX7v5j4++FswrXWKB9gFr9KBJw6LJmjKgKHttgf2TZR35jI
NCcRyow2zRmXuU0OsWcN0TIbo+iF9IG7MFiN27JEcEKyfCgDsp8tiVFX2E+f7ewD
ycRp04b8lKmQ4Gbs1Mrap+PNmQKBgQD278Q8d0nuqpZMxW0JWryZtDsnjE4hnIBw
QPdGMge9kfOc77+95xqfVomjPE1Uly3PVmTCYLoKQnJ7Pu5QVKAE1K3hpzEl3919
+6wCaVmZUREMBp2MGfujxySt6mXs9EZlJ46xt9n9obVWWOOWfkbRN4Nh9HfgR/t1
f4ZLqBRiJwKBgQDUP0kllvN1xKtHVftyhgHXfcN9gAVO+84fgOedsvLx9sCp0SWN
8CvXXSvr+M3IMXomtIW8Py64GAnkJnCxrgoOMTKNg8ozYykaC9a4flcHwHvcvYd+
7sbyBEHuzDLCmHVZ5+R4uPYjtvJuxdeKJvUfw+fY+V23NgftAvz+yVnKSQKBgHGH
zM4L/ibHsTB8uGPLnth//45wOF/Fp1t00vsn910V5E4sABjcTuYhEEjHabpRg1NH
Ii4n8IDVCfNV/JVcQvHVolgT2UnTge7xLaUyMGqH1fGUfQyzyXkEDv4SvWfS6yaI
qFdW8tdkaI3ZclF3nzGDd1kq345zKc5coi7YiP6TAoGBAKE+aNnHWGelD/5518xK
SAv7vRlEic35BVYMB6bT/abjpVxGm6e3cVlhvy5/MI7zufNlA8G1dexfVkngZ1Cj
sZ/LKCIIBpTt4Rn7/FuPdZxV06W7cpp0f+VzNdN/a+lgI+MrjT1oSvQo4D3f6qgl
YKV5e4yhW17V/ReCcns9eSU6
-----END PRIVATE KEY-----`

const ENV_KEY = "NODE_TLS_REJECT_UNAUTHORIZED"

let server: https.Server
let base = ""

beforeAll(async () => {
  server = https.createServer({ cert: TEST_CERT, key: TEST_KEY }, (req, res) => {
    if (req.url?.startsWith("/nacos/echo")) {
      // nacos 透传用:回显请求体,验证流式 body + dispatcher 能一起工作
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => res.end(`${req.method} ${req.url} ${Buffer.concat(chunks).toString()}`))
      return
    }
    // 稍微拖一下,把并发窗口拉开
    setTimeout(() => res.end("ok"), 50)
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((r) => server.close(() => r()))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function svc(id: string, healthUrl: string, healthSkipTls?: boolean): ServiceDefinition {
  return {
    id,
    name: id,
    description: "",
    category: "monitoring-admin",
    icon: "server",
    url: healthUrl,
    healthUrl,
    healthSkipTls,
  }
}

/** 把 process.env 换成记录 NODE_TLS_REJECT_UNAUTHORIZED 访问的代理 */
async function withEnvSpy<T>(fn: () => Promise<T>): Promise<{ result: T; touched: string[] }> {
  const orig = process.env
  const touched: string[] = []
  process.env = new Proxy(orig, {
    get(t, k, r) {
      if (k === ENV_KEY) touched.push("get")
      return Reflect.get(t, k, r)
    },
    set(t, k, v, r) {
      if (k === ENV_KEY) touched.push("set")
      return Reflect.set(t, k, v, r)
    },
    deleteProperty(t, k) {
      if (k === ENV_KEY) touched.push("delete")
      return Reflect.deleteProperty(t, k)
    },
  })
  try {
    return { result: await fn(), touched }
  } finally {
    process.env = orig
  }
}

describe("getInsecureDispatcher (内置 undici,与内置 fetch 兼容)", () => {
  it("带它的请求能连自签证书;不带的请求照常校验失败", async () => {
    const d = await getInsecureDispatcher()
    const res = await fetch(base, { dispatcher: d } as RequestInit)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("ok")
    await expect(fetch(base)).rejects.toThrow()
  })

  it("进程内复用同一个实例", async () => {
    expect(await getInsecureDispatcher()).toBe(await getInsecureDispatcher())
  })
})

describe("checkAllServices 的 skipTls", () => {
  it("只有 skipTls 的 https 目标拿到 insecure dispatcher,其它都不拿,且不碰环境变量", async () => {
    const insecure = await getInsecureDispatcher()
    const seen = new Map<string, unknown>()
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit & { dispatcher?: unknown }) => {
        seen.set(url, init?.dispatcher)
        return new Response("ok")
      })
    )
    const services = [
      svc("skip-https", "https://10.0.0.1:9443/", true),
      svc("skip-http", "http://10.0.0.1:9000/", true),
      svc("plain-https", "https://10.0.0.2/"),
      svc("plain-http", "http://10.0.0.3/"),
    ]
    const { result, touched } = await withEnvSpy(() => checkAllServices(services))
    expect(result.map((r) => r.id)).toEqual(services.map((s) => s.id))
    expect(result.every((r) => r.status === "up")).toBe(true)
    expect(seen.get("https://10.0.0.1:9443/")).toBe(insecure)
    expect(seen.get("http://10.0.0.1:9000/")).toBeUndefined()
    expect(seen.get("https://10.0.0.2/")).toBeUndefined()
    expect(seen.get("http://10.0.0.3/")).toBeUndefined()
    expect(touched).toEqual([])
  })

  it("真实 TLS:skipTls 目标 up,非 skipTls 目标 down", async () => {
    const res = await checkAllServices([svc("a", base + "/a", true), svc("b", base + "/b")])
    expect(res.map((r) => [r.id, r.status])).toEqual([["a", "up"], ["b", "down"]])
  })

  it("skipTls 探针进行中,同进程并发的普通 HTTPS 请求仍然校验证书", async () => {
    const before = process.env[ENV_KEY]
    const checks = checkAllServices([svc("a", base + "/a", true), svc("a2", base + "/a2", true)])
    // 在探针 await 期间发起普通请求:旧实现下这时 env 已被设成 "0"
    await new Promise((r) => setTimeout(r, 5))
    const plain = fetch(base + "/plain").then(
      () => "accepted",
      () => "rejected"
    )
    const [res, outcome] = await Promise.all([checks, plain])
    expect(res.every((r) => r.status === "up")).toBe(true)
    expect(outcome).toBe("rejected")
    expect(process.env[ENV_KEY]).toBe(before)
  })
})

describe("nacos 透传", () => {
  it("自签 https 后端可达(含流式 POST body),校验登录与同源,且不碰环境变量", async () => {
    vi.resetModules()
    vi.stubEnv("NACOS_BACKEND_URL", base)
    const fs = await import("node:fs/promises")
    const os = await import("node:os")
    const path = await import("node:path")
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nacos-auth-"))
    const cfgPath = path.join(tmpDir, "config.json")
    vi.stubEnv("AUTH_DIR", tmpDir)
    try {
      const { NextRequest } = await import("next/server")
      const { createSessionToken, COOKIE_NAME } = await import("@/lib/auth")
      const cfg = { passwordHash: "x", totpSecret: "y", jwtSecret: "test-jwt-secret-nacos-32-bytes!!" }
      await fs.writeFile(cfgPath, JSON.stringify(cfg))
      const token = await createSessionToken(cfg)

      const { POST } = await import("@/app/nacos/[[...path]]/route")
      // 未登录必须 401
      const unauth = await POST(
        new NextRequest("https://portal.example/nacos/echo?x=1", {
          method: "POST",
          headers: { host: "portal.example", origin: "https://portal.example" },
          body: "hello",
        })
      )
      expect(unauth.status).toBe(401)

      const req = new NextRequest("https://portal.example/nacos/echo?x=1", {
        method: "POST",
        headers: {
          host: "portal.example",
          origin: "https://portal.example",
          cookie: `${COOKIE_NAME}=${token}; other=1`,
        },
        body: "hello",
      })
      const { result: res, touched } = await withEnvSpy(() => POST(req))
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("POST /nacos/echo?x=1 hello")
      // Node 内核的 tls.connect 建连时自己会读一次这个变量(读不是问题);我们的代码绝不写
      expect(touched.filter((t) => t !== "get")).toEqual([])
    } finally {
      vi.unstubAllEnvs()
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })
})
