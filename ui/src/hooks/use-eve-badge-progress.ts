import { useEffect, useState } from "react"

import { localDateKey } from "@/hooks/use-launcher-activity"
import { EVE_BADGES, type EveBadgeEarnedAt } from "@/lib/eve-badges"
import type { AwardValues } from "@/lib/achievements"

export const EVE_BADGE_EARNED_STORAGE_KEY = "evejs-eve-badge-earned-v1"

function loadEarned(): EveBadgeEarnedAt {
  try {
    const raw = window.localStorage.getItem(EVE_BADGE_EARNED_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {}
    const result: EveBadgeEarnedAt = {}
    for (const [id, date] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof date === "string" && date) result[id] = date
    }
    return result
  } catch {
    return {}
  }
}

function saveEarned(earnedAt: EveBadgeEarnedAt): void {
  try {
    window.localStorage.setItem(EVE_BADGE_EARNED_STORAGE_KEY, JSON.stringify(earnedAt))
  } catch {
    /* 写不进去时本次会话仍显示已获得，只是下次打开会重新记录 */
  }
}

/**
 * EVE 徽章的进度映射：启动器当前只采集启动器内行为指标，
 * 游戏内计数（击毁 / 采矿 / 制造 / ISK / 订单）后端还没上报，
 * 所以这里只把有对应指标（badge.metric / badge.target）的徽章换算成 0–1 进度。
 */
export function eveProgressFromValues(values: AwardValues): Record<string, number> {
  const progress: Record<string, number> = {}
  for (const badge of EVE_BADGES) {
    const source = badge as unknown as { metric?: string; target?: number }
    if (!source.metric || !source.target) continue
    const value = (values as unknown as Record<string, number>)[source.metric] ?? 0
    progress[badge.id] = Math.min(Math.max(value / source.target, 0), 1)
  }
  return progress
}

/** 记录每枚 EVE 徽章首次达到目标的日期，与启动器成就的 earnedAt 同口径 */
export function useEveBadgeEarnedAt(progress: Record<string, number>): EveBadgeEarnedAt {
  const [earnedAt, setEarnedAt] = useState<EveBadgeEarnedAt>(loadEarned)

  useEffect(() => {
    let alive = true
    const today = localDateKey(new Date())
    void Promise.resolve().then(() => {
      if (!alive) return
      setEarnedAt((prev) => {
        const next = { ...prev }
        let changed = false
        for (const badge of EVE_BADGES) {
          if (!next[badge.id] && (progress[badge.id] ?? 0) >= 1) {
            next[badge.id] = today
            changed = true
          }
        }
        if (!changed) return prev
        saveEarned(next)
        return next
      })
    })
    return () => {
      alive = false
    }
  }, [progress])

  return earnedAt
}
