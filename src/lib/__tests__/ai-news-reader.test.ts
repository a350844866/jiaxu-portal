import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// The reader keeps a module-level failure cooldown map, so each test loads a fresh module.
async function loadReader() {
  vi.resetModules()
  return import("@/lib/ai-news-reader")
}

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", date: "Thu, 04 Dec 2026 03:00:00 GMT", ...init.headers },
  })
}

const v1Daily = {
  schemaVersion: 1,
  report: {
    date: "2026-12-04",
    generatedAt: "2026-12-04T00:00:25.428Z",
    windowStart: "2026-12-03T00:00:00.000Z",
    windowEnd: "2026-12-04T00:00:00.000Z",
    links: { aihot: "https://aihot.news/daily/2026-12-04" },
    lead: { title: "Lead title", leadParagraph: "Lead paragraph" },
    sections: [
      {
        label: "论文研究",
        items: [
          {
            id: "a",
            title: "Paper A",
            summary: "sum A",
            source: { id: "s", name: "arXiv" },
            links: { aihot: "https://aihot.news/items/a", original: "https://arxiv.org/abs/1" },
          },
        ],
      },
      {
        label: "模型发布/更新",
        items: [
          // no original link, no source, null summary
          { id: "b", title: "Model B", summary: null, links: { aihot: "https://aihot.news/items/b" } },
        ],
      },
    ],
  },
}

describe("ai-news-reader (aihot v1)", () => {
  const fetchMock = vi.fn()
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal("fetch", fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("readToday hits /api/v1/dailies/latest with compression and maps v1 fields", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(v1Daily))
    const { readToday, orderSections, totalItems } = await loadReader()
    const snap = await readToday()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("https://aihot.news/api/v1/dailies/latest")
    expect(init.headers["Accept-Encoding"]).toMatch(/gzip/)
    expect(init.headers["User-Agent"]).not.toMatch(/Mozilla/)

    expect(snap.ok).toBe(true)
    expect(snap.fetchedAt).toBe("Thu, 04 Dec 2026 03:00:00 GMT")
    const daily = snap.daily!
    expect(daily.date).toBe("2026-12-04")
    expect(daily.lead).toEqual({ title: "Lead title", paragraph: "Lead paragraph" })
    expect(totalItems(daily)).toBe(2)
    // 论文研究 sorts after 模型发布/更新
    expect(orderSections(daily.sections).map((s) => s.label)).toEqual(["模型发布/更新", "论文研究"])
    expect(daily.sections[0].items[0]).toEqual({
      title: "Paper A",
      summary: "sum A",
      sourceUrl: "https://arxiv.org/abs/1",
      sourceName: "arXiv",
    })
    expect(daily.sections[1].items[0]).toEqual({
      title: "Model B",
      summary: null,
      sourceUrl: "https://aihot.news/items/b",
      sourceName: "",
    })
  })

  it("readByDate hits /api/v1/dailies/{date} and rejects bad dates without fetching", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(v1Daily))
    const { readByDate } = await loadReader()
    expect((await readByDate("2026-12-01")).ok).toBe(true)
    expect(fetchMock.mock.calls[0][0]).toBe("https://aihot.news/api/v1/dailies/2026-12-01")

    const bad = await readByDate("12/01")
    expect(bad.ok).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("a 200 with a malformed report degrades to an error snapshot", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ schemaVersion: 1, report: {} }))
    const { readToday } = await loadReader()
    const snap = await readToday()
    expect(snap.ok).toBe(false)
    expect(snap.daily).toBeNull()
    expect(snap.error).toMatch(/v1/)
  })

  it("readDailies uses limit (clamped to 180) and maps links.aihot", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        schemaVersion: 1,
        count: 2,
        items: [
          { date: "2026-12-04", generatedAt: "x", leadTitle: "T", leadParagraph: "P", links: { aihot: "https://aihot.news/daily/2026-12-04" } },
          { date: "2026-12-03", generatedAt: "y" },
        ],
      }),
    )
    const { readDailies } = await loadReader()
    const list = await readDailies(500)
    expect(fetchMock.mock.calls[0][0]).toBe("https://aihot.news/api/v1/dailies?limit=180")
    expect(list.ok).toBe(true)
    expect(list.items[0].aihotUrl).toBe("https://aihot.news/daily/2026-12-04")
    expect(list.items[1]).toEqual({
      date: "2026-12-03",
      generatedAt: "y",
      leadTitle: null,
      leadParagraph: null,
      aihotUrl: "https://aihot.news/daily/2026-12-03",
    })
  })

  it("holds a failing URL for a cooldown instead of re-hitting upstream on every render", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-04T03:00:00Z"))
    fetchMock.mockResolvedValueOnce(jsonResponse({ title: "gone" }, { status: 404 }))
    const { readToday } = await loadReader()

    const first = await readToday()
    expect(first.ok).toBe(false)
    expect(first.error).toMatch(/HTTP 404/)

    const second = await readToday()
    expect(second.ok).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    vi.setSystemTime(new Date("2026-12-04T03:05:01Z"))
    fetchMock.mockResolvedValueOnce(jsonResponse(v1Daily))
    const third = await readToday()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(third.ok).toBe(true)
  })

  it("honours a longer Retry-After on 429", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-04T03:00:00Z"))
    fetchMock.mockResolvedValueOnce(jsonResponse({}, { status: 429, headers: { "retry-after": "900" } }))
    const { readToday } = await loadReader()
    await readToday()

    vi.setSystemTime(new Date("2026-12-04T03:10:00Z")) // past the 5 min default, inside Retry-After
    await readToday()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    vi.setSystemTime(new Date("2026-12-04T03:15:01Z"))
    fetchMock.mockResolvedValueOnce(jsonResponse(v1Daily))
    expect((await readToday()).ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("network errors also enter cooldown", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-04T03:00:00Z"))
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"))
    const { readToday } = await loadReader()
    expect((await readToday()).error).toMatch(/fetch failed/)
    expect((await readToday()).ok).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
