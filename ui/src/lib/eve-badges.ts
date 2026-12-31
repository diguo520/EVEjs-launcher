import raw from "@/data/eve-badges.json"

export type EveBadgeCategory =
  | "combat"
  | "explore"
  | "mine"
  | "make"
  | "isk_gain"
  | "order"
  | "special"

export type EveBadgeRarity = "common" | "bronze" | "silver" | "gold" | "platinum"

export interface EveBadge {
  id: string
  /** 图标与 Lottie 的素材键：ui/src/images/eve-badges/<icon>.* 与 eve-badges-anim/<icon>_play*.tgs */
  icon: string
  name: string
  category: EveBadgeCategory
  rarity: EveBadgeRarity
  condition: string
  flavor: string
}

export interface EveBadgeCategoryDef {
  key: EveBadgeCategory
  name: string
  en: string
}

interface EveBadgeData {
  categories: EveBadgeCategoryDef[]
  rarities: Record<EveBadgeRarity, string>
  badges: EveBadge[]
}

const data = raw as unknown as EveBadgeData

export const EVE_BADGES: EveBadge[] = data.badges
export const EVE_CATEGORIES: EveBadgeCategoryDef[] = data.categories

export const EVE_RARITY_COLOR: Record<
  EveBadgeRarity,
  { color: string; hi: string; soft: string }
> = {
  common: { color: "#a9bed6", hi: "#e2edf9", soft: "rgba(169,190,214,.12)" },
  bronze: { color: "#d99a5f", hi: "#ffd4a4", soft: "rgba(217,154,95,.12)" },
  silver: { color: "#d3dfec", hi: "#ffffff", soft: "rgba(211,223,236,.12)" },
  gold: { color: "#f3c14b", hi: "#ffe9a4", soft: "rgba(243,193,75,.12)" },
  platinum: { color: "#9fe0ff", hi: "#e8f9ff", soft: "rgba(159,224,255,.12)" },
}

/** 每枚徽章已达成日期（badgeId → 日期），与启动器成就的 earnedAt 同口径 */
export type EveBadgeEarnedAt = Record<string, string>

export function eveBadgeCategoryLabel(category: EveBadgeCategory): string {
  return EVE_CATEGORIES.find((item) => item.key === category)?.name ?? category
}

export function eveBadgeRarityLabel(rarity: EveBadgeRarity): string {
  return data.rarities[rarity] ?? rarity
}

export function eveBadgeEarned(
  badge: EveBadge,
  earnedAt: EveBadgeEarnedAt,
  progress: Record<string, number>
): boolean {
  return Boolean(earnedAt[badge.id]) || (progress[badge.id] ?? 0) >= 1
}

/**
 * 进度 0–1：有达成记录一律算 1；其余取启动器上报的真实进度，缺省为 0。
 */
export function eveBadgeProgress(
  badge: EveBadge,
  earnedAt: EveBadgeEarnedAt,
  progress: Record<string, number>
): number {
  if (earnedAt[badge.id]) return 1
  const value = progress[badge.id] ?? 0
  if (!Number.isFinite(value)) return 0
  return Math.min(Math.max(value, 0), 1)
}

export function eveBadgeCounts(
  earnedAt: EveBadgeEarnedAt,
  progress: Record<string, number>
): { earned: number; total: number } {
  const earned = EVE_BADGES.filter((badge) => eveBadgeEarned(badge, earnedAt, progress)).length
  return { earned, total: EVE_BADGES.length }
}

export function filterEveBadges(
  category: EveBadgeCategory | "all",
  earnedAt: EveBadgeEarnedAt,
  progress: Record<string, number>
): EveBadge[] {
  const list =
    category === "all"
      ? EVE_BADGES
      : EVE_BADGES.filter((badge) => badge.category === category)
  return [...list].sort((left, right) => {
    const leftEarned = eveBadgeEarned(left, earnedAt, progress) ? 0 : 1
    const rightEarned = eveBadgeEarned(right, earnedAt, progress) ? 0 : 1
    if (leftEarned !== rightEarned) return leftEarned - rightEarned
    if (leftEarned === 0) {
      return (earnedAt[right.id] ?? "").localeCompare(earnedAt[left.id] ?? "")
    }
    return 0
  })
}
