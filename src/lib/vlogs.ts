/**
 * vlogs 客户端(server-only)。LogsQL 构造 / 解析在 vlogs-pure.ts;此处只做 fetch IO。
 * 访问生产 VictoriaLogs:GET ${VLOGS_BASE_URL}/select/logsql/query(家服 IP 白名单,无 secret)。
 * VLOGS_BASE_URL 固定 env,绝不来自请求参数(anti-SSRF)。
 */
import "server-only"
import {
  aggregateHealth,
  buildHealthLogsQL,
  buildQueryLogsQL,
  parseLogLines,
  VlogsError,
  type LogLine,
} from "./vlogs-pure"
import { aggregateFeErrors, buildFeErrorsLogsQL, type FeErrorSummary } from "./fe-errors-pure"

const VLOGS_TIMEOUT_MS = 20_000
const VLOGS_MAX_BYTES = 20 * 1024 * 1024

async function vlogsFetch(query: string): Promise<string> {
  const base = process.env.VLOGS_BASE_URL
  if (!base) throw new VlogsError("missingEnv", "VLOGS_BASE_URL 未配置")
  const url = `${base}/select/logsql/query?query=${encodeURIComponent(query)}&limit=5000`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), VLOGS_TIMEOUT_MS)
  try {
    let res: Response
    try {
      res = await fetch(url, { signal: ctrl.signal, cache: "no-store" })
    } catch (e) {
      throw new VlogsError("timeout", String(e))
    }
    if (!res.ok) {
      res.body?.cancel().catch(() => {})
      throw new VlogsError(
        res.status === 403 ? "forbidden" : "badStatus",
        `vlogs ${res.status}`
      )
    }
    if (!res.body) return ""
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > VLOGS_MAX_BYTES) {
          await reader.cancel().catch(() => {})
          throw new VlogsError("badStatus", `vlogs response exceeded ${VLOGS_MAX_BYTES} bytes`)
        }
        chunks.push(value)
      }
    } catch (e) {
      if (e instanceof VlogsError) throw e
      throw new VlogsError("timeout", String(e))
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks, total).toString("utf-8")
  } finally {
    clearTimeout(timer)
  }
}

export async function queryLogs(opts: {
  container: string
  window: string
  keyword?: string
  errorOnly?: boolean
  limit: number
}): Promise<LogLine[]> {
  const text = await vlogsFetch(buildQueryLogsQL(opts))
  return parseLogLines(text, opts.container)
}

export async function healthCounts(
  containers: string[],
  window: string
): Promise<Record<string, number>> {
  const text = await vlogsFetch(buildHealthLogsQL(window))
  return aggregateHealth(text, containers)
}

/** 前端错误上报(FE_ERROR)24h 聚合摘要,供首页 FeErrorCard。 */
export async function feErrorSummary(): Promise<FeErrorSummary> {
  const text = await vlogsFetch(buildFeErrorsLogsQL())
  return aggregateFeErrors(text)
}

export { VlogsError } from "./vlogs-pure"
export type { LogLine } from "./vlogs-pure"
export type { FeErrorSummary } from "./fe-errors-pure"
