import mysql from "mysql2/promise"
import Database from "better-sqlite3"
import path from "path"
import fs from "fs"
import os from "os"
import { StringDecoder } from "node:string_decoder"

let pool: mysql.Pool | null = null

const MYSQL_QUERY_TIMEOUT_MS = 15_000

function getPool(): mysql.Pool {
  if (pool) return pool
  pool = mysql.createPool({
    host: process.env.USAGE_DB_HOST || "host.docker.internal",
    port: Number(process.env.USAGE_DB_PORT || 3306),
    user: process.env.USAGE_DB_USER || "claude_usage",
    password: process.env.USAGE_DB_PASS || "",
    database: process.env.USAGE_DB_NAME || "claude_usage",
    connectionLimit: 4,
    waitForConnections: true,
    queueLimit: 20,
    connectTimeout: 5000,
    enableKeepAlive: true,
  })
  return pool
}

async function timedQuery<T extends mysql.RowDataPacket[]>(
  sql: string,
  values: unknown[]
): Promise<T> {
  const p = getPool()
  let conn: mysql.PoolConnection | null = null
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      try { conn?.destroy() } catch {}
      reject(new Error(`MySQL query timed out after ${MYSQL_QUERY_TIMEOUT_MS}ms`))
    }, MYSQL_QUERY_TIMEOUT_MS)
  })

  const run = async (): Promise<T> => {
    conn = await p.getConnection()
    if (timedOut) {
      conn.release()
      throw new Error(`MySQL query timed out after ${MYSQL_QUERY_TIMEOUT_MS}ms`)
    }
    try {
      const [rows] = await conn.query<T>({ sql, timeout: MYSQL_QUERY_TIMEOUT_MS }, values)
      return rows
    } finally {
      if (timedOut) {
        try { conn.destroy() } catch {}
      } else {
        conn.release()
      }
    }
  }

  try {
    return await Promise.race([run(), timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// --- 北京时间 (UTC+8) 时间边界 ---

/** 北京时间今日 00:00 对应的 UTC 时间 */
function beijingTodayUtc(): Date {
  const now = new Date()
  // 北京时间 = UTC + 8h，取日期部分再减回 8h 得到 UTC 时刻
  const bjNow = new Date(now.getTime() + 8 * 3600_000)
  const dateStr = bjNow.toISOString().slice(0, 10) // YYYY-MM-DD in Beijing
  return new Date(dateStr + "T00:00:00+08:00")
}

/** 北京时间本月 1 日 00:00 对应的 UTC 时间 */
function beijingMonthStartUtc(): Date {
  const now = new Date()
  const bjNow = new Date(now.getTime() + 8 * 3600_000)
  const monthStr = bjNow.toISOString().slice(0, 7) // YYYY-MM
  return new Date(monthStr + "-01T00:00:00+08:00")
}

/**
 * Claude Pro 最近一次周重置时刻（UTC）。
 * 重置点：每周日 11:00 北京时间 = 周日 03:00 UTC。
 */
function weeklyResetUtc(): Date {
  const now = new Date()
  const d = new Date(now)
  // getUTCDay: 0=Sun, 1=Mon, ..., 6=Sat
  const daysSinceSun = d.getUTCDay()
  d.setUTCDate(d.getUTCDate() - daysSinceSun)
  d.setUTCHours(3, 0, 0, 0) // Sun 03:00 UTC = Sun 11:00 Beijing
  // 如果算出来是未来（今天是周日但还没到 03:00 UTC），退 7 天
  if (d.getTime() > now.getTime()) {
    d.setUTCDate(d.getUTCDate() - 7)
  }
  return d
}

/**
 * Codex (OpenAI Plus) 最近一次周重置时刻（UTC），独立于 Claude。
 * 锚点: 2026-04-22 23:17 北京时间 = 2026-04-22T15:17:00Z (用户实际观测到的下次重置)。
 * 滚动 7 天窗口：向锚点前后外推，取 now 之前最近的一次。
 */
function codexWeeklyResetUtc(): Date {
  const anchor = new Date("2026-04-22T15:17:00Z")
  const now = new Date()
  const weekMs = 7 * 24 * 3600 * 1000
  const weeksPassed = Math.floor((now.getTime() - anchor.getTime()) / weekMs)
  return new Date(anchor.getTime() + weeksPassed * weekMs)
}

export type SystemName = "mt4" | "ibkr" | "quant-flow" | "auto-content" | "pm-paper" | "worker-pool-other" | "interactive" | "other" | "mbp" | "gaming"

export interface SystemSummary {
  system: SystemName
  today_input: number
  today_output: number
  today_cache_read: number
  today_cache_create: number
  today_cost_usd: number
  today_total_tokens: number
  month_cost_usd: number
  month_total_tokens: number
  last1h_cost_usd: number
  last1h_total_tokens: number
  last_event_ts: string | null
}

export interface UsageLive {
  as_of: string
  systems: SystemSummary[]
  totals: {
    today_cost_usd: number
    today_total_tokens: number
    month_cost_usd: number
    month_total_tokens: number
    last1h_total_tokens: number
  }
  // 展志(zz-claude relay) 今日成本切片 + 占今日总量百分比。zz 折在 interactive 桶
  // 里，单独查一次取出（反向规则：zz 有唯一稳定 cwd 前缀，其余含 mbp / gaming 都是 Taieo）。
  zhanzhi: {
    today_cost_usd: number
    mine_cost: number
    pct_of_total: number | null
    pct_mine_of_total: number | null
  }
}

// 必须与 watcher.py::classify_system 的返回值集合保持一致——白名单外的桶名会掉进
// 下面 getUsageLive 的 other 兜底（计入 totals 但没有 tile），别再让它整桶蒸发。
const ALL_SYSTEMS: SystemName[] = ["mt4", "ibkr", "quant-flow", "auto-content", "pm-paper", "worker-pool-other", "interactive", "other"]

interface QuantFlowTracerEntry {
  ts: number
  provider: string
  model: string
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  cost_usd: number
  success: boolean
}

function toNumber(value: unknown): number {
  const num = Number(value)
  return Number.isFinite(num) ? num : 0
}

function formatUtcYmd(date: Date): string {
  const year = String(date.getUTCFullYear())
  const month = String(date.getUTCMonth() + 1).padStart(2, "0")
  const day = String(date.getUTCDate()).padStart(2, "0")
  return `${year}${month}${day}`
}

/** 读取 quant-flow tracer JSONL（按日期文件 glob），过滤 success=true。*/
function listQuantFlowTracerEntries(sinceEpoch: number): QuantFlowTracerEntry[] {
  const tracerDir = process.env.QUANT_FLOW_LLM_CALLS_PATH || "/data/quant-flow-llm-calls"
  try {
    if (!fs.existsSync(tracerDir)) return []

    // 文件名按日期切分，向前多取一天避免 UTC/本地时区边界导致漏读。
    const minFileYmd = formatUtcYmd(new Date((sinceEpoch - 86400) * 1000))
    const fileNames = fs.readdirSync(tracerDir)
      .filter((name) => /^llm_calls_\d{8}\.jsonl$/.test(name))
      .sort()

    const entries: QuantFlowTracerEntry[] = []
    for (const fileName of fileNames) {
      const match = /^llm_calls_(\d{8})\.jsonl$/.exec(fileName)
      if (!match || match[1] < minFileYmd) continue

      const content = fs.readFileSync(path.join(tracerDir, fileName), "utf-8")
      const lines = content.split("\n").filter(Boolean)
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line)
          const tsMs = Date.parse(String(parsed.timestamp || ""))
          const ts = Number.isFinite(tsMs) ? Math.floor(tsMs / 1000) : 0
          if (parsed.success !== true || ts < sinceEpoch) continue

          entries.push({
            ts,
            provider: String(parsed.provider || ""),
            model: String(parsed.model || ""),
            prompt_tokens: toNumber(parsed.prompt_tokens),
            completion_tokens: toNumber(parsed.completion_tokens),
            total_tokens: toNumber(parsed.total_tokens),
            cost_usd: toNumber(parsed.cost_usd),
            success: true,
          })
        } catch {
          // ignore malformed JSONL lines
        }
      }
    }

    return entries
  } catch {
    return []
  }
}

