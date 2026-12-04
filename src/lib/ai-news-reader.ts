// AI 早报数据源 = aihot.news 公开 API v1 (by 数字生命卡兹克)
// 自建 ai-news-corpus 于 2026-05-11 替换为本接入,JSON 文件读取改为远端 fetch.
// 2026-12-04 迁移:旧接口 aihot.virxact.com/api/public/* 已于 2026-10-31 停服(旧域名只做 301,
// 新域名下旧路径 404),改走 aihot.news/api/v1/*。v1 只发压缩内容(不带 Accept-Encoding 返回 406),
// 字段在下面的 map* 里映射回原有结构,组件不感知。官方要求保持客户端自己的 UA、不要伪装浏览器。
// 文档:https://aihot.news/agent?tab=api · https://aihot.news/openapi-v1.json

export const AIHOT_SITE = "https://aihot.news"
const AIHOT_API = `${AIHOT_SITE}/api/v1`
const AIHOT_UA = "jiaxu-portal/1.0"

export interface AihotItem {
  title: string
  summary: string | null
  sourceUrl: string
  sourceName: string
}

export interface AihotSection {
  label: string
  items: AihotItem[]
}

export interface AihotDaily {
  date: string
  generatedAt: string
  windowStart?: string
  windowEnd?: string
  lead: { title?: string; paragraph?: string } | null
  sections: AihotSection[]
}

export interface AihotDailyIndex {
  date: string
  generatedAt: string
  leadTitle: string | null
  leadParagraph: string | null
  aihotUrl: string
}

// ---- v1 wire shapes (only the fields we read) ----

interface V1DailyItem {
  title: string
  summary?: string | null
  source?: { name?: string | null } | null
  links?: { original?: string | null; aihot?: string | null } | null
}

interface V1DailyReport {
  date: string
  generatedAt: string
  windowStart?: string
  windowEnd?: string
  lead: { title?: string; leadParagraph?: string } | null
  sections: { label: string; items: V1DailyItem[] }[]
}

interface V1DailyEntry {
  date: string
  generatedAt: string
  leadTitle?: string | null
  leadParagraph?: string | null
  links?: { aihot?: string | null } | null
}

function mapItem(it: V1DailyItem): AihotItem {
  return {
    title: it.title,
    summary: it.summary ?? null,
    sourceUrl: it.links?.original || it.links?.aihot || AIHOT_SITE,
    sourceName: it.source?.name ?? "",
  }
}

function mapReport(r: V1DailyReport): AihotDaily {
  return {
    date: r.date,
    generatedAt: r.generatedAt,
    windowStart: r.windowStart,
    windowEnd: r.windowEnd,
    lead: r.lead ? { title: r.lead.title, paragraph: r.lead.leadParagraph } : null,
    sections: (r.sections ?? []).map((sec) => ({
      label: sec.label,
      items: (sec.items ?? []).map(mapItem),
    })),
  }
}

export interface AihotDailySnapshot {
  ok: boolean
  error?: string
  ageSeconds: number | null
  fetchedAt: string | null
  daily: AihotDaily | null
}

export interface AihotDailiesList {
  ok: boolean
  error?: string
  items: AihotDailyIndex[]
}

const SECTION_META: Record<string, { emoji: string; tone: string }> = {
  "模型发布/更新": { emoji: "🧠", tone: "border-violet-500/30 bg-violet-500/5 text-violet-100" },
  "产品发布/更新": { emoji: "🚀", tone: "border-emerald-500/30 bg-emerald-500/5 text-emerald-100" },
  "行业动态":       { emoji: "🏭", tone: "border-amber-500/30 bg-amber-500/5 text-amber-100" },
  "论文研究":       { emoji: "📄", tone: "border-sky-500/30 bg-sky-500/5 text-sky-100" },
  "论文":           { emoji: "📄", tone: "border-sky-500/30 bg-sky-500/5 text-sky-100" },
  "技巧与观点":     { emoji: "💡", tone: "border-zinc-400/30 bg-zinc-500/5 text-zinc-100" },
}

const SECTION_ORDER = ["模型发布/更新", "产品发布/更新", "行业动态", "论文研究", "论文", "技巧与观点"]

export function sectionMeta(label: string) {
  return SECTION_META[label] ?? { emoji: "🔹", tone: "border-zinc-500/30 bg-zinc-500/5 text-zinc-300" }
}

export function orderSections(sections: AihotSection[]): AihotSection[] {
  const idx = (label: string) => {
    const i = SECTION_ORDER.indexOf(label)
    return i === -1 ? 999 : i
  }
  return [...sections].sort((a, b) => idx(a.label) - idx(b.label))
}

