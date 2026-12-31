import { callOr, hasIpc } from "@/lib/ipc"

export interface AchievementAnnouncement {
  authorId: string
  authorName?: string
  achievementId: string
  achievementName: string
  at?: number
}

interface AchievementFeedPayload {
  ok?: boolean
  payload?: {
    items?: unknown
  }
}

interface AnnounceReply {
  ok?: boolean
  authorId?: string
  duplicate?: boolean
}

const SEEN_STORAGE_KEY = "evejs-achievement-announcements-seen-v1"
const MAX_SEEN = 1000

export function loadSeenAnnouncements(): string[] {
  try {
    const raw = window.localStorage.getItem(SEEN_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === "string")
  } catch {
    return []
  }
}

export function saveSeenAnnouncements(seen: string[]): void {
  try {
    const trimmed = seen.length > MAX_SEEN ? seen.slice(seen.length - MAX_SEEN) : seen
    window.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(trimmed))
  } catch {
    /* 写不进去时本次会话仍会去重，只是下次打开重新提醒 */
  }
}

export function announcementItemKey(item: AchievementAnnouncement): string {
  return `${item.authorId}|${item.achievementId}|${item.at ?? ""}`
}

export function selfAnnouncementKey(authorId: string, achievementId: string): string {
  return `self:${authorId}:${achievementId}`
}

export function parseAnnouncements(raw: unknown): AchievementAnnouncement[] {
  const payload = raw as AchievementFeedPayload | null
  const items = payload?.payload?.items
  if (!Array.isArray(items)) return []
  const result: AchievementAnnouncement[] = []
  for (const value of items) {
    if (!value || typeof value !== "object") continue
    const item = value as Record<string, unknown>
    const authorId = typeof item.authorId === "string" ? item.authorId : ""
    const achievementId = typeof item.achievementId === "string" ? item.achievementId : ""
    const achievementName =
      typeof item.achievementName === "string" ? item.achievementName : ""
    if (!authorId || !achievementId || !achievementName) continue
    result.push({
      authorId,
      authorName: typeof item.authorName === "string" ? item.authorName : undefined,
      achievementId,
      achievementName,
      at: typeof item.at === "number" ? item.at : undefined,
    })
  }
  return result
}

export function nextAnnouncements(
  items: AchievementAnnouncement[],
  seen: string[]
): { fresh: AchievementAnnouncement[]; seen: string[] } {
  const nextSeen = [...seen]
  const known = new Set(nextSeen)
  const fresh: AchievementAnnouncement[] = []
  for (const item of items) {
    const key = announcementItemKey(item)
    if (known.has(key)) continue
    if (known.has(selfAnnouncementKey(item.authorId, item.achievementId))) {
      known.add(key)
      nextSeen.push(key)
      continue
    }
    known.add(key)
    nextSeen.push(key)
    fresh.push(item)
  }
  return { fresh, seen: nextSeen }
}

// i18n-exempt: XMPP 游戏内 Local 聊天正文，发送到游戏服务器，不走界面本地化
export function xmppAnnouncementText(authorId: string, achievementName: string): string {
  return `${authorId} 获得了成就：${achievementName}`
}

export async function sendXmppAnnouncement(
  characterId: string | null | undefined,
  authorId: string,
  achievementName: string
): Promise<boolean> {
  if (!hasIpc() || !characterId) return false
  const reply = await callOr<{ ok?: boolean }>("achievementsXmpp", null, {
    characterId,
    text: xmppAnnouncementText(authorId, achievementName),
  })
  return reply?.ok === true
}

export async function fetchAchievementAnnouncements(
  force = false
): Promise<AchievementAnnouncement[]> {
  if (!hasIpc()) return []
  const reply = await callOr<AchievementFeedPayload>("achievementsFeed", null, force)
  return parseAnnouncements(reply)
}

export async function reportAchievementAnnouncement(
  achievementId: string,
  achievementName: string
): Promise<boolean> {
  if (!hasIpc()) return false
  const reply = await callOr<AnnounceReply>("achievementsAnnounce", null, {
    achievementId,
    achievementName,
  })
  if (reply?.ok === true && typeof reply.authorId === "string") {
    const seen = loadSeenAnnouncements()
    const marker = selfAnnouncementKey(reply.authorId, achievementId)
    if (!seen.includes(marker)) {
      seen.push(marker)
      saveSeenAnnouncements(seen)
    }
    return true
  }
  return false
}