interface BucketUsageSummary {
  today_input: number
  today_output: number
  today_cost_usd: number
  today_total_tokens: number
  month_cost_usd: number
  month_total_tokens: number
  last1h_cost_usd: number
  last1h_total_tokens: number
  last_event_ts: string | null
}

function emptyBucketUsageSummary(): BucketUsageSummary {
  return {
    today_input: 0,
    today_output: 0,
    today_cost_usd: 0,
    today_total_tokens: 0,
    month_cost_usd: 0,
    month_total_tokens: 0,
    last1h_cost_usd: 0,
    last1h_total_tokens: 0,
    last_event_ts: null,
  }
}

function mergeBucketUsage(target: SystemSummary, extra: BucketUsageSummary): void {
  target.today_input += extra.today_input
  target.today_output += extra.today_output
  target.today_cost_usd += extra.today_cost_usd
  target.today_total_tokens += extra.today_total_tokens
  target.month_cost_usd += extra.month_cost_usd
  target.month_total_tokens += extra.month_total_tokens
  target.last1h_cost_usd += extra.last1h_cost_usd
  target.last1h_total_tokens += extra.last1h_total_tokens
  if (extra.last_event_ts && (!target.last_event_ts || extra.last_event_ts > target.last_event_ts)) {
    target.last_event_ts = extra.last_event_ts
  }
}

function summarizeQuantFlowTracer(entries: QuantFlowTracerEntry[]): BucketUsageSummary {
  const todayEpoch = Math.floor(beijingTodayUtc().getTime() / 1000)
  const monthEpoch = Math.floor(beijingMonthStartUtc().getTime() / 1000)
  const hourAgoEpoch = Math.floor((Date.now() - 3600_000) / 1000)
  const acc = emptyBucketUsageSummary()

  let maxTs = 0
  for (const entry of entries) {
    // claude_headless / codex_headless 已在调用方过滤掉（各自有权威源：MySQL watcher /
    // Codex SQLite sessions），这里剩下的都是 deepseek / qwen 等按量 provider，
    // tracer 写入的 cost_usd 就是真实 API 成本。
    const cost = entry.cost_usd

    if (entry.ts >= monthEpoch) {
      acc.month_cost_usd += cost
      acc.month_total_tokens += entry.total_tokens
    }
    if (entry.ts >= todayEpoch) {
      acc.today_input += entry.prompt_tokens
      acc.today_output += entry.completion_tokens
      acc.today_cost_usd += cost
      acc.today_total_tokens += entry.total_tokens
    }
    if (entry.ts >= hourAgoEpoch) {
      acc.last1h_cost_usd += cost
      acc.last1h_total_tokens += entry.total_tokens
    }
    if (entry.ts > maxTs) maxTs = entry.ts
  }

  acc.last_event_ts = maxTs > 0 ? new Date(maxTs * 1000).toISOString() : null
  return acc
}

/** 把一行 GROUP BY 结果累加进桶；today_total_tokens 由调用方最后统一重算。*/
function accumulateRow(acc: SystemSummary, r: mysql.RowDataPacket): void {
  acc.today_input += toNumber(r.today_input)
  acc.today_output += toNumber(r.today_output)
  acc.today_cache_read += toNumber(r.today_cache_read)
  acc.today_cache_create += toNumber(r.today_cache_create)
  acc.today_cost_usd += toNumber(r.today_cost_usd)
  acc.month_cost_usd += toNumber(r.month_cost_usd)
  acc.month_total_tokens += toNumber(r.month_total_tokens)
  acc.last1h_cost_usd += toNumber(r.last1h_cost_usd)
  acc.last1h_total_tokens += toNumber(r.last1h_total_tokens)
  const ts = r.last_event_ts
    ? new Date(r.last_event_ts as string | Date).toISOString()
    : null
  if (ts && (!acc.last_event_ts || ts > acc.last_event_ts)) acc.last_event_ts = ts
}

