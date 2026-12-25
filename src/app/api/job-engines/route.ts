/**
 * 定时任务引擎的读写接口。鉴权走 proxy.ts 全局会话门禁（同 surge-rules / claude-topics 写接口）。
 *   GET → EnginesState
 *   PUT → { engines: {<任务 id>: <引擎|off|on>}, base_revision }（off / on 只管停用与启用）；版本对不上 409
 * 能写的只有「清单里的任务 → 清单允许的引擎」，写不进命令、路径或模型名。
 */
import { NextResponse } from "next/server"
import { loadState, saveChanges } from "@/lib/job-engines"
import { validateChanges } from "@/lib/job-engines-pure"
import { assertSameOriginWrite, readTextBounded } from "@/lib/request-security"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const MAX_BODY_BYTES = 8 * 1024
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } })
const msg = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? (e instanceof SyntaxError ? "不是合法 JSON" : e instanceof Error ? e.message : "未知错误")

export async function GET() {
  try {
    return json(await loadState())
  } catch (e) {
    return json({ error: `读引擎配置失败：${msg(e)}` }, 500)
  }
}

export async function PUT(req: Request) {
  // 会话 cookie 会被浏览器自动带上：只收同源发来的 JSON，别的站点的表单 / 跨域请求到不了写文件这一步
  const originErr = assertSameOriginWrite(req, { requireJson: true })
  if (originErr) return originErr
  const bodyRes = await readTextBounded(req, MAX_BODY_BYTES)
  if (!bodyRes.ok) return json({ error: "请求体过大" }, 413)
  let body: { engines?: unknown; base_revision?: unknown }
  try {
    body = JSON.parse(bodyRes.text)
  } catch {
    return json({ error: "请求体不是合法 JSON" }, 400)
  }
  if (typeof body?.base_revision !== "string") return json({ error: "缺 base_revision" }, 400)
  try {
    const state = await loadState()
    const v = validateChanges(state.jobs, state.engines, body.engines)
    if (!v.ok) return json({ error: v.error }, 400)
    if ((await saveChanges(v.changes, body.base_revision)) === "conflict") {
      // 409 返回最新盘上状态，避免把冲突前的旧 state 回给前端
      return json({ error: "配置刚被别处改过，已重新加载", state: await loadState() }, 409)
    }
    return json(await loadState())
  } catch (e) {
    return json({ error: `保存失败：${msg(e)}` }, 500)
  }
}
