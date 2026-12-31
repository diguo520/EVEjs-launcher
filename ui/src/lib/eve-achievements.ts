import { AWARDS, type AwardValues, type Metric } from "@/lib/achievements"
import { callOr, hasIpc } from "@/lib/ipc"

export const EVE_API_BASE = "http://127.0.0.1:26002"

export interface EveShipType {
  typeID?: number
  name?: string
  count?: number
}

export interface EveStats {
  kills?: number
  npcKills?: number
  playerKills?: number
  podKills?: number
  gateJumps?: number
  otherJumps?: number
  wormholeJumps?: number
  uniqueSystemsVisited?: number
  uniqueWormholeSystemsVisited?: number
  minedUnits?: number
  manufacturingJobs?: number
  iskBalance?: number
  iskEarned?: number
  marketSaleProceeds?: number
  maxMarketOrderAmount?: number
  corpContribution?: number
  cloneRevives?: number
  shipsOwned?: number
  shipTypeCount?: number
  shipTypes?: EveShipType[]
}

export interface EveStatsResponse {
  ok?: boolean
  characterId?: number
  characterName?: string
  stats?: EveStats
}

const SHIP_MODEL_NAMES: Record<string, string[]> = {
  cormorant: ["Cormorant"],
  worldark: ["Xordazh", "World Ark"],
}

const HULL_NAMES: Record<string, string[]> = {
  cruiser: ["Omen", "Caracal", "Thorax", "Stabber"],
  carrier: ["Archon", "Chimera", "Thanatos", "Nidhoggur"],
  marauder: ["Paladin", "Golem", "Kronos", "Vargur"],
  stratcruiser: ["Legion", "Tengu", "Proteus", "Loki"],
  freighter: ["Providence", "Charon", "Obelisk", "Fenrir"],
  battleship: ["Apocalypse", "Raven", "Megathron", "Tempest"],
  titan: ["Avatar", "Leviathan", "Erebus", "Ragnarok"],
}

const SHIP_RACES = ["a", "c", "g", "m"]

SHIP_RACES.forEach((race, raceIndex) => {
  for (const [hull, names] of Object.entries(HULL_NAMES)) {
    SHIP_MODEL_NAMES[`ship_${race}_${hull}`] = [names[raceIndex]]
  }
})

export function shipAwardKeys(): string[] {
  return Object.keys(SHIP_MODEL_NAMES)
}

