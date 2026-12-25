"use client"

/**
 * JobEnginesCard — 每个定时任务由谁来跑（agy / Codex / Claude）、停不停用、最近一次做成没有。
 * 点一下就保存，下一次开工生效；正在跑的那次不受影响。
 */
import { useCallback, useEffect, useState } from "react"
import { ChevronDown, Pause, Play, Shuffle } from "lucide-react"
import { cn } from "@/lib/utils"
import { bulkChanges, ENGINE_LABEL, ENGINE_ORDER, fmtYi, OFF, ON, statusLines, type EngineJob, type EnginesState, type JobStatus } from "@/lib/job-engines-pure"

const TONE: Record<string, string> = {
  agy: "bg-sky-500/20 text-sky-200",
  codex: "bg-emerald-500/20 text-emerald-200",
  claude: "bg-violet-500/20 text-violet-200",
}

const LINE = { bad: "text-rose-400", warn: "text-amber-400", muted: "text-zinc-500" }
const ENGINES = ENGINE_ORDER.filter((e) => e !== OFF)
const when = (t: string) => new Date(t).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })

export function JobEnginesCard() {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<EnginesState | null>(null)
  const [busy, setBusy] = useState(false)
  const [ask, setAsk] = useState<string | null>(null)   // 批量切换先问一句，再点一次才真切
  const [now, setNow] = useState(0)
  const [note, setNote] = useState<{ bad: boolean; text: string } | null>(null)

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/job-engines", { cache: "no-store" })
      const j = await r.json()
      if (!r.ok) throw new Error(j?.error || `读取失败（${r.status}）`)
      setState(j)
      setNow(Date.now())
    } catch (e) {
      setNote({ bad: true, text: e instanceof Error ? e.message : "读取失败" })
    }
  }, [])
  useEffect(() => {
    // 首屏拉一次；setState 都在请求回来之后
    void Promise.resolve().then(load)
    // 页面一直开着时也要更新：每 5 分钟、以及切回这个标签页时
    const seen = () => { if (document.visibilityState === "visible") void load() }
    const t = setInterval(seen, 5 * 60_000)
    document.addEventListener("visibilitychange", seen)
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", seen) }
  }, [load])

  async function save(changes: Record<string, string>, done: string) {
    if (!state || busy) return
    if (!Object.keys(changes).length) return setNote({ bad: false, text: "没有要改的" })
    setBusy(true)
    setAsk(null)
    setNote(null)
    try {
      const r = await fetch("/api/job-engines", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ engines: changes, base_revision: state.revision }),
      })
      const j = await r.json()
      if (r.status === 409) await load()
      if (!r.ok) throw new Error(j?.error || `保存失败（${r.status}）`)
      setState(j)
      setNote({ bad: false, text: done })
    } catch (e) {
      setNote({ bad: true, text: e instanceof Error ? e.message : "保存失败" })
    } finally {
      setBusy(false)
    }
  }

  const jobs = state?.jobs ?? []
  const off = (j: EngineJob) => !state || state.paused.includes(j.id) || state.engines[j.id] === OFF
  const count = (e: string) => jobs.filter((j) => (e === OFF ? off(j) : !off(j) && state?.engines[j.id] === e)).length
  const worst = (j: EngineJob) => statusLines(state?.status[j.id], off(j)).map((l) => l.tone)
  const bad = jobs.filter((j) => worst(j).includes("bad")).length
  const warn = jobs.filter((j) => !worst(j).includes("bad") && worst(j).includes("warn")).length
  const stale = state && now ? !state.status_at || now - Date.parse(state.status_at) > 20 * 60_000 : false
  const label = (id: string) => { const j = jobs.find((x) => x.id === id); return j ? `${j.group}·${j.label}` : id }
  const groups = [...new Set(jobs.map((j) => j.group))]
  const agy = state?.agy
  const pct = agy?.used != null && agy.cap ? Math.round((agy.used / agy.cap) * 100) : null
  const bulk = ask && state ? bulkChanges(jobs, state.engines, state.paused, ask) : {}

  return (
    <section className="mt-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-2 text-left">
        <Shuffle className="h-4 w-4 flex-shrink-0 text-sky-400" />
        <span className="text-sm font-medium text-zinc-200">定时任务引擎</span>
        <span className="min-w-0 flex-1 truncate text-xs text-zinc-500">
          {state ? ENGINE_ORDER.filter((e) => count(e)).map((e) => `${ENGINE_LABEL[e]} ${count(e)}`).join(" · ") : note?.text ?? "读取中"}
        </span>
        {bad > 0 && <span className="flex-shrink-0 text-xs text-rose-400">{bad} 个失败</span>}
        {warn > 0 && <span className="flex-shrink-0 text-xs text-amber-400">{warn} 个要看</span>}
        {stale && <span className="flex-shrink-0 text-xs text-amber-400">状态已陈旧</span>}
        <ChevronDown className={cn("h-4 w-4 flex-shrink-0 text-zinc-500 transition-transform", open && "rotate-180")} />
      </button>

      {open && state && (
        <div className="mt-4 space-y-5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-zinc-400">在跑的全部切到</span>
            {ENGINES.map((e) => (
              <button key={e} type="button" disabled={busy} aria-pressed={ask === e} onClick={() => setAsk(ask === e ? null : e)}
                className={cn("min-h-9 rounded-md border border-zinc-700 px-3 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-50", ask === e && "bg-zinc-800")}>
                {ENGINE_LABEL[e]}
              </button>
            ))}
          </div>
          {ask && (
            <div className="-mt-2 flex flex-wrap items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-200">
              <span className="min-w-0 flex-1 basis-60">
                {Object.keys(bulk).length ? `会把 ${Object.keys(bulk).length} 个任务改由 ${ENGINE_LABEL[ask]} 跑：${Object.keys(bulk).map(label).join("、")}。` : `没有要改的。`}
                {ask === "claude" && "Claude 现在是 Pro 号，额度小。"}
              </span>
              {Object.keys(bulk).length > 0 && (
                <button type="button" disabled={busy} onClick={() => save(bulk, `已切到 ${ENGINE_LABEL[ask]}，停用的和不支持的没动`)}
                  className="min-h-9 rounded-md bg-amber-500/20 px-3 text-amber-100 hover:bg-amber-500/30 disabled:opacity-50">确定切换</button>
              )}
              <button type="button" onClick={() => setAsk(null)} className="min-h-9 rounded-md px-3 text-zinc-300 hover:bg-zinc-800">取消</button>
            </div>
          )}

          {agy?.error && <p className="text-xs text-rose-400">agy 任务暂停派单：{agy.error}</p>}
          {agy && agy.used != null && agy.cap != null && pct !== null && (
            <div>
              <div className="flex flex-wrap justify-between gap-x-3 text-xs text-zinc-400">
                <span>agy 本周自用 {fmtYi(agy.used)} / {fmtYi(agy.cap)}（你的 {agy.share}% 份额，估算）</span>
                <span className={cn("tabular-nums", agy.blocked && "text-rose-400")}>
                  {agy.blocked ? "已用完，agy 任务暂停" : `${pct}%`}{agy.account_used_pct != null && ` · 整个账号已用 ${Math.round(agy.account_used_pct)}%`}
                </span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-zinc-800">
                <div className={cn("h-full rounded-full", agy.blocked ? "bg-rose-500" : pct >= 80 ? "bg-amber-500" : "bg-sky-500")} style={{ width: `${Math.min(100, pct)}%` }} />
              </div>
              {!agy.blocked && pct >= 100 && <p className="mt-1 text-xs text-zinc-500">估算已过份额，但整个账号还没用到 {agy.share}%，照常派单。</p>}
            </div>
          )}

          {groups.map((g) => (
            <div key={g}>
              <h3 className="mb-1 text-xs font-medium text-zinc-400">{g}</h3>
              <ul className="divide-y divide-zinc-800/80">
                {jobs.filter((j) => j.group === g).map((j) => (
                  <Row key={j.id} job={j} current={state.engines[j.id]} off={off(j)} status={state.status[j.id]} busy={busy}
                    onPick={(e) => save({ [j.id]: e }, e === OFF ? `${j.label}已停用` : e === ON ? `${j.label}已启用，下次到点开工`
                      : `${j.label}改由 ${ENGINE_LABEL[e]} 跑${state.paused.includes(j.id) ? "，仍停用" : "，下次开工生效"}`)} />
                ))}
              </ul>
            </div>
          ))}
          {state.changes.length > 0 && (
            <div className="text-xs leading-5 text-zinc-500">
              <h3 className="font-medium text-zinc-400">最近改动</h3>
              {state.changes.map((c, i) => (
                <p key={i}>{when(c.ts)} {c.via}：{label(c.job)} {ENGINE_LABEL[c.from] ?? c.from} → {c.to === ON ? "启用" : ENGINE_LABEL[c.to] ?? c.to}</p>
              ))}
            </div>
          )}
          <p className="text-xs leading-5 text-zinc-500">
            股票操作卡没有接进来，保持停用。切换只影响下一次开工；换引擎不会把停用的任务打开。{state.status_at && `状态更新于 ${when(state.status_at)}。`}
          </p>
        </div>
      )}
      {note && open && <p role="status" className={cn("mt-3 text-xs", note.bad ? "text-rose-400" : "text-emerald-400")}>{note.text}</p>}
    </section>
  )
}

