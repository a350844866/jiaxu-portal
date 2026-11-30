/**
 * agy-usage — 读宿主合并器写的 Antigravity(agy) token 用量快照(服务端, 只读 /data/portal-state/agy/agy-usage.json).
 * 解析 / 口径在 agy-usage-pure.ts; 本模块只管 fs. 与额度帧同一个 jiaxu 所有的 agy/ 目录, 所以同样
 * O_NOFOLLOW + 同句柄验类型和大小(readFrame). 永不 throw, 读一个 ~10KB 文件也带 2s 超时.
 */
import path from "node:path"
import { readFrame } from "./agy-quota"
import { AGY_USAGE_MAX_BYTES, parseAgyUsageFrame, type AgyUsage } from "./agy-usage-pure"

const READ_TIMEOUT_MS = 2000

function framePath(): string {
  return path.join(process.env.PORTAL_STATE_DIR || "/data/portal-state", "agy", "agy-usage.json")
}

function fail(error: string): AgyUsage {
  return { ok: false, error, generated_at: null, age_seconds: null, stale: true }
}

export async function fetchAgyUsage(nowMs: number = Date.now()): Promise<AgyUsage> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("TimeoutError"), { code: "TimeoutError" })), READ_TIMEOUT_MS)
  })
  try {
    const raw = await Promise.race([readFrame(framePath(), AGY_USAGE_MAX_BYTES), deadline])
    return parseAgyUsageFrame(raw, nowMs)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? (e as Error)?.name ?? "unknown"
    // 只透出错误码, 不把宿主绝对路径 / 原始 message 带进 API 与 DOM
    if (code === "ENOENT") return fail("用量快照尚未生成(宿主 agy-usage-snapshot.timer 未跑过?)")
    if (code === "ELOOP" || code === "NOT_FILE") return fail("用量快照不是普通文件, 查宿主合并器")
    if (code === "TOO_LARGE") return fail(`用量快照过大(> ${AGY_USAGE_MAX_BYTES}B), 查宿主合并器`)
    if (code === "TimeoutError") return fail(`读用量快照超时(>${READ_TIMEOUT_MS}ms)`)
    return fail(`读用量快照失败(${code})`)
  } finally {
    clearTimeout(timer)
  }
}

export type { AgyUsage } from "./agy-usage-pure"
