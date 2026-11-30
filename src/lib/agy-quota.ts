/**
 * agy-quota — 读宿主写的 Antigravity CLI(agy) 官方额度帧(服务端, 只读 /data/portal-state/agy/agy-quota.json).
 * 解析/口径全在 agy-quota-pure.ts; 本模块只管 fs. 永不 throw、永不挂(读一个 1.3KB 文件也带 2s 超时),
 * 让 /api/token/rate-limits 不因这一帧整体 503.
 *
 * 帧在 agy/ 子目录里: 那个目录归宿主的 jiaxu 用户, 采样器自己原子写(其它快照是 root 写在上一层).
 * 所以这里只认普通文件 —— 用 O_NOFOLLOW 打开、对同一个句柄验类型和大小再读, 不跟符号链接,
 * 免得目录里被放了个链接就去读容器里别的文件(先 lstat 再 readFile 的话两步之间还能被换掉).
 */
import { constants, promises as fs } from "node:fs"
import path from "node:path"
import { AGY_MAX_BYTES, parseAgyFrame, type AgyQuota } from "./agy-quota-pure"

const READ_TIMEOUT_MS = 2000

function framePath(): string {
  return path.join(process.env.PORTAL_STATE_DIR || "/data/portal-state", "agy", "agy-quota.json")
}

function fail(error: string): AgyQuota {
  return { ok: false, error, sampled_at: null, age_seconds: null, stale: true }
}

function codedError(code: string): Error {
  return Object.assign(new Error(code), { code })
}

/**
 * O_NOFOLLOW 打开(符号链接 → ELOOP), 同一句柄上验「普通文件 + 不超限」, 最多读 上限+1 字节.
 * agy/ 目录里的其它帧(agy-usage.json)也走这里, 只是上限不同.
 */
export async function readFrame(file: string, maxBytes: number = AGY_MAX_BYTES): Promise<string> {
  // O_NONBLOCK: 万一那里是个 FIFO, open 不会挂住等写端
  const fh = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await fh.stat()
    if (!st.isFile()) throw codedError("NOT_FILE")
    if (st.size > maxBytes) throw codedError("TOO_LARGE")
    const buf = Buffer.alloc(maxBytes + 1)
    let off = 0
    while (off < buf.length) {
      const { bytesRead } = await fh.read(buf, off, buf.length - off, off)
      if (bytesRead === 0) break
      off += bytesRead
    }
    if (off > maxBytes) throw codedError("TOO_LARGE")
    return buf.toString("utf8", 0, off)
  } finally {
    await fh.close()
  }
}

export async function fetchAgyQuota(nowMs: number = Date.now()): Promise<AgyQuota> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(codedError("TimeoutError")), READ_TIMEOUT_MS)
  })
  try {
    const raw = await Promise.race([readFrame(framePath()), deadline])
    return parseAgyFrame(raw, nowMs)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? (e as Error)?.name ?? "unknown"
    // 只透出错误码, 不把宿主绝对路径/原始 message 带进 API 与 DOM
    if (code === "ENOENT") return fail("额度帧尚未生成(宿主 agy-quota-sample.timer 未跑过?)")
    if (code === "ELOOP" || code === "NOT_FILE") return fail("额度帧不是普通文件, 查宿主采样器")
    if (code === "TOO_LARGE") return fail(`额度帧过大(> ${AGY_MAX_BYTES}B), 查宿主采样器`)
    if (code === "TimeoutError") return fail(`读额度帧超时(>${READ_TIMEOUT_MS}ms)`)
    return fail(`读额度帧失败(${code})`)
  } finally {
    clearTimeout(timer)
  }
}

export type { AgyQuota, AgyGroup, AgyBucket } from "./agy-quota-pure"
