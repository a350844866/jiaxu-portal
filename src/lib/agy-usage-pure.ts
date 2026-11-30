/**
 * agy-usage-pure — 解析宿主合并器写的 Antigravity(agy) **token 用量**快照(纯函数, 无 fs, 客户端可用).
 *
 * 数据链路(源码 scripts/agy-usage/):
 *   家服 / MBP / 电竞房各自本地读 agy 会话库(SQLite)抽 token 数 → 家服 agy-usage-snapshot.timer(5min)
 *     按记录 id 并入账本 → 原子写 /data/portal-state/agy/agy-usage.json
 *
 * 口径: 一条 = 一次模型生成; total = 输入(不含缓存命中) + 缓存命中 + 缓存写入 + 输出(含思考).
 * 日 / 月按北京时间; 「近 7 天」= 往回 168 小时. quota_windows = 各模型组 5h / 周额度窗内(按额度帧的重置时刻反推)
 * 三台机器合计的 token —— 同一个号, 额度共用.
 * 快照里的模型名 / 项目目录名来自来源机: 只当文本展示, 长度截断.
 */
import { parseIsoMs } from "./claude-quota-pure"

export type AgyTokens = {
  gens: number
  convs: number
  input: number
  cache_read: number
  cache_write: number
  output: number
  thinking: number
  total: number
}

export type AgyUsageRow = AgyTokens & { name: string; rest: boolean }

export type AgyWindowKey = "today" | "d7" | "month"

export type AgyUsageWindow = {
  label: string
  start: string | null
  totals: AgyTokens
  by_model: AgyUsageRow[]
  by_host: AgyUsageRow[]
  by_project: AgyUsageRow[]
}

export type AgyUsageHost = {
  host: string
  label: string
  ok: boolean
  error: string | null
  age_seconds: number | null
  stale: boolean
  ledger_gens: number
  counted_gens: number
  /** 来源机最近一帧里没读成的会话库数(被锁 / 结构变了), 这些库的旧记录仍在账本里 */
  db_errors: number
  /** 被拒收的不合格记录数 */
  invalid_records: number
  /** 最近一帧: 库里有生成、却大半抽不出用量(多半是 agy 升级改了存储结构, 数字会停住) */
  extract_suspect: boolean
  /** 最近一帧里库中的生成行数 / 新抽到的条数 */
  frame_gens: number
  frame_records: number
}

export type AgyQuotaWindowUsage = {
  group: string
  window: "5h" | "weekly"
  start: string
  resets_at: string
  totals: AgyTokens
}

export type AgyUsage =
  | {
      ok: true
      generated_at: string
      age_seconds: number
      stale: boolean
      /** 快照生成时的北京日期 YYYY-MM-DD; 与本机北京日期不同 = 已翻日、下一帧未到 */
      today: string | null
      /** 快照生成时的北京月份 YYYY-MM; 同上, 判翻月 */
      month: string | null
      windows: Record<AgyWindowKey, AgyUsageWindow>
      quota_windows: AgyQuotaWindowUsage[]
      hosts: AgyUsageHost[]
      all_time: AgyTokens
      first_ts: string | null
    }
  | { ok: false; error: string; generated_at: string | null; age_seconds: number | null; stale: true }

/** timer 5min 一跳, 连丢 3 跳算陈旧 */
export const AGY_USAGE_STALE_MS = 15 * 60 * 1000
export const AGY_USAGE_FUTURE_SKEW_MS = 5 * 60 * 1000
/** 正常快照 ~10KB; 合并器自己卡 200KB */
export const AGY_USAGE_MAX_BYTES = 256 * 1024

const MAX_ROWS = 20
const MAX_HOSTS = 10
const MAX_QUOTA_WINDOWS = 16
const MAX_NAME = 128
const WINDOW_KEYS: readonly AgyWindowKey[] = ["today", "d7", "month"]
const TOKEN_KEYS = ["gens", "convs", "input", "cache_read", "cache_write", "output", "thinking", "total"] as const

function text(v: unknown, max = MAX_NAME): string | null {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null
}

function count(v: unknown): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

export function emptyTokens(): AgyTokens {
  return { gens: 0, convs: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, thinking: 0, total: 0 }
}

function tokens(v: unknown): AgyTokens | null {
  const o = obj(v)
  if (!o) return null
  const t = emptyTokens()
  for (const k of TOKEN_KEYS) t[k] = count(o[k])
  return t
}

