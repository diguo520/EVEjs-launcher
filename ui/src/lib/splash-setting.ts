/**
 * 「启动器启动动画」开关：走 localStorage，与界面语言、启动器引导同一层。
 * 关掉后 main.tsx 直接跳过 dsh-splash 的导入，主界面立即可见。
 */

export const SPLASH_ENABLED_KEY = "evejs_splash_enabled"

export interface SplashStorage {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

/** 读开关：没存过 / 读不到 = 默认开启（保持原来的开屏动画） */
export function readSplashEnabled(
  storage: SplashStorage | null | undefined = defaultStorage()
): boolean {
  if (!storage) return true
  try {
    return storage.getItem(SPLASH_ENABLED_KEY) !== "0"
  } catch {
    return true
  }
}

/** 写开关：on 存 "1"，off 存 "0" */
export function writeSplashEnabled(
  on: boolean,
  storage: SplashStorage | null | undefined = defaultStorage()
): void {
  if (!storage) return
  try {
    storage.setItem(SPLASH_ENABLED_KEY, on ? "1" : "0")
  } catch {
    /* 隐私模式等写不进去：本次会话内按当前值，重启回默认，可接受 */
  }
}

function defaultStorage(): SplashStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}