function recomputeTodayTotal(acc: SystemSummary): void {
  acc.today_total_tokens =
    acc.today_input + acc.today_output + acc.today_cache_read + acc.today_cache_create
}

function emptySummary(system: SystemName): SystemSummary {
  return {
    system,
    today_input: 0,
    today_output: 0,
    today_cache_read: 0,
    today_cache_create: 0,
    today_cost_usd: 0,
    today_total_tokens: 0,
    month_cost_usd: 0,
    month_total_tokens: 0,
    last1h_cost_usd: 0,
    last1h_total_tokens: 0,
    last_event_ts: null,
  }
}

/** 把某个 host 的多 system_name 行聚合成单个 SystemSummary（用于 MBP / 电竞房卡）。*/
function buildHostSummary(rows: mysql.RowDataPacket[], host: SystemName): SystemSummary {
  const acc = emptySummary(host)
  for (const r of rows) accumulateRow(acc, r)
  recomputeTodayTotal(acc)
  return acc
}

/**
 * home 侧分区完备：白名单（ALL_SYSTEMS）外的 system_name 折进 other，而不是静默蒸发。
 * 远端侧 2026-06-03 就有这个保证（partitionRowsByHost 把非 home 行全部分给 MBP / 电竞房），home 侧一直漏。
 *
 * 2026-08-06 实证：watcher 2026-05-18 起就在产 worker-pool-other 桶，portal 的
 * ALL_SYSTEMS.map() 从没认过它，8 月日均 $28 从 totals 里消失，页面表现为
 * 「今日合计 $118」比「Claude 池 我 $146」少一截（后者是不过滤的全库 SUM）。
 *
 * 导出仅为单测用（见 __tests__/usage-live-partition.test.ts）。
 */
export function foldUnknownHomeRows(
  systems: SystemSummary[],
  homeRows: mysql.RowDataPacket[],
): void {
  let otherBucket = systems.find((x) => x.system === "other")
  if (!otherBucket) {
    // ALL_SYSTEMS 目前必含 other，但不靠这个不变量吃非空断言：真被人删掉时
    // 应当是「多一个兜底桶」而不是整个 getUsageLive 抛错。
    otherBucket = emptySummary("other")
    systems.push(otherBucket)
  }
  const known = new Set<string>(ALL_SYSTEMS)
  let folded = false
  for (const r of homeRows) {
    if (known.has(String(r.system_name))) continue
    accumulateRow(otherBucket, r)
    folded = true
  }
  if (folded) recomputeTodayTotal(otherBucket)
}

/**
 * 按 host 三分：home 进各系统卡，gaming（电竞房 Windows，2026-10-15 接入）单列，
 * 其余全部归 MBP 桶。分区必须完备——即使将来 watcher 误配出第四个 host，也会落进
 * MBP 桶而不是从 totals 里凭空蒸发（Codex review 2026-06-03）。
 * host 比较不分大小写：列是 utf8mb4_0900_ai_ci，SQL 侧 GROUP BY / CASE 本就不分，
 * 两边口径不一致时误配的 'Gaming' 会在 live 卡进 MBP、在 breakdown 进 gaming。
 *
 * 导出仅为单测用（见 __tests__/usage-live-partition.test.ts）。
 */
export function partitionRowsByHost(rows: mysql.RowDataPacket[]): {
  homeRows: mysql.RowDataPacket[]
  gamingRows: mysql.RowDataPacket[]
  mbpRows: mysql.RowDataPacket[]
} {
  const homeRows: mysql.RowDataPacket[] = []
  const gamingRows: mysql.RowDataPacket[] = []
  const mbpRows: mysql.RowDataPacket[] = []
  for (const r of rows) {
    const host = String(r.host).toLowerCase()
    if (host === "home") homeRows.push(r)
    else if (host === "gaming") gamingRows.push(r)
    else mbpRows.push(r)
  }
  return { homeRows, gamingRows, mbpRows }
}