export function shipMetric(key: string): Metric {
  return `eveShip:${key}`
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

export function matchesShipName(name: string | undefined, models: string[]): boolean {
  if (!name) return false
  const normalized = name.toLowerCase()
  return models.some((model) => normalized.includes(model.toLowerCase()))
}

export function ownedShipKeys(stats: EveStats | null | undefined): Set<string> {
  const owned = new Set<string>()
  if (!stats || !Array.isArray(stats.shipTypes)) return owned
  for (const ship of stats.shipTypes) {
    for (const [key, models] of Object.entries(SHIP_MODEL_NAMES)) {
      if (matchesShipName(ship?.name, models)) owned.add(key)
    }
  }
  return owned
}

export function mapEveStats(stats: EveStats | null | undefined): Partial<AwardValues> {
  if (!stats) return {}
  const values: Partial<AwardValues> = {
    eveCombat: num(stats.kills),
    eveExploreGate: num(stats.gateJumps),
    eveExploreWormhole: num(stats.uniqueWormholeSystemsVisited),
    eveExploreSystem: num(stats.uniqueSystemsVisited),
    eveIndustry: num(stats.manufacturingJobs),
    eveIsk: num(stats.iskBalance),
    eveOrders: num(stats.maxMarketOrderAmount),
    eveCrest: num(stats.corpContribution),
    eveCapsule: num(stats.cloneRevives),
    eveLegend: 0,
  }
  const owned = ownedShipKeys(stats)
  for (const key of shipAwardKeys()) {
    values[shipMetric(key)] = owned.has(key) ? 1 : 0
  }
  return values
}

interface ReadonlyMetricsReply {
  ok?: boolean
  characterName?: string
  stats?: EveStats
}

/** EVLA-29：从只读 sidecar 取其余 EVE 指标（击败/探索/制造/ISK/成交/军团贡献/克隆/舰船）。 */
export async function fetchReadonlyMetrics(
  characterId: string | number | null | undefined
): Promise<EveStats | null> {
  const id = parseCharacterId(characterId)
  if (id === null || !hasIpc()) return null
  const reply = await callOr<ReadonlyMetricsReply>("achievementsReadonlyMetrics", null, {
    characterId: String(id),
  })
  if (reply?.ok !== true || !reply.stats || typeof reply.stats !== "object") return null
  return reply.stats
}

export interface GmTaintHit {
  kind?: string
  source?: string
  rowId?: number
  text?: string
  command?: string
  typeName?: string
}

export interface GmTaintResult {
  verdict: "tainted" | "clean_observed" | "unknown"
  hits: GmTaintHit[]
}

interface GmTaintReply {
  ok?: boolean
  verdict?: string
  hits?: unknown
}

export async function fetchGmTaint(
  characterId: string | number | null | undefined
): Promise<GmTaintResult> {
  const id = parseCharacterId(characterId)
  if (id === null || !hasIpc()) return { verdict: "unknown", hits: [] }
  const reply = await callOr<GmTaintReply>("achievementsGmTaint", null, {
    characterId: String(id),
  })
  if (reply?.ok !== true) return { verdict: "unknown", hits: [] }
  const verdict = reply.verdict === "tainted" ? "tainted" : "clean_observed"
  const hits = Array.isArray(reply.hits)
    ? reply.hits.filter(
        (item): item is GmTaintHit => typeof item === "object" && item !== null
      )
    : []
  return { verdict, hits }
}

export async function fetchMiningVolume(
  characterId: string | number | null | undefined
): Promise<number | null> {
  const id = parseCharacterId(characterId)
  if (id === null || !hasIpc()) return null
  const reply = await callOr<{ ok?: boolean; volume?: number }>(
    "achievementsMiningVolume",
    null,
    { characterId: String(id) }
  )
  if (reply?.ok !== true || typeof reply.volume !== "number" || !Number.isFinite(reply.volume)) {
    return null
  }
  return Math.max(0, reply.volume)
}

export function parseCharacterId(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const id = typeof value === "number" ? value : Number(String(value).trim())
  if (!Number.isInteger(id) || id <= 0) return null
  return id
}

export async function fetchEveStats(
  characterId: string | number | null | undefined,
  fetcher: typeof fetch = fetch
): Promise<EveStats | null> {
  const id = parseCharacterId(characterId)
  if (id === null) return null
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const controller = new AbortController()
    timer = setTimeout(() => controller.abort(), 4000)
    const res = await fetcher(
      `${EVE_API_BASE}/api/achievement/stats?characterId=${encodeURIComponent(String(id))}`,
      { signal: controller.signal }
    )
    if (!res.ok) return null
    const body = (await res.json()) as EveStatsResponse
    if (!body || body.ok !== true || !body.stats) return null
    return body.stats
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function broadcastAchievement(
  characterId: string | number | null | undefined,
  achievementId: string,
  achievementName: string,
  fetcher: typeof fetch = fetch
): Promise<boolean> {
  const id = parseCharacterId(characterId)
  if (id === null) return Promise.resolve(false)
  try {
    return fetcher(`${EVE_API_BASE}/api/achievement/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ characterId: id, achievementId, achievementName }),
    })
      .then((res) => res.ok)
      .catch(() => false)
  } catch {
    return Promise.resolve(false)
  }
}

export function awardDisplayName(key: string): string {
  const award = AWARDS.find((item) => item.key === key)
  return award?.name ?? key
}
