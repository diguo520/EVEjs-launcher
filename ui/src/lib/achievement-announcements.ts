import { callOr, hasIpc, type RawAuthorState } from "@/lib/ipc"
import { signatureDraft } from "@/lib/mod-logic"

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
const MAX_SEEN = 5000
const MAX_ANNOUNCEMENT_NAME = 40
const MAX_AUTHOR_NAME = 40

export const FALLBACK_ANNOUNCEMENT_AUTHOR = "指挥官"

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

export function selfAnnouncementWildcardKey(achievementId: string): string {
  return `self:*:${achievementId}`
}

/** 远端成就名做长度/字符限制，避免把任意文本当成本地玩家发言发进游戏聊天 */
export function sanitizeAnnouncementName(raw: unknown): string {
  if (typeof raw !== "string") return ""
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f<>]/g, "").trim()
  if (!cleaned || cleaned.startsWith("/")) return ""
  return cleaned.slice(0, MAX_ANNOUNCEMENT_NAME)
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
    const achievementName = sanitizeAnnouncementName(item.achievementName)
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
  seen: string[],
  limit = 1
): { fresh: AchievementAnnouncement[]; seen: string[] } {
  const nextSeen = [...seen]
  const known = new Set(nextSeen)
  const fresh: AchievementAnnouncement[] = []
  for (const item of items) {
    const key = announcementItemKey(item)
    if (known.has(key)) continue
    known.add(key)
    nextSeen.push(key)
    if (
      known.has(selfAnnouncementKey(item.authorId, item.achievementId)) ||
      known.has(selfAnnouncementWildcardKey(item.achievementId))
    ) {
      continue
    }
    if (fresh.length < limit) fresh.push(item)
  }
  return { fresh, seen: nextSeen }
}

export function sanitizeAuthorName(raw: unknown): string {
  if (typeof raw !== "string") return ""
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f<>]/g, "").trim()
  if (!cleaned || cleaned.startsWith("/")) return ""
  return cleaned.slice(0, MAX_AUTHOR_NAME)
}

/** 署名只认身份牌里填过的名字：空白、后端默认占位名都按未设置处理 */
function ownSignature(raw: unknown): string {
  return signatureDraft(sanitizeAuthorName(raw))
}

/** 启动器提醒与游戏内广播显示的名字：没设署名就回退「指挥官」 */
export function announcementAuthorName(raw: unknown): string {
  return ownSignature(raw) || FALLBACK_ANNOUNCEMENT_AUTHOR
}

/** 上报成就时带的署名：没设就不传 */
export function announcementReportAuthor(raw: unknown): string | undefined {
  return ownSignature(raw) || undefined
}

/** 读取本机身份牌里的署名；没填过或没有 IPC 时返回 undefined */
export async function fetchOwnAuthorName(): Promise<string | undefined> {
  if (!hasIpc()) return undefined
  const state = await callOr<RawAuthorState>("authorGet", null)
  return announcementReportAuthor(state?.author?.name)
}

// i18n-exempt: XMPP 游戏内 Local 聊天正文，发送到游戏服务器，不走界面本地化
export function xmppAnnouncementText(
  authorName: string | null | undefined,
  achievementName: string
): string {
  // i18n-exempt: XMPP 游戏内 Local 聊天正文，发送到游戏服务器，不走界面本地化
  return `${announcementAuthorName(authorName)} 获得了成就：${achievementName}`
}

export async function sendXmppAnnouncement(
  characterId: string | null | undefined,
  authorName: string | null | undefined,
  achievementName: string
): Promise<boolean> {
  if (!hasIpc() || !characterId) return false
  const reply = await callOr<{ ok?: boolean }>("achievementsXmpp", null, {
    characterId,
    text: xmppAnnouncementText(authorName, achievementName),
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
  achievementName: string,
  authorName?: string | null
): Promise<boolean> {
  if (!hasIpc()) return false
  const signature = announcementReportAuthor(authorName)
  const reply = await callOr<AnnounceReply>("achievementsAnnounce", null, {
    achievementId,
    achievementName,
    ...(signature ? { authorName: signature } : {}),
  })
  if (reply?.ok === true) {
    const seen = loadSeenAnnouncements()
    const marker =
      typeof reply.authorId === "string"
        ? selfAnnouncementKey(reply.authorId, achievementId)
        : selfAnnouncementWildcardKey(achievementId)
    if (!seen.includes(marker)) {
      seen.push(marker)
      saveSeenAnnouncements(seen)
    }
    return true
  }
  return false
}
