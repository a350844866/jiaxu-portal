import { describe, expect, it } from "vitest"
import {
  parseAgyFrame,
  agyUsedPct,
  fmtAgyUsed,
  agyGroupLabel,
  agyWindowLabel,
  sortAgyBuckets,
  agyBucketView,
  AGY_STALE_MS,
  AGY_FUTURE_SKEW_MS,
  type AgyBucket,
} from "@/lib/agy-quota-pure"

// 采样器真实一帧(2026-11-28 12:15 北京, agy 1.5.18): 两个模型组, 各有周额度 + 5 小时窗;
// Claude+GPT 组的 5 小时窗没用过, 官方显示 Quota available、不给刷新时间
const NOW = Date.parse("2026-11-28T04:17:00Z")
const FRAME = {
  schema: 1,
  ts: "2026-11-28T04:15:31Z",
  ok: true,
  error: null,
  interval_seconds: 600,
  source: "agy /usage",
  sampled_at: "2026-11-28T04:15:39Z",
  cli_version: "1.5.18",
  plan: "Google AI Ultra",
  groups: [
    {
      name: "GEMINI MODELS",
      models: "Gemini 4 Neon, Gemini 4 Carbon, Gemini 3.8 Flash",
      buckets: [
        { window: "weekly", label: "Weekly Limit Remaining", remaining_pct: 94.76, status: "refreshes", status_text: "Refreshes in 6d 7h 31m", resets_at: "2026-12-04T11:46:39Z" },
        { window: "5h", label: "Five Hour Limit Remaining", remaining_pct: 98.93, status: "refreshes", status_text: "Refreshes in 4h 37m", resets_at: "2026-11-28T08:52:39Z" },
      ],
    },
    {
      name: "CLAUDE AND GPT MODELS",
      models: "Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B",
      buckets: [
        { window: "weekly", label: "Weekly Limit Remaining", remaining_pct: 79.16, status: "refreshes", status_text: "Refreshes in 6d 10h 5m", resets_at: "2026-12-04T14:20:39Z" },
        { window: "5h", label: "Five Hour Limit Remaining", remaining_pct: 100.0, status: "available", status_text: "Quota available", resets_at: null },
      ],
    },
  ],
}

function okFrame(over: Record<string, unknown> = {}, now = NOW) {
  const q = parseAgyFrame(JSON.stringify({ ...FRAME, ...over }), now)
  if (!q.ok) throw new Error(`expected ok, got ${q.error}`)
  return q
}

function bucket(over: Partial<AgyBucket> = {}): AgyBucket {
  return { window: "weekly", label: "Weekly Limit Remaining", remaining_pct: 80, status: "refreshes", status_text: null, resets_at: "2026-12-04T14:20:39Z", ...over }
}

