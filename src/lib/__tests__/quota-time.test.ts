import { describe, expect, it } from "vitest"
import { ageWithDrift, fmtCountdown, fmtResetClock, isRolledOver, parseIsoMs } from "@/lib/quota-time"

const NOW = Date.parse("2026-09-03T02:20:00Z")
const RESETS_AT = "2026-09-03T03:30:00.384478+00:00"

describe("parseIsoMs", () => {
  it("accepts 6-digit fractional seconds and +00:00 offsets", () => {
    expect(parseIsoMs("2026-09-03T03:30:00.019911+00:00")).toBe(Date.parse("2026-09-03T03:30:00.019Z"))
    expect(parseIsoMs("2026-09-03T02:08:20+00:00")).toBe(Date.parse("2026-09-03T02:08:20Z"))
    expect(parseIsoMs("garbage")).toBeNull()
    expect(parseIsoMs(null)).toBeNull()
  })
})

describe("isRolledOver / ageWithDrift", () => {
  it("only counts a window as rolled over once its reset time has passed", () => {
    expect(isRolledOver(RESETS_AT, NOW)).toBe(false)
    expect(isRolledOver(RESETS_AT, Date.parse("2026-09-03T03:31:00Z"))).toBe(true)
    expect(isRolledOver(null, NOW)).toBe(false)
  })
  it("keeps ageing with the local clock after the last successful fetch", () => {
    expect(ageWithDrift(100, NOW, NOW + 90_000)).toBe(190)
    expect(ageWithDrift(100, NOW, NOW - 5000)).toBe(95)
  })
})

describe("fmtCountdown", () => {
  it("formats d/h/m, sub-minute, past windows, and junk", () => {
    expect(fmtCountdown("2026-09-03T03:30:00.384478+00:00", NOW)).toBe("1h 10m")
    expect(fmtCountdown("2026-09-06T03:00:00Z", NOW)).toBe("3d 0h")
    expect(fmtCountdown("2026-09-03T02:55:30Z", NOW)).toBe("35m")
    expect(fmtCountdown("2026-09-03T02:20:30Z", NOW)).toBe("<1m")
    expect(fmtCountdown("2026-09-03T02:00:00Z", NOW)).toBe("已重置")
    expect(fmtCountdown(null, NOW)).toBe("—")
    expect(fmtCountdown("garbage", NOW)).toBe("—")
  })
})

describe("fmtResetClock", () => {
  it("renders the Beijing wall clock (UTC+8), optionally with weekday", () => {
    expect(fmtResetClock("2026-09-03T03:30:00.019911+00:00")).toBe("11:30")
    expect(fmtResetClock("2026-09-06T03:00:00Z", true)).toMatch(/周日.*11:00/)
    expect(fmtResetClock("2026-09-03T16:00:00Z")).toBe("00:00")
    expect(fmtResetClock(null)).toBe("")
  })
})