function Row({ job, current, off, status, busy, onPick }: { job: EngineJob; current: string; off: boolean; status?: JobStatus; busy: boolean; onPick: (e: string) => void }) {
  const never = current === OFF   // 从没选过引擎：选一个就算启用
  return (
    <li className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className={cn("text-sm", off ? "text-zinc-500" : "text-zinc-200")}>{job.label}</span>
          {off && <span className="rounded bg-zinc-700/60 px-1.5 text-xs text-zinc-200">已停用</span>}
          <span className="text-xs text-zinc-500">{job.schedule} · 用量{job.weight}</span>
        </div>
        {job.note && <p className="text-xs leading-5 text-zinc-500">{job.note}</p>}
        {statusLines(status, off).map((l, i) => <p key={i} className={cn("break-words text-xs leading-5", LINE[l.tone])}>{l.text}</p>)}
      </div>
      <div className="flex flex-shrink-0 items-center gap-2">
        <button type="button" disabled={busy || never} onClick={() => onPick(off ? ON : OFF)} aria-label={off ? `启用${job.label}` : `停用${job.label}`} title={off ? "启用" : "停用"}
          className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-md border border-zinc-700 text-zinc-300 hover:bg-zinc-800 disabled:opacity-40">
          {off ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
        </button>
      <div role="group" aria-label={`${job.label}由谁跑`} className="grid flex-1 grid-cols-3 overflow-hidden rounded-md border border-zinc-700 sm:w-48 sm:flex-none">
        {ENGINES.map((e) => {
          const can = job.allowed.includes(e)
          const on = current === e
          return (
            <button key={e} type="button" aria-pressed={on} disabled={busy || !can || on} onClick={() => onPick(e)}
              title={can ? undefined : "这个任务不支持"}
              className={cn("min-h-9 border-l border-zinc-700 text-xs first:border-l-0", on ? (off ? "bg-zinc-800 text-zinc-300" : TONE[e]) : can ? "text-zinc-400 hover:bg-zinc-800" : "cursor-not-allowed text-zinc-700 line-through")}>
              {ENGINE_LABEL[e]}
            </button>
          )
        })}
      </div>
      </div>
    </li>
  )
}
