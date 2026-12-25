import { NextRequest, NextResponse } from "next/server"
import { constants as fsConstants } from "node:fs"
import { open, writeFile, rename, unlink, readdir } from "fs/promises"
import { randomBytes } from "node:crypto"
import { join } from "path"
import {
  assertSameOriginWrite,
  isSafeRuleFileName,
  readTextBounded,
} from "@/lib/request-security"

export const dynamic = "force-dynamic"

const RULES_DIR = process.env.SURGE_RULES_DIR || "./data/surge-rules"
const MAX_BODY_BYTES = 512 * 1024

export async function GET(request: NextRequest) {
  const file = request.nextUrl.searchParams.get("file")
  try {
    if (file !== null) {
      if (!isSafeRuleFileName(file)) {
        return NextResponse.json({ error: "Invalid rule filename" }, { status: 400 })
      }
      let fh: Awaited<ReturnType<typeof open>> | null = null
      try {
        fh = await open(
          join(RULES_DIR, file),
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
        )
        const st = await fh.stat()
        if (!st.isFile()) {
          return NextResponse.json({ error: "Rule file not found" }, { status: 404 })
        }
        const content = await fh.readFile("utf-8")
        return NextResponse.json({ file, content })
      } finally {
        await fh?.close().catch(() => {})
      }
    }
    // List only regular .list files (exclude symlinks/directories)
    const entries = await readdir(RULES_DIR, { withFileTypes: true })
    const files = entries
      .filter((e) => e.isFile() && isSafeRuleFileName(e.name))
      .map((e) => e.name)
      .sort()
    return NextResponse.json({ files })
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === "ENOENT" || code === "ELOOP") {
      return NextResponse.json({ error: "Rule file not found" }, { status: 404 })
    }
    console.error("[surge-rules] GET failed:", e)
    return NextResponse.json({ error: "Failed to read surge rules" }, { status: 500 })
  }
}

export async function PUT(request: NextRequest) {
  const originErr = assertSameOriginWrite(request, { requireJson: true })
  if (originErr) return originErr

  const bodyRes = await readTextBounded(request, MAX_BODY_BYTES)
  if (!bodyRes.ok) {
    return NextResponse.json({ error: bodyRes.error }, { status: bodyRes.status })
  }

  let parsed: { file?: unknown; content?: unknown }
  try {
    parsed = JSON.parse(bodyRes.text)
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }

  const { file, content } = parsed
  if (typeof file !== "string" || typeof content !== "string") {
    return NextResponse.json({ error: "file and content required" }, { status: 400 })
  }
  if (!isSafeRuleFileName(file)) {
    return NextResponse.json({ error: "Only valid .list filenames allowed" }, { status: 400 })
  }

  const target = join(RULES_DIR, file)
  const tmp = join(RULES_DIR, `.${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
  try {
    await writeFile(tmp, content, "utf-8")
    await rename(tmp, target)
    return NextResponse.json({ ok: true, file })
  } catch (e) {
    await unlink(tmp).catch(() => {})
    console.error("[surge-rules] PUT failed:", e)
    return NextResponse.json({ error: "Failed to save surge rule" }, { status: 500 })
  }
}
