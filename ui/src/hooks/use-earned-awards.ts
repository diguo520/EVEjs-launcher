import { useEffect, useState } from "react"
import { toast } from "sonner"

import { localDateKey } from "@/hooks/use-launcher-activity"
import {
  fetchOwnAuthorName,
  reportAchievementAnnouncement,
  sendXmppAnnouncement,
} from "@/lib/achievement-announcements"
import { awardDisplayName } from "@/lib/eve-achievements"
import { t } from "@/lib/i18n"
import { newlyEarnedAwards, type AwardValues } from "@/lib/achievements"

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
export function useEarnedAwards(
  values: AwardValues,
  characterId: string | null = null
): Record<string, string> {
  const [earnedAt, setEarnedAt] = useState<Record<string, string>>(loadEarned)

  useEffect(() => {
    let alive = true
    const pending = newlyEarnedAwards(values, earnedAt)
    if (pending.length === 0) return
    const today = localDateKey(new Date())
    const next = { ...earnedAt }
    for (const award of pending) next[award.key] = today
    void Promise.resolve().then(async () => {
      if (!alive) return
      const authorName = await fetchOwnAuthorName()
      if (!alive) return
      saveEarned(next)
      setEarnedAt(next)
      for (const award of pending) {
        const name = t(awardDisplayName(award.key))
        toast(t("你获得了 {name}", { name }))
        void reportAchievementAnnouncement(award.key, name, authorName).then((reported) => {
          if (reported && characterId) {
            void sendXmppAnnouncement(characterId, authorName, name)
          }
        })
      }
    })
    return () => {
      alive = false
    }
  }, [values, earnedAt, characterId])

  return earnedAt
}
