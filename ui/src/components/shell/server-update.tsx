import * as React from "react"

import { callOr, hasIpc, subscribe } from "@/lib/ipc"
import { t } from "@/lib/i18n"
import { toast } from "sonner"

export interface ServerUpdateCheck {
  ok?: boolean
  currentVersion?: string
  latestVersion?: string
  available?: boolean
  file?: string
  sizeBytes?: number
  reason?: string
}

export type ServerUpdatePhase =
  | "idle"
  | "checking"
  | "downloading"
  | "applying"
  | "setup-pending"
  | "client-mismatch"
  | "done"
  | "error"

export interface ServerUpdateValue {
  /** 本地服务端版本（不带 v 前缀） */
  currentVersion: string
  /** 清单里的最新服务端版本 */
  latestVersion: string
  /** 是否有可升级的新版本 */
  available: boolean
  /** 正在检查 / 下载 / 升级 */
  phase: ServerUpdatePhase
  /** 下载进度 0–100 */
  progress: number
  /** 下载/升级过程中的说明，或失败原因 */
  message: string
  /** 检查一次新版本 */
  checkForUpdate: () => Promise<void>
  /** 下载整包并升级：两步串起来，中途失败如实报告 */
  upgrade: () => Promise<void>
  /** 程序文件已装、设置未完成时，补跑新版 Setup 的 deps / save-upgrade / gamedb */
  resumeSetup: () => Promise<void>
}

const FALLBACK: ServerUpdateValue = {
  currentVersion: "",
  latestVersion: "",
  available: false,
  phase: "idle",
  progress: 0,
  message: "",
  checkForUpdate: async () => {},
  upgrade: async () => {},
  resumeSetup: async () => {},
}

const ServerUpdateContext = React.createContext<ServerUpdateValue>(FALLBACK)

/**
 * 服务端在线升级状态：查新版（R2 清单）→ 下整包 → 停服升级 → 删包。
 *
 * 状态提升到外壳，供「关于」页的升级图标、侧栏齿轮提示、开机画面指示共用一份，
 * 避免各处各查一次、版本号对不上。挂载后自动查一次，之后由用户点图标触发升级。
 */
