import { NextRequest, NextResponse } from "next/server"
import {
  getConfig,
  verifyPassword,
  verifyTotp,
  createSessionToken,
  checkRateLimit,
  recordFailedAttempt,
  clearRateLimit,
  sessionCookieOptions,
  clientIp,
} from "@/lib/auth"
import { assertSameOriginWrite, readTextBounded } from "@/lib/request-security"

export const dynamic = "force-dynamic"

const MAX_BODY_BYTES = 8 * 1024

export async function POST(request: NextRequest) {
  const originErr = assertSameOriginWrite(request, { requireJson: true })
  if (originErr) return originErr

  // 不可伪造的真实来源 IP(X-Real-IP 优先),否则限流可被轮换最左 XFF 绕过
  const ip = clientIp(request.headers.get("x-real-ip"), request.headers.get("x-forwarded-for"))

  // Rate limit check
  const limit = checkRateLimit(ip)
  if (!limit.allowed) {
    const minutes = Math.ceil((limit.retryAfterMs || 0) / 60000)
    return NextResponse.json(
      { error: `登录尝试过多，请 ${minutes} 分钟后重试` },
      { status: 429 }
    )
  }

  const config = await getConfig()
  if (!config) {
    return NextResponse.json({ error: "请先完成初始设置" }, { status: 400 })
  }

  const bodyRes = await readTextBounded(request, MAX_BODY_BYTES)
  if (!bodyRes.ok) {
    return NextResponse.json({ error: bodyRes.error }, { status: bodyRes.status })
  }
  let body: { password?: unknown; totp?: unknown }
  try {
    body = JSON.parse(bodyRes.text)
  } catch {
    return NextResponse.json({ error: "请求体不是合法 JSON" }, { status: 400 })
  }
  const password = typeof body?.password === "string" ? body.password : ""
  const totp = typeof body?.totp === "string" ? body.totp : ""

  if (!password || !totp) {
    return NextResponse.json({ error: "密码和验证码不能为空" }, { status: 400 })
  }

  // Verify password
  const pwOk = await verifyPassword(password, config.passwordHash)
  if (!pwOk) {
    recordFailedAttempt(ip)
    return NextResponse.json({ error: "密码或验证码错误" }, { status: 401 })
  }

  // Verify TOTP
  const totpOk = verifyTotp(totp, config.totpSecret)
  if (!totpOk) {
    recordFailedAttempt(ip)
    return NextResponse.json({ error: "密码或验证码错误" }, { status: 401 })
  }

  // Success
  clearRateLimit(ip)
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
