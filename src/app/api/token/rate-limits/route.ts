import { NextResponse } from "next/server"
import { getRateLimitUsage } from "@/lib/usage-db"
import { fetchAgyQuota } from "@/lib/agy-quota"
import { fetchAgyUsage } from "@/lib/agy-usage"

export const dynamic = "force-dynamic"
export const revalidate = 0

export async function GET() {
  try {
    const now = Date.now()
    // Antigravity(agy) 官方额度帧 / token 用量快照是宿主写的小文件, 永不 throw
    const [data, agy_quota, agy_usage] = await Promise.all([
      getRateLimitUsage(),
      fetchAgyQuota(now),
      fetchAgyUsage(now),
    ])
    return NextResponse.json({ ...data, agy_quota, agy_usage }, {
      headers: { "Cache-Control": "no-store" },
    })
  } catch (err) {
    console.error("[api/token/rate-limits]", err)
    return NextResponse.json(
      { error: "usage_db_unavailable", detail: String(err) },
      { status: 503 },
    )
  }
}