function rows(v: unknown, nameKey: string): AgyUsageRow[] {
  if (!Array.isArray(v)) return []
  const out: AgyUsageRow[] = []
  for (const r of v.slice(0, MAX_ROWS)) {
    const o = obj(r)
    const name = o && text(o[nameKey])
    const t = o && tokens(o)
    if (name && t) out.push({ ...t, name, rest: o.rest === true })
  }
  return out
}

function parseWindow(v: unknown): AgyUsageWindow | null {
  const o = obj(v)
  const totals = o && tokens(o.totals)
  if (!o || !totals) return null
  const start = text(o.start, 64)
  return {
    label: text(o.label, 32) ?? "",
    start: parseIsoMs(start) === null ? null : start,
    totals,
    by_model: rows(o.by_model, "model"),
    by_host: rows(o.by_host, "host"),
    by_project: rows(o.by_project, "project"),
  }
}

function parseHosts(v: unknown): AgyUsageHost[] {
  if (!Array.isArray(v)) return []
  const out: AgyUsageHost[] = []
  for (const h of v.slice(0, MAX_HOSTS)) {
    const o = obj(h)
    const host = o && text(o.host, 32)
    if (!o || !host) continue
    const age = typeof o.age_seconds === "number" && Number.isFinite(o.age_seconds) && o.age_seconds >= 0 ? o.age_seconds : null
    out.push({
      host,
      label: text(o.label, 32) ?? host,
      ok: o.ok === true,
      error: text(o.error, 200),
      age_seconds: age,
      stale: o.stale !== false,
      ledger_gens: count(o.ledger_gens),
      counted_gens: count(o.counted_gens),
      db_errors: count(o.db_errors),
      invalid_records: count(o.invalid_records),
      extract_suspect: o.extract_suspect === true,
      frame_gens: count(o.frame_gens),
      frame_records: count(o.frame_records),
    })
  }
  return out
}

function parseQuotaWindows(v: unknown): AgyQuotaWindowUsage[] {
  if (!Array.isArray(v)) return []
  const out: AgyQuotaWindowUsage[] = []
  for (const q of v.slice(0, MAX_QUOTA_WINDOWS)) {
    const o = obj(q)
    if (!o) continue
    const group = text(o.group, 100)
    const start = text(o.start, 64)
    const resets = text(o.resets_at, 64)
    const t = tokens(o.totals)
    if (!group || !t || (o.window !== "5h" && o.window !== "weekly")) continue
    if (parseIsoMs(start) === null || parseIsoMs(resets) === null) continue
    out.push({ group, window: o.window, start: start!, resets_at: resets!, totals: t })
  }
  return out
}

export function parseAgyUsageFrame(raw: string, nowMs: number): AgyUsage {
  const bad = (error: string, generated_at: string | null = null, age_seconds: number | null = null): AgyUsage => ({
    ok: false, error, generated_at, age_seconds, stale: true,
  })
  let frame: Record<string, unknown> | null
  try {
    frame = obj(JSON.parse(raw))
  } catch {
    frame = null
  }
  // 固定文案, 不回显快照里的值
  if (!frame) return bad("用量快照不是合法 JSON")
  if (frame.kind !== "agy-usage" || frame.schema !== 1) return bad("用量快照结构不符(kind / schema)")
  const gen = text(frame.generated_at, 64)
  const genMs = parseIsoMs(gen)
  if (gen === null || genMs === null) return bad("用量快照缺 generated_at")
  if (genMs - nowMs > AGY_USAGE_FUTURE_SKEW_MS) return bad("用量快照时间在未来(宿主时钟偏差?)", gen)
  const age = Math.max(0, Math.round((nowMs - genMs) / 1000))
  const wo = obj(frame.windows)
  const windows = {} as Record<AgyWindowKey, AgyUsageWindow>
  for (const k of WINDOW_KEYS) {
    const w = wo && parseWindow(wo[k])
    if (!w) return bad("用量快照缺统计窗口", gen, age)
    windows[k] = w
  }
  const allTime = obj(frame.all_time)
  const today = text(frame.today, 10)
  const month = text(frame.month, 7)
  return {
    ok: true,
    generated_at: gen,
    age_seconds: age,
    stale: age * 1000 > AGY_USAGE_STALE_MS,
    today: today && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : null,
    month: month && /^\d{4}-\d{2}$/.test(month) ? month : null,
    windows,
    quota_windows: parseQuotaWindows(frame.quota_windows),
    hosts: parseHosts(frame.hosts),
    all_time: (allTime && tokens(allTime.totals)) ?? emptyTokens(),
    first_ts: allTime ? text(allTime.first_ts, 64) : null,
  }
}

