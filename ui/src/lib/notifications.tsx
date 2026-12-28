import { toast } from "sonner"
import { WebviewWindow } from "@tauri-apps/api/webviewWindow"

import { NotificationCard } from "@/components/notifications/notification-card"
import { readNotificationsEnabled } from "@/lib/notification-setting"

export type NotifyTone = "info" | "success"

export interface NotifyPayload {
  tag: string
  title: string
  body: string
  iconKey?: string
  tone?: NotifyTone
}

async function openNotificationWindow(payload: NotifyPayload): Promise<boolean> {
  try {
    if (typeof window === "undefined") return false
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const storageKey = `evejs.notify.${id}`
    window.localStorage.setItem(storageKey, JSON.stringify(payload))
    const width = 380
    const height = 132
    const x = Math.max(0, Math.round(window.screen.availWidth - width - 16))
    const y = Math.max(0, Math.round(window.screen.availHeight - height - 64))
    const url = `${window.location.origin}${window.location.pathname}?notify=${encodeURIComponent(id)}`
    const win = new WebviewWindow(`notify-${id}`, {
      url,
      width,
      height,
      x,
      y,
      decorations: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      focus: false,
    })
    win.once("tauri://error", () => {
      try {
        window.localStorage.removeItem(storageKey)
      } catch {
        /* ignore */
      }
    })
    return true
  } catch {
    return false
  }
}

/**
 * 统一通知入口：
 *   - 关闭通知开关时直接不提醒；
 *   - 启动器最小化时弹出自定义的置顶通知小窗（样式 C）；
 *   - 启动器在前台时用应用内通知卡片。
 */
export async function notifyUser(payload: NotifyPayload): Promise<void> {
  if (!readNotificationsEnabled()) return
  const hidden = typeof document !== "undefined" && document.hidden
  if (hidden) {
    const opened = await openNotificationWindow(payload)
    if (opened) return
  }
  toast.custom(
    () => (
      <NotificationCard
        tag={payload.tag}
        title={payload.title}
        body={payload.body}
        iconKey={payload.iconKey}
        tone={payload.tone}
      />
    ),
    { duration: 5200 }
  )
}
