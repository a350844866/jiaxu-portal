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

export interface LastRun {
  ts: string
  engine: string
  ok: boolean
  seconds: number
  tokens: number | null
  error: string
}

export interface EnginesState {
  jobs: EngineJob[]
  engines: Record<string, string>
  revision: string
  last: Record<string, LastRun>
  /** agy 本周自己用了多少 token / 份额；读不到为 null */
  agy: { used: number; cap: number; share: number; resets_at: string | null } | null
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)

export function parseCatalog(raw: string): { jobs: EngineJob[]; cap: { share: number; capacity: number; group: string } | null } {
  const d: unknown = JSON.parse(raw)
  if (!isObj(d) || !Array.isArray(d.jobs)) throw new Error("任务清单格式不对")
  const jobs = d.jobs.map((j: unknown) => {
    if (!isObj(j) || typeof j.id !== "string" || typeof j.label !== "string" || !Array.isArray(j.allowed)) throw new Error("任务清单里有一条格式不对")
    return {
      id: j.id, label: j.label, group: String(j.group ?? ""), schedule: String(j.schedule ?? ""), default: String(j.default ?? OFF),
      allowed: j.allowed.map(String), weight: String(j.weight ?? ""), ...(typeof j.note === "string" ? { note: j.note } : {}),
    }
  })
  const agy = isObj(d.engines) && isObj(d.engines.agy) ? d.engines.agy.weekly_cap : null
  const cap = isObj(agy) && typeof agy.share_pct === "number" && typeof agy.capacity_tokens === "number"
    ? { share: agy.share_pct, capacity: agy.capacity_tokens, group: String(agy.group ?? "") } : null
  return { jobs, cap }
}

/** 读配置。格式坏了要抛：不能当成「还没选过」，否则一保存就把真配置盖掉 */
export function parseChoices(raw: string): Record<string, string> {
  const d: unknown = JSON.parse(raw)
  if (!isObj(d) || !isObj(d.engines)) throw new Error("引擎配置格式不对")
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(d.engines)) {
    if (typeof v !== "string") throw new Error(`引擎配置里 ${k} 的值不对`)
    out[k] = v
  }
  return out
}

export function effective(jobs: EngineJob[], choices: Record<string, string>): Record<string, string> {
  return Object.fromEntries(jobs.map((j) => [j.id, choices[j.id] ?? j.default]))
}

export function validateChanges(jobs: EngineJob[], changes: unknown): { ok: true; changes: Record<string, string> } | { ok: false; error: string } {
  if (!isObj(changes) || !Object.keys(changes).length) return { ok: false, error: "需要 engines 对象" }
  const byId = new Map(jobs.map((j) => [j.id, j]))
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(changes)) {
    const j = byId.get(k)
    if (!j) return { ok: false, error: `没有这个任务：${k.slice(0, 40)}` }
    if (typeof v !== "string" || (v !== OFF && !j.allowed.includes(v))) return { ok: false, error: `${j.group}·${j.label} 不能用这个引擎` }
    out[k] = v
  }
  return { ok: true, changes: out }
}

/** 「全部切到 X」：不支持 X 的任务保持不动；已停用的也不动（切换引擎不等于重新启用） */
export function bulkChanges(jobs: EngineJob[], current: Record<string, string>, engine: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const j of jobs) {
    if (current[j.id] === engine) continue
    if (engine === OFF || (current[j.id] !== OFF && j.allowed.includes(engine))) out[j.id] = engine
  }
  return out
}

export function agyShare(rawUsage: string, cap: { share: number; capacity: number; group: string } | null): EnginesState["agy"] {
  if (!cap) return null
  try {
    const d = JSON.parse(rawUsage)
    const w = (d.quota_windows ?? []).find((q: { group?: string; window?: string }) => q.group === cap.group && q.window === "weekly")
    const used = Number(w?.totals?.total ?? d.windows?.d7?.totals?.total)
    if (!Number.isFinite(used)) return null
    return { used, cap: (cap.capacity * cap.share) / 100, share: cap.share, resets_at: w?.resets_at ?? null }
  } catch {
    return null
  }
}

export function fmtYi(n: number): string {
  return n >= 1e8 ? `${(n / 1e8).toFixed(1)} 亿` : `${Math.round(n / 1e4)} 万`
}
