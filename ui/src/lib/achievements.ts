import raw from "@/data/achievements.json"
import { t } from "@/lib/i18n"

export type AwardGroup =
  | "Mods"
  | "Community"
  | "Author"
  | "Accounts"
  | "Services"
  | "Activity"
  | "Secret"
  | "Combat"
  | "Explore"
  | "Mining"
  | "Industry"
  | "Isk"
  | "Orders"
  | "Solo"
  | "Special"

export type Tier = "Common" | "Bronze" | "Silver" | "Gold" | "Platinum"

type BaseMetric =
  | "installedMods"
  | "enabledMods"
  | "publishedMods"
  | "modDownloads"
  | "favorites"
  | "stars"
  | "reviews"
  | "starsReceived"
  | "reviewsReceived"
  | "replies"
  | "sponsorAmount"
  | "accounts"
  | "characters"
  | "serviceStarts"
  | "gameTime"
  | "launcherTime"
  | "activeDays"
  | "streakDays"
  | "nightFlag"
  | "weekendFlag"
  | "allServicesFlag"
  | "eveCombat"
  | "eveExploreGate"
  | "eveExploreWormhole"
  | "eveExploreSystem"
  | "eveMining"
  | "eveIndustry"
  | "eveIsk"
  | "eveOrders"
  | "eveCrest"
  | "eveCapsule"
  | "eveLegend"

export type Metric = BaseMetric | `eveShip:${string}`

export const EVE_GROUPS: AwardGroup[] = [
  "Combat",
  "Explore",
  "Mining",
  "Industry",
  "Isk",
  "Orders",
  "Special",
]

export type Unit = "Count" | "Seconds" | "Flag"

export interface AwardDef {
  key: string
  /** 解锁后显示的奖杯素材名（ui/src/images/trophies/<icon>.webp） */
  icon: string
  name: string
  desc: string
  hint: string
  group: AwardGroup
  tier: Tier | null
  metric: Metric
  target: number
  unit: Unit
}

export type AwardValues = Record<BaseMetric, number> & Partial<Record<Metric, number>>

export const EMPTY_VALUES: AwardValues = {
  installedMods: 0,
  enabledMods: 0,
  publishedMods: 0,
  modDownloads: 0,
  favorites: 0,
  stars: 0,
  reviews: 0,
  starsReceived: 0,
  reviewsReceived: 0,
  replies: 0,
  sponsorAmount: 0,
  accounts: 0,
  characters: 0,
  serviceStarts: 0,
  gameTime: 0,
  launcherTime: 0,
  activeDays: 0,
  streakDays: 0,
  nightFlag: 0,
  weekendFlag: 0,
  allServicesFlag: 0,
  eveCombat: 0,
  eveExploreGate: 0,
  eveExploreWormhole: 0,
  eveExploreSystem: 0,
  eveMining: 0,
  eveIndustry: 0,
  eveIsk: 0,
  eveOrders: 0,
  eveCrest: 0,
  eveCapsule: 0,
  eveLegend: 0,
}

interface AwardData {
  awards: AwardDef[]
  groupLabels: Record<AwardGroup, string>
  tierLabels: Record<Tier, string>
  pathTitles: Record<string, string>
}

const data = raw as unknown as AwardData

/** 成就目录（启动器内行为指标 + EVE 游戏内指标） */
export const AWARDS: AwardDef[] = data.awards

export const PATH_ORDER: Metric[] = [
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
  "sponsorAmount",
  "accounts",
  "characters",
  "serviceStarts",
  "gameTime",
  "launcherTime",
  "activeDays",
  "streakDays",
  "eveCombat",
  "eveExploreGate",
  "eveExploreWormhole",
  "eveExploreSystem",
  "eveMining",
  "eveIndustry",
  "eveIsk",
  "eveOrders",
  "eveCrest",
  "eveCapsule",
  "eveLegend",
]

