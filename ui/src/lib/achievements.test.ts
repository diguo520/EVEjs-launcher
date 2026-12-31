import { describe, expect, it } from "vitest"

const EVE_ICONS = import.meta.glob("../images/eve-badges/*.{webp,svg}", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>
const EVE_ANIM_BUNDLES = import.meta.glob("../images/eve-badges-anim.tgs", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>

import {
  AWARDS,
  EMPTY_VALUES,
  EVE_GROUPS,
  PATH_ORDER,
  awardEarned,
  awardFraction,
  awardHidden,
  defaultSelected,
  groupMetricSummary,
  pathFor,
  progressText,
  remainingText,
  standing,
  statusLine,
  type AwardValues,
} from "@/lib/achievements"

function withValues(partial: Partial<AwardValues>): AwardValues {
  return { ...EMPTY_VALUES, ...partial }
}

describe("launcher achievements catalogue", () => {
  it("uses launcher action metrics across all 130 unique awards", () => {
    const keys = new Set(AWARDS.map((award) => award.key))
    expect(AWARDS).toHaveLength(130)
    expect(keys.size).toBe(130)
    expect(AWARDS.filter((award) => award.group === "Secret")).toHaveLength(11)
    expect(AWARDS.filter((award) => award.group !== "Secret")).toHaveLength(119)
  })

  it("merges the 51 EVE badges into the catalogue with icons and animations", () => {
    const eveAwards = AWARDS.filter((award) => award.metric.startsWith("eve"))
    expect(eveAwards).toHaveLength(51)
    expect(eveAwards.filter((award) => award.key.startsWith("ship_"))).toHaveLength(28)
    const iconKeys = new Set(
      Object.keys(EVE_ICONS).map((path) =>
        path.split("/").pop()?.replace(/\.(webp|svg)$/, "")
      )
    )
    expect(Object.keys(EVE_ANIM_BUNDLES)).toHaveLength(1)
    for (const award of eveAwards) {
      expect(iconKeys.has(award.icon), award.icon).toBe(true)
      expect(award.name.length).toBeGreaterThan(0)
      expect(award.desc.length).toBeGreaterThan(0)
    }
    const groups = new Set(eveAwards.map((award) => award.group))
    expect([...groups].sort()).toEqual([
      "Combat",
      "Explore",
      "Industry",
      "Isk",
      "Mining",
      "Orders",
      "Solo",
      "Special",
    ])
    expect(eveAwards.filter((award) => award.tier === "Common")).toHaveLength(2)
  })

  it("every visible award is on a sorted metric path except one-off singles", () => {
    const onPath = new Set<number>()
    for (const metric of PATH_ORDER) {
      if (metric.startsWith("eve")) continue
      const path = pathFor(metric)
      for (let index = 1; index < path.length; index += 1) {
        if (metric.startsWith("eve")) {
          expect(AWARDS[path[index - 1]].target).toBeLessThanOrEqual(AWARDS[path[index]].target)
        } else {
          expect(AWARDS[path[index - 1]].target).toBeLessThan(AWARDS[path[index]].target)
        }
      }
      for (const index of path) {
        expect(AWARDS[index].group).not.toBe("Secret")
        expect(onPath.has(index)).toBe(false)
        onPath.add(index)
      }
    }
    for (const group of [...EVE_GROUPS, "Solo" as const]) {
      const path = AWARDS.map((award, index) => ({ award, index }))
        .filter(({ award }) => award.group === group)
        .sort((left, right) => left.award.target - right.award.target)
        .map(({ index }) => index)
      for (const index of path) {
        expect(onPath.has(index)).toBe(false)
        onPath.add(index)
      }
    }
    const visible = AWARDS.filter((award) => award.group !== "Secret").length
    const singles = AWARDS.filter(
      (award, index) => award.group !== "Secret" && !onPath.has(index)
    )
    expect(singles).toHaveLength(0)
    expect(onPath.size).toBe(visible)
  })

  it("keeps the capsule target at 100 with crest/capsule/legend in Special and hidden-class badges in Solo", () => {
    const capsule = AWARDS.find((award) => award.key === "capsule")!
    const crest = AWARDS.find((award) => award.key === "crest")!
    const legend = AWARDS.find((award) => award.key === "legend")!
    expect(capsule.target).toBe(100)
    for (const award of [capsule, crest, legend]) expect(award.group).toBe("Special")
    expect(new Set([capsule.metric, crest.metric, legend.metric]).size).toBe(3)
    const solo = AWARDS.filter((award) => award.group === "Solo")
    expect(solo).toHaveLength(29)
    expect(solo.every((award) => award.metric === `eveShip:${award.key}`)).toBe(true)
    const order = PATH_ORDER.indexOf("eveOrders")
    expect(PATH_ORDER.indexOf("eveCrest")).toBe(order + 1)
    expect(EVE_GROUPS[EVE_GROUPS.length - 1]).toBe("Special")
    expect(pathFor("eveCapsule")).toHaveLength(1)
    expect(pathFor("eveCrest")).toHaveLength(1)
    expect(pathFor("eveLegend")).toHaveLength(1)
  })

  it("hides locked solo awards like secret ones and unlocks legend only with every other award", () => {
    const values = withValues({})
    const solo = AWARDS.filter((award) => award.group === "Solo")
    expect(solo.length).toBeGreaterThan(0)
    for (const award of solo) {
      expect(awardHidden(award, values, {})).toBe(true)
      expect(awardFraction(award, values, {})).toBe(0)
    }
    const unlocked = withValues({ [`eveShip:${solo[0].key}`]: 1 })
    expect(awardHidden(solo[0], unlocked, {})).toBe(false)
    const special = AWARDS.filter((award) => award.group === "Special")
    for (const award of special) {
      expect(awardHidden(award, withValues({}), {})).toBe(false)
    }

    const legend = AWARDS.find((award) => award.key === "legend")!
    const others = AWARDS.filter((award) => award.key !== "legend")
    expect(awardEarned(legend, withValues({}), {})).toBe(false)
    expect(awardHidden(legend, withValues({}), {})).toBe(false)
    const almost = Object.fromEntries(others.slice(0, -1).map((award) => [award.key, "2026-01-01"]))
    expect(awardEarned(legend, values, almost)).toBe(false)
    const all = Object.fromEntries(others.map((award) => [award.key, "2026-01-01"]))
    expect(awardEarned(legend, values, all)).toBe(true)
    expect(progressText(legend, values, all)).toBe(`${others.length} / ${others.length}`)
  })

  it("explains what is still missing for each EVE metric", () => {
    const key = (k: string) => AWARDS.find((award) => award.key === k)!
    const zero = withValues({})
    expect(remainingText(key("kill_5k"), zero)).toBe("还差 5,000 次击毁舰船")
    expect(remainingText(key("gate"), zero)).toBe("还差 100 次星门跃迁")
    expect(remainingText(key("wormhole"), zero)).toBe("还差 10 个虫洞星系")
    expect(remainingText(key("planet"), zero)).toBe("还差 1,000 个星系")
    expect(remainingText(key("asteroid"), zero)).toBe("还差 1B m³")
    expect(remainingText(key("mine_100m"), withValues({ eveMining: 2_500_000_000 }))).toBe("还差 7.5B m³")
    expect(remainingText(key("gear"), zero)).toBe("还差 10,000 次制造")
    expect(remainingText(key("isk_10b"), zero)).toBe("还差 10B ISK")
    expect(remainingText(key("order_5b"), zero)).toBe("还差 5B ISK 的订单")
    expect(remainingText(key("capsule"), zero)).toBe("还差 100 次医疗克隆体复活")
    expect(remainingText(key("crest"), zero)).toBe("还差 10,000 点军团贡献")
  })

  it("summarizes numeric totals for each EVE badge group", () => {
    const values = withValues({
      eveCombat: 12345,
      eveExploreGate: 321,
      eveExploreWormhole: 7,
      eveExploreSystem: 890,
      eveMining: 2_500_000_000,
      eveIndustry: 4200,
      eveIsk: 12_000_000_000,
      eveOrders: 3_500_000_000,
    })
    expect(groupMetricSummary("Combat", values)).toEqual(["击毁 12,345"])
    expect(groupMetricSummary("Explore", values)).toEqual(["跃迁 321", "虫洞 7", "星系 890"])
    expect(groupMetricSummary("Mining", values)).toEqual(["采矿 2.5B m³"])
    expect(groupMetricSummary("Industry", values)).toEqual(["制造 4,200"])
    expect(groupMetricSummary("Isk", values)).toEqual(["ISK 12B"])
    expect(groupMetricSummary("Orders", values)).toEqual(["订单 3.5B ISK"])
    expect(groupMetricSummary("Special", values)).toEqual([])
    expect(groupMetricSummary("Solo", values)).toEqual([])
  })

  it("computes progress and earned state from launcher activity", () => {
    const values = withValues({ installedMods: 10, launcherTime: 5400, serviceStarts: 3 })
    const tenMods = AWARDS.find((award) => award.key === "mod_install_10")!
    const firstInstall = AWARDS.find((award) => award.key === "mod_install_1")!
    expect(awardEarned(tenMods, values, {})).toBe(true)
    expect(awardEarned(firstInstall, values, {})).toBe(true)
    expect(awardFraction(tenMods, values, {})).toBe(1)
    expect(progressText(tenMods, values)).toBe("10 / 10")
    expect(statusLine(tenMods, values, {})).toBe("已达成")
    expect(statusLine(firstInstall, values, {})).toBe("已达成")

    const fiftyMods = AWARDS.find((award) => award.key === "mod_install_50")!
    expect(progressText(fiftyMods, values)).toBe("10 / 50")
    expect(remainingText(fiftyMods, values)).toBe("还差 40 个模组")
    expect(standing("installedMods", values)).toBe("10")

    const launcherTenHours = AWARDS.find((award) => award.key === "launcher_10h")!
    expect(progressText(launcherTenHours, values)).toBe("1 小时 30 分钟 / 10 小时")
  })

  it("keeps earned achievements after their live value drops", () => {
    const award = AWARDS.find((item) => item.key === "mod_install_10")!
    const values = withValues({ installedMods: 0 })
    expect(awardEarned(award, values, { [award.key]: "2026-12-28" })).toBe(true)
    expect(statusLine(award, values, { [award.key]: "2026-12-28" })).toBe("2026-12-28")
  })

  it("hides secret awards and their hints until unlocked", () => {
    const secret = AWARDS.find((award) => award.key === "secret_night")!
    const values = withValues({})
    expect(awardHidden(secret, values, {})).toBe(true)
    expect(statusLine(secret, values, {})).toBe(secret.hint)
    expect(remainingText(secret, values)).toBe("完成对应操作即可解锁")
    expect(awardHidden(secret, withValues({ nightFlag: 1 }), {})).toBe(false)
    expect(awardEarned(secret, withValues({ nightFlag: 1 }), {})).toBe(true)
  })

  it("selects the latest earned award by date", () => {
    const values = withValues({ installedMods: 10 })
    const selected = defaultSelected(values, {
      mod_install_1: "2026-01-01",
      mod_install_10: "2026-02-02",
    })
    expect(AWARDS[selected].key).toBe("mod_install_10")
  })
})
