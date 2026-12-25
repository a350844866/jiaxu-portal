/**
 * job-engines-pure — 「定时任务引擎」卡片的解析与校验（纯函数，无 fs，客户端可用）。
 *
 * 清单正本在宿主 /programHost/ops/agent-engine/catalog/jobs.json（进 git，只读挂载）；
 * 选择写在 /data/agent-engine/config/engines.json，宿主派单器每次开工前读它。
 * 派单器自己会再校验一遍，这里放宽不了权限：清单 allowed 之外的引擎，写进去也不会执行。
 */
export const OFF = "off"
export const ENGINE_LABEL: Record<string, string> = { agy: "agy", codex: "Codex", claude: "Claude", off: "停用" }
export const ENGINE_ORDER = ["agy", "codex", "claude", OFF] as const

export interface EngineJob {
  id: string
  group: string
  label: string
  schedule: string
  default: string
  allowed: string[]
  weight: string
  note?: string
}

/** 派单器 `refresh` 汇总的一个任务最近一次的情况（宿主 state/status.json，5 分钟一帧）；没登记过为空对象 */
export interface JobStatus {
  started?: number
  ended?: number
  engine?: string
  state?: "running" | "ok" | "warn" | "bad" | "unknown" | "blocked"
  text?: string
  calls?: number
  failed_calls?: number
  error?: string
  /** 有一次调用用时到了时限的 85% 以上 */
  tight?: { seconds: number; limit: number }
  missed?: string
}

export interface AgyShare {
  used?: number
  cap?: number
  share?: number
  account_used_pct?: number | null
  /** 派单器自己的判定：true = agy 任务现在不派。卡片只转述，不另算一遍 */
  blocked: boolean
  resets_at?: string | null
  error?: string
}

export interface EngineChange { ts: string; via: string; job: string; from: string; to: string }

export interface EnginesState {
  jobs: EngineJob[]
  /** 选的引擎；从没选过为 off。停用与否看 paused，两件事分开 */
  engines: Record<string, string>
  paused: string[]
  revision: string
  status: Record<string, JobStatus>
  /** 状态快照的时间；读不到为 null */
  status_at: string | null
  agy: AgyShare | null
  changes: EngineChange[]
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)

export function parseCatalog(raw: string): { jobs: EngineJob[] } {
  const d: unknown = JSON.parse(raw)
  if (!isObj(d) || !Array.isArray(d.jobs)) throw new Error("任务清单格式不对")
  const jobs = d.jobs.map((j: unknown) => {
    if (!isObj(j) || typeof j.id !== "string" || typeof j.label !== "string" || !Array.isArray(j.allowed)) throw new Error("任务清单里有一条格式不对")
    return {
      id: j.id, label: j.label, group: String(j.group ?? ""), schedule: String(j.schedule ?? ""), default: String(j.default ?? OFF),
      allowed: j.allowed.map(String), weight: String(j.weight ?? ""), ...(typeof j.note === "string" ? { note: j.note } : {}),
    }
  })
  return { jobs }
}

export interface Choices { engines: Record<string, string>; paused: string[] }

/** 读配置。格式坏了要抛：不能当成「还没选过」，否则一保存就把真配置盖掉。旧格式把停用写成引擎 off，照样认 */
export function parseChoices(raw: string): Choices {
  const d: unknown = JSON.parse(raw)
  if (!isObj(d) || !isObj(d.engines)) throw new Error("引擎配置格式不对")
  const p = d.paused === undefined ? [] : d.paused
  if (!Array.isArray(p) || !p.every((x) => typeof x === "string")) throw new Error("引擎配置的 paused 不是任务名列表")
  const engines: Record<string, string> = {}
  const paused = new Set<string>(p)
  for (const [k, v] of Object.entries(d.engines)) {
    if (typeof v !== "string") throw new Error(`引擎配置里 ${k} 的值不对`)
    if (v === OFF) paused.add(k)
    else engines[k] = v
  }
  return { engines, paused: [...paused].sort() }
}

export function effective(jobs: EngineJob[], choices: Record<string, string>): Record<string, string> {
  return Object.fromEntries(jobs.map((j) => [j.id, choices[j.id] ?? j.default]))
}

/** 改动：引擎名 = 只换引擎；off / on = 只停用 / 启用。换引擎不会把停用的任务打开 */
export const ON = "on"
export function applyChanges(jobs: EngineJob[], cur: Choices, changes: Record<string, string>): { next: Choices; log: Omit<EngineChange, "ts" | "via">[] } {
  const engines = { ...cur.engines }
  const paused = new Set(cur.paused)
  const def = new Map(jobs.map((j) => [j.id, j.default]))
  const log = Object.entries(changes).map(([job, to]) => {
    const from = paused.has(job) ? OFF : engines[job] ?? def.get(job) ?? OFF
    if (to === OFF) paused.add(job)
    else if (to === ON) paused.delete(job)
    else engines[job] = to
    return { job, from, to }
  })
  return { next: { engines, paused: [...paused].sort() }, log }
}