/** 特种组的三个指标，合并成同一个分组卡片展示 */
export const SPECIAL_METRICS: Metric[] = ["eveCrest", "eveCapsule", "eveLegend"]

function metricUnit(metric: Metric): Unit {
  if (metric === "gameTime" || metric === "launcherTime") return "Seconds"
  if (
    metric === "nightFlag" ||
    metric === "weekendFlag" ||
    metric === "allServicesFlag"
  ) {
    return "Flag"
  }
  return "Count"
}

export function awardValue(award: AwardDef, values: AwardValues): number {
  return values[award.metric] ?? 0
}

export function newlyEarnedAwards(
  values: AwardValues,
  earnedAt: Record<string, string>
): AwardDef[] {
  return AWARDS.filter(
    (award) => !earnedAt[award.key] && awardEarned(award, values, earnedAt)
  )
}

const LEGEND_KEY = "legend"

function legendOthersEarned(
  values: AwardValues,
  earnedAt: Record<string, string>
): number {
  return AWARDS.filter(
    (item) =>
      item.key !== LEGEND_KEY &&
      (Boolean(earnedAt[item.key]) || awardValue(item, values) >= item.target)
  ).length
}

export function legendOthersTotal(): number {
  return AWARDS.filter((item) => item.key !== LEGEND_KEY).length
}

export function awardEarned(
  award: AwardDef,
  values: AwardValues,
  earnedAt: Record<string, string>
): boolean {
  if (award.key === LEGEND_KEY) {
    return legendOthersEarned(values, earnedAt) >= legendOthersTotal()
  }
  return Boolean(earnedAt[award.key]) || awardValue(award, values) >= award.target
}

export function awardHidden(
  award: AwardDef,
  values: AwardValues,
  earnedAt: Record<string, string>
): boolean {
  return (
    (award.group === "Secret" || award.group === "Solo") &&
    !awardEarned(award, values, earnedAt)
  )
}

export function awardFraction(
  award: AwardDef,
  values: AwardValues,
  earnedAt: Record<string, string>
): number {
  if (awardEarned(award, values, earnedAt) || award.target === 0) return 1
  if (award.key === LEGEND_KEY) {
    const total = legendOthersTotal()
    return total === 0 ? 1 : legendOthersEarned(values, earnedAt) / total
  }
  return Math.min(Math.max(awardValue(award, values) / award.target, 0), 1)
}

export function defaultSelected(
  values: AwardValues,
  earnedAt: Record<string, string>
): number {
  let selected = 0
  let latest: string | null = null
  AWARDS.forEach((award, index) => {
    if (!awardEarned(award, values, earnedAt)) return
    const date = earnedAt[award.key] ?? ""
    if (latest === null || date > latest) {
      latest = date
      selected = index
    }
  })
  return selected
}

export function groupLabel(group: AwardGroup): string {
  return t(data.groupLabels[group] ?? group)
}

export function tierLabel(tier: Tier | null): string {
  return tier === null ? t("特殊") : t(data.tierLabels[tier] ?? tier)
}

export function pathTitle(metric: Metric): string {
  return t(data.pathTitles[metric] ?? "成就路径")
}

export function pathFor(metric: Metric): number[] {
  return AWARDS.map((award, index) => ({ award, index }))
    .filter(({ award }) => award.group !== "Secret" && award.metric === metric)
    .sort((left, right) => left.award.target - right.award.target)
    .map(({ index }) => index)
}

export function pathWay(
  path: number[],
  position: number,
  values: AwardValues,
  earnedAt: Record<string, string>
): number {
  const award = AWARDS[path[position]]
  if (!award) return 0
  if (awardEarned(award, values, earnedAt)) return 1
  const next = path.findIndex((index) => !awardEarned(AWARDS[index], values, earnedAt))
  if (next !== position) return 0
  const previous = position === 0 ? 0 : AWARDS[path[position - 1]].target
  const span = Math.max(award.target - previous, 1)
  return Math.min(Math.max((awardValue(award, values) - previous) / span, 0), 1)
}

