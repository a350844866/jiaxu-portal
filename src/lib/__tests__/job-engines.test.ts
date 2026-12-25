import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { applyChanges, bulkChanges, effective, parseCatalog, parseChanges, parseChoices, parseStatus, statusLines, validateChanges } from "@/lib/job-engines-pure"
import { GET, PUT } from "@/app/api/job-engines/route"

const CATALOG = JSON.stringify({
  engines: { agy: { weekly_cap: { share_pct: 25, capacity_tokens: 6e9, group: "G" } } },
  jobs: [
    { id: "a", group: "x", label: "甲", schedule: "s", default: "off", allowed: ["claude", "codex", "agy"], weight: "轻" },
    { id: "b", group: "x", label: "乙", schedule: "s", default: "off", allowed: ["claude", "agy"], weight: "重", note: "n" },
  ],
})
const { jobs } = parseCatalog(CATALOG)

describe("job-engines 纯函数", () => {
  it("没选过用默认；坏配置要抛，不能当空", () => {
    expect(effective(jobs, { a: "agy" })).toEqual({ a: "agy", b: "off" })
    expect(parseChoices('{"engines":{"a":"off","b":"agy"},"paused":["c"]}')).toEqual({ engines: { b: "agy" }, paused: ["a", "c"] })
    for (const bad of ["{", "[]", "{}", '{"engines":{"a":1}}', '{"engines":{},"paused":"a"}', '{"engines":{},"paused":null}']) expect(() => parseChoices(bad)).toThrow()
  })
  it("只收清单里的任务和它允许的引擎", () => {
    expect(validateChanges(jobs, {}, { b: "agy", a: "off" }).ok).toBe(true)
    expect(validateChanges(jobs, { a: "agy" }, { a: "on" }).ok).toBe(true)
    expect(validateChanges(jobs, { a: "off" }, { a: "on" }).ok).toBe(false)
    for (const bad of [{ b: "codex" }, { z: "agy" }, { a: "rm -rf" }, { a: 1 }, {}, null, [], { __proto__x: "agy" }]) expect(validateChanges(jobs, {}, bad).ok).toBe(false)
  })
  it("批量切换不碰停用的和不支持的", () => {
    expect(bulkChanges(jobs, { a: "agy", b: "agy" }, [], "codex")).toEqual({ a: "codex" })
    expect(bulkChanges(jobs, { a: "agy", b: "agy" }, ["a"], "claude")).toEqual({ b: "claude" })
  })
  it("改动记录写明从什么改到什么", () => {
    const r = applyChanges(jobs, { engines: { a: "agy" }, paused: ["a"] }, { a: "codex", b: "agy" })
    expect(r.next).toEqual({ engines: { a: "codex", b: "agy" }, paused: ["a"] })
    expect(r.log).toEqual([{ job: "a", from: "off", to: "codex" }, { job: "b", from: "off", to: "agy" }])
    const l = (ts: string) => JSON.stringify({ ts, via: "v", job: "a", from: "x", to: "y" })
    expect(parseChanges([l("2026-01-01") + "\n坏行\n", l("2026-01-03") + "\n" + l("2026-01-02")], 2).map((x) => x.ts)).toEqual(["2026-01-03", "2026-01-02"])
  })
  it("状态快照坏了当没有；份额只转述派单器的判定", () => {
    expect(parseStatus("{").agy).toBeNull()
    const s = parseStatus(JSON.stringify({ generated_at: "t", jobs: { a: { state: "ok" } }, agy: { blocked: false, used: 2, cap: 1, share: 25, account_used_pct: 7 } }))
    expect([s.status_at, s.agy?.blocked, s.status.a.state]).toEqual(["t", false, "ok"])
  })
  it("状态行：失败写原因，部分完成 / 快超时要看，停用的不报警", () => {
    const tones = (x: Parameters<typeof statusLines>[0], p = false) => statusLines(x, p).map((l) => l.tone)
    const t = 1798163432
    expect(tones(undefined)).toEqual([])
    expect(tones({ started: t, ended: t, state: "ok", engine: "claude" })).toEqual(["muted"])
    expect(statusLines({ started: t, ended: t, state: "bad", engine: "agy", text: "超时" }, false)[0].text).toContain("agy 失败：超时")
    expect(tones({ started: t, state: "warn", calls: 3, failed_calls: 1, tight: { seconds: 174 * 60, limit: 180 * 60 } })).toEqual(["warn", "warn", "warn"])
    expect(tones({ started: t, state: "blocked", text: "份额", missed: "该跑没跑" })).toEqual(["bad", "bad"])
    expect(tones({ started: t, state: "bad", missed: "x" }, true)).toEqual(["muted"])
  })
})

describe("job-engines 接口", () => {
  let dir: string
  const file = () => path.join(dir, "engines.json")
  const put = (body: unknown, headers: Record<string, string> = {}) =>
    PUT(new Request("http://x/api/job-engines", { method: "PUT", headers: { "content-type": "application/json", origin: "http://x", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }))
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
    const s2 = await r2.json()
    expect(s2.engines).toEqual({ a: "codex", b: "agy" })
    expect((await fs.readdir(dir)).sort()).toEqual(["changes.jsonl", "engines.json", "jobs.json"])
    // 停用不丢引擎；停用时换引擎仍是停用；启用后按新引擎
    const s3 = await (await put({ engines: { a: "off" }, base_revision: s2.revision })).json()
    expect([s3.engines.a, s3.paused]).toEqual(["codex", ["a"]])
    const s4 = await (await put({ engines: { a: "claude" }, base_revision: s3.revision })).json()
    expect([s4.engines.a, s4.paused]).toEqual(["claude", ["a"]])
    const s5 = await (await put({ engines: { a: "on" }, base_revision: s4.revision })).json()
    expect([s5.engines.a, s5.paused, s5.changes.length]).toEqual(["claude", [], 5])
    expect(JSON.parse(await fs.readFile(file(), "utf8"))).toMatchObject({ engines: { a: "claude", b: "agy" }, paused: [] })
  })
  it("两个人拿同一版本同时保存：只成一个，另一个 409", async () => {
    const rs = await Promise.all([put({ engines: { a: "off" }, base_revision: "" }), put({ engines: { b: "agy" }, base_revision: "" })])
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409])
  })
  it("命令行正拿着锁时等它放；废弃的锁会清掉", async () => {
    const lock = path.join(dir, ".lock")
    await fs.writeFile(lock, "")
    setTimeout(() => void fs.unlink(lock), 250)
    expect((await put({ engines: { a: "agy" }, base_revision: "" })).status).toBe(200)
    const { revision } = await (await GET()).json()
    await fs.writeFile(lock, "")
    await fs.utimes(lock, 1, 1)
    expect((await put({ engines: { a: "codex" }, base_revision: revision })).status).toBe(200)
    await expect(fs.stat(lock)).rejects.toThrow()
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
