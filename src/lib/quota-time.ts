/**
 * quota-time — 额度条共用的时间小工具(纯函数, 客户端可用): 解析重置时刻、倒计时、采样年龄.
 *
 * 2026-12-23 从 claude-quota-pure 拆出. Claude「Max 官方配额」区已按用户要求删除: 它的数据来自
 * claude-quota-sample(脚本直接拿订阅登录凭证调 Anthropic 接口), 该采样器 2026-12-22 起永久禁用,
 * 不要恢复, 也不要另写同类数据源. 看 Claude 额度只能在 Claude Code 里手动 /usage.
 */

/** 官方 resets_at 带 6 位微秒("…00.019911+00:00"), ECMAScript 只保证 3 位 —— 先截到毫秒再 parse */
export function parseIsoMs(s: string | null | undefined): number | null {
  if (!s) return null
  const t = Date.parse(s.replace(/(\.\d{3})\d+/, "$1"))
  return Number.isFinite(t) ? t : null
}

/** 帧有采样间隔: resets_at 已过而下一帧未到时, 帧里的 % 说的是上一个窗口, 不能当现窗口显示 */
export function isRolledOver(resetsAt: string | null, nowMs: number): boolean {
  const t = parseIsoMs(resetsAt)
  return t !== null && t <= nowMs
}

/** 客户端自算采样年龄: 服务端算的 age 冻在最后一次成功拉取那一刻, 轮询断了它就不动了 */
export function ageWithDrift(ageSeconds: number, fetchedAtMs: number, nowMs: number): number {
  return Math.max(0, ageSeconds + Math.round((nowMs - fetchedAtMs) / 1000))
}

/** 到重置还有多久: "2d 17h" / "1h 22m" / "38m" / "<1m" / "已重置" / "—" */
export function fmtCountdown(resetsAt: string | null, nowMs: number): string {
  const t = parseIsoMs(resetsAt)
  if (t === null) return "—"
  const s = Math.round((t - nowMs) / 1000)
  if (s <= 0) return "已重置"
  if (s < 60) return "<1m"
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

/** 重置时刻的北京墙钟: "11:30" / "周日 11:00"(用户口径 UTC+8, 存储保持 UTC) */
export function fmtResetClock(resetsAt: string | null, withWeekday = false): string {
  const t = parseIsoMs(resetsAt)
  if (t === null) return ""
  const d = new Date(t)
  const time = d.toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false })
  if (!withWeekday) return time
  const wd = d.toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai", weekday: "short" })
  return `${wd} ${time}`
}
