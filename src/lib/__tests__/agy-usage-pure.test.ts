import { describe, expect, it } from "vitest"
import {
  parseAgyUsageFrame,
  quotaWindowUsage,
  compareRows,
  rolledWindows,
  bjDate,
  fmtTok,
  tokensTitle,
  AGY_USAGE_STALE_MS,
  type AgyUsage,
} from "@/lib/agy-usage-pure"

const NOW = Date.parse("2026-11-30T12:00:00Z")
const T = (total: number, extra: Record<string, number> = {}) => ({
  gens: 1, convs: 1, input: 0, cache_read: 0, cache_write: 0, output: 0, thinking: 0, total, ...extra,
})
const win = (label: string, start: string, total: number) => ({
  label,
  start,
  totals: T(total),
  by_model: [{ model: "gemini-4-neon", ...T(total) }],
  by_host: [{ host: "home", ...T(total) }],
  by_project: [{ project: "review-bakeoff", ...T(total) }],
})
// 合并器真实一帧的形状(2026-11-30 19:52 北京, 数字简化)
const FRAME = {
  schema: 1,
  kind: "agy-usage",
  generated_at: "2026-11-30T11:58:00Z",
  tz: "Asia/Shanghai",
  today: "2026-11-30",
  month: "2026-11",
  hosts: [
    { host: "home", label: "家服", ok: true, error: null, age_seconds: 0, stale: false, ledger_gens: 1055, counted_gens: 1055 },
    { host: "mbp", label: "MBP（公司）", ok: false, error: "未收到该机帧（同步未安装或从未成功）", age_seconds: null, stale: true, ledger_gens: 0, counted_gens: 0 },
  ],
  windows: {
    today: win("今日", "2026-11-29T16:00:00Z", 100),
    d7: win("近 7 天", "2026-11-23T11:58:00Z", 700),
    month: win("本月", "2026-10-31T16:00:00Z", 900),
  },
  quota_windows: [
    { group: "GEMINI MODELS", window: "weekly", start: "2026-11-27T11:47:03Z", resets_at: "2026-12-04T11:47:03Z", totals: T(600) },
    { group: "GEMINI MODELS", window: "5h", start: "2026-11-30T10:49:03Z", resets_at: "2026-11-30T15:49:03Z", totals: T(30) },
  ],
  quota_note: null,
  all_time: { totals: T(900), first_ts: "2026-11-27T13:51:06Z", last_ts: "2026-11-30T11:16:10Z" },
  dedup: { counted_gens: 1056, cross_host_dups: 0, undated_gens: 0 },
}

function parse(frame: unknown = FRAME, now = NOW) {
  return parseAgyUsageFrame(JSON.stringify(frame), now)
}