export async function getUsageLive(): Promise<UsageLive> {
  const todayUtc = beijingTodayUtc().toISOString().slice(0, 19).replace("T", " ")
  const monthUtc = beijingMonthStartUtc().toISOString().slice(0, 19).replace("T", " ")
  // 分桶查询与下面的 Claude 池查询共用同一个时间上界：两条 SQL 之间有 await（Codex
  // sqlite / tracer 文件读），期间 watcher 新落地的事件只会进后查的那条，页面上就是
  // 「今日合计」与「Claude 池」差几分钱。取同一快照上界后两边严格对账。
  const asOfUtc = new Date().toISOString().slice(0, 23).replace("T", " ")
  const rows = await timedQuery<mysql.RowDataPacket[]>(
    `
    SELECT
      system_name,
      host,
      SUM(CASE WHEN ts >= ?                                  THEN input_tokens         ELSE 0 END) AS today_input,
      SUM(CASE WHEN ts >= ?                                  THEN output_tokens        ELSE 0 END) AS today_output,
      SUM(CASE WHEN ts >= ?                                  THEN cache_read_tokens    ELSE 0 END) AS today_cache_read,
      SUM(CASE WHEN ts >= ?                                  THEN cache_create_tokens  ELSE 0 END) AS today_cache_create,
      SUM(CASE WHEN ts >= ?                                  THEN cost_usd             ELSE 0 END) AS today_cost_usd,
      SUM(CASE WHEN ts >= ?                                  THEN cost_usd             ELSE 0 END) AS month_cost_usd,
      SUM(CASE WHEN ts >= ?
               THEN input_tokens + output_tokens + cache_read_tokens + cache_create_tokens
               ELSE 0 END) AS month_total_tokens,
      SUM(CASE WHEN ts >= UTC_TIMESTAMP() - INTERVAL 1 HOUR  THEN cost_usd             ELSE 0 END) AS last1h_cost_usd,
      SUM(CASE WHEN ts >= UTC_TIMESTAMP() - INTERVAL 1 HOUR
               THEN input_tokens + output_tokens + cache_read_tokens + cache_create_tokens
               ELSE 0 END) AS last1h_total_tokens,
      MAX(ts) AS last_event_ts
    FROM usage_events
    WHERE ts >= LEAST(?, UTC_TIMESTAMP() - INTERVAL 1 HOUR) AND ts < ?
    GROUP BY system_name, host
    `,
    // placeholders: today_input, today_output, today_cache_read, today_cache_create, today_cost_usd, month_cost_usd, month_total_tokens, WHERE 下界, WHERE 上界
    [todayUtc, todayUtc, todayUtc, todayUtc, todayUtc, monthUtc, monthUtc, monthUtc, asOfUtc],
  )

  const { homeRows, gamingRows, mbpRows } = partitionRowsByHost(rows)
  const bySystem = new Map<string, mysql.RowDataPacket>()
  for (const r of homeRows) bySystem.set(String(r.system_name), r)

  const systems: SystemSummary[] = ALL_SYSTEMS.map((s) => {
    const r = bySystem.get(s)
    const today_input = toNumber(r?.today_input)
    const today_output = toNumber(r?.today_output)
    const today_cache_read = toNumber(r?.today_cache_read)
    const today_cache_create = toNumber(r?.today_cache_create)
    return {
      system: s,
      today_input,
      today_output,
      today_cache_read,
      today_cache_create,
      today_cost_usd: toNumber(r?.today_cost_usd),
      today_total_tokens:
        today_input + today_output + today_cache_read + today_cache_create,
      month_cost_usd: toNumber(r?.month_cost_usd),
      month_total_tokens: toNumber(r?.month_total_tokens),
      last1h_cost_usd: toNumber(r?.last1h_cost_usd),
      last1h_total_tokens: toNumber(r?.last1h_total_tokens),
      last_event_ts: r?.last_event_ts
        ? new Date(r.last_event_ts as string | Date).toISOString()
        : null,
    }
  })

  foldUnknownHomeRows(systems, homeRows)

  // quant-flow 桶三源合并：
  //   (1) MySQL usage_events：claude-usage watcher 按 cwd=/app 归类的 Claude Code headless 调用
  //   (2) Codex sessions by cwd=/app：codexBucketByCwdPrefix 从 SQLite 读
  //   (3) tracer JSONL：只取按量 provider（deepseek / qwen 等），claude_headless 和
  //       codex_headless 必须排除——它们的权威源分别是 (1) 和 (2)，算进来就是双计。
  const monthEpoch = Math.floor(beijingMonthStartUtc().getTime() / 1000)
  const hourAgoEpoch = Math.floor((Date.now() - 3600_000) / 1000)
  const HEADLESS_PROVIDERS_WITH_OTHER_SOURCE = new Set(["claude_headless", "codex_headless"])
  const quantFlowTracer = summarizeQuantFlowTracer(
    listQuantFlowTracerEntries(Math.min(monthEpoch, hourAgoEpoch)).filter(
      (entry) => !HEADLESS_PROVIDERS_WITH_OTHER_SOURCE.has(entry.provider),
    )
  )
  const quantFlowCodex = codexBucketByCwdPrefix("/app")
  const qf = systems.find((x) => x.system === "quant-flow")
  if (qf) {
    mergeBucketUsage(qf, quantFlowTracer)
    // Codex 无 cache 概念,保持 today_cache_read / today_cache_create 不变
    mergeBucketUsage(qf, quantFlowCodex)
  }

  // 远端机器本地 Claude Code 各聚成一桶单列：MBP（公司）= 除 home / gaming 外的全部 host，
  // 电竞房 = host='gaming'。三个分区互斥，totals 对 systems 聚合每行恰好计一次。
  systems.push(buildHostSummary(mbpRows, "mbp"))
  systems.push(buildHostSummary(gamingRows, "gaming"))

  const totals = systems.reduce(
    (acc, s) => {
      acc.today_cost_usd += s.today_cost_usd
      acc.today_total_tokens += s.today_total_tokens
      acc.month_cost_usd += s.month_cost_usd
      acc.month_total_tokens += s.month_total_tokens
      acc.last1h_total_tokens += s.last1h_total_tokens
      return acc
    },
    { today_cost_usd: 0, today_total_tokens: 0, month_cost_usd: 0, month_total_tokens: 0, last1h_total_tokens: 0 }
  )

  // 展志(zz-claude) vs 我(Taieo) 今日对比 —— **Claude 池口径** (usage_events only)，
  // 与 lzz 面板 cost-snapshot.sh 完全一致；分母不掺 Codex/$200 池、deepseek/qwen 等
  // 别的计费池(展志只用 Claude，混入会稀释他的占比)。单查询原子取 claude 总量 + zz
  // 切片，避免「先查总量再查 zz」两步之间有新事件落地导致 mine 短暂为负 / pct >100。
  // 上界 asOfUtc 与上面分桶查询同一快照，保证 mine + zz 恒等于 totals 的 usage_events 部分。
  const zzRows = await timedQuery<mysql.RowDataPacket[]>(
    `SELECT
       COALESCE(SUM(cost_usd), 0) AS claude_total,
       COALESCE(SUM(IF(project = '/home/jiaxu/zz-claude' OR project LIKE '/home/jiaxu/zz-claude/%', cost_usd, 0)), 0) AS zz_cost
     FROM usage_events
     WHERE ts >= ? AND ts < ?`,
    [todayUtc, asOfUtc],
  )
  const claudeTotal = toNumber(zzRows[0]?.claude_total)
  const zzCost = toNumber(zzRows[0]?.zz_cost)
  const mineCost = Math.max(0, claudeTotal - zzCost)
  const zhanzhi = {
    today_cost_usd: zzCost,
    mine_cost: mineCost,
    pct_of_total: claudeTotal > 0 ? Math.round((zzCost / claudeTotal) * 1000) / 10 : null,
    pct_mine_of_total: claudeTotal > 0 ? Math.round((mineCost / claudeTotal) * 1000) / 10 : null,
  }

  // as_of = 快照上界本身，不是响应返回时刻（后者会晚于数据截止点）
  return { as_of: asOfUtc.replace(" ", "T") + "Z", systems, totals, zhanzhi }
}

export interface BreakdownPoint {
  hour_utc: string
  system: SystemName
  model: string
  total_tokens: number
  cost_usd: number
}

