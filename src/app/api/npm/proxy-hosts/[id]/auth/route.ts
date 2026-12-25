import { NextRequest, NextResponse } from "next/server"
import { setProxyHostAuth } from "@/lib/npm-client"
import { assertSameOriginWrite, readTextBounded } from "@/lib/request-security"

export const dynamic = "force-dynamic"

const MAX_BODY_BYTES = 4 * 1024

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const originErr = assertSameOriginWrite(request, { requireJson: true })
  if (originErr) return originErr

  try {
    const { id } = await params
    if (!/^[1-9]\d*$/.test(id)) {
      return NextResponse.json({ error: "Invalid id" }, { status: 400 })
    }
    const proxyId = Number(id)
    if (!Number.isSafeInteger(proxyId) || proxyId <= 0) {
      return NextResponse.json({ error: "Invalid id" }, { status: 400 })
    }

    const bodyRes = await readTextBounded(request, MAX_BODY_BYTES)
    if (!bodyRes.ok) {
      return NextResponse.json({ error: bodyRes.error }, { status: bodyRes.status })
    }
    let body: { enabled?: unknown }
    try {
      body = JSON.parse(bodyRes.text)
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
    }
    if (typeof body?.enabled !== "boolean") {
      return NextResponse.json({ error: "enabled must be boolean" }, { status: 400 })
    }

    const result = await setProxyHostAuth(proxyId, body.enabled)
    return NextResponse.json({
      id: result.id,
      domains: result.domain_names,
      accessListId: result.access_list_id,
    })
  } catch (e) {
    console.error("[npm-auth] update failed:", e)
    return NextResponse.json(
      { error: "NPM auth update failed" },
      { status: 502 }
    )
  }
}