export function useServerUpdateState(): ServerUpdateValue {
  const live = hasIpc()
  const [check, setCheck] = React.useState<ServerUpdateCheck | null>(null)
  const [phase, setPhase] = React.useState<ServerUpdatePhase>("idle")
  const [received, setReceived] = React.useState(0)
  const [total, setTotal] = React.useState(0)
  const [applyPercent, setApplyPercent] = React.useState(0)
  const [message, setMessage] = React.useState("")

  // 下载 / 升级合并成一条 0–100 的总进度：下载占前 DOWNLOAD_WEIGHT%，
  // 升级阶段在剩下的区间里渐进，全部步骤完成才到 100%。
  const DOWNLOAD_WEIGHT = 60

  // 下载进度：只认本次升级的整包（file 与清单里的一致），避免串到首页下载。
  React.useEffect(
    () =>
      subscribe("onDownloadProgress", (payload) => {
        const frame = payload as { file?: string; received?: number; total?: number } | null
        if (!frame || typeof frame.received !== "number") return
        if (check?.file && frame.file && frame.file !== check.file) return
        setReceived(frame.received)
        setTotal(typeof frame.total === "number" ? frame.total : 0)
      }),
    [check?.file]
  )

  // 升级阶段进度：后端逐行解析更新器/Setup 输出，phase 是阶段码，percent 是升级阶段的 0–100。
  // 这里只取进度与说明；文案已由后端给出，前端不再用 120ms 定时器假推。
  React.useEffect(
    () =>
      subscribe("onServerUpdateProgress", (payload) => {
        const frame = payload as
          | { phase?: string; percent?: number; message?: string }
          | null
        if (!frame) return
        if (typeof frame.percent === "number") {
          setApplyPercent(Math.max(0, Math.min(100, frame.percent)))
        }
        if (frame.message) setMessage(frame.message)
      }),
    []
  )

  const checkForUpdate = React.useCallback(async () => {
    if (!live) return
    setPhase("checking")
    setMessage("")
    const result = await callOr<ServerUpdateCheck>("serverUpdateCheck", null)
    if (!result) {
      setPhase("error")
      setMessage(t("读不到服务端版本清单"))
      return
    }
    setCheck(result)
    setPhase(result.available ? "idle" : "done")
    if (!result.ok) setMessage(result.reason ?? "")
  }, [live])

  // 挂载后自动查一次：关于页的升级图标、侧栏齿轮提示都要靠它亮起来。
  React.useEffect(() => {
    if (!live) return
    void checkForUpdate()
  }, [live, checkForUpdate])

  const upgrade = React.useCallback(async () => {
    if (!check?.file || !check.latestVersion) return
    setPhase("downloading")
    setReceived(0)
    setTotal(check.sizeBytes ?? 0)
    setApplyPercent(0)
    setMessage("")
    const downloaded = await callOr<{ ok?: boolean; reason?: string; warning?: string }>(
      "serverUpdateDownload",
      null,
      check.file,
      check.latestVersion
    )
    if (!downloaded?.ok) {
      setPhase("error")
      setMessage(downloaded?.reason ?? t("下载失败"))
      return
    }
    if (downloaded.warning) {
      toast.warning(t("更新包体积与清单不符"), { description: downloaded.warning })
    }
    setPhase("applying")
    setApplyPercent(0)
    setMessage(t("正在升级服务端，期间服务会暂停…"))
    const applied = await callOr<{
      ok?: boolean
      code?: string
      pending?: boolean
      reason?: string
      message?: string
    }>(
      "serverUpdateApply",
      null,
      check.latestVersion
    )
    if (applied?.ok) {
      setApplyPercent(100)
      setPhase("done")
      setMessage(applied.message ?? t("服务端已更新并重启"))
      toast.success(t("服务端升级完成"))
      await checkForUpdate()
      return
    }
    if (applied?.code === "setup_pending") {
      setPhase("setup-pending")
      setMessage(applied.reason ?? t("程序文件已更新，但新版设置没有完成"))
      toast.warning(t("程序文件已更新，设置未完成"), {
        description: t("点击继续设置补跑依赖、存档升级和游戏数据。"),
      })
      return
    }
    if (
      applied?.code === "client_build_mismatch" ||
      applied?.code === "client_build_missing" ||
      applied?.code === "client_build_unreadable"
    ) {
      setPhase("client-mismatch")
      setMessage(applied.reason ?? t("客户端版本不匹配，升级没有开始"))
      toast.error(t("客户端版本不匹配，升级没有开始"), {
        description: applied.reason,
      })
      return
    }
    setPhase("error")
    setMessage(applied?.reason ?? t("升级失败"))
    toast.error(t("升级失败"), { description: applied?.reason })
  }, [check, checkForUpdate])

  const resumeSetup = React.useCallback(async () => {
    if (!check?.latestVersion) return
    setPhase("applying")
    setApplyPercent(0)
    setMessage(t("正在继续新版设置（依赖 / 存档 / 游戏数据）…"))
    const applied = await callOr<{
      ok?: boolean
      code?: string
      pending?: boolean
      reason?: string
      message?: string
    }>("serverUpdateApply", null, check.latestVersion, true)
    if (applied?.ok) {
      setApplyPercent(100)
      setPhase("done")
      setMessage(applied.message ?? t("服务端已更新并重启"))
      toast.success(t("服务端升级完成"))
      await checkForUpdate()
      return
    }
    if (applied?.code === "setup_pending") {
      setPhase("setup-pending")
      setMessage(applied.reason ?? t("新版设置仍未完成"))
      toast.warning(t("设置仍未完成"), { description: applied.reason })
      return
    }
    setPhase("error")
    setMessage(applied?.reason ?? t("继续设置失败"))
    toast.error(t("继续设置失败"), { description: applied?.reason })
  }, [check, checkForUpdate])

  // 下载阶段：0 → DOWNLOAD_WEIGHT；升级阶段：DOWNLOAD_WEIGHT → 100。
  // applyPercent 由后端事件驱动，不再用假定时器。
  const downloadFrac = total > 0 ? Math.min(1, received / total) : 0
  const progress =
    phase === "done"
      ? 100
      : phase === "downloading"
        ? Math.floor(downloadFrac * DOWNLOAD_WEIGHT)
        : Math.min(
            100,
            Math.floor(DOWNLOAD_WEIGHT + (100 - DOWNLOAD_WEIGHT) * (applyPercent / 100))
          )

  return React.useMemo<ServerUpdateValue>(
    () => ({
      currentVersion: check?.currentVersion ?? "",
      latestVersion: check?.latestVersion ?? "",
      available: Boolean(check?.available),
      phase,
      progress,
      message,
      checkForUpdate,
      upgrade,
      resumeSetup,
    }),
    [check, phase, progress, message, checkForUpdate, upgrade, resumeSetup]
  )
}

export function ServerUpdateProvider({
  value,
  children,
}: {
  value: ServerUpdateValue
  children: React.ReactNode
}) {
  return (
    <ServerUpdateContext.Provider value={value}>{children}</ServerUpdateContext.Provider>
  )
}

export function useServerUpdate() {
  return React.useContext(ServerUpdateContext)
}