function grouped(value: number): string {
  return Math.max(0, Math.floor(value)).toLocaleString("en-US")
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  if (total < 3600) {
    return t("{n} 分钟", { n: Math.max(total === 0 ? 0 : 1, Math.floor(total / 60)) })
  }
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (hours < 24) {
    if (minutes === 0) return t("{n} 小时", { n: hours })
    return t("{n} 小时 {h} 分钟", { n: hours, h: minutes })
  }
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  if (restHours === 0) return t("{n} 天", { n: days })
  return t("{n} 天 {h} 小时", { n: days, h: restHours })
}

export function amount(unit: Unit, value: number): string {
  switch (unit) {
    case "Seconds":
      return formatDuration(value)
    default:
      return grouped(value)
  }
}

/** ISK 与订单类金额按 K / M / B / T 缩写展示（1.5B、10B），不显示 10,000,000,000 这种长串 */
function isCompactMetric(metric: Metric): boolean {
  return metric === "eveIsk" || metric === "eveOrders" || metric === "eveMining"
}

export function compactNumber(value: number): string {
  const safe = Math.max(0, value)
  const units: [string, number][] = [
    ["T", 1_000_000_000_000],
    ["B", 1_000_000_000],
    ["M", 1_000_000],
    ["K", 1_000],
  ]
  for (const [suffix, size] of units) {
    if (safe >= size) {
      const scaled = safe / size
      const text = scaled >= 100 ? String(Math.round(scaled)) : String(Number(scaled.toFixed(1)))
      return `${text}${suffix}`
    }
  }
  return grouped(safe)
}

function awardAmount(award: AwardDef, value: number): string {
  if (award.metric === "eveMining") return `${compactNumber(value)} m³`
  return isCompactMetric(award.metric) ? compactNumber(value) : amount(award.unit, value)
}

export function progressText(
  award: AwardDef,
  values: AwardValues,
  earnedAt?: Record<string, string>
): string | null {
  if (award.unit === "Flag" || (award.unit === "Count" && award.target === 1)) return null
  if (award.key === LEGEND_KEY) {
    return t("{value} / {target}", {
      value: legendOthersEarned(values, earnedAt ?? {}),
      target: legendOthersTotal(),
    })
  }
  const value = Math.min(awardValue(award, values), award.target)
  return t("{value} / {target}", {
    value: awardAmount(award, value),
    target: awardAmount(award, award.target),
  })
}

