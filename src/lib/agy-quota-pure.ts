/**
 * agy-quota-pure — 解析宿主采样器写的 Antigravity CLI(agy) **官方额度**帧(纯函数, 无 fs, 客户端可用).
 *
 * 数据链路:
 *   宿主 systemd timer agy-quota-sample(10min) → 起一个真的 agy 界面、打开 `/usage`(Models & Quota)
 *     → 解析屏幕 → 原子写 /data/portal-state/agy/agy-quota.json
 *
 * 官方口径: 每个模型组(Gemini 组 / Claude+GPT 组)各有一个 5 小时窗和一个周额度, 面板给的是**剩余 %**
 * 和「多久后刷新」. 本卡其它配额条都画「已用 %」, 所以这里统一换算成已用(100 − 剩余), 原始剩余值放 title.
 *
 * 采样失败时采样器把帧写成 ok:false + error, 但 groups / sampled_at 保留上一次成功的 —— 所以这里以
 * 「有没有可用的桶」判 ok, 最近一次失败的原因放 last_error, 新旧靠 sampled_at 的年龄说话.
 */
import { fmtCountdown, fmtResetClock, isRolledOver, parseIsoMs } from "./claude-quota-pure"

export type AgyWindow = "5h" | "weekly" | "other"
export type AgyStatus = "refreshes" | "available" | "exhausted" | "disabled" | "unknown"

export type AgyBucket = {
  window: AgyWindow
  /** 官方面板上的原始桶名, 如 "Weekly Limit Remaining" */
  label: string
  /** 0-100, 官方给的是「剩余」; null = 面板没给数值(如 Disabled) */
  remaining_pct: number | null
  status: AgyStatus
  /** 官方面板上的原始状态文字, 如 "Refreshes in 6d 7h 33m" / "Quota available" */
  status_text: string | null
  /** 采样器由「Refreshes in …」推算, 精度 ±1 分钟; 窗口还没开始计时(Quota available)时为 null */
  resets_at: string | null
}

export type AgyGroup = {
  /** 官方组名原文, 如 "GEMINI MODELS" */
  name: string
  /** 组内模型清单原文 */
  models: string | null
  buckets: AgyBucket[]
}

export type AgyQuota =
  | {
      ok: true
      /** 这批数字的采样时刻(上一次成功), 不是最近一次尝试的时刻 */
      sampled_at: string
      age_seconds: number
      stale: boolean
      /** 订阅档位, 如 "Google AI Ultra" */
      plan: string | null
      cli_version: string | null
      groups: AgyGroup[]
      /** 最近一次采样失败的原因; 此时 groups 是上一次成功的数. 正常为 null */
      last_error: string | null
    }
  | { ok: false; error: string; sampled_at: string | null; age_seconds: number | null; stale: true }

/** timer 10min 一跳; 连丢 2 跳再留 5 分钟余量才算陈旧 */
export const AGY_STALE_MS = 25 * 60 * 1000
/** 帧 ts 允许领先本机时钟的上限, 同 claude-quota */
export const AGY_FUTURE_SKEW_MS = 5 * 60 * 1000
/** 正常帧 ~1.3KB */
export const AGY_MAX_BYTES = 64 * 1024

const MAX_GROUPS = 8
const MAX_BUCKETS = 8
const MAX_TEXT = 400

function text(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, MAX_TEXT) : null
}

/** 0–100 之外的值不夹: 采样器自己不会写出越界值, 出现了就是帧坏了, 当没有数值 */
function pct(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null
}

const WINDOWS: readonly AgyWindow[] = ["5h", "weekly", "other"]
const STATUSES: readonly AgyStatus[] = ["refreshes", "available", "exhausted", "disabled", "unknown"]

function parseBucket(raw: unknown): AgyBucket | null {
  if (!raw || typeof raw !== "object") return null
  const b = raw as Record<string, unknown>
  const label = text(b.label)
  if (!label) return null
  const resetsAt = text(b.resets_at)
  return {
    window: WINDOWS.includes(b.window as AgyWindow) ? (b.window as AgyWindow) : "other",
    label,
    remaining_pct: pct(b.remaining_pct),
    status: STATUSES.includes(b.status as AgyStatus) ? (b.status as AgyStatus) : "unknown",
    status_text: text(b.status_text),
    // 解析不了的时间当没有, 免得倒计时显示成「—」却又带着一个坏的 title
    resets_at: parseIsoMs(resetsAt) === null ? null : resetsAt,
  }
}

function isUsable(b: AgyBucket): boolean {
  return b.remaining_pct !== null || b.status !== "unknown"
}

function parseGroups(raw: unknown): AgyGroup[] {
  if (!Array.isArray(raw)) return []
  const out: AgyGroup[] = []
  for (const g of raw.slice(0, MAX_GROUPS)) {
    if (!g || typeof g !== "object") continue
    const o = g as Record<string, unknown>
    const name = text(o.name)
    if (!name) continue
    const buckets = (Array.isArray(o.buckets) ? o.buckets.slice(0, MAX_BUCKETS) : [])
      .map(parseBucket)
      .filter((b): b is AgyBucket => b !== null && isUsable(b))
    if (buckets.length > 0) out.push({ name, models: text(o.models), buckets })
  }
  return out
}

