import { useCallback, useEffect, useMemo, useState } from "react"

import { readAchievementCounters } from "@/lib/achievement-counters"
import { MOD_FAVORITES_STORAGE_KEY, parseFavoriteIds } from "@/lib/mod-favorites"
import type { LauncherActivity } from "@/hooks/use-launcher-activity"
import { EMPTY_VALUES, type AwardValues } from "@/lib/achievements"
import { fetchMiningVolume, fetchReadonlyMetrics, mapEveStats } from "@/lib/eve-achievements"
import {
  callOr,
  hasIpc,
  type RawMarketList,
  type RawModList,
  type RawMyMods,
  type RawReviewShard,
} from "@/lib/ipc"

type ModCounts = Pick<
  AwardValues,
  | "installedMods"
  | "enabledMods"
  | "publishedMods"
  | "modDownloads"
  | "starsReceived"
  | "reviewsReceived"
>

type CommunityValues = Pick<
  AwardValues,
  "favorites" | "stars" | "reviews" | "replies" | "sponsorAmount"
>

const BASEABLE_KEYS = [
  "installedMods",
  "enabledMods",
  "publishedMods",
  "modDownloads",
  "favorites",
  "stars",
  "reviews",
  "starsReceived",
  "reviewsReceived",
  "replies",
  "accounts",
  "characters",
] as const

type BaseableKey = (typeof BASEABLE_KEYS)[number]
type Baseline = Partial<Record<BaseableKey, number>>

const BASELINE_KEY = "evejs-achievement-baseline-v1"

function loadBaseline(): Baseline | null {
  try {
    const raw = window.localStorage.getItem(BASELINE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed !== "object" || parsed === null) return null
    const result: Baseline = {}
    for (const key of BASEABLE_KEYS) {
      const value = parsed[key]
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        result[key] = value
      }
    }
    return result
  } catch {
    return null
  }
}

function saveBaseline(baseline: Baseline): void {
  try {
    window.localStorage.setItem(BASELINE_KEY, JSON.stringify(baseline))
  } catch {
    /* 写不进去时下次打开重新取基线 */
  }
}

const EMPTY_COMMUNITY: CommunityValues = {
  favorites: 0,
  stars: 0,
  reviews: 0,
  replies: 0,
  sponsorAmount: 0,
}

function readCommunityValues(): CommunityValues {
  try {
    const favorites = parseFavoriteIds(
      window.localStorage.getItem(MOD_FAVORITES_STORAGE_KEY)
    ).length
    const counters = readAchievementCounters()
    return {
      favorites,
      stars: counters.starredIds.length,
      reviews: counters.reviewedModIds.length,
      replies: counters.authorReplies,
      sponsorAmount: counters.sponsorAmount,
    }
  } catch {
    return EMPTY_COMMUNITY
  }
}

const EMPTY_COUNTS: ModCounts = {
  installedMods: 0,
  enabledMods: 0,
  publishedMods: 0,
  modDownloads: 0,
  starsReceived: 0,
  reviewsReceived: 0,
}

/** 算「已发布」的状态：本地 / 草稿 / 被驳回的都不算，审核中和已上架算 */
const PUBLISHED_STATUSES = new Set(["submitted", "update-pending", "listed"])

interface FetchResult {
  counts: ModCounts | null
  error: string | null
}

async function fetchModCounts(): Promise<FetchResult> {
  try {
    const [mods, market, mine] = await Promise.all([
      callOr<RawModList>("modsList", null),
      callOr<RawMarketList>("modsMarketList", null),
      callOr<RawMyMods>("modsMyMods", null),
    ])
    const installed =
      typeof mods?.stats?.total === "number"
        ? mods.stats.total
        : Array.isArray(mods?.mods)
          ? mods.mods.length
          : 0
    const enabled =
      typeof mods?.stats?.enabled === "number"
        ? mods.stats.enabled
        : Array.isArray(mods?.mods)
          ? mods.mods.filter((mod) => mod.enabled).length
          : 0

    const mineItems = mine?.ok === true && Array.isArray(mine.items) ? mine.items : []
    const ownedIds = new Set(mineItems.map((item) => item.id))
    const published = mineItems.filter((item) => PUBLISHED_STATUSES.has(item.status)).length

    const ownedMarketMods =
      market?.ok === true && Array.isArray(market.mods)
        ? market.mods.filter((mod) => ownedIds.has(mod.id))
        : []

    let downloads = 0
    let reviewsReceived = 0
    for (const mod of ownedMarketMods) {
      if (typeof mod.downloads === "number" && Number.isFinite(mod.downloads)) {
        downloads += mod.downloads
      }
      if (typeof mod.ratingWithText === "number" && Number.isFinite(mod.ratingWithText)) {
        reviewsReceived += mod.ratingWithText
      }
    }

    let starsReceived = 0
    if (ownedMarketMods.length > 0) {
      const shards = await Promise.all(
        ownedMarketMods.map((mod) => callOr<RawReviewShard>("modsReviews", null, mod.id))
      )
      for (const shard of shards) {
        if (shard?.ok === true && typeof shard.starCount === "number") {
          starsReceived += shard.starCount
        }
      }
    }

    return {
      counts: {
        installedMods: installed,
        enabledMods: enabled,
        publishedMods: published,
        modDownloads: downloads,
        starsReceived,
        reviewsReceived,
      },
      error: null,
    }
  } catch (err) {
    return { counts: null, error: err instanceof Error ? err.message : String(err) }
  }
}