export type Provider = "claude" | "codex"

export interface ModelUsage {
  provider: Provider
  model: string
  output_today: number
  total_today: number
  cost_today: number
  output_weekly: number
  total_weekly: number
  cost_weekly: number
  threads_today: number
  threads_weekly: number
}

export interface ProductGroup {
  provider: Provider
  models: ModelUsage[]
  cost_today: number
  cost_weekly: number
  total_today: number
  total_weekly: number
}

export interface RateLimitData {
  as_of: string
  groups: ProductGroup[]
}

type ClaudeTier = "fable" | "opus" | "sonnet" | "haiku"

function classifyTier(model: string): ClaudeTier {
  if (model.includes("fable")) return "fable"
  if (model.includes("opus")) return "opus"
  if (model.includes("haiku")) return "haiku"
  return "sonnet"
}

function getOrCreateClaudeTierUsage(byTier: Map<ClaudeTier, ModelUsage>, tier: ClaudeTier): ModelUsage {
  const existing = byTier.get(tier)
  if (existing) return existing

  const usage: ModelUsage = {
    provider: "claude",
    model: tier,
    output_today: 0,
    total_today: 0,
    cost_today: 0,
    output_weekly: 0,
    total_weekly: 0,
    cost_weekly: 0,
    threads_today: 0,
    threads_weekly: 0,
  }
  byTier.set(tier, usage)
  return usage
}

/** Claude 的「本周」从 weeklyResetUtc() 起算; Codex 仍按它自己的重置点 */
export async function getRateLimitUsage(): Promise<RateLimitData> {
  const todayUtc = beijingTodayUtc().toISOString().slice(0, 19).replace("T", " ")
  const resetUtc = weeklyResetUtc().toISOString().slice(0, 19).replace("T", " ")
  const rows = await timedQuery<mysql.RowDataPacket[]>(
    `
    SELECT
      model,
      SUM(CASE WHEN ts >= ? THEN output_tokens ELSE 0 END) AS out_today,
      SUM(CASE WHEN ts >= ? THEN output_tokens ELSE 0 END) AS out_weekly,
      SUM(CASE WHEN ts >= ?
               THEN input_tokens + output_tokens + cache_read_tokens + cache_create_tokens
               ELSE 0 END) AS total_today,
      SUM(CASE WHEN ts >= ?
               THEN input_tokens + output_tokens + cache_read_tokens + cache_create_tokens
               ELSE 0 END) AS total_weekly,
      SUM(CASE WHEN ts >= ? THEN cost_usd ELSE 0 END) AS cost_today,
      SUM(CASE WHEN ts >= ? THEN cost_usd ELSE 0 END) AS cost_weekly
    FROM usage_events
    WHERE ts >= LEAST(?, ?)
    GROUP BY model
    `,
    [todayUtc, resetUtc, todayUtc, resetUtc, todayUtc, resetUtc, resetUtc, todayUtc],
  )

  // Aggregate Claude models by tier
  const byTier = new Map<ClaudeTier, ModelUsage>()
  for (const r of rows) {
    const tier = classifyTier(String(r.model))
    const usage = getOrCreateClaudeTierUsage(byTier, tier)
    usage.output_today += toNumber(r.out_today)
    usage.output_weekly += toNumber(r.out_weekly)
    usage.total_today += toNumber(r.total_today)
    usage.total_weekly += toNumber(r.total_weekly)
    usage.cost_today += toNumber(r.cost_today)
    usage.cost_weekly += toNumber(r.cost_weekly)
  }

  // Claude Code headless 调用已经由 MySQL usage_events 覆盖（watcher 从
  // ~/.claude/sessions jsonl 按 cwd 归类并按 Anthropic API rate 算 cost_usd），
  // 不要再从 tracer JSONL 追加一次——那会把 quant-flow 容器内每次 claude -p 算两遍。

  const ALL_TIERS: ClaudeTier[] = ["fable", "opus", "sonnet", "haiku"]
  const claudeModels: ModelUsage[] = ALL_TIERS.map(
    (t) => byTier.get(t) ?? {
      provider: "claude", model: t,
      output_today: 0, output_weekly: 0, total_today: 0, total_weekly: 0,
      cost_today: 0, cost_weekly: 0, threads_today: 0, threads_weekly: 0,
    }
  )

  // Codex models from SQLite
  const codexModels = getCodexModels()

  const sum = (arr: ModelUsage[], key: keyof ModelUsage) =>
    arr.reduce((s, m) => s + (m[key] as number), 0)

  const groups: ProductGroup[] = [
    {
      provider: "claude",
      models: claudeModels,
      cost_today: sum(claudeModels, "cost_today"),
      cost_weekly: sum(claudeModels, "cost_weekly"),
      total_today: sum(claudeModels, "total_today"),
      total_weekly: sum(claudeModels, "total_weekly"),
    },
  ]

  if (codexModels.length > 0) {
    groups.push({
      provider: "codex",
      models: codexModels,
      cost_today: sum(codexModels, "cost_today"),
      cost_weekly: sum(codexModels, "cost_weekly"),
      total_today: sum(codexModels, "total_today"),
      total_weekly: sum(codexModels, "total_weekly"),
    })
  }

  return { as_of: new Date().toISOString(), groups }
}

// OpenAI pricing per million tokens (from OpenRouter 2026-04)
const OPENAI_PRICING: Record<string, { input: number; cached: number; output: number }> = {
  "gpt-5.4": { input: 2.50, cached: 1.25, output: 15.00 },
  "gpt-5.3": { input: 1.00, cached: 0.50, output: 4.00 },
  "gpt-4.1": { input: 2.00, cached: 0.50, output: 8.00 },
  "o3":      { input: 2.00, cached: 1.00, output: 8.00 },
  "o4-mini": { input: 1.10, cached: 0.275, output: 4.40 },
}
const DEFAULT_PRICING = { input: 2.50, cached: 1.25, output: 10.00 }

interface CodexSessionTokens {
  id: string // thread id —— 跨源去重用
  model: string
  input_tokens: number
  cached_input_tokens: number
  output_tokens: number
  total_tokens: number
  created_at: number // unix epoch
  cwd: string
}

