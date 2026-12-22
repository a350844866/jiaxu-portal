import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { agyShare, bulkChanges, effective, parseCatalog, parseChoices, validateChanges } from "@/lib/job-engines-pure"
import { GET, PUT } from "@/app/api/job-engines/route"

const CATALOG = JSON.stringify({
  engines: { agy: { weekly_cap: { share_pct: 25, capacity_tokens: 6e9, group: "G" } } },
  jobs: [
    { id: "a", group: "x", label: "甲", schedule: "s", default: "off", allowed: ["claude", "codex", "agy"], weight: "轻" },
    { id: "b", group: "x", label: "乙", schedule: "s", default: "off", allowed: ["claude", "agy"], weight: "重", note: "n" },
  ],
})
const { jobs, cap } = parseCatalog(CATALOG)

describe("job-engines 纯函数", () => {
  it("没选过用默认；坏配置要抛，不能当空", () => {
    expect(effective(jobs, { a: "agy" })).toEqual({ a: "agy", b: "off" })
    for (const bad of ["{", "[]", "{}", '{"engines":{"a":1}}']) expect(() => parseChoices(bad)).toThrow()
  })
  it("只收清单里的任务和它允许的引擎", () => {
    expect(validateChanges(jobs, { b: "agy", a: "off" }).ok).toBe(true)
    for (const bad of [{ b: "codex" }, { z: "agy" }, { a: "rm -rf" }, { a: 1 }, {}, null, [], { __proto__x: "agy" }]) expect(validateChanges(jobs, bad).ok).toBe(false)
  })
  it("批量切换不碰停用的和不支持的", () => {
    expect(bulkChanges(jobs, { a: "agy", b: "agy" }, "codex")).toEqual({ a: "codex" })
    expect(bulkChanges(jobs, { a: "off", b: "agy" }, "claude")).toEqual({ b: "claude" })
  })
  it("agy 份额：周窗口优先，没有就用近 7 天，坏数据为 null", () => {
    const u = { quota_windows: [{ group: "G", window: "weekly", resets_at: "r", totals: { total: 3e8 } }], windows: { d7: { totals: { total: 9 } } } }
    expect(agyShare(JSON.stringify(u), cap)).toEqual({ used: 3e8, cap: 1.5e9, share: 25, resets_at: "r" })
    expect(agyShare(JSON.stringify({ ...u, quota_windows: [] }), cap)?.used).toBe(9)
    expect(agyShare("", cap)).toBeNull()
  })
})

describe("job-engines 接口", () => {
  let dir: string
  const file = () => path.join(dir, "engines.json")
  const put = (body: unknown, headers: Record<string, string> = {}) =>
    PUT(new Request("http://x/api/job-engines", { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }))
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "je-"))
    await fs.writeFile(path.join(dir, "jobs.json"), CATALOG)
    for (const k of ["AGENT_ENGINE_CATALOG_DIR", "AGENT_ENGINE_CONFIG_DIR", "AGENT_ENGINE_STATE_DIR", "PORTAL_STATE_DIR"]) process.env[k] = dir
  })
  afterEach(async () => {
    for (const k of ["AGENT_ENGINE_CATALOG_DIR", "AGENT_ENGINE_CONFIG_DIR", "AGENT_ENGINE_STATE_DIR", "PORTAL_STATE_DIR"]) delete process.env[k]
    await fs.rm(dir, { recursive: true, force: true })
  })
  it("保存后读得回来，别的任务不丢，不留临时文件", async () => {
    const s0 = await (await GET()).json()
    const s1 = await (await put({ engines: { a: "codex" }, base_revision: s0.revision })).json()
    const r2 = await put({ engines: { b: "agy" }, base_revision: s1.revision })
    expect(r2.status).toBe(200)
    expect((await r2.json()).engines).toEqual({ a: "codex", b: "agy" })
    expect((await fs.readdir(dir)).sort()).toEqual(["engines.json", "jobs.json"])
  })
  it("两个人拿同一版本同时保存：只成一个，另一个 409", async () => {
    const rs = await Promise.all([put({ engines: { a: "off" }, base_revision: "" }), put({ engines: { b: "agy" }, base_revision: "" })])
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409])
  })
  it("版本过期 409 且不写", async () => {
    await put({ engines: { a: "codex" }, base_revision: "" })
    const before = await fs.readFile(file(), "utf8")
    expect((await put({ engines: { a: "agy" }, base_revision: "" })).status).toBe(409)
    expect(await fs.readFile(file(), "utf8")).toBe(before)
  })
  it("不合规的请求全部拒绝且不落盘", async () => {
    expect((await put({ engines: { b: "codex" }, base_revision: "" })).status).toBe(400)
    expect((await put({ engines: { a: "agy" } })).status).toBe(400)
    expect((await put("{")).status).toBe(400)
    expect((await put({ engines: { a: "agy" }, base_revision: "" }, { "content-type": "text/plain" })).status).toBe(415)
    expect((await put({ engines: { a: "agy" }, base_revision: "" }, { "sec-fetch-site": "cross-site" })).status).toBe(403)
    expect((await put({ engines: { a: "agy" }, base_revision: "", pad: "x".repeat(9000) })).status).toBe(413)
    await expect(fs.stat(file())).rejects.toThrow()
  })
  it("盘上配置坏了：读和写都报错，不覆盖", async () => {
    await fs.writeFile(file(), "{half")
    expect((await GET()).status).toBe(500)
    expect((await put({ engines: { a: "agy" }, base_revision: "" })).status).toBe(500)
    expect(await fs.readFile(file(), "utf8")).toBe("{half")
  })
})