export function remainingText(
  award: AwardDef,
  values: AwardValues,
  earnedAt?: Record<string, string>
): string {
  if (award.unit === "Flag") return t("完成对应操作即可解锁")
  if (award.key === LEGEND_KEY) {
    const left = legendOthersTotal() - legendOthersEarned(values, earnedAt ?? {})
    return t("还差 {n} 个成就", { n: Math.max(left, 1) })
  }
  if (award.metric.startsWith("eve") && award.target <= 1) {
    return t("完成对应操作即可解锁")
  }
  const left = Math.max(award.target - awardValue(award, values), 1)
  switch (award.metric) {
    case "eveCombat":
      return t("还差 {n} 次击毁舰船", { n: grouped(left) })
    case "eveExploreGate":
      return t("还差 {n} 次星门跃迁", { n: grouped(left) })
    case "eveExploreWormhole":
      return t("还差 {n} 个虫洞星系", { n: grouped(left) })
    case "eveExploreSystem":
      return t("还差 {n} 个星系", { n: grouped(left) })
    case "eveMining":
      return t("还差 {n} m³", { n: compactNumber(left) })
    case "eveIndustry":
      return t("还差 {n} 次制造", { n: grouped(left) })
    case "eveIsk":
      return t("还差 {n} ISK", { n: compactNumber(left) })
    case "eveOrders":
      return t("还差 {n} ISK 的订单", { n: compactNumber(left) })
    case "eveCrest":
      return t("还差 {n} 点军团贡献", { n: grouped(left) })
    case "eveCapsule":
      return t("还差 {n} 次医疗克隆体复活", { n: grouped(left) })
    default:
      break
  }
  if (isCompactMetric(award.metric)) return t("还差 {n}", { n: compactNumber(left) })
  if (award.unit === "Seconds") return t("还差 {n}", { n: amount("Seconds", left) })
  switch (award.metric) {
    case "installedMods":
    case "enabledMods":
    case "publishedMods":
      return t("还差 {n} 个模组", { n: left })
    case "modDownloads":
      return t("还差 {n} 次下载", { n: left })
    case "favorites":
      return t("还差 {n} 个收藏", { n: left })
    case "stars":
    case "starsReceived":
      return t("还差 {n} 个星标", { n: left })
    case "reviews":
      return t("还差 {n} 条模组评论", { n: left })
    case "reviewsReceived":
      return t("还差 {n} 条评论", { n: left })
    case "replies":
      return t("还差 {n} 条回复", { n: left })
    case "accounts":
      return t("还差 {n} 个账号", { n: left })
    case "characters":
      return t("还差 {n} 名角色", { n: left })
    case "serviceStarts":
      return t("还差 {n} 次启动", { n: left })
    case "activeDays":
    case "streakDays":
      return t("还差 {n} 天", { n: left })
    default:
      return t("还差 {n}", { n: left })
  }
}

export function standing(metric: Metric, values: AwardValues): string {
  const value = values[metric] ?? 0
  if (metric === "eveMining") return `${compactNumber(value)} m³`
  return isCompactMetric(metric) ? compactNumber(value) : amount(metricUnit(metric), value)
}

const GROUP_TOTAL_METRICS: Partial<Record<AwardGroup, Metric[]>> = {
  Combat: ["eveCombat"],
  Explore: ["eveExploreGate", "eveExploreWormhole", "eveExploreSystem"],
  Mining: ["eveMining"],
  Industry: ["eveIndustry"],
  Isk: ["eveIsk"],
  Orders: ["eveOrders"],
}

/** 分组标题后的数值总量（战斗击毁、采矿体积、ISK 等）；没有单一指标的组返回空数组 */
export function groupMetricSummary(group: AwardGroup, values: AwardValues): string[] {
  const metrics = GROUP_TOTAL_METRICS[group]
  if (!metrics) return []
  return metrics.map((metric) => groupMetricSummaryText(metric, values))
}

function groupMetricSummaryText(metric: Metric, values: AwardValues): string {
  const value = values[metric] ?? 0
  switch (metric) {
    case "eveCombat":
      return t("击毁 {n}", { n: grouped(value) })
    case "eveExploreGate":
      return t("跃迁 {n}", { n: grouped(value) })
    case "eveExploreWormhole":
      return t("虫洞 {n}", { n: grouped(value) })
    case "eveExploreSystem":
      return t("星系 {n}", { n: grouped(value) })
    case "eveMining":
      return t("采矿 {n} m³", { n: compactNumber(value) })
    case "eveIndustry":
      return t("制造 {n}", { n: grouped(value) })
    case "eveIsk":
      return t("ISK {n}", { n: compactNumber(value) })
    case "eveOrders":
      return t("订单 {n} ISK", { n: compactNumber(value) })
    default:
      return standing(metric, values)
  }
}

export function statusLine(
  award: AwardDef,
  values: AwardValues,
  earnedAt: Record<string, string>
): string {
  if (awardEarned(award, values, earnedAt)) {
    return earnedAt[award.key] ?? t("已达成")
  }
  if (awardHidden(award, values, earnedAt)) return t(award.hint)
  return progressText(award, values, earnedAt) ?? t("尚未获得")
}
