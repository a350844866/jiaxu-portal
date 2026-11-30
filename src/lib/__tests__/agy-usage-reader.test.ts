import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fetchAgyUsage } from "@/lib/agy-usage"
import { AGY_USAGE_MAX_BYTES } from "@/lib/agy-usage-pure"

const NOW = Date.parse("2026-11-30T12:00:00Z")
const T = { gens: 1, convs: 1, input: 1, cache_read: 0, cache_write: 0, output: 1, thinking: 0, total: 2 }
const W = { label: "x", start: "2026-11-29T16:00:00Z", totals: T, by_model: [], by_host: [], by_project: [] }
const FRAME = { schema: 1, kind: "agy-usage", generated_at: "2026-11-30T11:59:00Z", today: "2026-11-30", windows: { today: W, d7: W, month: W } }

let dir: string
let prev: string | undefined

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-usage-"))
  await fs.mkdir(path.join(dir, "agy"))
  prev = process.env.PORTAL_STATE_DIR
  process.env.PORTAL_STATE_DIR = dir
})

afterEach(async () => {
  if (prev === undefined) delete process.env.PORTAL_STATE_DIR
  else process.env.PORTAL_STATE_DIR = prev
  await fs.rm(dir, { recursive: true, force: true })
})

describe("fetchAgyUsage", () => {
  it("读 agy/ 子目录里的快照", async () => {
    await fs.writeFile(path.join(dir, "agy", "agy-usage.json"), JSON.stringify(FRAME))
    const u = await fetchAgyUsage(NOW)
    expect(u.ok && u.windows.today.totals.total).toBe(2)
    expect(u.ok && u.age_seconds).toBe(60)
  })

  it("还没生成: 不 ok, 不带宿主路径", async () => {
    const u = await fetchAgyUsage(NOW)
    expect(u).toMatchObject({ ok: false })
    expect(!u.ok && u.error).toContain("尚未生成")
    expect(!u.ok && u.error).not.toContain(dir)
  })

  it("符号链接: 不跟过去读", async () => {
    const other = path.join(dir, "elsewhere.json")
    await fs.writeFile(other, JSON.stringify(FRAME))
    await fs.symlink(other, path.join(dir, "agy", "agy-usage.json"))
    expect(await fetchAgyUsage(NOW)).toMatchObject({ ok: false, error: "用量快照不是普通文件, 查宿主合并器" })
  })

  it("超过上限: 不 ok", async () => {
    await fs.writeFile(path.join(dir, "agy", "agy-usage.json"), "x".repeat(AGY_USAGE_MAX_BYTES + 1))
    const u = await fetchAgyUsage(NOW)
    expect(!u.ok && u.error).toContain("过大")
  })
})