function computeCodexCost(model: string, input: number, cached: number, output: number): number {
  const p = OPENAI_PRICING[model] ?? DEFAULT_PRICING
  const uncached = Math.max(0, input - cached)
  return (uncached * p.input + cached * p.cached + output * p.output) / 1_000_000
}

/**
 * 读取自 min(Claude weekly, Codex weekly, 本月 1 号 00:00) 以来所有 Codex session 的 token 明细。
 * RateLimitCard Codex 桶按 codex weekly 聚合、quant-flow 桶要到月初 — 所以取三者最早,
 * 调用方再按自己窗口过滤。
 * 返回按 session 粒度的数组；调用方可按 cwd / model / ts 自行聚合。
 */
interface CodexSource { dbPath: string; sessionsDir: string }

/** Codex 数据源列表：home 本地 + 可选远端(公司 MBP rsync 上来的 ~/.codex 副本)。
 * CODEX_REMOTE_DIRS = JSON [{"dir":"/data/codex-mbp"}]，dir 下需有 state_5.sqlite + sessions/。
 * 同一 OpenAI 账号 → 各源 session 直接 concat 进同一配额组(merge)。不设时仅 home(向后兼容)。*/
function codexSources(): CodexSource[] {
  const home = process.env.HOME || "/home/jiaxu"
  const sources: CodexSource[] = [{
    dbPath: process.env.CODEX_DB_PATH || path.join(home, ".codex/state_5.sqlite"),
    sessionsDir: process.env.CODEX_SESSIONS_PATH || path.join(home, ".codex/sessions"),
  }]
  const raw = (process.env.CODEX_REMOTE_DIRS || "").trim()
  if (raw) {
    try {
      for (const item of JSON.parse(raw)) {
        const dir = item && item.dir ? String(item.dir) : ""
        if (dir) sources.push({
          dbPath: path.join(dir, "state_5.sqlite"),
          sessionsDir: path.join(dir, "sessions"),
        })
      }
    } catch { /* 配置坏忽略，至少 home 源仍可用 */ }
  }
  return sources
}

/** 从单个 Codex 源读 session 明细。tmpTag 区分各源的 sqlite 临时副本，避免并发覆盖。
 * 整个读取 try/catch 兜底返回 []——单源损坏(如 MBP sqlite rsync 撕裂)不拖垮其它源。*/
function readCodexSessionsFrom(src: CodexSource, tmpTag: string, sinceEpoch: number): CodexSessionTokens[] {
  interface ThreadRow { id: string; model: string; created_at: number; tokens_used: number }
  let threads: ThreadRow[] = []
  let tmpDir: string | null = null
  let db: Database.Database | null = null
  try {
    // 每次调用使用独立私有临时目录，杜绝多进程/并发请求互相覆盖或误删 sqlite 副本
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `codex_state_${tmpTag}_`))
    const tmpBase = path.join(tmpDir, "state.sqlite")
    fs.copyFileSync(src.dbPath, tmpBase)
    const walSrc = src.dbPath + "-wal"
    const shmSrc = src.dbPath + "-shm"
    if (fs.existsSync(walSrc)) fs.copyFileSync(walSrc, tmpBase + "-wal")
    if (fs.existsSync(shmSrc)) fs.copyFileSync(shmSrc, tmpBase + "-shm")
    db = new Database(tmpBase, { readonly: true })
    threads = db.prepare(
      `SELECT id, COALESCE(model,'unknown') AS model, created_at, tokens_used
       FROM threads WHERE created_at >= ? ORDER BY created_at`
    ).all(sinceEpoch) as ThreadRow[]
  } catch {
    return []
  } finally {
    try { db?.close() } catch {}
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
    }
  }

  if (threads.length === 0) return []

  const sessions: CodexSessionTokens[] = []
  for (const t of threads) {
    const detail = parseCodexJsonl(src.sessionsDir, t)
    if (detail) {
      sessions.push(detail)
    } else {
      // SQLite fallback: 无 cwd / 无 input/output 拆分 — cwd 留空，后续 cwd 过滤会落到"全局"
      // 跳过流产的 session（JSONL 只写了 header 就退出，SQLite 里 model=NULL、tokens_used=0）
      // —— 否则 COALESCE(model,'unknown') 会在首页造一行 tokens 全 0 的 "unknown" 幽灵桶
      if (t.tokens_used === 0) continue
      sessions.push({
        id: t.id,
        model: t.model,
        input_tokens: t.tokens_used,
        cached_input_tokens: 0,
        output_tokens: 0,
        total_tokens: t.tokens_used,
        created_at: t.created_at,
        cwd: "",
      })
    }
  }
  return sessions
}

function listCodexSessions(): CodexSessionTokens[] {
  const weeklyEpoch = Math.floor(weeklyResetUtc().getTime() / 1000)
  const codexWeeklyEpoch = Math.floor(codexWeeklyResetUtc().getTime() / 1000)
  const monthEpoch = Math.floor(beijingMonthStartUtc().getTime() / 1000)
  const sinceEpoch = Math.min(weeklyEpoch, codexWeeklyEpoch, monthEpoch)

  // 各源 thread id 跨机天然不重(session 只在一台机器跑)，但仍按 id 去重兜底：
  // 防误配同一目录两次 / home 数据被拷进 MBP 副本等情况下的双计(Codex review 2026-06-03)。
  const out: CodexSessionTokens[] = []
  const seen = new Set<string>()
  codexSources().forEach((src, i) => {
    for (const s of readCodexSessionsFrom(src, String(i), sinceEpoch)) {
      if (s.id && seen.has(s.id)) continue
      if (s.id) seen.add(s.id)
      out.push(s)
    }
  })
  return out
}

/**
 * Aggregate Codex sessions by model for RateLimitCard (全局,不按 cwd 过滤).
 * weekly 窗口用 Codex 自己的重置点(codexWeeklyResetUtc),不跟 Claude 的周日 11:00。
 */
