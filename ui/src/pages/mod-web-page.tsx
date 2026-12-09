import { SectionHeading } from "@/components/common/panel"
import { getActiveLocale, t } from "@/lib/i18n"

/**
 * 模组网页容器：侧栏 `launcherUI` 里 `page.type=web` 的入口落到这里。
 *
 * 模组自己在 `127.0.0.1:<port>` 起面板服务（后端已校验只允许回环地址），这里用沙箱 iframe
 * 内嵌，尽量不改变启动器现有观感。跨源 + `sandbox` 双保险：模组页面拿不到 `window.api`，
 * 也不能顶掉顶层页面。
 *
 * 已知限制：`frame-src` 只放行 `http://127.0.0.1:*`，且模组必须自己把面板跑起来。
 */
export function ModWebPage({
  url,
  title,
  sub,
}: {
  url: string
  title: string
  sub: string
}) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <SectionHeading title={title} sub={sub} />
      <div className="relative min-h-0 flex-1 overflow-hidden rounded-lg border border-border bg-card">
        <iframe
          key={url}
          title={title}
          src={url}
          lang={getActiveLocale()}
          className="h-full w-full border-0 bg-background"
          sandbox="allow-scripts allow-same-origin allow-forms allow-downloads"
          referrerPolicy="no-referrer"
        />
      </div>
      <p className="text-[10px] text-tertiary">
        {t("这页由模组自己的本机面板渲染；若显示空白，请确认模组已启动其面板服务。")}
      </p>
    </div>
  )
}
