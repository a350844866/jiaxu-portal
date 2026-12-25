import { NextRequest, NextResponse } from "next/server"
import {
  isSetupComplete,
  hashPassword,
  verifyTotp,
  saveConfig,
  generateJwtSecret,
  createSessionToken,
  sessionCookieOptions,
} from "@/lib/auth"
import { assertSameOriginWrite, readTextBounded } from "@/lib/request-security"

export const dynamic = "force-dynamic"

const MAX_BODY_BYTES = 8 * 1024

export async function POST(request: NextRequest) {
  const originErr = assertSameOriginWrite(request, { requireJson: true })
  if (originErr) return originErr

  // Only allow setup once
  if (await isSetupComplete()) {
    return NextResponse.json({ error: "已完成设置，无法重复操作" }, { status: 400 })
  }

  const bodyRes = await readTextBounded(request, MAX_BODY_BYTES)
  if (!bodyRes.ok) {
    return NextResponse.json({ error: bodyRes.error }, { status: bodyRes.status })
  }
  let body: { password?: unknown; totpSecret?: unknown; totpCode?: unknown }
  try {
    body = JSON.parse(bodyRes.text)
  } catch {
    return NextResponse.json({ error: "请求体不是合法 JSON" }, { status: 400 })
  }
  const password = typeof body?.password === "string" ? body.password : ""
  const totpSecret = typeof body?.totpSecret === "string" ? body.totpSecret : ""
  const totpCode = typeof body?.totpCode === "string" ? body.totpCode : ""

  if (!password || password.length < 6) {
    return NextResponse.json({ error: "密码至少 6 位" }, { status: 400 })
  }

  if (!totpSecret || !totpCode) {
    return NextResponse.json({ error: "请扫码并输入验证码" }, { status: 400 })
  }

  // Verify the TOTP code matches the secret
  if (!verifyTotp(totpCode, totpSecret)) {
    return NextResponse.json({ error: "验证码不正确，请重试" }, { status: 400 })
  }

  // Save config
  const config = {
    passwordHash: await hashPassword(password),
    totpSecret,
    jwtSecret: generateJwtSecret(),
  }
  await saveConfig(config)

  // Auto-login after setup
  const token = await createSessionToken(config)
  const isSecure = request.headers.get("x-forwarded-proto") === "https"
  const host = request.headers.get("host")?.split(":")[0] || ""

  const res = NextResponse.json({ ok: true })
  res.cookies.set({
    ...sessionCookieOptions(isSecure, host),
    value: token,
  })
  return res
}