export function validateChanges(jobs: EngineJob[], engines: Record<string, string>, changes: unknown): { ok: true; changes: Record<string, string> } | { ok: false; error: string } {
  if (!isObj(changes) || !Object.keys(changes).length) return { ok: false, error: "需要 engines 对象" }
  const byId = new Map(jobs.map((j) => [j.id, j]))
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(changes)) {
    const j = byId.get(k)
    if (!j) return { ok: false, error: `没有这个任务：${k.slice(0, 40)}` }
    if (v === ON && (engines[k] ?? OFF) === OFF) return { ok: false, error: `${j.group}·${j.label} 还没选过引擎，先选一个` }
    if (typeof v !== "string" || (v !== OFF && v !== ON && !j.allowed.includes(v))) return { ok: false, error: `${j.group}·${j.label} 不能用这个引擎` }
    out[k] = v
  }
  return { ok: true, changes: out }
}

/** 「在跑的全部切到 X」：不支持 X 的和已停用的保持不动 */
export function bulkChanges(jobs: EngineJob[], current: Record<string, string>, paused: string[], engine: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const j of jobs) {
    if (paused.includes(j.id) || current[j.id] === OFF || current[j.id] === engine || !j.allowed.includes(engine)) continue
    out[j.id] = engine
  }
  return out
}

export type Tone = "bad" | "warn" | "muted"

const hm = (t: number) =>
  new Date(t * 1000).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })
const mins = (s: number) => Math.round(s / 60)

/** 一个任务要显示的状态行。结果来自任务自己的日志，不是「模型正常退出」；停用的任务只留上次结果，不算要看的 */
export function statusLines(s: JobStatus | undefined, paused: boolean): { text: string; tone: Tone }[] {
  if (!s) return []
  const out: { text: string; tone: Tone }[] = []
  const add = (text: string, tone: Tone) => out.push({ text, tone: paused ? "muted" : tone })
  if (s.missed && !paused) add(s.missed, "bad")
  const who = s.engine ? ` ${ENGINE_LABEL[s.engine] ?? s.engine}` : ""
  const at = hm(s.ended ?? s.started ?? 0)
  if (s.state === "running") add(`正在跑：${hm(s.started ?? 0)} 开工${who}`, "muted")
  else if (s.state === "blocked") add(`${hm(s.started ?? 0)} 没派：${s.text ?? ""}`, "bad")
  else if (s.state === "ok") add(`${at}${who} 完成`, "muted")
  else if (s.state === "warn") add(`${at}${who} 有问题：${s.text ?? ""}`, "warn")
  else if (s.state === "bad") add(`${at}${who} 失败：${s.text || s.error || ""}`, "bad")
  else if (s.state === "unknown") add(`${at}${who} 结果不明：${s.text || "没有记录"}`, "warn")
  if (s.failed_calls) add(`${s.calls} 次模型调用里 ${s.failed_calls} 次失败${s.error ? `：${s.error}` : ""}`, "warn")
  if (s.tight) add(`用时 ${mins(s.tight.seconds)} 分钟，时限 ${mins(s.tight.limit)} 分钟，快不够了`, "warn")
  return out
}

/** 解析 status.json。坏了 / 没有就当没有状态，不影响切换引擎 */
export function parseStatus(raw: string): Pick<EnginesState, "status" | "status_at" | "agy"> {
  try {
    const d: unknown = JSON.parse(raw)
    if (!isObj(d) || !isObj(d.jobs)) throw new Error()
    const agy = isObj(d.agy) && typeof d.agy.blocked === "boolean" ? (d.agy as unknown as AgyShare) : null
    return { status: d.jobs as Record<string, JobStatus>, status_at: typeof d.generated_at === "string" ? d.generated_at : null, agy }
  } catch {
    return { status: {}, status_at: null, agy: null }
  }
}

/** 几份改动记录（每行一条 JSON）合起来，新的在前 */
export function parseChanges(raws: string[], n = 5): EngineChange[] {
  const rows = raws.flatMap((r) => r.split("\n")).flatMap((l) => {
    try {
      const x: unknown = JSON.parse(l)
      return isObj(x) && ["ts", "via", "job", "from", "to"].every((k) => typeof x[k] === "string") ? [x as unknown as EngineChange] : []
    } catch { return [] }
  })
  return rows.sort((a, b) => (a.ts < b.ts ? 1 : -1)).slice(0, n)
}

export function fmtYi(n: number): string {
  return n >= 1e8 ? `${(n / 1e8).toFixed(1)} 亿` : `${Math.round(n / 1e4)} 万`
}
