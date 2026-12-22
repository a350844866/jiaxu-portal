import { Suspense } from "react"
import { headers } from "next/headers"
import { services } from "@/config/services-data"
import { checkAllServices } from "@/lib/health-checker"
import { modeFromHost, requestHost } from "@/lib/network-mode"
import { CardSkeleton } from "@/components/dashboard/card-skeleton"
import { Header } from "@/components/layout/header"
import { ServiceGrid } from "@/components/dashboard/service-grid"
import { TokenCard } from "@/components/dashboard/token-card"
import { JobEnginesCard } from "@/components/dashboard/job-engines-card"
import { ClaudeTopicCard } from "@/components/dashboard/claude-topic-card"
import { RateLimitCard } from "@/components/dashboard/rate-limit-card"
import { ResourceRail } from "@/components/dashboard/resource-rail"
import { MacMiniRail } from "@/components/dashboard/mac-mini-rail"
import { StateHubCard } from "@/components/dashboard/state-hub-card"
import { TodoCard } from "@/components/dashboard/todo-card"
import { PmPaperCard } from "@/components/dashboard/pm-paper-card"
import { AINewsCard } from "@/components/dashboard/ai-news-card"
import { ZhihuHotCard } from "@/components/dashboard/zhihu-hot-card"
import { ClaudeSessionCard } from "@/components/dashboard/claude-session-card"
import { GlmUsageCard } from "@/components/dashboard/glm-usage-card"

/**
 * 显式声明动态渲染。数据链路里有 14 处 `cache: "no-store"` fetch(健康探针 +
 * 各卡片 reader),Next.js 据此本就把本路由判为动态——此前写的 `revalidate = 30`
 * 从未生效过,只会误导人以为首页有 30s 缓存(2026-08-15 核实)。首屏由 Suspense
 * 流式兜底,不需要 ISR。
 */
export const dynamic = "force-dynamic"

/**
 * 43 个健康探针在这里 await,由外层 Suspense 隔开。
 *
 * 2026-08-15 前它在 Home() 顶层 await——首页是无 Suspense 的阻塞式 Server
 * Component,任一探针慢就压住整个首屏(实测 auto-content 探针吃满 5s 超时时
 * TTFB 到 9.3s)。拆成独立边界后,慢的只推迟它自己那块。
 *
 * 网络模式初值也在这里按请求 Host 算(2026-10-18):此前 SSR 写死 external,内网首屏
 * 卡片 href 全是公网 URL,要等 hydration 后才换成内网直连。客户端仍会按真实 hostname 校正。
 */
async function ServiceGridSection() {
  const h = await headers()
  const initialNetworkMode = modeFromHost(requestHost(h.get("x-forwarded-host"), h.get("host")))
  const health = await checkAllServices(services)
  return (
    <ServiceGrid services={services} initialHealth={health} initialNetworkMode={initialNetworkMode} />
  )
}

export default function Home() {
  return (
    <main className="mx-auto w-full max-w-7xl px-4 sm:px-6 pb-12">
      <Header />
      <div className="-mx-4 sm:-mx-6">
        <ResourceRail />
      </div>
      <MacMiniRail />
      <ClaudeSessionCard />
      <Suspense fallback={<CardSkeleton />}>
        <StateHubCard />
      </Suspense>
      <JobEnginesCard />
      <TokenCard />
      <ClaudeTopicCard />
      <RateLimitCard />
      <Suspense fallback={<CardSkeleton />}>
        <GlmUsageCard />
      </Suspense>
      <Suspense fallback={<CardSkeleton />}>
        <AINewsCard />
      </Suspense>
      <Suspense fallback={<CardSkeleton />}>
        <ZhihuHotCard />
      </Suspense>
      <Suspense fallback={<CardSkeleton lines={4} />}>
        <TodoCard />
      </Suspense>
      {/* 2026-09-20 首页精简：PmScalpCard（pm-scalp 07-22 收档）、TradeMaxCard×3（观摩号研究 09-14 结案「不上实盘」，/trademax 路由保留）、
          N8nCard（n8n 0 workflow）已移出首页；要恢复把对应 import + 标签加回本段即可 */}
      <PmPaperCard />
      <Suspense fallback={<CardSkeleton lines={6} />}>
        <ServiceGridSection />
      </Suspense>
      <footer className="mt-12 text-center text-xs text-zinc-600">
        jiaxu-server-home
      </footer>
    </main>
  )
}
