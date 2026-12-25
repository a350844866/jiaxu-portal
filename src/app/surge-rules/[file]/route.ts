import { NextRequest, NextResponse } from "next/server"
import { constants as fsConstants } from "node:fs"
import { open } from "fs/promises"
import { join } from "path"
import { isSafeRuleFileName } from "@/lib/request-security"

export const dynamic = "force-dynamic"

const RULES_DIR = process.env.SURGE_RULES_DIR || "./data/surge-rules"

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ file: string }> }
) {
  let fh: Awaited<ReturnType<typeof open>> | null = null
  try {
    const { file } = await params
    if (!isSafeRuleFileName(file)) {
      return new NextResponse("Not found", { status: 404 })
    }
    // O_NOFOLLOW blocks symlink escapes; O_NONBLOCK prevents hanging on a FIFO before stat()
    fh = await open(
      join(RULES_DIR, file),
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
    )
    const st = await fh.stat()
    if (!st.isFile()) {
      return new NextResponse("Not found", { status: 404 })
    }
    const content = await fh.readFile("utf-8")
    return new NextResponse(content, {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    })
  } catch {
    return new NextResponse("Not found", { status: 404 })
  } finally {
    await fh?.close().catch(() => {})
  }
}