describe("parseAgyFrame", () => {
  it("解析真实帧: 两组四个桶, 年龄按 sampled_at 算", () => {
    const q = okFrame()
    expect(q.sampled_at).toBe("2026-11-28T04:15:39Z")
    expect(q.age_seconds).toBe(81)
    expect(q.stale).toBe(false)
    expect(q.plan).toBe("Google AI Ultra")
    expect(q.cli_version).toBe("1.5.18")
    expect(q.last_error).toBeNull()
    expect(q.groups.map((g) => [g.name, g.buckets.map((b) => [b.window, b.remaining_pct, b.status])])).toEqual([
      ["GEMINI MODELS", [["weekly", 94.76, "refreshes"], ["5h", 98.93, "refreshes"]]],
      ["CLAUDE AND GPT MODELS", [["weekly", 79.16, "refreshes"], ["5h", 100, "available"]]],
    ])
  })

  it("最近一次采样失败但带着上次成功的数: 仍 ok, 原因进 last_error, 年龄仍按上次成功算", () => {
    const q = okFrame({ ok: false, error: "SampleError: 等 /usage 面板 超时(30s)", ts: "2026-11-28T04:55:31Z" }, Date.parse("2026-11-28T04:56:00Z"))
    expect(q.last_error).toBe("SampleError: 等 /usage 面板 超时(30s)")
    expect(q.age_seconds).toBe(40 * 60 + 21)
    expect(q.stale).toBe(true)
    expect(q.groups).toHaveLength(2)
  })

  it("从没成功过的失败帧: 不 ok, 带原因", () => {
    const q = parseAgyFrame(JSON.stringify({ schema: 1, ts: "2026-11-28T04:15:31Z", ok: false, error: "SampleError: agy 停在登录界面", sampled_at: null, groups: [] }), NOW)
    expect(q).toMatchObject({ ok: false, error: "采样失败: SampleError: agy 停在登录界面", sampled_at: null, age_seconds: null, stale: true })
  })

  it("帧 ok 却缺 sampled_at: 不 ok, 原因说的是缺时间而不是缺额度", () => {
    const q = parseAgyFrame(JSON.stringify({ ...FRAME, sampled_at: null }), NOW)
    expect(q).toMatchObject({ ok: false, sampled_at: null, age_seconds: null, stale: true })
    expect(q.ok === false && q.error).toContain("缺 sampled_at")
    const empty = parseAgyFrame(JSON.stringify({ ...FRAME, groups: [] }), NOW)
    expect(empty.ok === false && empty.error).toBe("额度帧里没有可用额度")
  })

  it("超过阈值才算陈旧", () => {
    const sampled = Date.parse(FRAME.sampled_at)
    expect(okFrame({}, sampled + AGY_STALE_MS).stale).toBe(false)
    expect(okFrame({}, sampled + AGY_STALE_MS + 1000).stale).toBe(true)
  })

  it("帧时间在未来超过容差: 不 ok(否则年龄被夹成 0 会永远新鲜)", () => {
    const sampled = Date.parse(FRAME.sampled_at)
    expect(okFrame({}, sampled - AGY_FUTURE_SKEW_MS).age_seconds).toBe(0)
    const q = parseAgyFrame(JSON.stringify(FRAME), sampled - AGY_FUTURE_SKEW_MS - 1000)
    expect(q.ok).toBe(false)
  })

  it("坏输入一律不 ok、不抛", () => {
    for (const raw of ["", "not json", "null", "[]", "42", JSON.stringify({ ok: true }), JSON.stringify({ ...FRAME, groups: "x" }), JSON.stringify({ ...FRAME, sampled_at: "昨天" })]) {
      const q = parseAgyFrame(raw, NOW)
      expect(q.ok).toBe(false)
      expect(q.stale).toBe(true)
    }
  })

  it("丢掉没有桶名 / 既无数值又无状态的桶, 以及因此变空的组; 夹住越界值和未知枚举", () => {
    const q = okFrame({
      groups: [
        { name: "EMPTY MODELS", buckets: [{ label: "X", remaining_pct: null, status: "unknown" }, { remaining_pct: 50 }, null] },
        { name: "GEMINI MODELS", models: 123, buckets: [
          { window: "daily", label: "Daily Limit Remaining", remaining_pct: 99.5, status: "weird", resets_at: "not a date" },
          { window: "weekly", label: "Weekly Limit Remaining", remaining_pct: "12", status: "disabled" },
          { window: "5h", label: "Five Hour Limit Remaining", remaining_pct: 140, status: "refreshes" },
          { window: "5h", label: "Five Hour Limit Remaining", remaining_pct: -3, status: "unknown" },
        ] },
        { buckets: [{ label: "no group name", remaining_pct: 1 }] },
      ],
    })
    expect(q.groups).toHaveLength(1)
    expect(q.groups[0].models).toBeNull()
    // 越界的数值不夹成 0 / 100: 当没有数值(有已知状态的桶留下、显示「—」, 什么都没有的桶丢掉)
    expect(q.groups[0].buckets).toEqual([
      { window: "other", label: "Daily Limit Remaining", remaining_pct: 99.5, status: "unknown", status_text: null, resets_at: null },
      { window: "weekly", label: "Weekly Limit Remaining", remaining_pct: null, status: "disabled", status_text: null, resets_at: null },
      { window: "5h", label: "Five Hour Limit Remaining", remaining_pct: null, status: "refreshes", status_text: null, resets_at: null },
    ])
  })
})

describe("已用 % 换算与格式", () => {
  it("已用 = 100 − 剩余, 浮点不带尾巴", () => {
    expect(agyUsedPct(bucket({ remaining_pct: 94.76 }))).toBe(5.24)
    expect(agyUsedPct(bucket({ remaining_pct: 100 }))).toBe(0)
    expect(agyUsedPct(bucket({ remaining_pct: 0 }))).toBe(100)
    expect(agyUsedPct(bucket({ remaining_pct: null }))).toBeNull()
  })

  it("10 以下留一位小数, 以上取整", () => {
    expect(fmtAgyUsed(null)).toBe("—")
    expect(fmtAgyUsed(0)).toBe("0%")
    expect(fmtAgyUsed(0.04)).toBe("0%")
    expect(fmtAgyUsed(1.07)).toBe("1.1%")
    expect(fmtAgyUsed(5.24)).toBe("5.2%")
    expect(fmtAgyUsed(9.96)).toBe("10%")
    expect(fmtAgyUsed(20.84)).toBe("21%")
    expect(fmtAgyUsed(100)).toBe("100%")
  })
})