// Next's fetch cache only stores 200s, so during an upstream outage (404 / 429 / 5xx / network
// error) every render would hit aihot again. aihot caps ~150 req/h per IP across API + RSS,
// shared with other jobs on this host, so hold each failing URL for a cooldown (longer if the
// response carries Retry-After). Per-process state; a container restart clears it.
const FAILURE_COOLDOWN_MS = 5 * 60 * 1000
const MAX_COOLDOWN_MS = 60 * 60 * 1000
const failures = new Map<string, { until: number; error: string }>()

class UpstreamError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number | null,
  ) {
    super(message)
  }
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null
  const sec = Number(value)
  if (Number.isFinite(sec)) return sec * 1000
  const at = Date.parse(value)
  return Number.isFinite(at) ? at - Date.now() : null
}

async function fetchJsonWithMeta<T>(url: string): Promise<{ data: T; fetchedAt: string | null }> {
  const held = failures.get(url)
  if (held && held.until > Date.now()) {
    const waitSec = Math.ceil((held.until - Date.now()) / 1000)
    throw new Error(`${held.error}(${waitSec}s 后重试)`)
  }
  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": AIHOT_UA, Accept: "application/json", "Accept-Encoding": "gzip, br" },
      next: { revalidate: 600 },
    })
    if (!resp.ok) {
      throw new UpstreamError(`HTTP ${resp.status}`, parseRetryAfter(resp.headers.get("retry-after")))
    }
    // Date header is the upstream response time; Next caches it alongside body,
    // so cache hits return the original fetch time — exactly what we want to surface.
    const fetchedAt = resp.headers.get("date")
    const data = (await resp.json()) as T
    failures.delete(url)
    return { data, fetchedAt }
  } catch (e) {
    const retryAfter = e instanceof UpstreamError ? e.retryAfterMs : null
    const cooldown = Math.min(MAX_COOLDOWN_MS, Math.max(FAILURE_COOLDOWN_MS, retryAfter ?? 0))
    failures.set(url, { until: Date.now() + cooldown, error: e instanceof Error ? e.message : String(e) })
    throw e
  }
}

function ageSecondsSince(iso: string): number | null {
  const ageMs = Date.now() - new Date(iso).getTime()
  return Number.isFinite(ageMs) ? Math.max(0, Math.round(ageMs / 1000)) : null
}

function parseReport(data: { report?: V1DailyReport | null } | null): AihotDaily {
  const r = data?.report
  if (!r || typeof r.date !== "string" || typeof r.generatedAt !== "string" || !Array.isArray(r.sections)) {
    throw new Error("aihot 日报结构不符合 v1(缺 report.date / generatedAt / sections)")
  }
  return mapReport(r)
}

async function fetchJson<T>(url: string): Promise<T> {
  const { data } = await fetchJsonWithMeta<T>(url)
  return data
}

export async function readToday(): Promise<AihotDailySnapshot> {
  try {
    const { data, fetchedAt } = await fetchJsonWithMeta<{ report?: V1DailyReport | null }>(
      `${AIHOT_API}/dailies/latest`,
    )
    const daily = parseReport(data)
    return { ok: true, ageSeconds: ageSecondsSince(daily.generatedAt), fetchedAt, daily }
  } catch (e) {
    return { ok: false, ageSeconds: null, fetchedAt: null, daily: null, error: String(e) }
  }
}

export async function readByDate(date: string): Promise<AihotDailySnapshot> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { ok: false, ageSeconds: null, fetchedAt: null, daily: null, error: "invalid date format" }
  }
  try {
    const { data, fetchedAt } = await fetchJsonWithMeta<{ report?: V1DailyReport | null }>(
      `${AIHOT_API}/dailies/${date}`,
    )
    const daily = parseReport(data)
    return { ok: true, ageSeconds: ageSecondsSince(daily.generatedAt), fetchedAt, daily }
  } catch (e) {
    return { ok: false, ageSeconds: null, fetchedAt: null, daily: null, error: String(e) }
  }
}

export async function readDailies(take: number = 30): Promise<AihotDailiesList> {
  try {
    const limit = Math.min(180, Math.max(1, Math.floor(take)))
    const data = await fetchJson<{ count: number; items: V1DailyEntry[] }>(
      `${AIHOT_API}/dailies?limit=${limit}`,
    )
    return {
      ok: true,
      items: (data.items ?? []).map((d) => ({
        date: d.date,
        generatedAt: d.generatedAt,
        leadTitle: d.leadTitle ?? null,
        leadParagraph: d.leadParagraph ?? null,
        aihotUrl: d.links?.aihot || `${AIHOT_SITE}/daily/${d.date}`,
      })),
    }
  } catch (e) {
    return { ok: false, items: [], error: String(e) }
  }
}

export function totalItems(daily: AihotDaily): number {
  return daily.sections.reduce((sum, s) => sum + s.items.length, 0)
}
