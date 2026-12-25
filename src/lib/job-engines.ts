/** job-engines — 读写「定时任务引擎」配置（服务端）。解析与校验在 job-engines-pure.ts。 */
import { promises as fs } from "node:fs"
import { createHash, randomBytes } from "node:crypto"
import path from "node:path"
import { applyChanges, effective, parseCatalog, parseChanges, parseChoices, parseStatus, type Choices, type EnginesState } from "./job-engines-pure"

const dirs = () => ({
  catalog: path.join(process.env.AGENT_ENGINE_CATALOG_DIR || "/data/agent-engine-catalog", "jobs.json"),
  config: path.join(process.env.AGENT_ENGINE_CONFIG_DIR || "/data/agent-engine-config", "engines.json"),
  changes: path.join(process.env.AGENT_ENGINE_CONFIG_DIR || "/data/agent-engine-config", "changes.jsonl"),
  hostChanges: path.join(process.env.AGENT_ENGINE_STATE_DIR || "/data/agent-engine-state", "changes.jsonl"),
  status: path.join(process.env.AGENT_ENGINE_STATE_DIR || "/data/agent-engine-state", "status.json"),
})

const rev = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12)

/** 只有 ENOENT 才当「还没选过」；别的读错误往上抛，免得用空配置盖掉真文件 */
async function loadChoices(): Promise<{ choices: Choices; revision: string }> {
  try {
    const raw = await fs.readFile(dirs().config, "utf8")
    return { choices: parseChoices(raw), revision: rev(raw) }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { choices: { engines: {}, paused: [] }, revision: "" }
    throw e
  }
}

export async function loadState(): Promise<EnginesState> {
  const d = dirs()
  const { jobs } = parseCatalog(await fs.readFile(d.catalog, "utf8"))
  const { choices, revision } = await loadChoices()
  const read = (p: string) => fs.readFile(p, "utf8").catch(() => "")   // 状态和改动记录读不到只是少显示，不挡切换
  const [status, c1, c2] = await Promise.all([read(d.status), read(d.changes), read(d.hostChanges)])
  return { jobs, engines: effective(jobs, choices.engines), paused: choices.paused, revision, ...parseStatus(status), changes: parseChanges([c1, c2]) }
}

// 同一进程里排队：两个标签页同时保存时，后一个要看到前一个写完的版本，否则会互相盖掉
let queue: Promise<unknown> = Promise.resolve()
export function saveChanges(changes: Record<string, string>, baseRevision: string): Promise<"ok" | "conflict"> {
  const run = queue.then(() => withLock(() => write(changes, baseRevision)))
  queue = run.catch(() => {})
  return run
}

/** 和宿主派单器命令行共用的配置锁（config/.lock，独占创建；超过 30 秒当废弃），规则同 agent_engine.py config_lock */
async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const lock = path.join(path.dirname(dirs().config), ".lock")
  for (let i = 0; ; i++) {
    try {
      await (await fs.open(lock, "wx", 0o644)).close()
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
      if (i >= 50) throw new Error("配置正被别处修改，稍后再试")
      const st = await fs.lstat(lock).catch(() => null)
      if (st && Date.now() - st.mtimeMs > 30_000) await fs.unlink(lock).catch(() => {})
      else await new Promise((r) => setTimeout(r, 100))
    }
  }
  try {
    return await fn()
  } finally {
    await fs.unlink(lock).catch(() => {})
  }
}

async function write(changes: Record<string, string>, baseRevision: string): Promise<"ok" | "conflict"> {
  const file = dirs().config
  const { choices, revision } = await loadChoices()
  if (baseRevision !== revision) return "conflict"
  const ts = new Date().toISOString().replace(/\.\d+Z$/, "Z")
  const { jobs } = parseCatalog(await fs.readFile(dirs().catalog, "utf8"))
  const { next, log } = applyChanges(jobs, choices, changes)
  const sorted = Object.fromEntries(Object.entries(next.engines).sort(([a], [b]) => (a < b ? -1 : 1)))
  const text = JSON.stringify({ version: 2, updated_at: ts, engines: sorted, paused: next.paused }, null, 1) + "\n"
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  try {
    await fs.writeFile(tmp, text, { encoding: "utf8", mode: 0o664 })
    await fs.rename(tmp, file)
  } catch (e) {
    await fs.unlink(tmp).catch(() => {})
    throw e
  }
  try {
    await fs.appendFile(dirs().changes, log.map((x) => JSON.stringify({ ts, via: "门户", ...x }) + "\n").join(""), "utf8")
  } catch (e) {
    console.error("[job-engines] 改动记录没写成", e)
  }
  return "ok"
}
