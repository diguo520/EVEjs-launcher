import { describe, expect, it } from "vitest"

import {
  EVE_BADGES,
  EVE_CATEGORIES,
  eveBadgeCounts,
  eveBadgeEarned,
  eveBadgeProgress,
  filterEveBadges,
} from "@/lib/eve-badges"
import animKeysJson from "@/data/eve-badge-anims.json?raw"

const ICON_FILES = import.meta.glob("../images/eve-badges/*.{webp,svg,png}", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>
const iconKeys = new Set(
  Object.keys(ICON_FILES).map((path) =>
    path.split("/").pop()?.replace(/\.(webp|svg|png)$/, "")
  )
)
const ANIM_BUNDLE_FILES = import.meta.glob("../images/eve-badges-anim.tgs", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>
const ANIM_BUNDLE = JSON.parse(animKeysJson) as unknown[]
const animKeys = new Set(ANIM_BUNDLE.map(String))

describe("EVE achievement badges", () => {
  it("迁移了 51 枚徽章，id 与 icon 键唯一", () => {
    expect(EVE_BADGES).toHaveLength(51)
    expect(new Set(EVE_BADGES.map((badge) => badge.id)).size).toBe(51)
    expect(new Set(EVE_BADGES.map((badge) => badge.icon)).size).toBe(51)
  })

  it("7 个分类的分布与交接包一致", () => {
    expect(EVE_CATEGORIES.map((item) => item.key)).toEqual([
      "combat",
      "explore",
      "mine",
      "make",
      "isk_gain",
      "order",
      "special",
    ])
    const byCategory = (key: string) =>
      EVE_BADGES.filter((badge) => badge.category === key).length
    expect(byCategory("combat")).toBe(4)
    expect(byCategory("explore")).toBe(3)
    expect(byCategory("mine")).toBe(3)
    expect(byCategory("make")).toBe(3)
    expect(byCategory("isk_gain")).toBe(3)
    expect(byCategory("order")).toBe(3)
    expect(byCategory("special")).toBe(32)
  })

  it("每枚徽章都有静态图标和 _play / _play2 两段 Lottie", () => {
    expect(Object.keys(ANIM_BUNDLE_FILES)).toHaveLength(1)
    for (const badge of EVE_BADGES) {
      expect(iconKeys.has(badge.icon), `icon ${badge.icon}`).toBe(true)
      expect(animKeys.has(`${badge.icon}_play`), `anim ${badge.icon}_play`).toBe(true)
      expect(animKeys.has(`${badge.icon}_play2`), `anim ${badge.icon}_play2`).toBe(true)
      expect(badge.name.length).toBeGreaterThan(0)
      expect(badge.condition.length).toBeGreaterThan(0)
    }
  })

  it("按真实进度与达成记录计算进度和达成状态", () => {
    const badge = EVE_BADGES[0]
    expect(eveBadgeEarned(badge, {}, {})).toBe(false)
    expect(eveBadgeProgress(badge, {}, {})).toBe(0)
    expect(eveBadgeProgress(badge, {}, { [badge.id]: 0.34 })).toBeCloseTo(0.34)
    expect(eveBadgeProgress(badge, {}, { [badge.id]: 1.7 })).toBe(1)
    expect(eveBadgeProgress(badge, {}, { [badge.id]: -1 })).toBe(0)
    expect(eveBadgeEarned(badge, {}, { [badge.id]: 1 })).toBe(true)
    expect(eveBadgeEarned(badge, { [badge.id]: "2026-12-31" }, {})).toBe(true)
    expect(eveBadgeProgress(badge, { [badge.id]: "2026-12-31" }, {})).toBe(1)
    expect(eveBadgeCounts({ [badge.id]: "2026-12-31" }, {})).toEqual({
      earned: 1,
      total: 51,
    })
  })

  it("按分类筛选并优先展示已达成徽章", () => {
    const combat = filterEveBadges("combat", {}, {})
    expect(combat).toHaveLength(4)
    expect(combat.every((badge) => badge.category === "combat")).toBe(true)
    const earned = EVE_BADGES[5]
    const ordered = filterEveBadges("all", { [earned.id]: "2026-12-31" }, {})
    expect(ordered).toHaveLength(51)
    expect(ordered[0].id).toBe(earned.id)
  })
})
