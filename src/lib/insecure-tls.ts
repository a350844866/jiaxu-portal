/**
 * 按请求跳过证书校验(仅给自签证书的内网目标用)。
 *
 * 以前的做法是临时把 process.env.NODE_TLS_REJECT_UNAUTHORIZED 设成 "0" 再恢复:
 * tls.connect 每次建连都重读这个变量,窗口期内整个进程的 HTTPS 都不校验证书,
 * 两个请求交错时还会把它永久卡在 "0"。这里改为给 fetch 传一个
 * connect.rejectUnauthorized=false 的 dispatcher,只影响带它的那次请求。
 *
 * Agent 类取自 Node 内置 fetch 自己的全局 dispatcher(内置 undici),而不是 npm
 * 的 undici 包:项目没有这个依赖,而版本不匹配的 Agent 传给内置 fetch 会在运行时
 * 抛错。取不到 / 形状不对就抛错——调用方把它当成请求失败(fail safe),绝不退回
 * 去改环境变量。
 */

const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1")

type DispatcherCtor = new (opts: { connect: { rejectUnauthorized: boolean } }) => object

let insecureDispatcher: Promise<object> | null = null

async function createInsecureDispatcher(): Promise<object> {
  const g = globalThis as unknown as Record<symbol, unknown>
  if (!g[GLOBAL_DISPATCHER]) {
    // 内置 undici 是懒加载的,首次 fetch 才装上全局 dispatcher;data: URL 不走网络。
    await fetch("data:,", { cache: "no-store" })
  }
  const current = g[GLOBAL_DISPATCHER] as { dispatch?: unknown } | undefined
  const Ctor = current?.constructor as DispatcherCtor | undefined
  if (!current || typeof current.dispatch !== "function" || Ctor?.name !== "Agent") {
    throw new Error("insecure-tls: built-in undici Agent not available")
  }
  return new Ctor({ connect: { rejectUnauthorized: false } })
}

/** 进程内只建一个,复用连接池。失败不缓存,下次再试。 */
export function getInsecureDispatcher(): Promise<object> {
  if (!insecureDispatcher) {
    insecureDispatcher = createInsecureDispatcher().catch((err) => {
      insecureDispatcher = null
      throw err
    })
  }
  return insecureDispatcher
}

/** 测试用:清掉缓存的 dispatcher。 */
export function _resetInsecureDispatcherForTest(): void {
  insecureDispatcher = null
}
