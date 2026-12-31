import { useEffect, useState } from "react"

import { localDateKey } from "@/hooks/use-launcher-activity"
import {
  AWARDS,
  awardEarned,
  awardValue,
  type AwardValues,
} from "@/lib/achievements"

export const EARNED_STORAGE_KEY = "evejs-achievement-earned-v2"

function loadEarned(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(EARNED_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {}
    const result: Record<string, string> = {}
    for (const [key, date] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof date === "string" && date) result[key] = date
    }
    return result
  } catch {
    return {}
  }
}

function saveEarned(earnedAt: Record<string, string>): void {
  try {
    window.localStorage.setItem(EARNED_STORAGE_KEY, JSON.stringify(earnedAt))
  } catch {
    /* 写不进去时本次会话仍显示已获得，只是下次打开会重新记录 */
  }
}

/** 记录每枚成就首次达到目标的日期；已获得的成就不会因数据回落而丢失 */
export function useEarnedAwards(values: AwardValues): Record<string, string> {
  const [earnedAt, setEarnedAt] = useState<Record<string, string>>(loadEarned)

  useEffect(() => {
    let alive = true
    const today = localDateKey(new Date())
    void Promise.resolve().then(() => {
      if (!alive) return
      setEarnedAt((prev) => {
        const next = { ...prev }
        let changed = false
        for (const award of AWARDS) {
          if (
            !next[award.key] &&
            (award.key === "legend"
              ? awardEarned(award, values, next)
              : awardValue(award, values) >= award.target)
          ) {
            next[award.key] = today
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
  }, [values])

  return earnedAt
}