function getCodexModels(): ModelUsage[] {
  const todayEpoch = Math.floor(beijingTodayUtc().getTime() / 1000)
  const codexWeeklyEpoch = Math.floor(codexWeeklyResetUtc().getTime() / 1000)
  const sessions = listCodexSessions()
  if (sessions.length === 0) return []

  const byModel = new Map<string, ModelUsage>()
  for (const s of sessions) {
    const isToday = s.created_at >= todayEpoch
    const isWeekly = s.created_at >= codexWeeklyEpoch
    const cost = computeCodexCost(s.model, s.input_tokens, s.cached_input_tokens, s.output_tokens)
    const existing = byModel.get(s.model)
    if (existing) {
      if (isWeekly) {
        existing.output_weekly += s.output_tokens
        existing.total_weekly += s.total_tokens
        existing.cost_weekly += cost
        existing.threads_weekly += 1
      }
      if (isToday) {
        existing.output_today += s.output_tokens
        existing.total_today += s.total_tokens
        existing.cost_today += cost
        existing.threads_today += 1
      }
    } else {
      byModel.set(s.model, {
        provider: "codex",
        model: s.model,
        output_today: isToday ? s.output_tokens : 0,
        total_today: isToday ? s.total_tokens : 0,
        cost_today: isToday ? cost : 0,
        output_weekly: isWeekly ? s.output_tokens : 0,
        total_weekly: isWeekly ? s.total_tokens : 0,
        cost_weekly: isWeekly ? cost : 0,
        threads_today: isToday ? 1 : 0,
        threads_weekly: isWeekly ? 1 : 0,
      })
    }
  }
  // 如果某个 model 今日有活动但 weekly 窗口外,仍需保留；若完全没有(既非 today 也非 weekly),仍进 map —
  // 因为 Map 已经按 byModel.set 保证至少该 session 存在过。这里不再清理空记录,保持 key 稳定。
  return Array.from(byModel.values())
}

/**
 * Codex session 中 cwd 匹配 cwdPrefix 的子集,聚合成 TokenCard 桶需要的字段。
 * 用于 quant-flow 桶（cwdPrefix="/app"）把容器内 Codex 调用汇总进 jiaxu-portal 首页卡片。
 * 注意：last1h 用 session.created_at 粗略近似（缺 per-message 时间粒度）。
 */
function codexBucketByCwdPrefix(cwdPrefix: string): BucketUsageSummary {
  const nowMs = Date.now()
  const todayEpoch = Math.floor(beijingTodayUtc().getTime() / 1000)
  const monthEpoch = Math.floor(beijingMonthStartUtc().getTime() / 1000)
  const hourAgoEpoch = Math.floor((nowMs - 3600_000) / 1000)

  // segment-aware: "/app" 不应匹配 /app2 或 /application,和 watcher.py 规则保持一致
  const sessions = listCodexSessions().filter(
    (s) => s.cwd === cwdPrefix || s.cwd.startsWith(cwdPrefix + "/"),
  )
  if (sessions.length === 0) return emptyBucketUsageSummary()

  const acc = emptyBucketUsageSummary()
  let maxTs = 0
  for (const s of sessions) {
    const cost = computeCodexCost(s.model, s.input_tokens, s.cached_input_tokens, s.output_tokens)
    if (s.created_at >= monthEpoch) {
      acc.month_cost_usd += cost
      acc.month_total_tokens += s.total_tokens
    }
    if (s.created_at >= todayEpoch) {
      acc.today_input += s.input_tokens
      acc.today_output += s.output_tokens
      acc.today_cost_usd += cost
      acc.today_total_tokens += s.total_tokens
    }
    if (s.created_at >= hourAgoEpoch) {
      acc.last1h_cost_usd += cost
      acc.last1h_total_tokens += s.total_tokens
    }
    if (s.created_at > maxTs) maxTs = s.created_at
  }
  acc.last_event_ts = maxTs > 0 ? new Date(maxTs * 1000).toISOString() : null
  return acc
}

/** 大 JSONL 只读头尾两个窗口，不把整个文件搬进内存。
 * 本月单个 rollout 已到 349MB，全读 + split("\n") 会占住 Node 单线程好几秒——
 * portal 同时兼做 service-proxy，事件循环一堵，全站请求跟着卡（2026-08-15 定位）。
 * 窗口边界可能切断某行，调用方按行 JSON.parse + try/catch skip，天然安全。 */
function readHeadTail(
  filePath: string,
  size: number,
  headBytes: number,
  tailBytes: number,
): { head: string; tail: string } {
  const fd = fs.openSync(filePath, "r")
  try {
    const hLen = Math.min(headBytes, size)
    const hBuf = Buffer.alloc(hLen)
    const hRead = hLen > 0 ? fs.readSync(fd, hBuf, 0, hLen, 0) : 0

    const tStart = Math.max(hLen, size - tailBytes)
    const tLen = size - tStart
    let tail = ""
    if (tLen > 0) {
      const tBuf = Buffer.alloc(tLen)
      const tRead = fs.readSync(fd, tBuf, 0, tLen, tStart)
      tail = tBuf.subarray(0, tRead).toString("utf-8")
    }
    return { head: hBuf.subarray(0, hRead).toString("utf-8"), tail }
  } finally {
    fs.closeSync(fd)
  }
}

/** 超过这个大小才走头尾窗口；以下沿用全读，行为与改造前逐字节一致。 */
const CODEX_JSONL_BIG_BYTES = 8 * 1024 * 1024

