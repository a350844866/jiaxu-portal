"use client"

/**
 * JobEnginesCard — 每个定时任务由谁来跑（agy / Codex / Claude / 停用）。
 * 点一下就保存，下一次开工生效；正在跑的那次不受影响。
 */
import { useCallback, useEffect, useState } from "react"
import { ChevronDown, Shuffle } from "lucide-react"
import { cn } from "@/lib/utils"
import { bulkChanges, ENGINE_LABEL, ENGINE_ORDER, fmtYi, OFF, type EngineJob, type EnginesState, type LastRun } from "@/lib/job-engines-pure"

const TONE: Record<string, string> = {
  agy: "bg-sky-500/20 text-sky-200",
  codex: "bg-emerald-500/20 text-emerald-200",
  claude: "bg-violet-500/20 text-violet-200",
  off: "bg-zinc-700/60 text-zinc-200",
}

/** 派单器只记 agy / Codex 的运行；换了引擎以后，旧引擎那条就不显示了 */
function lastText(r: LastRun | undefined, current: string): { text: string; bad: boolean } | null {
  if (!r || r.engine !== current) return null
  const t = new Date(r.ts).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })
  return { text: `上次 ${t} ${ENGINE_LABEL[r.engine] ?? r.engine} ${r.ok ? "跑完" : "失败"}`, bad: !r.ok }
}

export function JobEnginesCard() {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<EnginesState | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ bad: boolean; text: string } | null>(null)

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/job-engines", { cache: "no-store" })
      const j = await r.json()
      if (!r.ok) throw new Error(j?.error || `读取失败（${r.status}）`)
      setState(j)
    } catch (e) {
      setNote({ bad: true, text: e instanceof Error ? e.message : "读取失败" })
    }
  }, [])
  useEffect(() => {
    // 首屏拉一次；setState 都在请求回来之后
    void Promise.resolve().then(load)
  }, [load])

  async function save(changes: Record<string, string>, done: string) {
    if (!state || busy) return
    if (!Object.keys(changes).length) return setNote({ bad: false, text: "没有要改的" })
    setBusy(true)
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
  const count = (e: string) => jobs.filter((j) => state?.engines[j.id] === e).length
  const failed = jobs.filter((j) => state?.last[j.id]?.engine === state?.engines[j.id] && state?.last[j.id]?.ok === false).length
  const groups = [...new Set(jobs.map((j) => j.group))]
  const agy = state?.agy
  const pct = agy ? Math.round((agy.used / agy.cap) * 100) : null

  return (
    <section className="mt-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-2 text-left">
        <Shuffle className="h-4 w-4 flex-shrink-0 text-sky-400" />
        <span className="text-sm font-medium text-zinc-200">定时任务引擎</span>
        <span className="min-w-0 flex-1 truncate text-xs text-zinc-500">
          {state ? ENGINE_ORDER.filter((e) => count(e)).map((e) => `${ENGINE_LABEL[e]} ${count(e)}`).join(" · ") : note?.text ?? "读取中"}
        </span>
        {failed > 0 && <span className="flex-shrink-0 text-xs text-rose-400">{failed} 个上次失败</span>}
        <ChevronDown className={cn("h-4 w-4 flex-shrink-0 text-zinc-500 transition-transform", open && "rotate-180")} />
      </button>

      {open && state && (
        <div className="mt-4 space-y-5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-zinc-400">在跑的全部切到</span>
            {["agy", "codex", "claude"].map((e) => (
              <button key={e} type="button" disabled={busy} onClick={() => save(bulkChanges(jobs, state.engines, e), `已切到 ${ENGINE_LABEL[e]}，不支持的没动`)}
                className="min-h-9 rounded-md border border-zinc-700 px-3 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-50">
                {ENGINE_LABEL[e]}
              </button>
            ))}
          </div>

          {agy && pct !== null && (
            <div>
              <div className="flex flex-wrap justify-between gap-x-3 text-xs text-zinc-400">
                <span>agy 本周自用 {fmtYi(agy.used)} / {fmtYi(agy.cap)}（你的 {agy.share}% 份额，估算）</span>
                <span className={cn("tabular-nums", pct >= 100 && "text-rose-400")}>{pct >= 100 ? "已用完，agy 任务暂停" : `${pct}%`}</span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-zinc-800">
                <div className={cn("h-full rounded-full", pct >= 100 ? "bg-rose-500" : pct >= 80 ? "bg-amber-500" : "bg-sky-500")} style={{ width: `${Math.min(100, pct)}%` }} />
              </div>
            </div>
          )}

          {groups.map((g) => (
            <div key={g}>
              <h3 className="mb-1 text-xs font-medium text-zinc-400">{g}</h3>
              <ul className="divide-y divide-zinc-800/80">
                {jobs.filter((j) => j.group === g).map((j) => (
                  <Row key={j.id} job={j} current={state.engines[j.id]} last={state.last[j.id]} busy={busy}
                    onPick={(e) => save({ [j.id]: e }, e === OFF ? `${j.label}已停用` : `${j.label}改由 ${ENGINE_LABEL[e]} 跑，下次开工生效`)} />
                ))}
              </ul>
            </div>
          ))}
          <p className="text-xs leading-5 text-zinc-500">股票操作卡没有接进来，保持停用。切换只影响下一次开工。</p>
        </div>
      )}
      {note && open && <p role="status" className={cn("mt-3 text-xs", note.bad ? "text-rose-400" : "text-emerald-400")}>{note.text}</p>}
    </section>
  )
}

function Row({ job, current, last, busy, onPick }: { job: EngineJob; current: string; last?: LastRun; busy: boolean; onPick: (e: string) => void }) {
  const l = lastText(last, current)
  return (
    <li className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-sm text-zinc-200">{job.label}</span>
          <span className="text-xs text-zinc-500">{job.schedule} · 用量{job.weight}</span>
        </div>
        {job.note && <p className="text-xs leading-5 text-zinc-500">{job.note}</p>}
        {l && <p className={cn("text-xs leading-5", l.bad ? "text-rose-400" : "text-zinc-500")} title={last?.error || undefined}>{l.text}</p>}
      </div>
      <div role="group" aria-label={`${job.label}由谁跑`} className="grid flex-shrink-0 grid-cols-4 overflow-hidden rounded-md border border-zinc-700 sm:w-64">
        {ENGINE_ORDER.map((e) => {
          const can = e === OFF || job.allowed.includes(e)
          const on = current === e
          return (
            <button key={e} type="button" aria-pressed={on} disabled={busy || !can || on} onClick={() => onPick(e)}
              title={can ? undefined : "这个任务不支持"}
              className={cn("min-h-9 border-l border-zinc-700 text-xs first:border-l-0", on ? TONE[e] : can ? "text-zinc-400 hover:bg-zinc-800" : "cursor-not-allowed text-zinc-700 line-through")}>
              {ENGINE_LABEL[e]}
            </button>
          )
        })}
      </div>
    </li>
  )
}
