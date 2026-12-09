import { SectionHeading } from "@/components/common/panel"
import { ModPanelBody } from "@/components/modules/mod-panel-dialog"

/**
 * 模组整页面板：侧栏 `launcherUI` 里 `page.type=panel` 的入口落到这里。
 *
 * 内容与模组页弹窗用的是同一个 `ModPanelBody`，所以声明式表单只维护一份。
 */
export function ModPanelPage({
  modId,
  title,
  sub,
}: {
  modId: string
  title: string
  sub: string
}) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <SectionHeading title={title} sub={sub} />
      <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-border bg-card p-4">
        <ModPanelBody modId={modId} />
      </div>
    </div>
  )
}
