"use client"

import { useEffect, useState, type ReactNode } from "react"
import { Gauge, Zap, Sparkles, Cpu, Bot, ChevronDown } from "lucide-react"
import { cn } from "@/lib/utils"
import {
  ageWithDrift,
  fmtCountdown,
  fmtResetClock,
  isRolledOver,
  limitLabel,
  limitUsd,
  sortLimits,
  QUOTA_STALE_MS,
  type ClaudeQuota,
  type QuotaLimit,
} from "@/lib/claude-quota-pure"
import {
  agyBucketView,
  agyGroupLabel,
  agyWindowLabel,
  fmtAgyUsed,
  sortAgyBuckets,
  AGY_STALE_MS,
  type AgyBucket,
  type AgyQuota,
} from "@/lib/agy-quota-pure"
import {
  compareRows,
  fmtTok,
  quotaWindowUsage,
  rolledWindows,
  tokensTitle,
  AGY_USAGE_STALE_MS,
  type AgyCompareRow,
  type AgyTokens,
  type AgyUsage,
  type AgyWindowKey,
} from "@/lib/agy-usage-pure"

type Provider = "claude" | "codex"

interface ModelUsage {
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

interface ProductGroup {
  provider: Provider
  models: ModelUsage[]
  cost_today: number
  cost_weekly: number
  total_today: number
  total_weekly: number
}

interface RateLimitData {
  as_of: string
  groups: ProductGroup[]
  /** Max 官方配额帧(宿主 5min 采样); 缺失/陈旧由 ok/stale 如实带出 */
  claude_quota?: ClaudeQuota
  /** Antigravity(agy) 官方额度帧(宿主 10min 采样); 缺失/陈旧/最近一次失败由 ok/stale/last_error 如实带出 */
  agy_quota?: AgyQuota
  /** Antigravity(agy) token 用量快照(宿主 5min 合并家服 / MBP / 电竞房); 缺失/陈旧由 ok/stale 带出 */
  agy_usage?: AgyUsage
}

const MODEL_META: Record<string, { name: string; icon: typeof Zap; tone: string }> = {
  fable:      { name: "Fable",     icon: Sparkles, tone: "from-amber-500/15 to-amber-500/0 border-amber-500/25" },
  opus:       { name: "Opus",      icon: Sparkles, tone: "from-violet-500/15 to-violet-500/0 border-violet-500/25" },
  sonnet:     { name: "Sonnet",    icon: Zap,      tone: "from-blue-500/15 to-blue-500/0 border-blue-500/25" },
  haiku:      { name: "Haiku",     icon: Cpu,      tone: "from-teal-500/15 to-teal-500/0 border-teal-500/25" },
  "gpt-5.4":  { name: "GPT-5.4",  icon: Bot,      tone: "from-emerald-500/15 to-emerald-500/0 border-emerald-500/25" },
  "gpt-5.3":  { name: "GPT-5.3",  icon: Bot,      tone: "from-lime-500/15 to-lime-500/0 border-lime-500/25" },
  "gpt-4.1":  { name: "GPT-4.1",  icon: Bot,      tone: "from-green-500/15 to-green-500/0 border-green-500/25" },
  "o3":       { name: "o3",        icon: Bot,      tone: "from-cyan-500/15 to-cyan-500/0 border-cyan-500/25" },
  "o4-mini":  { name: "o4-mini",   icon: Bot,      tone: "from-sky-500/15 to-sky-500/0 border-sky-500/25" },
}

const PROVIDER_META: Record<Provider, { label: string; accent: string }> = {
  claude: { label: "Claude", accent: "text-violet-400" },
  codex:  { label: "Codex",  accent: "text-emerald-400" },
}

const DEFAULT_META = { name: "Unknown", icon: Bot, tone: "from-zinc-500/15 to-zinc-500/0 border-zinc-500/25" }

function fmtTokens(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B"
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M"
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K"
  return String(n)
}

function fmtCost(n: number): string {
  if (n >= 100) return "$" + n.toFixed(0)
  if (n >= 10) return "$" + n.toFixed(1)
  return "$" + n.toFixed(2)
}

function ageLabel(s: number): string {
  if (s < 60) return "刚刚"
  const m = Math.round(s / 60)
  if (m < 60) return `${m} 分钟前`
  return `${(s / 3600).toFixed(1)} 小时前`
}

function utilizationTone(u: number | null): string {
  if (u === null) return "bg-zinc-600"
  if (u >= 90) return "bg-red-500"
  if (u >= 70) return "bg-amber-500"
  return "bg-violet-500"
}

function QuotaBar({ limit, quota, now }: { limit: QuotaLimit; quota: Extract<ClaudeQuota, { ok: true }>; now: number }) {
  const label = limitLabel(limit)
  // 帧最多 5 分钟旧: 窗口已翻转而下一帧未到, 帧里的 % 是上一窗口的, 不能画成当前
  const rolled = isRolledOver(limit.resets_at, now)
  const u = rolled ? null : limit.percent
  const { usd, by_model } = limitUsd(limit, quota)
  const usdTitle = Object.entries(by_model)
    .sort((a, b) => b[1] - a[1])
    .map(([m, v]) => `${m.replace(/^claude-/, "")} ${fmtCost(v)}`)
    .join(" · ")
  const weekly = limit.group === "weekly" || limit.kind.startsWith("weekly")
  return (
    <div className="flex items-center gap-2 text-xs sm:gap-3">
      <span className={cn("w-24 flex-shrink-0 truncate", limit.is_active ? "text-zinc-200" : "text-zinc-400")} title={`官方 kind=${limit.kind}${limit.is_active ? " · 当前生效" : ""}`}>
        {label}
      </span>
      <div
        className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-zinc-800"
        role="progressbar"
        aria-label={`${label} 官方配额已用`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={u ?? undefined}
        aria-valuetext={u === null ? "未知" : `${u}%`}
      >
        <div className={cn("h-full rounded-full", utilizationTone(u))} style={{ width: `${u ?? 0}%` }} />
      </div>
      <span className="w-10 flex-shrink-0 text-right font-mono tabular-nums text-zinc-100">
        {u === null ? "—" : `${u}%`}
      </span>
      <span
        className="flex-shrink-0 whitespace-nowrap text-right tabular-nums text-zinc-500"
        title={limit.resets_at ? `官方 resets_at(UTC): ${limit.resets_at}` : undefined}
      >
        {rolled ? (
          <>已重置<span className="text-zinc-600"> · 等下次采样</span></>
        ) : (
          <>
            重置 {fmtCountdown(limit.resets_at, now)}
            {limit.resets_at && <span className="hidden text-zinc-600 sm:inline"> · {fmtResetClock(limit.resets_at, weekly)}</span>}
          </>
        )}
      </span>
      <span
        className="hidden w-24 flex-shrink-0 whitespace-nowrap text-right font-mono tabular-nums text-zinc-500 sm:inline"
        title={
          quota.db_error
            ? `采样器查 MySQL 失败: ${quota.db_error}`
            : usdTitle
              ? `同窗口内按 API 标价折算: ${usdTitle}`
              : "同窗口内按 API 标价折算"
        }
      >
        {usd === null ? (quota.db_error ? "折算 —" : "") : `折算 ${fmtCost(usd)}`}
      </span>
    </div>
  )
}

/**
 * Max 官方配额(与 Claude Code /usage 同源). 与下面各模型 tile 的 $ 是两套口径:
 * tile 的 $ = API 标价折算(Fable 5.1 cache read $0.25 会显得"没用多少"), 这里才是订阅真正扣的.
 * 故意放在折叠区外面 —— 折叠 tile 也要一眼看到配额.
 */
function OfficialQuota({ quota, now, fetchedAt }: { quota: ClaudeQuota | undefined; now: number; fetchedAt: number }) {
  if (!quota || now === 0 || fetchedAt === 0) return null
  if (!quota.ok) {
    return (
      <div className="border-t border-zinc-800/60 px-4 py-2 text-xs text-amber-400">
        Max 官方配额不可用: {quota.error}
        {quota.age_seconds !== null && (
          <span className="text-zinc-600">（采样 {ageLabel(ageWithDrift(quota.age_seconds, fetchedAt, now))}）</span>
        )}
      </div>
    )
  }
  // 服务端算的 age 冻在最后一次成功拉取; 这里按本机时钟继续走, 轮询断了也不会一直显示"刚刚"
  const age = ageWithDrift(quota.age_seconds, fetchedAt, now)
  const stale = quota.stale || age * 1000 > QUOTA_STALE_MS
  // 2026-10-31 起官方不再给 session 条(疑似 Ultra 取消 5h 限额); 明示是官方没给, 不是这边漏画.
  // 放在标题紧后面: 副标题很长且 truncate, 放末尾手机上第一个被截掉
  const noSession = !quota.limits.some((l) => l.kind === "session")
  const subtitle = "与 /usage 同源 · 5min 采样 · 「折算 $」= 同窗 API 标价折算"
  return (
    <div className="border-t border-zinc-800/60 px-4 py-3">
      <div className="mb-2 flex items-center justify-between gap-2 text-xs">
        <span className="min-w-0 truncate text-zinc-400" title={noSession ? `官方未返回 5h 窗 · ${subtitle}` : subtitle}>
          Max 官方配额
          {noSession && <span className="text-zinc-500"> · 官方未返回 5h 窗</span>}
          <span className="text-zinc-600"> · {subtitle}</span>
        </span>
        <span className={cn("flex-shrink-0", stale ? "text-amber-400" : "text-zinc-600")} title={`采样帧 ts(UTC): ${quota.sampled_at}`}>
          采样 {ageLabel(age)}
          {stale && " · 已陈旧"}
        </span>
      </div>
      {quota.limits_note && <div className="mb-1.5 text-xs text-amber-400">{quota.limits_note}</div>}
      <div className="flex flex-col gap-1.5">
        {sortLimits(quota.limits).map((l) => (
          <QuotaBar key={`${l.kind}:${l.scope_model ?? ""}`} limit={l} quota={quota} now={now} />
        ))}
      </div>
    </div>
  )
}

function AgyQuotaBar({ bucket, group, now, used }: { bucket: AgyBucket; group: string; now: number; used: AgyTokens | null }) {
  const label = agyWindowLabel(bucket)
  const v = agyBucketView(bucket, now)
  // 窗口已翻转而下一帧未到: 窗内 token 也是上一个窗口的, 不画
  const windowTokens = isRolledOver(bucket.resets_at, now) ? null : used
  return (
    <div className="flex items-center gap-2 text-xs sm:gap-3">
      <span className="w-24 flex-shrink-0 truncate text-zinc-300" title={`官方面板: ${bucket.label}`}>
        {label}
      </span>
      <div
        className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-zinc-800"
        role="progressbar"
        aria-label={`Antigravity ${group} ${label} 官方额度已用`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={v.used ?? undefined}
        aria-valuetext={v.used === null ? "未知" : fmtAgyUsed(v.used)}
      >
        <div className={cn("h-full rounded-full", utilizationTone(v.used))} style={{ width: `${v.used ?? 0}%` }} />
      </div>
      <span
        className="w-10 flex-shrink-0 text-right font-mono tabular-nums text-zinc-100"
        title={bucket.remaining_pct === null ? undefined : `官方面板: 剩余 ${bucket.remaining_pct}%`}
      >
        {fmtAgyUsed(v.used)}
      </span>
      <span
        className={cn("flex-shrink-0 whitespace-nowrap text-right tabular-nums", v.tone === "bad" ? "text-red-400" : "text-zinc-500")}
        title={[bucket.status_text, bucket.resets_at && `推算重置时刻(UTC, ±1 分钟): ${bucket.resets_at}`].filter(Boolean).join(" · ") || undefined}
      >
        {v.status}
        {v.detail && <span className="hidden text-zinc-600 sm:inline"> · {v.detail}</span>}
      </span>
      <span
        className="hidden w-24 flex-shrink-0 whitespace-nowrap text-right font-mono tabular-nums text-zinc-500 sm:inline"
        title={windowTokens ? `本窗口内三台机器合计(窗口起点由重置时刻反推, 估算): ${tokensTitle(windowTokens)}` : undefined}
      >
        {windowTokens ? `窗内 ≈${fmtTok(windowTokens.total)}` : ""}
      </span>
    </div>
  )
}

const AGY_WINDOWS: { key: AgyWindowKey; label: string }[] = [
  { key: "today", label: "今日" },
  { key: "d7", label: "近 7 天" },
  { key: "month", label: "本月" },
]

function TokCell({ t, className }: { t: AgyTokens | null; className?: string }) {
  return (
    <td className={cn("py-0.5 pl-2 text-right font-mono tabular-nums", t ? "text-zinc-300" : "text-zinc-700", className)} title={t ? tokensTitle(t) : undefined}>
      {t ? fmtTok(t.total) : "—"}
    </td>
  )
}

function BreakdownTable({ title, rows, note }: { title: string; rows: AgyCompareRow[]; note?: (name: string) => ReactNode }) {
  if (rows.length === 0) return null
  return (
    <table className="w-full table-fixed text-xs">
      <thead>
        <tr className="text-zinc-600">
          <th className="py-0.5 text-left font-normal">{title}</th>
          {AGY_WINDOWS.map((w) => (
            <th key={w.key} className="w-16 py-0.5 pl-2 text-right font-normal sm:w-20">{w.label}</th>
          ))}
          <th className="hidden w-20 py-0.5 pl-2 text-right font-normal sm:table-cell" title="本月输出(含思考)">本月输出</th>
          <th className="hidden w-16 py-0.5 pl-2 text-right font-normal sm:table-cell" title="本月生成次数">本月次数</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          // 合并行单独成键, 与同名真实项目不撞(同 compareRows)
          <tr key={(r.rest ? "rest\u0000" : "row\u0000") + r.name} className="border-t border-zinc-800/40">
            <td className={cn("truncate py-0.5", r.rest ? "text-zinc-500" : "text-zinc-300")} title={r.name}>
              {r.name}
              {note?.(r.name)}
            </td>
            <TokCell t={r.today} />
            <TokCell t={r.d7} />
            <TokCell t={r.month} />
            <td className="hidden py-0.5 pl-2 text-right font-mono tabular-nums text-zinc-400 sm:table-cell">
              {r.month ? fmtTok(r.month.output) : "—"}
            </td>
            <td className="hidden py-0.5 pl-2 text-right font-mono tabular-nums text-zinc-400 sm:table-cell">
              {r.month ? r.month.gens : "—"}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/**
 * Antigravity token 用量(三台机器从 agy 会话库本地抽、家服合并). 与上面的额度条是两套口径:
 * 额度条 = 官方 /usage 面板的剩余 %; 这里 = 会话库里逐次生成记下的 token 数.
 */
function AgyUsageBlock({ usage, now, fetchedAt }: { usage: AgyUsage | undefined; now: number; fetchedAt: number }) {
  if (!usage || now === 0 || fetchedAt === 0) return null
  if (!usage.ok) {
    return <div className="border-t border-zinc-800/60 px-4 py-2 text-xs text-amber-400">Antigravity token 用量不可用: {usage.error}</div>
  }
  const age = ageWithDrift(usage.age_seconds, fetchedAt, now)
  const stale = usage.stale || age * 1000 > AGY_USAGE_STALE_MS
  // 快照是北京昨天(上个月)出的、新的还没到: 「今日」「本月」是过去的数, 总览和明细一起置空
  const rolled = rolledWindows(usage, now)
  const hostRows = compareRows(usage.windows, "by_host", rolled)
  const byHost = new Map(hostRows.map((r) => [r.name, r]))
  const machineRows: AgyCompareRow[] = usage.hosts.map(
    (h) => byHost.get(h.host) ?? { name: h.host, rest: false, today: null, d7: null, month: null },
  )
  for (const r of hostRows) if (!usage.hosts.some((h) => h.host === r.name)) machineRows.push(r)
  const hostInfo = new Map(usage.hosts.map((h) => [h.host, h]))
  const unsynced = usage.hosts.filter((h) => !h.ok || h.stale)
  // 抽取疑似失效(有生成却大半抽不出): 数字会停住不动, 琥珀色喊出来
  const suspect = usage.hosts.filter((h) => h.ok && h.extract_suspect)
  // 同步正常但这一帧有库没读成 / 有记录被拒: 不算故障(旧记录照常计入), 灰字提一句
  const partial = usage.hosts.filter((h) => h.ok && !h.stale && !h.extract_suspect && (h.db_errors > 0 || h.invalid_records > 0))
  const subtitle = "家服 + MBP + 电竞房合计 · 读 agy 会话库 · 5min 汇总"
  return (
    <div className="border-t border-zinc-800/60 px-4 py-3">
      <div className="mb-2 flex items-center justify-between gap-2 text-xs">
        <span className="min-w-0 truncate text-zinc-400" title={subtitle}>
          Token 用量<span className="text-zinc-600"> · {subtitle}</span>
        </span>
        <span className={cn("flex-shrink-0", stale ? "text-amber-400" : "text-zinc-600")} title={`快照 ts(UTC): ${usage.generated_at}`}>
          汇总 {ageLabel(age)}
          {stale && " · 已陈旧"}
        </span>
      </div>
      <div className="grid grid-cols-3 gap-2">
        {AGY_WINDOWS.map(({ key, label }) => {
          const t = usage.windows[key].totals
          const isRolled = rolled[key]
          return (
            <div key={key} className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2" title={isRolled ? undefined : tokensTitle(t)}>
              <div className="text-xs text-zinc-500">{label}</div>
              <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-zinc-100">{isRolled ? "—" : fmtTok(t.total)}</div>
              <div className="truncate text-[11px] text-zinc-600">
                {isRolled ? `已${key === "today" ? "翻日" : "跨月"} · 等下次汇总` : (
                  <>
                    {t.gens} 次<span className="hidden sm:inline"> · {t.convs} 会话</span>
                  </>
                )}
              </div>
            </div>
          )
        })}
      </div>
      {unsynced.length > 0 && (
        <div className="mt-2 text-xs">
          {unsynced.map((h) => (
            // 帧能读、只是有段时间没推(MBP 下班断网是常态)用灰色; 帧缺失 / 坏了才用琥珀色
            <div key={h.host} className={h.ok ? "text-zinc-500" : "text-amber-400"}>
              {/* 机器的 age 是相对快照生成时刻的, 先加上快照自己的年龄, 再按本机时钟往前走 */}
              {h.label}: {h.ok ? `${ageLabel(ageWithDrift((h.age_seconds ?? 0) + usage.age_seconds, fetchedAt, now))}同步，之后未同步` : h.error ?? "未同步"}
              {h.ledger_gens > 0 && <span className="text-zinc-600">（已收到的 {h.ledger_gens} 次照常计入）</span>}
            </div>
          ))}
        </div>
      )}
      {suspect.length > 0 && (
        <div className="mt-1 text-xs text-amber-400">
          {suspect.map((h) => (
            <div key={h.host}>
              {h.label}: 最近一次库里有 {h.frame_gens} 次生成，只抽到 {h.frame_records} 条用量——可能 agy 升级改了存储结构，这台的数字会停住
            </div>
          ))}
        </div>
      )}
      {partial.length > 0 && (
        <div className="mt-1 text-xs text-zinc-500">
          {partial.map((h) => (
            <div key={h.host}>
              {h.label}:
              {h.db_errors > 0 && ` 最近一次有 ${h.db_errors} 个会话库没读成`}
              {h.invalid_records > 0 && ` ${h.invalid_records} 条记录不合格已丢弃`}
              <span className="text-zinc-600">（之前读到的照常计入）</span>
            </div>
          ))}
        </div>
      )}
      <details className="mt-2">
        <summary className="cursor-pointer select-none text-xs text-zinc-500 hover:text-zinc-300">按模型 / 机器 / 项目</summary>
        <div className="mt-2 flex flex-col gap-3">
          <BreakdownTable title="模型" rows={compareRows(usage.windows, "by_model", rolled)} />
          <BreakdownTable
            title="机器"
            rows={machineRows}
            note={(name) => {
              const h = hostInfo.get(name)
              return h && h.label !== name ? <span className="text-zinc-600"> {h.label}</span> : null
            }}
          />
          <BreakdownTable title="项目（工作目录）" rows={compareRows(usage.windows, "by_project", rolled)} />
          <p className="text-[11px] leading-relaxed text-zinc-600">
            一次 = 模型的一轮回复（agy 一次调用里每轮各算一次）；token = 输入 + 缓存命中 + 缓存写入 + 输出（含思考），悬停看分量。
            日 / 月按北京时间，近 7 天 = 往回 168 小时。「窗内」= 该组额度窗口内三台合计，窗口起点由官方重置时刻反推，是估算。
            {usage.first_ts && <> 最早一条记录 {usage.first_ts.slice(0, 10)}。</>}
          </p>
        </div>
      </details>
    </div>
  )
}

/**
 * Antigravity CLI(agy)官方额度, 与 agy `/usage` 面板同源. 每个模型组各有 5 小时窗 + 周额度;
 * 官方给的是剩余 %, 这里与上面 Claude 的条统一成「已用 %」. 下面接 token 用量(会话库抽取, 不进 MySQL),
 * 额度条右侧的「窗内」是该窗口内的 token.
 */
function AgySection({ quota, usage, now, fetchedAt }: { quota: AgyQuota | undefined; usage: AgyUsage | undefined; now: number; fetchedAt: number }) {
  if (!quota || now === 0 || fetchedAt === 0) return null
  const age = quota.age_seconds === null ? null : ageWithDrift(quota.age_seconds, fetchedAt, now)
  const stale = quota.stale || (age !== null && age * 1000 > AGY_STALE_MS)
  const subtitle = "与 agy /usage 同源 · 10min 采样 · 已用 % = 100 − 官方剩余"
  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/50">
      <div className="flex items-center justify-between gap-2 px-4 py-3 text-xs">
        <span className="min-w-0 truncate text-zinc-600" title={subtitle}>
          <span className="text-sm font-semibold text-sky-400">Antigravity</span>
          {quota.ok && quota.plan && <span className="text-zinc-400"> · {quota.plan}</span>}
          {" · "}{subtitle}
        </span>
        {age !== null && (
          <span
            className={cn("flex-shrink-0", stale ? "text-amber-400" : "text-zinc-600")}
            title={quota.sampled_at ? `采样帧 ts(UTC): ${quota.sampled_at}` : undefined}
          >
            采样 {ageLabel(age)}
            {stale && " · 已陈旧"}
          </span>
        )}
      </div>
      <div className="border-t border-zinc-800/60 px-4 py-3">
        {!quota.ok ? (
          <div className="text-xs text-amber-400">Antigravity 官方额度不可用: {quota.error}</div>
        ) : (
          <div className="flex flex-col gap-3">
            {quota.last_error && (
              <div className="text-xs text-amber-400">最近一次采样失败，下面是上次成功的数: {quota.last_error}</div>
            )}
            {quota.groups.map((g, gi) => (
              <div key={`${g.name}:${gi}`}>
                <div className="mb-1.5 flex items-baseline gap-2 text-xs">
                  <span className="flex-shrink-0 text-zinc-300">{agyGroupLabel(g.name)}</span>
                  {g.models && <span className="min-w-0 truncate text-zinc-600" title={g.models}>{g.models}</span>}
                </div>
                <div className="flex flex-col gap-1.5">
                  {sortAgyBuckets(g.buckets).map((b, i) => (
                    <AgyQuotaBar
                      key={`${b.window}:${b.label}:${i}`}
                      bucket={b}
                      group={agyGroupLabel(g.name)}
                      now={now}
                      used={quotaWindowUsage(usage, g.name, b.window, b.resets_at)}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      <AgyUsageBlock usage={usage} now={now} fetchedAt={fetchedAt} />
    </div>
  )
}

function ProductSection({ group, quota, now, fetchedAt }: { group: ProductGroup; quota?: ClaudeQuota; now: number; fetchedAt: number }) {
  const [open, setOpen] = useState(true)
  const pmeta = PROVIDER_META[group.provider]
  const isClaude = group.provider === "claude"

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 overflow-hidden">
      <button
        onClick={() => setOpen(!open)}
        className="flex w-full items-center justify-between px-4 py-3 hover:bg-zinc-800/40 transition-colors"
      >
        <div className="flex items-center gap-3">
          <span className={cn("text-sm font-semibold", pmeta.accent)}>{pmeta.label}</span>
          <div className="flex gap-3 text-xs text-zinc-500 tabular-nums">
            <span>今日 <span className="text-zinc-300">{fmtTokens(group.total_today)}</span>{" / "}<span className="text-zinc-300">{fmtCost(group.cost_today)}</span></span>
            <span>本周 <span className="text-zinc-300">{fmtTokens(group.total_weekly)}</span>{" / "}<span className="text-zinc-300">{fmtCost(group.cost_weekly)}</span></span>
          </div>
        </div>
        <ChevronDown className={cn("h-4 w-4 text-zinc-500 transition-transform", open && "rotate-180")} />
      </button>

      {isClaude && <OfficialQuota quota={quota} now={now} fetchedAt={fetchedAt} />}

      {open && (
        <div className="grid gap-3 p-3 pt-0 sm:grid-cols-2 lg:grid-cols-3">
          {group.models.map((m) => {
            const meta = MODEL_META[m.model] ?? { ...DEFAULT_META, name: m.model }
            const Icon = meta.icon
            const hasOutput = m.output_today > 0
            const hasActivity = hasOutput || m.total_today > 0

            return (
              <div
                key={m.model}
                className={cn(
                  "relative overflow-hidden rounded-xl border bg-gradient-to-br p-4",
                  meta.tone,
                )}
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Icon className="h-4 w-4 text-zinc-300" />
                    <span className="text-sm font-medium text-zinc-200">{meta.name}</span>
                  </div>
                  <span
                    className={cn(
                      "inline-flex h-2 w-2 rounded-full",
                      hasActivity ? "bg-emerald-400 animate-pulse" : "bg-zinc-600",
                    )}
                    title={hasActivity ? "今日有消耗" : "空闲"}
                  />
                </div>

                <div className="mt-3 flex items-baseline gap-2">
                  <span className="text-2xl font-semibold text-zinc-100 tabular-nums">
                    {hasOutput ? fmtTokens(m.output_today) : fmtTokens(m.total_today)}
                  </span>
                  <span className="text-xs text-zinc-500">
                    {hasOutput ? "今日 output" : "今日 tokens"}
                  </span>
                </div>

                <dl className="mt-3 grid grid-cols-2 gap-y-1 text-xs tabular-nums">
                  <dt className="text-zinc-500">今日总 token</dt>
                  <dd className="text-right text-zinc-300">{fmtTokens(m.total_today)}</dd>
                  <dt className="text-zinc-500">今日费用</dt>
                  <dd className="text-right text-zinc-300">{fmtCost(m.cost_today)}</dd>
                  <dt className="text-zinc-500">周 output</dt>
                  <dd className="text-right text-zinc-300">{fmtTokens(m.output_weekly)}</dd>
                  <dt className="text-zinc-500">周费用</dt>
                  <dd className="text-right text-zinc-300">{fmtCost(m.cost_weekly)}</dd>
                  {m.threads_weekly > 0 && (
                    <>
                      <dt className="text-zinc-500">今日/周会话</dt>
                      <dd className="text-right text-zinc-300">{m.threads_today} / {m.threads_weekly}</dd>
                    </>
                  )}
                </dl>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function RateLimitCard() {
  const [data, setData] = useState<RateLimitData | null>(null)
  const [err, setErr] = useState<string | null>(null)
  // 最近一次成功拉取的时刻 + 本机时钟(10s 一跳), 供官方配额倒计时/采样年龄用;
  // 都不能在渲染里 Date.now()(react-hooks/purity), 所以走 state
  const [fetchedAt, setFetchedAt] = useState(0)
  const [now, setNow] = useState(0)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const r = await fetch("/api/token/rate-limits", { cache: "no-store" })
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        const j = (await r.json()) as RateLimitData
        if (!cancelled) {
          const t = Date.now()
          setData(j); setErr(null); setFetchedAt(t); setNow(t)
        }
      } catch (e) {
        if (!cancelled) setErr(String(e))
      }
    }
    load()
    const id = setInterval(load, 30_000)
    const tick = setInterval(() => { if (!cancelled) setNow(Date.now()) }, 10_000)
    return () => { cancelled = true; clearInterval(id); clearInterval(tick) }
  }, [])

  if (err && !data) {
    return (
      <section className="mb-6">
        <div className="rounded-xl border border-red-900/40 bg-red-950/20 p-3 text-xs text-red-300">
          额度数据不可用: {err}
        </div>
      </section>
    )
  }

  const totalCostWeekly = data?.groups.reduce((s, g) => s + g.cost_weekly, 0) ?? 0
  const totalCostToday = data?.groups.reduce((s, g) => s + g.cost_today, 0) ?? 0

  return (
    <section className="mb-6">
      <div className="mb-3 flex items-baseline justify-between">
        <div className="flex items-center gap-2 text-sm text-zinc-300">
          <Gauge className="h-4 w-4 text-zinc-500" />
          <span className="font-medium">AI 模型用量</span>
          <span className="text-xs text-zinc-600">北京时间今日 · 30s 轮询 · $ 为 API 标价折算，非订阅扣费</span>
          {err && data && (
            <span className="text-xs text-amber-400" title={err}>轮询失败 · 显示最后一次成功数据</span>
          )}
        </div>
        {data && (
          <div className="flex gap-4 text-xs text-zinc-500 tabular-nums">
            <span>今日合计 <span className="text-zinc-200">{fmtCost(totalCostToday)}</span></span>
            <span>本周合计 <span className="text-zinc-200">{fmtCost(totalCostWeekly)}</span></span>
          </div>
        )}
      </div>

      <div className="space-y-3">
        {data?.groups.map((g) => (
          <ProductSection
            key={g.provider}
            group={g}
            quota={g.provider === "claude" ? data?.claude_quota : undefined}
            now={now}
            fetchedAt={fetchedAt}
          />
        ))}
        <AgySection quota={data?.agy_quota} usage={data?.agy_usage} now={now} fetchedAt={fetchedAt} />
      </div>
    </section>
  )
}
