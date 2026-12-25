import { NextRequest, NextResponse } from "next/server"
import { sessionCookieOptions } from "@/lib/auth"
import { assertSameOriginWrite } from "@/lib/request-security"

export const dynamic = "force-dynamic"

export async function POST(request: NextRequest) {
  const originErr = assertSameOriginWrite(request)
  if (originErr) return originErr

  // 必须用与登录相同的作用域(domain/path/secure)清 cookie,否则局域网 HTTP 误设 Secure
  // 会被浏览器拒收、公网域名不对齐会删错 host-only cookie → 登出无效。
  const isSecure =
    (request.headers.get("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase() === "https"
  const host = request.headers.get("host")?.split(":")[0] || undefined
  const res = NextResponse.json({ ok: true })
  res.cookies.set({
    ...sessionCookieOptions(isSecure, host),
    value: "",
    maxAge: 0,
  })
  return res
}