/** 北京日期 YYYY-MM-DD */
export function bjDate(ms: number): string {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/**
 * 某个额度条(组名 + 窗口 + 重置时刻)对应的窗内 token. 额度帧 10 分钟一采、用量快照 5 分钟一出,
 * 两边的重置时刻差超过 15 分钟(中间翻过一次窗)就不配对, 免得把上个窗口的数安到这个窗口上.
 */
export function quotaWindowUsage(
  usage: AgyUsage | undefined,
  group: string,
  window: string,
  resetsAt: string | null,
): AgyTokens | null {
  if (!usage || !usage.ok || !resetsAt) return null
  const r = parseIsoMs(resetsAt)
  if (r === null) return null
  const q = usage.quota_windows.find(
    (x) => x.group === group && x.window === window && Math.abs((parseIsoMs(x.resets_at) ?? 0) - r) <= 15 * 60 * 1000,
  )
  return q ? q.totals : null
}

export type AgyCompareRow = { name: string; rest: boolean; today: AgyTokens | null; d7: AgyTokens | null; month: AgyTokens | null }

export type AgyRolled = Record<AgyWindowKey, boolean>

/**
 * 快照的「今日 / 本月」还算不算数: 快照是北京昨天(上个月)出的、新的一帧还没到时, 那两个窗口的数属于
 * 已经过去的日 / 月, 总览和明细都不能照常显示. 快照没带日期(旧格式)时按没翻处理.
 */
export function rolledWindows(usage: Extract<AgyUsage, { ok: true }>, nowMs: number): AgyRolled {
  const today = bjDate(nowMs)
  return {
    today: usage.today !== null && usage.today !== today,
    d7: false,
    month: usage.month !== null && usage.month !== today.slice(0, 7),
  }
}

/**
 * 把三个窗口的同名行并成一行(按本月 → 近 7 天 → 今日的 total 降序); 「(其他 N 个)」合并行排最后.
 * skip 里为 true 的窗口整列置空(已翻日 / 翻月). 合并行单独成键: 真有项目叫「(其他 2 个)」也不会撞上;
 * 各窗口的合并行可能由不同项目组成, 只是同排展示.
 */
export function compareRows(
  windows: Record<AgyWindowKey, AgyUsageWindow>,
  key: "by_model" | "by_host" | "by_project",
  skip?: Partial<AgyRolled>,
): AgyCompareRow[] {
  const m = new Map<string, AgyCompareRow>()
  for (const k of WINDOW_KEYS) {
    if (skip?.[k]) continue
    for (const r of windows[k][key]) {
      const id = (r.rest ? "rest\u0000" : "row\u0000") + r.name
      const row = m.get(id) ?? { name: r.name, rest: r.rest, today: null, d7: null, month: null }
      row[k] = r
      m.set(id, row)
    }
  }
  const v = (r: AgyCompareRow) => [r.month?.total ?? 0, r.d7?.total ?? 0, r.today?.total ?? 0]
  return [...m.values()].sort((a, b) => {
    if (a.rest !== b.rest) return a.rest ? 1 : -1
    const [x, y] = [v(a), v(b)]
    return y[0] - x[0] || y[1] - x[1] || y[2] - x[2] || a.name.localeCompare(b.name)
  })
}

/** "2.62M" / "945.3K" / "1.20B" */
export function fmtTok(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B"
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M"
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K"
  return String(n)
}

/** 一行悬停说明: 各分量 */
export function tokensTitle(t: AgyTokens): string {
  const parts = [
    `合计 ${fmtTok(t.total)}`,
    `输入 ${fmtTok(t.input)}`,
    `缓存命中 ${fmtTok(t.cache_read)}`,
    t.cache_write > 0 ? `缓存写入 ${fmtTok(t.cache_write)}` : null,
    `输出 ${fmtTok(t.output)}${t.thinking > 0 ? `(含思考 ${fmtTok(t.thinking)})` : ""}`,
    `${t.gens} 次生成 · ${t.convs} 个会话`,
  ]
  return parts.filter(Boolean).join(" · ")
}
