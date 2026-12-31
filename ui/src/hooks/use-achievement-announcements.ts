import { useEffect } from "react"
import { toast } from "sonner"

import {
  announcementAuthorName,
  announcementItemKey,
  fetchAchievementAnnouncements,
  loadSeenAnnouncements,
  nextAnnouncements,
  saveSeenAnnouncements,
  sendXmppAnnouncement,
} from "@/lib/achievement-announcements"
import { t } from "@/lib/i18n"
import { hasIpc } from "@/lib/ipc"

const POLL_INTERVAL_MS = 60 * 1000

/** 轮询跨用户成就公告：别人的公告只提醒一次；自己上报过的那条不重复提醒。 */
export function useAchievementAnnouncements(characterId: string | null): void {
  useEffect(() => {
    if (!hasIpc()) return
    let alive = true
    const poll = async () => {
      const items = await fetchAchievementAnnouncements()
      if (!alive || items.length === 0) return
      const seen = loadSeenAnnouncements()
      if (seen.length === 0) {
        saveSeenAnnouncements(items.map(announcementItemKey))
        return
      }
      const result = nextAnnouncements(items, seen, 1)
      if (result.seen.length > 0) saveSeenAnnouncements(result.seen)
      for (const item of result.fresh) {
        const author = announcementAuthorName(item.authorName)
        toast(
          t("{author} 获得了成就：{name}", {
            author,
            name: item.achievementName,
          })
        )
        if (characterId) {
          await sendXmppAnnouncement(characterId, author, item.achievementName)
        }
      }
    }
    void poll()
    const timer = setInterval(() => void poll(), POLL_INTERVAL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [characterId])
}