describe("parseAgyUsageFrame", () => {
  it("正常帧: 三个窗口、额度窗、机器都解析出来", () => {
    const u = parse()
    expect(u.ok).toBe(true)
    if (!u.ok) return
    expect(u.age_seconds).toBe(120)
    expect(u.stale).toBe(false)
    expect(u.today).toBe("2026-11-30")
    expect(u.windows.month.totals.total).toBe(900)
    expect(u.windows.today.by_model[0]).toMatchObject({ name: "gemini-4-neon", total: 100, rest: false })
    expect(u.quota_windows).toHaveLength(2)
    expect(u.hosts.map((h) => [h.host, h.ok])).toEqual([["home", true], ["mbp", false]])
    expect(u.first_ts).toBe("2026-11-27T13:51:06Z")
  })

  it("坏 JSON / 结构不符 / 缺窗口: 不 ok, 固定文案不回显值", () => {
    expect(parseAgyUsageFrame("{", NOW)).toMatchObject({ ok: false, error: "用量快照不是合法 JSON" })
    expect(parse({ ...FRAME, kind: "<script>" })).toMatchObject({ ok: false, error: "用量快照结构不符(kind / schema)" })
    expect(parse({ ...FRAME, schema: 2 }).ok).toBe(false)
    expect(parse({ ...FRAME, generated_at: "x" })).toMatchObject({ ok: false, error: "用量快照缺 generated_at" })
    const two = { today: FRAME.windows.today, month: FRAME.windows.month }
    expect(parse({ ...FRAME, windows: two })).toMatchObject({ ok: false, error: "用量快照缺统计窗口" })
  })

  it("时间在未来: 不 ok; 超过 15 分钟: 陈旧", () => {
    expect(parse({ ...FRAME, generated_at: "2026-11-30T12:06:00Z" }).ok).toBe(false)
    const old = parse(FRAME, Date.parse(FRAME.generated_at) + AGY_USAGE_STALE_MS + 1000)
    expect(old.ok && old.stale).toBe(true)
  })

  it("计数不是非负安全整数的一律当 0; 名字截断; 行数有上限", () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ model: "m" + i, ...T(i) }))
    const f = {
      ...FRAME,
      windows: {
        ...FRAME.windows,
        today: { ...FRAME.windows.today, totals: { ...T(1), input: -5, output: 1.5, cache_read: "9" }, by_model: rows,
          by_project: [{ project: "x".repeat(500), ...T(1) }, { project: "", ...T(1) }, { ...T(1) }] },
      },
    }
    const u = parse(f)
    if (!u.ok) throw new Error("expected ok")
    expect(u.windows.today.totals).toMatchObject({ input: 0, output: 0, cache_read: 0, total: 1 })
    expect(u.windows.today.by_model).toHaveLength(20)
    expect(u.windows.today.by_project).toHaveLength(1)
    expect(u.windows.today.by_project[0].name).toHaveLength(128)
  })

  it("额度窗缺时间 / 窗口名不认识的条目丢掉", () => {
    const u = parse({ ...FRAME, quota_windows: [
      { group: "G", window: "daily", start: "2026-11-30T00:00:00Z", resets_at: "2026-12-01T00:00:00Z", totals: T(1) },
      { group: "G", window: "5h", start: "bad", resets_at: "2026-12-01T00:00:00Z", totals: T(1) },
      { group: "G", window: "5h", start: "2026-11-30T10:00:00Z", resets_at: "2026-11-30T15:00:00Z", totals: T(1) },
    ] })
    expect(u.ok && u.quota_windows.map((q) => q.window)).toEqual(["5h"])
  })
})

describe("quotaWindowUsage", () => {
  const u = parse() as Extract<AgyUsage, { ok: true }>
  it("按组名 + 窗口 + 重置时刻(±15 分钟)配对", () => {
    expect(quotaWindowUsage(u, "GEMINI MODELS", "weekly", "2026-12-04T11:48:00Z")?.total).toBe(600)
    expect(quotaWindowUsage(u, "GEMINI MODELS", "5h", "2026-11-30T15:49:03Z")?.total).toBe(30)
  })
  it("重置时刻对不上(中间翻过一次窗)/ 别的组 / 没有重置时刻: 不给", () => {
    expect(quotaWindowUsage(u, "GEMINI MODELS", "5h", "2026-11-30T20:49:03Z")).toBeNull()
    expect(quotaWindowUsage(u, "CLAUDE AND GPT MODELS", "weekly", "2026-12-04T11:47:03Z")).toBeNull()
    expect(quotaWindowUsage(u, "GEMINI MODELS", "weekly", null)).toBeNull()
    expect(quotaWindowUsage(undefined, "GEMINI MODELS", "weekly", "2026-12-04T11:47:03Z")).toBeNull()
  })
})

