import { useEffect, useState } from "react"
import { toast } from "sonner"

import { Panel } from "@/components/common/panel"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { startMarketOf } from "@/lib/config-map"
import { GUIDE_ENABLED_KEY, readGuideEnabled, writeGuideEnabled } from "@/lib/guide-setting"
import { t } from "@/lib/i18n"
import { callOr, hasIpc } from "@/lib/ipc"
import type { RawAck, RawSettings } from "@/lib/ipc"
import { SPLASH_ENABLED_KEY, readSplashEnabled, writeSplashEnabled } from "@/lib/splash-setting"
import {
  NOTIFICATIONS_ENABLED_KEY,
  readNotificationsEnabled,
  writeNotificationsEnabled,
} from "@/lib/notification-setting"

type SettingKey =
  | "startMarket"
  | "splash"
  | "notifications"
  | "autoBackup"
  | "experimental"
  | "closeAction"

interface SettingDef {
  key: SettingKey
  label: string
  hint: string
  def: boolean
  /** 后端是否有这个设置项；没有的按「未接」灰掉，不能让开关假装生效 */
  wired: boolean
  /** 走 localStorage 的本地开关：不进后端，但前端真正可用，不算「未接」 */
  localKey?: string
}

const SETTINGS: SettingDef[] = [
  {
    key: "startMarket",
    label: "一键启动时同时启动市场服务",
    hint: "对应后端设置 startMarket：关掉后「一键启动」只拉起主服务器",
    def: true,
    wired: true,
  },
  {
    key: "splash",
    label: "启动器启动动画",
    hint: "打开启动器时播放开屏动画；关掉后直接进入主界面",
    def: true,
    wired: false,
    localKey: SPLASH_ENABLED_KEY,
  },
  {
    key: "notifications",
    label: "电脑系统通知",
    hint: "启动器最小化时用电脑系统通知提醒成就解锁、主服务器启动/断开、模组评论与星标消息",
    def: true,
    wired: false,
    localKey: NOTIFICATIONS_ENABLED_KEY,
  },
  {
    key: "autoBackup",
    label: "游戏数据自动备份",
    hint: "按设定间隔自动备份世界存档（SQLite），备份保存在服务端 __backup 目录",
    def: true,
    wired: true,
  },
  {
    key: "experimental",
    label: "启动器引导",
    hint: "开启服务端在线升级引导等新手引导",
    def: true,
    wired: false,
    localKey: GUIDE_ENABLED_KEY,
  },
  {
    key: "closeAction",
    label: "关闭时最小化到托盘",
    hint: "打开后点窗口的叉直接收进托盘（服务继续跑，再启动一次启动器即可唤回）；关掉则每次关窗都问你",
    def: false,
    wired: true,
  },
]

const DEFAULTS = SETTINGS.reduce(
  (acc, s) => ({ ...acc, [s.key]: s.def }),
  {} as Record<SettingKey, boolean>
)

/**
 * 通用设置：逐项开关，改动写进后端设置文件（`settings:set`）。
 *
 * `startMarket` 是后端真有的设置项；`experimental`（启动器引导）走 localStorage
 * 本地存储，前端真正可用；其余几项在现役后端里还没有实现，**灰掉并标「未接」**，
 * 不做假开关。
 */
export function GeneralSettings() {
  const ipc = hasIpc()
  const [values, setValues] = useState<Record<SettingKey, boolean>>(() => ({
    ...DEFAULTS,
    // 两个本地开关的初始值直接读本地存储（没存过 = 默认开启）
    splash: readSplashEnabled(),
    notifications: readNotificationsEnabled(),
    experimental: readGuideEnabled(),
  }))
  const [backupDays, setBackupDays] = useState(7)

  useEffect(() => {
    if (!ipc) return
    void callOr<RawSettings>("settingsGet", null).then((settings) => {
      if (!settings) return
      setValues((prev) => ({
        ...prev,
        startMarket: startMarketOf(settings),
        autoBackup:
          (settings as Record<string, unknown>).autoBackup === undefined
            ? true
            : Boolean((settings as Record<string, unknown>).autoBackup),
        // closeAction 是字符串（ask / tray / exit）而不是布尔：这里只映射「托盘化」这一态
        closeAction:
          String((settings as Record<string, unknown>).closeAction ?? "") === "tray",
      }))
      const days = Number((settings as Record<string, unknown>).autoBackupDays ?? 7)
      if (Number.isFinite(days)) setBackupDays(Math.min(365, Math.max(1, Math.floor(days))))
    })
  }, [ipc])

  async function toggle(item: SettingDef, next: boolean) {
    if (!item.wired && !item.localKey) return
    setValues((prev) => ({ ...prev, [item.key]: next }))
    // 本地开关（启动动画 / 启动器引导）直接写 localStorage，不碰后端
    if (item.localKey) {
      if (item.key === "splash") writeSplashEnabled(next)
      else if (item.key === "notifications") writeNotificationsEnabled(next)
      else writeGuideEnabled(next)
      toast.success(next ? t("已开启：{label}", { label: item.label }) : t("已关闭：{label}", { label: item.label }), {
        description: next ? item.hint : "该项设置已停用，可随时重新开启。",
      })
      return
    }
    // closeAction 写的是字符串；关掉 = 回到「每次问」
    const payload =
      item.key === "closeAction" ? { closeAction: next ? "tray" : "ask" } : { [item.key]: next }
    const reply = await callOr<RawAck>("settingsSet", null, payload)
    if (!reply?.ok) {
      setValues((prev) => ({ ...prev, [item.key]: !next }))
      toast.error("设置没能写入", { description: reply?.reason ?? "后端没说明原因" })
      return
    }
    toast.success(next ? t("已开启：{label}", { label: item.label }) : t("已关闭：{label}", { label: item.label }), {
      description: next ? item.hint : "该项设置已停用，可随时重新开启。",
    })
  }

  async function changeBackupDays(raw: string) {
    const days = Math.min(365, Math.max(1, Math.floor(Number(raw) || 7)))
    setBackupDays(days)
    const reply = await callOr<RawAck>("settingsSet", null, { autoBackupDays: days })
    if (!reply?.ok) {
      toast.error("设置没能写入", { description: reply?.reason ?? "后端没说明原因" })
    }
  }

  return (
    <Panel
      tag="// GENERAL"
      title="通用"
      meta="更改立即生效"
      bodyClassName="grid gap-x-6 gap-y-3 sm:grid-cols-2"
    >
      {SETTINGS.map((item) => (
        <div key={item.key} className="flex items-center gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[13px] text-foreground">
              {item.label}
              {item.wired || item.localKey ? null : <Badge variant="secondary">未接</Badge>}
            </div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-tertiary">
              {item.wired || item.localKey
                ? item.hint
                : t("{hint} · 现役后端还没有这个设置项", { hint: item.hint })}
            </p>
          </div>
          {item.key === "autoBackup" && values.autoBackup ? (
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={1}
                max={365}
                value={backupDays}
                onChange={(event) => void changeBackupDays(event.target.value)}
                className="h-8 w-16 text-right"
                aria-label="备份间隔（天）"
              />
              <span className="text-[11px] text-tertiary">天</span>
              <Switch
                checked={values[item.key]}
                disabled={!item.wired && !item.localKey}
                onCheckedChange={(v) => void toggle(item, v)}
                aria-label={item.label}
              />
            </div>
          ) : (
            <Switch
              checked={values[item.key]}
              disabled={!item.wired && !item.localKey}
              onCheckedChange={(v) => void toggle(item, v)}
              aria-label={item.label}
            />
          )}
        </div>
      ))}
    </Panel>
  )
}
