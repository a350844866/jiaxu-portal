/** job-engines — 读写「定时任务引擎」配置（服务端）。解析与校验在 job-engines-pure.ts。 */
import { promises as fs } from "node:fs"
import { createHash, randomBytes } from "node:crypto"
import path from "node:path"
import { agyShare, effective, parseCatalog, parseChoices, type EnginesState, type LastRun } from "./job-engines-pure"

const dirs = () => ({
  catalog: path.join(process.env.AGENT_ENGINE_CATALOG_DIR || "/data/agent-engine-catalog", "jobs.json"),
  config: path.join(process.env.AGENT_ENGINE_CONFIG_DIR || "/data/agent-engine-config", "engines.json"),
  last: path.join(process.env.AGENT_ENGINE_STATE_DIR || "/data/agent-engine-state", "last.json"),
  usage: path.join(process.env.PORTAL_STATE_DIR || "/data/portal-state", "agy", "agy-usage.json"),
})

const rev = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12)

/** 只有 ENOENT 才当「还没选过」；别的读错误往上抛，免得用空配置盖掉真文件 */
async function loadChoices(): Promise<{ choices: Record<string, string>; revision: string }> {
  try {
    const raw = await fs.readFile(dirs().config, "utf8")
    return { choices: parseChoices(raw), revision: rev(raw) }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { choices: {}, revision: "" }
    throw e
  }
}

export async function loadState(): Promise<EnginesState> {
  const d = dirs()
  const { jobs, cap } = parseCatalog(await fs.readFile(d.catalog, "utf8"))
  const { choices, revision } = await loadChoices()
  let last: Record<string, LastRun> = {}
  try { last = JSON.parse(await fs.readFile(d.last, "utf8")) } catch { /* 还没跑过 */ }
  let usage = ""
  try { usage = await fs.readFile(d.usage, "utf8") } catch { /* 显示为未知 */ }
  return { jobs, engines: effective(jobs, choices), revision, last, agy: agyShare(usage, cap) }
}

// 同一进程里排队：两个标签页同时保存时，后一个要看到前一个写完的版本，否则会互相盖掉
let queue: Promise<unknown> = Promise.resolve()
export function saveChanges(changes: Record<string, string>, baseRevision: string): Promise<"ok" | "conflict"> {
  const run = queue.then(() => write(changes, baseRevision))
  queue = run.catch(() => {})
  return run
}

async function write(changes: Record<string, string>, baseRevision: string): Promise<"ok" | "conflict"> {
  const file = dirs().config
  const { choices, revision } = await loadChoices()
  if (baseRevision !== revision) return "conflict"
  const sorted = Object.fromEntries(Object.entries({ ...choices, ...changes }).sort(([a], [b]) => (a < b ? -1 : 1)))
  const text = JSON.stringify({ version: 1, updated_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"), engines: sorted }, null, 1) + "\n"
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  try {
    await fs.writeFile(tmp, text, { encoding: "utf8", mode: 0o664 })
    await fs.rename(tmp, file)
  } catch (e) {
    await fs.unlink(tmp).catch(() => {})
    throw e
  }
  return "ok"
}
