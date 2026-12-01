import { useState } from "react"
import { toast } from "sonner"
import { ArrowUp, Copy, FolderOpen, Loader2, ScrollText, TriangleAlert } from "lucide-react"

import { cn, copyText } from "@/lib/utils"
import { t } from "@/lib/i18n"
import { GithubMark } from "@/components/common/github-mark"
import { QqMark } from "@/components/common/qq-mark"
import { Panel } from "@/components/common/panel"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import { LauncherUpdateDialog } from "@/components/shell/launcher-update-dialog"
import { useLauncherVersion } from "@/components/shell/launcher-version"
import { useServerUpdate } from "@/components/shell/server-update"
import { callOr } from "@/lib/ipc"
import { LAUNCHER_META, QQ_GROUPS } from "@/lib/mock"

interface AboutField {
  label: string
  value: string
  tone?: "warning"
}

/**
 * 关于面板：能查到的都走真通道（`app:info` 的版本 / EveJS 版本 / 服务端根目录，
 * 更新状态来自 `update:state`）；查不到的（发布日期、安装包大小）画「—」，不编数字。
 */
export function AboutPanel() {
  const { version, latestVersion, outdated, evejsVersion, repoRoot } = useLauncherVersion()
  const {
    available,
    latestVersion: serverLatestVersion,
    phase,
    progress,
    message: serverUpdateMessage,
    upgrade,
    resumeSetup,
  } =
    useServerUpdate()
  const [updateOpen, setUpdateOpen] = useState(false)

  const fields: AboutField[] = [
    { label: "版本", value: version },
    {
      label: "最新版本",
      value: latestVersion,
      tone: outdated ? "warning" : undefined,
    },
    { label: "EVEJS版本", value: evejsVersion || "—" },
    { label: "通道", value: LAUNCHER_META.channel },
    { label: "平台", value: "Windows" },
    { label: "服务端根目录", value: repoRoot || "—" },
  ]

  async function copyRoot() {
    const ok = await copyText(repoRoot || "")
    if (ok) toast.success("服务端根目录已复制")
    else toast.error("复制失败，请手动选择文本")
  }

  async function openRepo() {
    // 桥上的入口名是契约里的 api 名（openExternal），不是通道名（shell:openExternal）：
    // 写成通道名 api[name] 是 undefined，call 直接抛错，按钮永远打不开
    const reply = await callOr<boolean>("openExternal", null, LAUNCHER_META.repoUrl)
    if (reply !== true) toast.error(t("没能打开仓库地址"))
  }

  /**
   * QQ 群：走 QQ 官方那个加群页 `qm.qq.com`（`k=` 留空＝不绑扫码结果，只带群号）。
   * 别改成 `jq.qq.com/?_wv=1027&k=群号` —— 那条会 302 到 qun.qq.com 首页、把群号丢掉。
   */
  async function openQqGroup(group: string) {
    const reply = await callOr<boolean>(
      "openExternal",
      null,
      `https://qm.qq.com/cgi-bin/qm/qr?k=&groupcode=${group}`
    )
    if (reply !== true) toast.error("没能打开 QQ 群链接")
  }

  async function openRoot() {
    if (!repoRoot) {
      toast.error("还没读到服务端根目录")
      return
    }
    const reply = await callOr<boolean>("openExternal", null, repoRoot)
    if (reply !== true) {
      toast.error("没能打开目录", {
        description: "启动器只允许打开已校验的地址，可先复制路径再手动打开。",
      })
    }
  }

  return (
    <Panel
      tag="// ABOUT"
      title="关于"
      meta={t("通道 {channel}", { channel: LAUNCHER_META.channel })}
    >
      <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
        {fields.map((f) => (
          <div
            key={f.label}
            data-guide-target={f.label === "EVEJS版本" ? "evEJS-version" : undefined}
            className="grid grid-cols-[minmax(0,88px)_1fr] items-center gap-2 border-b border-input pb-2"
          >
            <dt className="text-[11px] uppercase tracking-[0.06em] text-tertiary">
              {f.label}
            </dt>
            <dd className="flex min-w-0 items-center gap-1.5">
              <span
                className={cn(
                  "tabular min-w-0 truncate text-[12px]",
                  f.tone === "warning" ? "text-warning" : "text-foreground"
                )}
                title={f.value}
              >
                {f.value}
              </span>
              {/* 最新版本号后：更新内容图标（无文字），随时点开看这一版改了什么 */}
              {f.label === "最新版本" ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  title={t("更新内容")}
                  aria-label={t("更新内容")}
                  onClick={() => setUpdateOpen(true)}
                >
                  <ScrollText />
                </Button>
              ) : null}
              {/* EVEJS版本号后：有新版才出现升级图标，点一下下载并升级 */}
              {f.label === "EVEJS版本" && phase === "setup-pending" ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  title={t("继续设置")}
                  aria-label={t("继续设置")}
                  onClick={() => void resumeSetup()}
                >
                  <TriangleAlert className="text-warning" />
                </Button>
              ) : f.label === "EVEJS版本" && phase === "client-mismatch" ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  title={serverUpdateMessage}
                  aria-label={t("客户端版本不匹配")}
                  className="text-warning"
                  onClick={() => toast.warning(t("客户端版本不匹配"), { description: serverUpdateMessage })}
                >
                  <TriangleAlert />
                </Button>
              ) : f.label === "EVEJS版本" && available ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  title={
                    phase === "downloading"
                      ? t("正在下载服务端 {percent}%", { percent: Math.floor(progress) })
                      : phase === "applying"
                        ? t("正在升级服务端…")
                        : t("升级服务端到 {version}", { version: serverLatestVersion })
                  }
                  aria-label={t("升级服务端")}
                  disabled={phase === "downloading" || phase === "applying"}
                  onClick={() => void upgrade()}
                >
                  {phase === "downloading" || phase === "applying" ? (
                    <Loader2 className="animate-spin" />
                  ) : (
                    <ArrowUp />
                  )}
                </Button>
              ) : null}
            </dd>
          </div>
        ))}
      </dl>

      {/* 服务端升级进度：下载 / 升级合并成一条 0–100 总进度；完成后隐藏，不残留「已完成 100%」 */}
      {phase === "downloading" || phase === "applying" ? (
        <div className="space-y-1.5">
          <Progress value={progress} />
          <div className="flex items-center justify-between text-[11px] text-tertiary">
            <span>
              {phase === "downloading" ? t("下载中") : t("升级中")}
            </span>
            <span className="tabular">
              {`${Math.floor(progress)}%`}
            </span>
          </div>
        </div>
      ) : null}

      {phase === "setup-pending" ? (
        <div className="flex items-center gap-3 border border-warning/40 bg-warning/5 px-3 py-2">
          <TriangleAlert className="size-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1">
            <div className="text-[12px] text-warning">{t("程序文件已更新，设置未完成")}</div>
            <div className="truncate text-[11px] text-tertiary" title={serverUpdateMessage}>
              {serverUpdateMessage}
            </div>
          </div>
          <Button variant="secondary" size="sm" onClick={() => void resumeSetup()}>
            {t("继续设置")}
          </Button>
        </div>
      ) : null}

      {phase === "client-mismatch" ? (
        <div className="flex items-center gap-3 border border-warning/40 bg-warning/5 px-3 py-2">
          <TriangleAlert className="size-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1">
            <div className="text-[12px] text-warning">{t("客户端版本不匹配，升级没有开始")}</div>
            <div className="text-[11px] leading-relaxed text-tertiary">{serverUpdateMessage}</div>
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        {/* 仓库入口：「更新内容」右侧，图标颜色与这一块其他图标一致（ghost 的 currentColor）。
            `ml-auto` 挂在这一行**第一个**图标上，后面的 QQ 群图标跟着一起贴到最右。 */}
        <Button
          variant="ghost"
          size="icon-sm"
          className="ml-auto"
          title={t("打开 GitHub 仓库")}
          aria-label={t("打开 GitHub 仓库")}
          onClick={() => void openRepo()}
        >
          <GithubMark />
        </Button>
        {/* QQ 群：排在 GitHub 后面，图标右上角的角标就是用户要认的群序号 */}
        {QQ_GROUPS.map((item) => (
          <Button
            key={item.group}
            variant="ghost"
            size="icon-sm"
            title={t("加入 QQ 群 {group}", { group: item.group })}
            aria-label={t("加入 QQ 群 {group}", { group: item.group })}
            onClick={() => void openQqGroup(item.group)}
          >
            <span className="relative inline-flex">
              <QqMark />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -right-1.5 -top-1.5 flex size-3 items-center justify-center rounded-full bg-primary text-[9px] font-bold leading-none text-primary-foreground"
              >
                {item.badge}
              </span>
            </span>
          </Button>
        ))}
      </div>

      <LauncherUpdateDialog open={updateOpen} onOpenChange={setUpdateOpen} />

      {/* 工程位置：想自己改启动器的人可以直接定位到服务端根目录 */}
      <div className="flex flex-wrap items-center gap-3 border-t border-input pt-3">
        <div className="min-w-0 flex-1">
          <div className="text-[11px] text-muted-foreground">服务端根目录</div>
          <p className="tabular mt-0.5 truncate text-[10px] text-tertiary" title={repoRoot}>
            {repoRoot || "—"}
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void openRoot()}>
          <FolderOpen />
          打开
        </Button>
        <Button variant="ghost" size="sm" onClick={() => void copyRoot()}>
          <Copy />
          复制
        </Button>
      </div>

    </Panel>
  )
}