export function parseAgyFrame(raw: string, nowMs: number): AgyQuota {
  let frame: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object")
    frame = parsed as Record<string, unknown>
  } catch {
    return { ok: false, error: "额度帧不是合法 JSON", sampled_at: null, age_seconds: null, stale: true }
  }
  const failed = frame.ok !== true
  const lastError = failed ? (text(frame.error) ?? "未知原因") : null
  const sampledAt = text(frame.sampled_at)
  const sampledMs = parseIsoMs(sampledAt)
  if (sampledMs !== null && sampledMs - nowMs > AGY_FUTURE_SKEW_MS) {
    return { ok: false, error: "额度帧时间在未来(宿主时钟偏差?)", sampled_at: sampledAt, age_seconds: null, stale: true }
  }
  const age = sampledMs === null ? null : Math.max(0, Math.round((nowMs - sampledMs) / 1000))
  const groups = parseGroups(frame.groups)
  if (sampledAt === null || age === null || groups.length === 0) {
    // 从没成功过(或帧被写坏): 没有可展示的数, 如实报原因
    const broken = groups.length === 0 ? "额度帧里没有可用额度" : "额度帧缺 sampled_at(不知道这批数是什么时候的)"
    return {
      ok: false,
      error: failed ? `采样失败: ${lastError}` : broken,
      sampled_at: sampledAt,
      age_seconds: age,
      stale: true,
    }
  }
  return {
    ok: true,
    sampled_at: sampledAt,
    age_seconds: age,
    stale: age * 1000 > AGY_STALE_MS,
    plan: text(frame.plan),
    cli_version: text(frame.cli_version),
    groups,
    last_error: lastError,
  }
}

/** 已用 % = 100 − 官方剩余; 面板没给数值时为 null */
export function agyUsedPct(b: AgyBucket): number | null {
  if (b.remaining_pct === null) return null
  return Math.max(0, Math.min(100, Math.round((100 - b.remaining_pct) * 100) / 100))
}

/** "—" / "0%" / "4.4%"(10 以下留一位小数, 周额度刚动用时看得出变化) / "21%" */
export function fmtAgyUsed(u: number | null): string {
  if (u === null) return "—"
  if (u < 0.05) return "0%"
  if (u < 9.95) return `${u.toFixed(1)}%`
  return `${Math.round(u)}%`
}

/** "GEMINI MODELS" → "Gemini"; "CLAUDE AND GPT MODELS" → "Claude + GPT"; 不认识的组名去掉 MODELS 后原样给 */
export function agyGroupLabel(name: string): string {
  const hasClaude = /claude/i.test(name)
  const hasGpt = /gpt/i.test(name)
  if (hasClaude && hasGpt) return "Claude + GPT"
  if (hasClaude) return "Claude"
  if (/gemini/i.test(name)) return "Gemini"
  return name.replace(/\s*models?\s*$/i, "").trim() || name
}

export function agyWindowLabel(b: AgyBucket): string {
  if (b.window === "5h") return "5 小时窗"
  if (b.window === "weekly") return "本周"
  return b.label
}

/** 展示顺序同 Claude 配额: 5h 窗 → 周额度 → 其它 */
export function sortAgyBuckets(buckets: AgyBucket[]): AgyBucket[] {
  const rank = (b: AgyBucket) => (b.window === "5h" ? 0 : b.window === "weekly" ? 1 : 2)
  return [...buckets].sort((a, b) => rank(a) - rank(b))
}

export type AgyBucketView = {
  /** 已用 %; 窗口已翻转而下一帧未到时为 null(帧里的数是上一个窗口的) */
  used: number | null
  /** 条右侧的状态文字 */
  status: string
  /** 状态文字后面的灰色补充(重置时刻的北京墙钟 / 等下次采样) */
  detail: string | null
  tone: "normal" | "bad" | "muted"
}

export function agyBucketView(b: AgyBucket, nowMs: number): AgyBucketView {
  if (isRolledOver(b.resets_at, nowMs)) {
    return { used: null, status: "已重置", detail: "等下次采样", tone: "muted" }
  }
  const used = agyUsedPct(b)
  const reset = b.resets_at ? `重置 ${fmtCountdown(b.resets_at, nowMs)}` : null
  const clock = b.resets_at ? fmtResetClock(b.resets_at, b.window !== "5h") : null
  // 面板可能只给 0% + 刷新时间、不写 "Quota exhausted": 剩余恰好为 0 也按用尽显示(0.04% 这种还没用尽)
  if (b.status === "exhausted" || b.remaining_pct === 0) {
    return { used, status: reset ? `已用尽 · ${reset}` : "已用尽", detail: clock, tone: "bad" }
  }
  if (b.status === "disabled") {
    // agy 1.5.25: 周额度用尽时同组 5 小时窗写 "Disabled: You have hit your weekly limit, the 5-hour limit does not
    // currently apply…", 不画进度条. 这时说清原因, 免得「已停用」被读成模型 / 账号被停了; 原文在 title 里
    return /weekly limit/i.test(b.status_text ?? "")
      ? { used, status: "暂不计", detail: "周额度已用尽", tone: "muted" }
      : { used, status: "已停用", detail: null, tone: "muted" }
  }
  if (reset) return { used, status: reset, detail: clock, tone: "normal" }
  // 官方 "Quota available": 这个窗口还没开始计时(窗口内没用过)
  if (b.status === "available") return { used, status: "未使用", detail: null, tone: "muted" }
  return { used, status: b.status_text ?? "—", detail: null, tone: "muted" }
}