describe("compareRows", () => {
  it("三个窗口同名行并成一行, 按本月降序, 「其他」排最后", () => {
    const f = {
      ...FRAME,
      windows: {
        today: { ...win("今日", FRAME.windows.today.start, 5), by_model: [{ model: "b", ...T(5) }] },
        d7: { ...win("近 7 天", FRAME.windows.d7.start, 50), by_model: [{ model: "b", ...T(20) }, { model: "a", ...T(30) }] },
        month: { ...win("本月", FRAME.windows.month.start, 90), by_model: [
          { model: "(其他 2 个)", rest: true, ...T(999) }, { model: "b", ...T(40) }, { model: "a", ...T(50) },
        ] },
      },
    }
    const u = parse(f)
    if (!u.ok) throw new Error("expected ok")
    const rows = compareRows(u.windows, "by_model")
    expect(rows.map((r) => r.name)).toEqual(["a", "b", "(其他 2 个)"])
    expect(rows[1]).toMatchObject({ today: { total: 5 }, d7: { total: 20 }, month: { total: 40 } })
    expect(rows[0].today).toBeNull()
  })
})

describe("翻日 / 跨月", () => {
  const u = parse() as Extract<AgyUsage, { ok: true }>
  it("同一天: 都不算翻", () => {
    expect(rolledWindows(u, Date.parse("2026-11-30T15:59:00Z"))).toEqual({ today: false, d7: false, month: false })
  })
  it("11-30 的快照到了北京 12-01 00:00 还没换: 今日、本月都翻", () => {
    expect(rolledWindows(u, Date.parse("2026-11-30T16:00:00Z"))).toEqual({ today: true, d7: false, month: true })
  })
  it("月中翻日只翻今日", () => {
    const mid = parse({ ...FRAME, today: "2026-11-14", month: "2026-11" }) as Extract<AgyUsage, { ok: true }>
    expect(rolledWindows(mid, Date.parse("2026-11-14T16:30:00Z"))).toEqual({ today: true, d7: false, month: false })
  })
  it("旧格式快照没带日期: 按没翻处理", () => {
    const old = parse({ ...FRAME, today: undefined, month: undefined }) as Extract<AgyUsage, { ok: true }>
    expect(rolledWindows(old, Date.parse("2026-12-05T00:00:00Z"))).toEqual({ today: false, d7: false, month: false })
  })
  it("compareRows 把翻过的窗口整列置空", () => {
    const rows = compareRows(u.windows, "by_model", { today: true, month: true })
    expect(rows[0]).toMatchObject({ name: "gemini-4-neon", today: null, month: null, d7: { total: 700 } })
  })
})

describe("合并行与同名项目", () => {
  it("真有项目叫「(其他 1 个)」也不会和合并行撞在一起", () => {
    const f = {
      ...FRAME,
      windows: {
        ...FRAME.windows,
        month: { ...FRAME.windows.month, by_project: [
          { project: "(其他 1 个)", ...T(10) }, { project: "(其他 1 个)", rest: true, ...T(3) },
        ] },
      },
    }
    const u = parse(f) as Extract<AgyUsage, { ok: true }>
    const rows = compareRows(u.windows, "by_project").filter((r) => r.name === "(其他 1 个)")
    expect(rows.map((r) => [r.rest, r.month?.total])).toEqual([[false, 10], [true, 3]])
  })
})

describe("格式化", () => {
  it("bjDate 按北京时间切日", () => {
    expect(bjDate(Date.parse("2026-11-29T15:59:59Z"))).toBe("2026-11-29")
    expect(bjDate(Date.parse("2026-11-29T16:00:00Z"))).toBe("2026-11-30")
  })
  it("fmtTok / tokensTitle", () => {
    expect(fmtTok(999)).toBe("999")
    expect(fmtTok(2616095)).toBe("2.62M")
    expect(fmtTok(1.2e9)).toBe("1.20B")
    expect(tokensTitle(T(10, { input: 1, cache_read: 2, output: 7, thinking: 5 }))).toBe(
      "合计 10 · 输入 1 · 缓存命中 2 · 输出 7(含思考 5) · 1 次生成 · 1 个会话",
    )
  })
})
