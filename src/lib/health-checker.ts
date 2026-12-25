import { ServiceDefinition, HealthResult } from "@/config/services"
import { getInsecureDispatcher } from "@/lib/insecure-tls"

/**
 * 单个探针超时。内网服务正常都在 600ms 内(实测最慢 plex-manage 558ms),
 * 2.5s 已是很宽的余量。原值 5s——normal / skipTls 是两个串行窗口,最坏叠成
 * 10s,真挂一个服务首页就多等这么久(2026-08-15 收紧)。skipTls 现在按请求
 * 传 dispatcher,不再需要串行窗口,所有探针一起并发。
 */
const CHECK_TIMEOUT_MS = 2500

function skipsTls(service: ServiceDefinition): boolean {
  return !!service.healthSkipTls && service.healthUrl.startsWith("https")
}

function checkOne(service: ServiceDefinition): Promise<HealthResult> {
  const start = Date.now()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS)

  // 自签证书目标只在这一次请求上跳过校验;取不到 dispatcher 就判 down,不退回改 env
  const dispatcher = skipsTls(service) ? getInsecureDispatcher() : Promise.resolve(undefined)

  return dispatcher
    .then((d) =>
      fetch(service.healthUrl, {
        method: "GET",
        signal: controller.signal,
        cache: "no-store",
        redirect: "manual",
        ...(d ? { dispatcher: d } : {}),
      } as RequestInit)
    )
    .then((res) => {
      // Release keep-alive socket back to undici pool instead of leaking unread body
      res.body?.cancel().catch(() => {})
      return {
        id: service.id,
        status: (res.ok || res.status < 500 ? "up" : "down") as HealthResult["status"],
        responseTimeMs: Date.now() - start,
        checkedAt: new Date().toISOString(),
      }
    })
    .catch(() => ({
      id: service.id,
      status: "down" as const,
      responseTimeMs: null,
      checkedAt: new Date().toISOString(),
    }))
    .finally(() => clearTimeout(timeout))
}

export async function checkAllServices(
  services: ServiceDefinition[]
): Promise<HealthResult[]> {
  return Promise.all(services.map(checkOne))
}
