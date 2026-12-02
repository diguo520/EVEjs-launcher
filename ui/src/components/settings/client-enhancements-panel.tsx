import { useCallback, useEffect, useState } from "react"
import {
  Download,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wrench,
} from "lucide-react"
import { toast } from "sonner"

import { Panel } from "@/components/common/panel"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { t } from "@/lib/i18n"
import type { RawAccountList } from "@/lib/ipc"
import { Progress } from "@/components/ui/progress"
import { call, callOr, hasIpc, subscribe } from "@/lib/ipc"

interface EnhancementStatus {
  ok: boolean
  state?: string
  installed?: boolean
  installedVersion?: string | null
  latestVersion?: string
  packageReady?: boolean
  profileReady?: boolean
  supportedClientBuilds?: number[]
  reason?: string
}

interface EnhancementSettings {
  ok: boolean
  prepared?: boolean
  neural?: boolean
  account?: string
  reason?: string
}

type Action = "install" | "verify" | "update" | "remove" | "recover"

/** 安装进度帧（enhancement:progress），percent 是整条安装链路 0–100。 */
interface EnhancementProgress {
  phase: string
  percent: number
  message?: string | null
}

const PHASE_LABEL: Record<string, string> = {
  download: "下载组件包",
  verify: "校验组件包",
  extract: "解压组件包",
  install: "安装到客户端",
  profile: "准备配置档案",
  done: "安装完成",
}

const STATE_LABEL: Record<string, string> = {
  not_installed: "未安装",
  installed: "已安装",
  update_available: "有可用更新",
  repair_required: "需要修复",
  error: "需要修复",
}

/** Radix Select 不允许空字符串作为 item 值；用哨兵值代表「默认配置」（后端拿空账号）。 */
const DEFAULT_SELECT = "__evejs_default__"

function toastFor(action: Action) {
  if (action === "install" || action === "update") return t("DLSS5 安装完成")
  if (action === "remove") return t("已卸载 DLSS5")
  return t("操作完成")
}

/**
 * 客户端增强（内置组件）：DLSS5 + ReShade。
 *
 * 这里故意不接模组系统 —— 组件不进模组列表 / 市场 / 排序，只作为设置页的一个
 * 内置能力出现。所有动作都走后端 `enhancement:*` 通道。
 *
 * 神经渲染开关是**按账号独立**的：不同角色可以有自己的 ReShade.ini。下拉框里
 * 「使用默认配置」对应空账号（后端落到 default 档案）；选中具体账号时读写的是
 * 该账号自己的档案。
 */
