import { describe, expect, it } from "vitest"

import { AWARDS, EMPTY_VALUES, awardEarned, newlyEarnedAwards } from "@/lib/achievements"
import {
  mapEveStats,
  matchesShipName,
  shipAwardKeys,
} from "@/lib/eve-achievements"

const stats = {
  kills: 12000,
  gateJumps: 150,
  uniqueWormholeSystemsVisited: 12,
  uniqueSystemsVisited: 1100,
  minedUnits: 10_000_000,
  manufacturingJobs: 10000,
  iskBalance: 10_000_000_000,
  maxMarketOrderAmount: 5_000_000_000,
  corpContribution: 10000,
  cloneRevives: 100,
  shipTypes: [
    { typeID: 1, name: "Omen", count: 1 },
    { typeID: 2, name: "Xordazh-class World Ark", count: 1 },
    { typeID: 3, name: "Cormorant", count: 2 },
  ],
}

describe("EVE achievement stats mapping", () => {
  it("maps backend stats onto every EVE metric and unlocks the matching badges", () => {
    const values = { ...EMPTY_VALUES, ...mapEveStats(stats), eveMining: 1_000_000_000 }
    const earned = (key: string) =>
      awardEarned(AWARDS.find((award) => award.key === key)!, values, {})
    for (const key of [
      "kill_5k",
      "kill_10k",
      "gate",
      "wormhole",
      "planet",
      "asteroid",
      "gear",
      "isk_10b",
      "order_5b",
      "crest",
      "capsule",
      "cormorant",
      "worldark",
      "ship_a_cruiser",
    ]) {
      expect(earned(key), key).toBe(true)
    }
    expect(earned("kill_30k")).toBe(false)
    expect(earned("ship_c_cruiser")).toBe(false)
  })

  it("matches all thirty ship badges by hull name", () => {
    const names = [
      "Cormorant", "Xordazh-class World Ark", "Omen", "Archon", "Paladin",
      "Legion", "Providence", "Apocalypse", "Avatar", "Caracal", "Chimera",
      "Golem", "Tengu", "Charon", "Raven", "Leviathan", "Thorax", "Thanatos",
      "Kronos", "Proteus", "Obelisk", "Megathron", "Erebus", "Stabber",
      "Nidhoggur", "Vargur", "Loki", "Fenrir", "Tempest", "Ragnarok",
    ]
    const mapped = mapEveStats({ shipTypes: names.map((name) => ({ name })) })
    for (const key of shipAwardKeys()) {
      expect(mapped[`eveShip:${key}`], key).toBe(1)
    }
    expect(shipAwardKeys()).toHaveLength(30)
    expect(matchesShipName("Capsule", ["Omen"])).toBe(false)
  })

  it("only reports newly earned badges so broadcasts are not repeated", () => {
    const values = { ...EMPTY_VALUES, ...mapEveStats(stats), eveMining: 1_000_000_000 }
    const first = newlyEarnedAwards(values, {}).map((award) => award.key)
    expect(first).toContain("kill_5k")
    const earnedAt = Object.fromEntries(first.map((key) => [key, "2026-12-31"]))
    expect(newlyEarnedAwards(values, earnedAt)).toHaveLength(0)
  })
})
