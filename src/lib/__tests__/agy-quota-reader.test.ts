import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fetchAgyQuota } from "@/lib/agy-quota"
import { AGY_MAX_BYTES } from "@/lib/agy-quota-pure"

const NOW = Date.parse("2026-11-28T04:40:00Z")
const FRAME = {
  schema: 1,
  ts: "2026-11-28T04:38:10Z",
  ok: true,
  sampled_at: "2026-11-28T04:38:17Z",
  plan: "Google AI Ultra",
  groups: [{ name: "GEMINI MODELS", models: "Gemini 4 Neon", buckets: [{ window: "weekly", label: "Weekly Limit Remaining", remaining_pct: 94.6, status: "refreshes", resets_at: "2026-12-04T11:46:17Z" }] }],
}

let dir: string
let prev: string | undefined

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-quota-"))
  await fs.mkdir(path.join(dir, "agy"))
  prev = process.env.PORTAL_STATE_DIR
  process.env.PORTAL_STATE_DIR = dir
})

afterEach(async () => {
  if (prev === undefined) delete process.env.PORTAL_STATE_DIR
  else process.env.PORTAL_STATE_DIR = prev
  await fs.rm(dir, { recursive: true, force: true })
})

describe("fetchAgyQuota", () => {
  it("读 agy/ 子目录里的帧", async () => {
    await fs.writeFile(path.join(dir, "agy", "agy-quota.json"), JSON.stringify(FRAME))
    const q = await fetchAgyQuota(NOW)
    expect(q.ok && q.groups[0].buckets[0].remaining_pct).toBe(94.6)
    expect(q.ok && q.age_seconds).toBe(103)
  })

  it("帧还没生成: 不 ok, 说明是没跑过, 不带宿主路径", async () => {
    const q = await fetchAgyQuota(NOW)
    expect(q.ok).toBe(false)
    expect(!q.ok && q.error).toContain("尚未生成")
    expect(!q.ok && q.error).not.toContain(dir)
  })

  it("帧是符号链接: 不跟过去读", async () => {
    const secret = path.join(dir, "elsewhere.json")
    await fs.writeFile(secret, JSON.stringify(FRAME))
    await fs.symlink(secret, path.join(dir, "agy", "agy-quota.json"))
    const q = await fetchAgyQuota(NOW)
    expect(q).toMatchObject({ ok: false, error: "额度帧不是普通文件, 查宿主采样器" })
  })

  it("帧的位置上是个目录 / FIFO: 不 ok、不挂", async () => {
    await fs.mkdir(path.join(dir, "agy", "agy-quota.json"))
    const q = await fetchAgyQuota(NOW)
    expect(q.ok).toBe(false)
  })

  it("帧过大: 不读进内存", async () => {
    await fs.writeFile(path.join(dir, "agy", "agy-quota.json"), "x".repeat(AGY_MAX_BYTES + 1))
    const q = await fetchAgyQuota(NOW)
    expect(!q.ok && q.error).toContain("过大")
  })

  it("帧写坏了: 不 ok、不抛", async () => {
    await fs.writeFile(path.join(dir, "agy", "agy-quota.json"), "{half")
    expect((await fetchAgyQuota(NOW)).ok).toBe(false)
  })
})