export function ClientEnhancementsPanel() {
  const ipc = hasIpc()
  const [status, setStatus] = useState<EnhancementStatus | null>(null)
  const [settings, setSettings] = useState<EnhancementSettings | null>(null)
  const [accounts, setAccounts] = useState<string[]>([])
  const [accountsLoading, setAccountsLoading] = useState(false)
  const [selectedAccount, setSelectedAccount] = useState("")
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<Action | null>(null)
  const [savingSettings, setSavingSettings] = useState(false)
  const [progress, setProgress] = useState<EnhancementProgress | null>(null)

  // 安装 / 更新的进阶式进度：后端逐阶段推，界面只画一条总进度条
  useEffect(() => {
    if (!ipc) return
    return subscribe("onEnhancementProgress", (payload) => {
      const frame = payload as EnhancementProgress | undefined
      if (!frame || typeof frame.percent !== "number") return
      setProgress(frame)
    })
  }, [ipc])

  const refreshStatus = useCallback(async () => {
    if (!ipc) return
    const next = await callOr<EnhancementStatus>("enhancementStatus", null)
    if (next) setStatus(next)
  }, [ipc])

  const loadAccounts = useCallback(async () => {
    if (!ipc) return
    setAccountsLoading(true)
    try {
      const reply = await callOr<RawAccountList>("accountsList", null)
      if (reply?.ok && Array.isArray(reply.data)) {
        setAccounts(reply.data.map((account) => account.accountKey).filter(Boolean))
      }
    } finally {
      setAccountsLoading(false)
    }
  }, [ipc])

  // 首屏：状态 + 账号列表 + 默认档案的神经渲染设置
  useEffect(() => {
    if (!ipc) return
    setLoading(true)
    void (async () => {
      await Promise.all([refreshStatus(), loadAccounts()])
      setLoading(false)
    })()
  }, [ipc, refreshStatus, loadAccounts])

  // 选中的账号变化时，重新读取该账号的神经渲染开关
  useEffect(() => {
    if (!ipc) return
    let alive = true
    void callOr<EnhancementSettings>("enhancementSettingsGet", null, selectedAccount).then(
      (config) => {
        if (alive && config) setSettings(config)
      }
    )
    return () => {
      alive = false
    }
  }, [ipc, selectedAccount])

  /** 刷新按钮：强制拉一次 R2 清单（发现上游更新），再回读状态与该账号设置。 */
  const hardRefresh = useCallback(async () => {
    if (!ipc || loading || busy !== null) return
    setLoading(true)
    const next = await callOr<EnhancementStatus>("enhancementRefresh", null)
    if (next) setStatus(next)
    const config = await callOr<EnhancementSettings>("enhancementSettingsGet", null, selectedAccount)
    if (config) setSettings(config)
    setLoading(false)
  }, [ipc, loading, busy, selectedAccount])

  async function run(action: Action) {
    if (!ipc || busy) return
    if (action === "remove" && !window.confirm(t("确定要卸载 DLSS5 吗？会还原客户端文件。"))) {
      return
    }
    setBusy(action)
    if (action === "install" || action === "update") {
      setProgress({ phase: "download", percent: 0 })
    }
    try {
      const apiName = `enhancement${action.charAt(0).toUpperCase()}${action.slice(1)}`
      const reply = await call<EnhancementStatus>(apiName)
      if (reply?.ok === false) {
        toast.error(t("操作失败"), { description: reply.reason ?? "" })
      } else {
        toast.success(toastFor(action))
      }
      await refreshStatus()
      const config = await callOr<EnhancementSettings>(
        "enhancementSettingsGet",
        null,
        selectedAccount
      )
      if (config) setSettings(config)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      toast.error(t("操作失败"), { description: message })
    } finally {
      setBusy(null)
      setProgress(null)
    }
  }

  async function toggleNeural(next: boolean) {
    if (!ipc || savingSettings) return
    const previous = settings
    setSettings((prev) => (prev ? { ...prev, neural: next } : prev))
    setSavingSettings(true)
    try {
      const reply = await callOr<EnhancementSettings>(
        "enhancementSettingsSave",
        null,
        selectedAccount,
        next
      )
      if (!reply || reply.ok === false) {
        setSettings(previous)
        toast.error(t("操作失败"), { description: reply?.reason ?? "" })
        return
      }
      setSettings(reply)
      toast.success(next ? t("已开启") : t("已关闭"))
    } catch (error) {
      setSettings(previous)
      const message = error instanceof Error ? error.message : String(error)
      toast.error(t("操作失败"), { description: message })
    } finally {
      setSavingSettings(false)
    }
  }

  const state = status?.state ?? "not_installed"
  const installed = Boolean(status?.installed)
  const canUpdate = state === "update_available"
  const needsRepair = state === "repair_required" || state === "error"
  const builds = (status?.supportedClientBuilds ?? []).join(" / ")
  const neural = settings?.neural ?? true
  const installing = busy === "install" || busy === "update"
  const progressPercent = Math.max(0, Math.min(100, Math.round(progress?.percent ?? 0)))
  const progressLabel = progress ? t(PHASE_LABEL[progress.phase] ?? "安装到客户端") : ""

  const badgeVariant =
    state === "installed"
      ? "success"
      : state === "update_available"
        ? "telemetry"
        : state === "repair_required" || state === "error"
          ? "warning"
          : "secondary"

  return (
    <Panel
      tag="// CLIENT ENHANCEMENTS"
      title={t("客户端增强")}
      actions={
        <div className="flex items-center gap-1">
          {!installed ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("安装")}
              title={installing ? progressLabel : t("安装")}
              onClick={() => void run("install")}
              disabled={busy !== null || loading}
            >
              {installing ? <Loader2 className="animate-spin" /> : <Download />}
            </Button>
          ) : canUpdate ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("更新")}
              title={installing ? progressLabel : t("更新")}
              onClick={() => void run("update")}
              disabled={busy !== null || loading}
            >
              {installing ? <Loader2 className="animate-spin" /> : <Download />}
            </Button>
          ) : needsRepair ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("恢复")}
              title={t("恢复")}
              onClick={() => void run("recover")}
              disabled={busy !== null || loading}
            >
              {busy === "recover" ? <Loader2 className="animate-spin" /> : <Wrench />}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("刷新")}
            title={t("刷新")}
            onClick={() => void hardRefresh()}
            disabled={loading || busy !== null}
          >
            {loading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
          </Button>
        </div>
      }
    >
      {!ipc ? (
        <p className="text-[12px] text-tertiary">{t("需在启动器内使用该功能")}</p>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-secondary text-primary">
              <Sparkles className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-medium text-foreground">
                  EveJS DLSS5 + ReShade
                </span>
                <Badge variant={badgeVariant}>
                  {t(STATE_LABEL[state] ?? "未安装")}
                </Badge>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-tertiary">
                {t("为客户端启用 DLSS 神经渲染与 ReShade 画面增强。安装后对所有角色全局生效。")}
              </p>
              <p className="mt-1 tabular text-[10px] text-tertiary">
                {t("组件版本：{version}", {
                  version: status?.installedVersion ?? status?.latestVersion ?? "-",
                })}
                {"　"}
                {t("支持客户端构建：{builds}", { builds: builds || "-" })}
              </p>
            </div>
          </div>

          {installing ? (
            <div className="rounded-md border border-border bg-secondary/40 px-3 py-2.5">
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]">
                <span className="flex items-center gap-1.5 text-foreground">
                  <Loader2 className="size-3.5 animate-spin text-primary" />
                  {progressLabel}
                </span>
                <span className="tabular text-tertiary">{progressPercent}%</span>
              </div>
              <Progress value={progressPercent} aria-label={progressLabel} />
              {progress?.message ? (
                <p className="mt-1.5 text-[10px] text-tertiary">{progress.message}</p>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {installed ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void run("verify")}
                  disabled={busy !== null}
                >
                  {busy === "verify" ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
                  {busy === "verify" ? t("{label}中…", { label: t("验证") }) : t("验证")}
                </Button>
              ) : null}
              {needsRepair ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void run("recover")}
                  disabled={busy !== null}
                >
                  {busy === "recover" ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                  {busy === "recover" ? t("{label}中…", { label: t("恢复") }) : t("恢复")}
                </Button>
              ) : null}
              {installed ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void run("remove")}
                  disabled={busy !== null}
                >
                  {busy === "remove" ? <Loader2 className="animate-spin" /> : <Trash2 />}
                  {busy === "remove" ? t("{label}中…", { label: t("卸载") }) : t("卸载")}
                </Button>
              ) : null}
            </div>
          )}

          <p className="rounded-md border border-border bg-secondary/40 px-3 py-2 text-[10px] leading-relaxed text-tertiary">
            {t("安装会下载约 110 MB 的 NVIDIA DLSS 运行时，耗时可能较长，请保持网络畅通；安装前请先关闭游戏客户端。")}
          </p>

          <div className="flex flex-col gap-3 border-t border-input pt-3">
            <div className="flex items-center gap-4">
              <div className="min-w-0 flex-1">
                <div className="text-[13px] text-foreground">{t("神经渲染（DLSS-NR）")}</div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-tertiary">
                  {t("保存后需重启客户端生效；未安装 DLSS5 时不可用。")}
                </p>
              </div>
              <Switch
                checked={neural}
                disabled={!installed || savingSettings}
                onCheckedChange={(value) => void toggleNeural(value)}
                aria-label={t("神经渲染（DLSS-NR）")}
              />
            </div>

            <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-secondary/30 px-3 py-2">
              <div className="min-w-0">
                <div className="text-[12px] text-foreground">{t("配置账号")}</div>
                <p className="mt-0.5 text-[10px] leading-relaxed text-tertiary">
                  {t("神经渲染开关按账号分别保存；未单独配置的账号沿用默认配置。")}
                </p>
              </div>
              <div className="w-[200px] shrink-0">
                <Select
                  value={selectedAccount || DEFAULT_SELECT}
                  onValueChange={(value) =>
                    setSelectedAccount(value === DEFAULT_SELECT ? "" : value)
                  }
                  disabled={accountsLoading}
                >
                  <SelectTrigger aria-label={t("配置账号")}>
                    <SelectValue placeholder={t("使用默认配置")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_SELECT}>{t("使用默认配置")}</SelectItem>
                    {accounts.map((account) => (
                      <SelectItem key={account} value={account}>
                        {account}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {accountsLoading ? (
              <p className="text-[10px] text-tertiary">{t("正在加载账号…")}</p>
            ) : accounts.length === 0 ? (
              <p className="text-[10px] text-tertiary">{t("未发现账号，当前编辑默认配置。")}</p>
            ) : null}
          </div>
        </div>
      )}
    </Panel>
  )
}
