/**
 * 2027 羊年春节皮肤与抽奖的开放时间。
 * 2 月 3 日（北京时间）00:00 开始，2 月 14 日 00:00 截止：
 * 窗口之外保持日常的深空蓝主题，打开启动器自动切换春节皮肤并弹出抽奖转盘。
 * 预览/排查可以用 `?festival=1` 强制打开、`?festival=0` 强制关闭。
 */
export const SPRING_FESTIVAL_START_MS = Date.parse("2027-02-03T00:00:00+08:00")
export const SPRING_FESTIVAL_END_MS = Date.parse("2027-02-14T00:00:00+08:00")

export function isSpringFestivalActive(
  now: number = Date.now(),
  search: string = typeof window !== "undefined" ? window.location.search : ""
): boolean {
  const override = new URLSearchParams(search).get("festival")
  if (override === "1") return true
  if (override === "0") return false
  return now >= SPRING_FESTIVAL_START_MS && now < SPRING_FESTIVAL_END_MS
}
