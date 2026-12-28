export const ACHIEVEMENT_COUNTERS_KEY = "evejs-achievement-counters-v2"

export interface AchievementCounters {
  /** 本机点过星的模组 id（点星 / 取消星标实时增减） */
  starredIds: string[]
  /** 成功发表的新评论条数 */
  reviews: number
  /** 发表过评论的模组 id（去重） */
  reviewedModIds: string[]
  /** 作者回复评论的条数 */
  authorReplies: number
  /** 已核验的赞助金额（人民币累计，元） */
  sponsorAmount: number
  /** 核验时使用的赞助人名字（本地留档） */
  sponsorName: string
}

const EMPTY: AchievementCounters = {
  starredIds: [],
  reviews: 0,
  reviewedModIds: [],
  authorReplies: 0,
  sponsorAmount: 0,
  sponsorName: "",
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

export function readAchievementCounters(): AchievementCounters {
  const store = storage()
  if (!store) return { ...EMPTY, starredIds: [] }
  try {
    const raw = store.getItem(ACHIEVEMENT_COUNTERS_KEY)
    if (!raw) return { ...EMPTY, starredIds: [] }
    const parsed = JSON.parse(raw) as Partial<AchievementCounters>
    return {
      starredIds: Array.isArray(parsed.starredIds)
        ? Array.from(
            new Set(
              parsed.starredIds.filter(
                (item): item is string => typeof item === "string" && item.length > 0
              )
            )
          )
        : [],
      reviews:
        typeof parsed.reviews === "number" && Number.isFinite(parsed.reviews) && parsed.reviews >= 0
          ? Math.floor(parsed.reviews)
          : 0,
      reviewedModIds: Array.isArray(parsed.reviewedModIds)
        ? Array.from(
            new Set(
              parsed.reviewedModIds.filter(
                (item): item is string => typeof item === "string" && item.length > 0
              )
            )
          )
        : [],
      authorReplies:
        typeof parsed.authorReplies === "number" &&
        Number.isFinite(parsed.authorReplies) &&
        parsed.authorReplies >= 0
          ? Math.floor(parsed.authorReplies)
          : 0,
      sponsorAmount:
        typeof parsed.sponsorAmount === "number" &&
        Number.isFinite(parsed.sponsorAmount) &&
        parsed.sponsorAmount >= 0
          ? parsed.sponsorAmount
          : 0,
      sponsorName: typeof parsed.sponsorName === "string" ? parsed.sponsorName : "",
    }
  } catch {
    return { ...EMPTY, starredIds: [] }
  }
}

export function writeAchievementCounters(counters: AchievementCounters): void {
  const store = storage()
  if (!store) return
  try {
    store.setItem(ACHIEVEMENT_COUNTERS_KEY, JSON.stringify(counters))
  } catch {
    /* 写不进去时只在本次会话生效 */
  }
}

export function recordStar(modId: string, on: boolean): void {
  if (!modId) return
  const counters = readAchievementCounters()
  const starred = new Set(counters.starredIds)
  if (on) starred.add(modId)
  else starred.delete(modId)
  writeAchievementCounters({ ...counters, starredIds: [...starred] })
}

export function recordReview(modId: string): void {
  const counters = readAchievementCounters()
  const reviewed = new Set(counters.reviewedModIds)
  if (modId) reviewed.add(modId)
  writeAchievementCounters({
    ...counters,
    reviews: counters.reviews + 1,
    reviewedModIds: [...reviewed],
  })
}

export function recordAuthorReply(): void {
  const counters = readAchievementCounters()
  writeAchievementCounters({ ...counters, authorReplies: counters.authorReplies + 1 })
}


export function recordSponsorVerified(name: string, amount: number): void {
  const counters = readAchievementCounters()
  writeAchievementCounters({
    ...counters,
    sponsorAmount: Math.max(counters.sponsorAmount, amount),
    sponsorName: name.trim(),
  })
}