/** Parse the last token_count event + session_meta cwd from a Codex JSONL session file */
function parseCodexJsonl(sessionsDir: string, thread: { id: string; created_at: number }): CodexSessionTokens | null {
  try {
    // JSONL path: sessions/YYYY/MM/DD/rollout-*-{thread_id}.jsonl
    const bjDate = new Date(thread.created_at * 1000 + 8 * 3600_000)
    const y = String(bjDate.getUTCFullYear())
    const m = String(bjDate.getUTCMonth() + 1).padStart(2, "0")
    const d = String(bjDate.getUTCDate()).padStart(2, "0")
    const dayDir = path.join(sessionsDir, y, m, d)

    if (!fs.existsSync(dayDir)) return null

    const files = fs.readdirSync(dayDir).filter((f) => f.includes(thread.id) && f.endsWith(".jsonl"))
    if (files.length === 0) return null

    const filePath = path.join(dayDir, files[0])
    const size = fs.statSync(filePath).size

    // 大文件先试头尾窗口；窗口里没扫到 token_count 就回退全读——宁可慢也不少算 token。
    // 唯一语义差异：model 取「最后一个 turn_context」，若它恰好落在头尾窗口之间的中段，
    // 会退到头部那次的值。token 数不受影响（token_count 是累计值，必在尾部）。
    if (size > CODEX_JSONL_BIG_BYTES) {
      const { head, tail } = readHeadTail(filePath, size, 256 * 1024, CODEX_JSONL_BIG_BYTES)
      const windowed = scanCodexLines([...head.split("\n"), ...tail.split("\n")].filter(Boolean), thread)
      if (windowed) return windowed
      // 头尾窗口未命中时按块顺序扫描（单行上限 4 MiB），避免对百 MB JSONL 做整文件 readFileSync 撑爆堆内存
      return scanCodexFileChunked(filePath, thread)
    }

    const content = fs.readFileSync(filePath, "utf-8")
    return scanCodexLines(content.split("\n").filter(Boolean), thread)
  } catch {
    return null
  }
}

const MAX_JSONL_LINE_CHARS = 4 * 1024 * 1024

type UsageTotals = {
  input_tokens: number
  cached_input_tokens: number
  output_tokens: number
  total_tokens: number
}

interface CodexScanState {
  model: string
  cwd: string
  lastUsage: UsageTotals | null
}

function applyCodexEventLine(line: string, state: CodexScanState): void {
  if (!line) return
  if (!line.includes("session_meta") && !line.includes("turn_context") && !line.includes("token_count")) {
    return
  }
  try {
    const evt = JSON.parse(line)
    if (evt.type === "session_meta" && evt.payload?.cwd) {
      state.cwd = String(evt.payload.cwd)
    }
    if (evt.type === "turn_context" && evt.payload?.model) {
      state.model = evt.payload.model
    }
    if (evt.type === "event_msg" && evt.payload?.type === "token_count" && evt.payload?.info?.total_token_usage) {
      const u = evt.payload.info.total_token_usage
      state.lastUsage = {
        input_tokens: u.input_tokens ?? 0,
        cached_input_tokens: u.cached_input_tokens ?? 0,
        output_tokens: (u.output_tokens ?? 0) + (u.reasoning_output_tokens ?? 0),
        total_tokens: u.total_tokens ?? 0,
      }
    }
  } catch { /* skip malformed line */ }
}

function scanCodexFileChunked(
  filePath: string,
  thread: { id: string; created_at: number },
): CodexSessionTokens | null {
  let fd: number | null = null
  try {
    fd = fs.openSync(filePath, "r")
    const buf = Buffer.alloc(256 * 1024)
    const decoder = new StringDecoder("utf8")
    const state: CodexScanState = { model: "unknown", cwd: "", lastUsage: null }
    let carry = ""
    let skipUntilNewline = false

    const feed = (chunk: string) => {
      let start = 0
      while (true) {
        const nl = chunk.indexOf("\n", start)
        if (nl < 0) {
          if (!skipUntilNewline) {
            const rem = chunk.slice(start)
            if (carry.length + rem.length > MAX_JSONL_LINE_CHARS) {
              carry = ""
              skipUntilNewline = true
            } else {
              carry += rem
            }
          }
          break
        }
        if (skipUntilNewline) {
          skipUntilNewline = false
          carry = ""
        } else {
          const lineLen = carry.length + (nl - start)
          if (lineLen <= MAX_JSONL_LINE_CHARS) {
            applyCodexEventLine(carry + chunk.slice(start, nl), state)
          }
          carry = ""
        }
        start = nl + 1
      }
    }

    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (n <= 0) break
      feed(decoder.write(buf.subarray(0, n)))
    }
    const tail = decoder.end()
    if (tail) feed(tail)
    if (!skipUntilNewline && carry && carry.length <= MAX_JSONL_LINE_CHARS) {
      applyCodexEventLine(carry, state)
    }
    if (!state.lastUsage) return null
    return { id: thread.id, model: state.model, ...state.lastUsage, created_at: thread.created_at, cwd: state.cwd }
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

/** 按出现顺序扫 JSONL 行：cwd 取 session_meta，model 与 token_count 取最后一次出现。 */
function scanCodexLines(
  lines: string[],
  thread: { id: string; created_at: number },
): CodexSessionTokens | null {
  try {
    const state: CodexScanState = { model: "unknown", cwd: "", lastUsage: null }
    for (const line of lines) {
      applyCodexEventLine(line, state)
    }
    if (!state.lastUsage) return null
    return { id: thread.id, model: state.model, ...state.lastUsage, created_at: thread.created_at, cwd: state.cwd }
  } catch {
    return null
  }
}

export async function getUsageBreakdown(hours = 24): Promise<BreakdownPoint[]> {
  const rows = await timedQuery<mysql.RowDataPacket[]>(
    `
    SELECT
      DATE_FORMAT(DATE_ADD(ts, INTERVAL -MINUTE(ts) MINUTE), '%Y-%m-%dT%H:00:00Z') AS hour_utc,
      -- SYSTEM 是 MySQL 8 保留字，别名不加反引号整条 SQL 解析失败（本接口 2026-04 建起就一直 503）
      CASE WHEN host = 'home' THEN system_name WHEN host = 'gaming' THEN 'gaming' ELSE 'mbp' END AS \`system\`,
      model,
      SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens) AS total_tokens,
      SUM(cost_usd) AS cost_usd
    FROM usage_events
    WHERE ts >= UTC_TIMESTAMP() - INTERVAL ? HOUR
    GROUP BY hour_utc, \`system\`, model
    ORDER BY hour_utc ASC
    `,
    [hours]
  )
  return rows.map((r) => ({
    hour_utc: String(r.hour_utc),
    system: r.system as SystemName,
    model: String(r.model),
    total_tokens: Number(r.total_tokens || 0),
    cost_usd: Number(r.cost_usd || 0),
  }))
}
