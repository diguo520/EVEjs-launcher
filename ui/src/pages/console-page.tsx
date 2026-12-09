import { SectionHeading } from "@/components/common/panel"
import { LogPanel } from "@/components/console/log-panel"
import { LogArchives } from "@/components/console/log-archives"
import type { LauncherState } from "@/hooks/use-launcher"

export function ConsolePage({ launcher }: { launcher: LauncherState }) {
  // h-full + min-h-0：面板高度跟随主窗口变化；下面的网格必须撑满剩余高度，
  // 日志在面板内部滚动，不再把整页拉长（与市场 / 数据库页同一套高度约束）。
  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <SectionHeading
        title="服务器日志"
        sub="// SERVER LOGS"
        actions={
          <span className="tabular text-[11px] text-muted-foreground">
            集群 {launcher.runningCount}/{launcher.services.length} RUNNING · 在线{" "}
            {launcher.onlineCount}
          </span>
        }
      />

      {/* 不要 items-start：那会让网格项按内容高度撑开、整页跟着变长。
         [&>*]:min-w-0 防止日志面板头部把窄窗顶破；[&>*]:min-h-0 让内部 overflow 生效。 */}
      <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[1fr_300px] [&>*]:min-h-0 [&>*]:min-w-0">
        <LogPanel
          logs={launcher.logs}
          onClear={launcher.clearLogs}
          className="h-full"
        />

        {/* 右栏跟日志面板同高：原来这里是「会话概览 + 链路读数」两块读数板，
            现在换成三组存档日志（主服务器 / 市场服务 / 客户端）—— 读数在顶栏与状态栏
            已经各有一份，这一列留给「上一轮到底打印了什么」更有用 */}
        <LogArchives className="h-full" />
      </div>
    </div>
  )
}