export interface AchievementMetrics {
  values: AwardValues
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
}

/**
 * 成就进度用的真实指标：全部来自启动器现有数据，不编数。
 * 状态型指标在首次启用成就页时记一份基线，之后只把新增部分算作进度，
 * 避免因为历史数据一打开就自动解锁一堆成就。
 */
export function useAchievementMetrics(input: {
  accountsCount: number
  charactersCount: number
  accountsReady: boolean
  activity: LauncherActivity
  characterId: string | null
}): AchievementMetrics {
  const [counts, setCounts] = useState<ModCounts>(EMPTY_COUNTS)
  const [community, setCommunity] = useState<CommunityValues>(readCommunityValues)
  const [countsReady, setCountsReady] = useState(() => !hasIpc())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [baseline, setBaseline] = useState<Baseline | null>(loadBaseline)
  const [eveValues, setEveValues] = useState<Partial<AwardValues>>({})
  const { characterId } = input

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) setEveValues({})
    })
    if (!characterId) return
    void Promise.all([fetchReadonlyMetrics(characterId), fetchMiningVolume(characterId)]).then(
      ([stats, volume]) => {
        if (!alive) return
        const mapped = mapEveStats(stats)
        if (volume !== null) mapped.eveMining = volume
        setEveValues(mapped)
      }
    )
    return () => {
      alive = false
    }
  }, [characterId])

  useEffect(() => {
    if (!hasIpc()) return
    let alive = true
    void fetchModCounts().then((result) => {
      if (!alive) return
      if (result.counts) setCounts(result.counts)
      setError(result.error)
      setCountsReady(true)
    })
    return () => {
      alive = false
    }
  }, [])

  const refresh = useCallback(async () => {
    setCommunity(readCommunityValues())
    void Promise.all([fetchReadonlyMetrics(characterId), fetchMiningVolume(characterId)]).then(
      ([stats, volume]) => {
        const mapped = mapEveStats(stats)
        if (volume !== null) mapped.eveMining = volume
        setEveValues(mapped)
      }
    )
    if (!hasIpc()) {
      setCounts(EMPTY_COUNTS)
      setError(null)
      setCountsReady(true)
      return
    }
    setLoading(true)
    const result = await fetchModCounts()
    if (result.counts) setCounts(result.counts)
    setError(result.error)
    setCountsReady(true)
    setLoading(false)
  }, [characterId])

  const { accountsCount, charactersCount, accountsReady, activity } = input
  const rawValues = useMemo<AwardValues>(
    () => ({
      ...EMPTY_VALUES,
      ...counts,
      ...community,
      ...eveValues,
      accounts: Math.max(0, accountsCount),
      characters: Math.max(0, charactersCount),
      serviceStarts: activity.serviceStarts,
      gameTime: activity.gameSeconds,
      launcherTime: activity.launcherSeconds,
      activeDays: activity.activeDays,
      streakDays: activity.streakDays,
      nightFlag: activity.nightFlag,
      weekendFlag: activity.weekendFlag,
      allServicesFlag: activity.allServicesFlag,
    }),
    [counts, community, eveValues, accountsCount, charactersCount, activity]
  )

  useEffect(() => {
    if (baseline || !countsReady || !accountsReady) return
    const next: Baseline = {}
    for (const key of BASEABLE_KEYS) next[key] = Math.max(0, rawValues[key] ?? 0)
    saveBaseline(next)
    queueMicrotask(() => setBaseline(next))
  }, [baseline, countsReady, accountsReady, rawValues])

  const values = useMemo<AwardValues>(() => {
    const adjusted = { ...rawValues }
    for (const key of BASEABLE_KEYS) {
      const base = baseline?.[key] ?? rawValues[key]
      adjusted[key] = Math.max(0, (rawValues[key] ?? 0) - base)
    }
    return adjusted
  }, [rawValues, baseline])

  return { values, loading, error, refresh }
}
