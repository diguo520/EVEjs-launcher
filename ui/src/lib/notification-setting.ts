export const NOTIFICATIONS_ENABLED_KEY = "evejs_notifications_enabled"

export interface NotificationStorage {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

function defaultStorage(): NotificationStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

/** 通知开关：没存过就默认开启 */
export function readNotificationsEnabled(
  storage: NotificationStorage | null = defaultStorage()
): boolean {
  if (!storage) return true
  try {
    return storage.getItem(NOTIFICATIONS_ENABLED_KEY) !== "0"
  } catch {
    return true
  }
}

export function writeNotificationsEnabled(
  enabled: boolean,
  storage: NotificationStorage | null = defaultStorage()
): void {
  if (!storage) return
  try {
    storage.setItem(NOTIFICATIONS_ENABLED_KEY, enabled ? "1" : "0")
  } catch {
    /* 写不进去时本次会话按当前默认值处理 */
  }
}