describe("标签与排序", () => {
  it("组名", () => {
    expect(agyGroupLabel("GEMINI MODELS")).toBe("Gemini")
    expect(agyGroupLabel("CLAUDE AND GPT MODELS")).toBe("Claude + GPT")
    expect(agyGroupLabel("CLAUDE MODELS")).toBe("Claude")
    expect(agyGroupLabel("MODEL CREDITS")).toBe("MODEL CREDITS")
    expect(agyGroupLabel("OPEN MODELS")).toBe("OPEN")
  })

  it("窗口名: 不认识的窗口用官方原文", () => {
    expect(agyWindowLabel(bucket({ window: "5h" }))).toBe("5 小时窗")
    expect(agyWindowLabel(bucket({ window: "weekly" }))).toBe("本周")
    expect(agyWindowLabel(bucket({ window: "other", label: "Daily Limit Remaining" }))).toBe("Daily Limit Remaining")
  })

  it("5 小时窗排在周额度前面", () => {
    const sorted = sortAgyBuckets(okFrame().groups[0].buckets)
    expect(sorted.map((b) => b.window)).toEqual(["5h", "weekly"])
  })
})

describe("agyBucketView", () => {
  it("有重置时间: 倒计时 + 北京墙钟(周额度带星期)", () => {
    const [weekly, fiveHour] = okFrame().groups[0].buckets
    expect(agyBucketView(weekly, NOW)).toEqual({ used: 5.24, status: "重置 6d 7h", detail: "周五 19:46", tone: "normal" })
    expect(agyBucketView(fiveHour, NOW)).toEqual({ used: 1.07, status: "重置 4h 35m", detail: "16:52", tone: "normal" })
  })

  it("窗口还没开始计时: 未使用", () => {
    const b = okFrame().groups[1].buckets[1]
    expect(agyBucketView(b, NOW)).toEqual({ used: 0, status: "未使用", detail: null, tone: "muted" })
  })

  it("帧里的重置时刻已过: 数字是上一个窗口的, 不显示", () => {
    const b = bucket({ window: "5h", remaining_pct: 12, resets_at: "2026-11-28T04:16:00Z" })
    expect(agyBucketView(b, NOW)).toEqual({ used: null, status: "已重置", detail: "等下次采样", tone: "muted" })
  })

  it("剩余为 0 但面板只给了刷新时间: 也按用尽显示", () => {
    const b = bucket({ window: "5h", remaining_pct: 0, status: "refreshes", resets_at: "2026-11-28T06:17:00Z" })
    expect(agyBucketView(b, NOW)).toEqual({ used: 100, status: "已用尽 · 重置 2h 0m", detail: "14:17", tone: "bad" })
    // 还剩一点点不算用尽(显示上已用会四舍五入成 100%, 但状态仍是正常倒计时)
    expect(agyBucketView(bucket({ remaining_pct: 0.04 }), NOW)).toMatchObject({ used: 99.96, tone: "normal", status: "重置 6d 10h" })
  })

  it("用尽 / 停用 / 未知状态", () => {
    expect(agyBucketView(bucket({ window: "5h", remaining_pct: 0, status: "exhausted", resets_at: "2026-11-28T06:17:00Z" }), NOW)).toEqual({
      used: 100, status: "已用尽 · 重置 2h 0m", detail: "14:17", tone: "bad",
    })
    expect(agyBucketView(bucket({ remaining_pct: 0, status: "exhausted", resets_at: null }), NOW)).toMatchObject({ status: "已用尽", tone: "bad" })
    expect(agyBucketView(bucket({ remaining_pct: null, status: "disabled", resets_at: null }), NOW)).toEqual({ used: null, status: "已停用", detail: null, tone: "muted" })
    const weeklyHit = "Disabled: You have hit your weekly limit, the 5-hour limit does not currently apply. Your weekly limit will fully refresh in 4 days, 22 hours."
    expect(agyBucketView(bucket({ window: "5h", remaining_pct: null, status: "disabled", status_text: weeklyHit, resets_at: null }), NOW)).toEqual({ used: null, status: "暂不计", detail: "周额度已用尽", tone: "muted" })
    expect(agyBucketView(bucket({ status: "unknown", status_text: "Something new", resets_at: null }), NOW)).toMatchObject({ status: "Something new" })
    expect(agyBucketView(bucket({ status: "unknown", status_text: null, resets_at: null }), NOW)).toMatchObject({ status: "—" })
  })
})
