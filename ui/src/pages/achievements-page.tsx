import { useMemo, useState } from "react"
import { Check } from "lucide-react"

import { EveBadgesPanel } from "@/components/achievements/eve-badges-panel"
import { TrophyBadge } from "@/components/achievements/trophy-badge"
import { useLocale } from "@/components/shell/locale-provider"
import { t } from "@/lib/i18n"
import type { AchievementMetrics } from "@/hooks/use-achievement-metrics"
import {
  eveProgressFromValues,
  useEveBadgeEarnedAt,
} from "@/hooks/use-eve-badge-progress"
import {
  AWARDS,
  PATH_ORDER,
  awardEarned,
  awardFraction,
  awardHidden,
  defaultSelected,
  groupLabel,
  pathFor,
  pathTitle,
  pathWay,
  progressText,
  remainingText,
  standing,
  statusLine,
  tierLabel,
  type AwardValues,
  type Tier,
} from "@/lib/achievements"
import { cn } from "@/lib/utils"

const TIER_COLOR: Record<Tier, string> = {
  Bronze: "#C98B55",
  Silver: "#B9C2CC",
  Gold: "#E7B84B",
  Platinum: "#7DD3FC",
}

const ACCENT = "hsl(var(--primary))"
const TEXT_3 = "hsl(var(--fg-tertiary))"

function tierColor(tier: Tier | null): string {
  return tier ? TIER_COLOR[tier] : TEXT_3
}

function ProgressBar({
  fraction,
  height,
  color,
  className,
}: {
  fraction: number
  height: number
  color: string
  className?: string
}) {
  const safe = Math.min(Math.max(fraction, 0), 1)
  return (
    <div
      className={cn("w-full overflow-hidden rounded-full bg-input", className)}
      style={{ height }}
    >
      {safe > 0 ? (
        <div
          className="h-full rounded-full"
          style={{ width: `${Math.max(safe * 100, 2.5)}%`, background: color }}
        />
      ) : null}
    </div>
  )
}

function FilterPill({
  active,
  onClick,
  children,
}: {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "h-7 px-[11px] text-[12px] font-medium transition-colors",
        active
          ? "rounded-md bg-secondary text-foreground"
          : "rounded-md text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
      )}
    >
      {children}
    </button>
  )
}

function StepCell({
  index,
  selected,
  onSelect,
  width,
  trophySize,
  showLine,
  values,
  earnedAt,
}: {
  index: number
  selected: number
  onSelect: (index: number) => void
  width?: number
  trophySize: number
  showLine?: boolean
  values: AwardValues
  earnedAt: Record<string, string>
}) {
  const award = AWARDS[index]
  const active = index === selected
  return (
    <button
      type="button"
      onClick={() => onSelect(index)}
      className={cn(
        "flex flex-col items-center gap-[5px] rounded-lg border p-1",
        width === undefined ? "min-w-0 flex-1" : "shrink-0",
        active
          ? "border-primary/30 bg-primary/[0.07]"
          : "border-transparent hover:bg-secondary/50"
      )}
      style={width === undefined ? undefined : { width }}
    >
      <TrophyBadge award={award} size={trophySize} values={values} earnedAt={earnedAt} />
      {showLine ? (
        <ProgressBar
          fraction={awardFraction(award, values, earnedAt)}
          height={3}
          color={ACCENT}
        />
      ) : null}
      <span
        className={cn(
          "text-center text-[11px] font-medium leading-tight",
          awardEarned(award, values, earnedAt) || active ? "text-foreground" : "text-tertiary"
        )}
      >
        {awardHidden(award, values, earnedAt) ? "???" : t(award.name)}
      </span>
      <span className="text-center text-[9.5px] leading-tight text-tertiary">
        {statusLine(award, values, earnedAt)}
      </span>
    </button>
  )
}

function NearestCard({
  index,
  selected,
  onSelect,
  values,
  earnedAt,
}: {
  index: number
  selected: number
  onSelect: (index: number) => void
  values: AwardValues
  earnedAt: Record<string, string>
}) {
  const award = AWARDS[index]
  const active = index === selected
  return (
    <button
      type="button"
      onClick={() => onSelect(index)}
      className={cn(
        "flex min-w-0 flex-1 items-center gap-3 rounded-xl border p-[11px] text-left transition-colors",
        active
          ? "border-primary/30 bg-primary/[0.07]"
          : "border-border bg-card hover:bg-secondary/50"
      )}
    >
      <TrophyBadge award={award} size={68} values={values} earnedAt={earnedAt} />
      <span className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="text-[13px] font-bold text-foreground">{t(award.name)}</span>
        <ProgressBar
          fraction={awardFraction(award, values, earnedAt)}
          height={4}
          color={ACCENT}
        />
        <span className="text-[11px] text-muted-foreground">
          {progressText(award, values) ?? statusLine(award, values, earnedAt)}
        </span>
      </span>
    </button>
  )
}

function PathTile({
  path,
  selected,
  onSelect,
  values,
  earnedAt,
  spanFull = false,
}: {
  path: number[]
  selected: number
  onSelect: (index: number) => void
  values: AwardValues
  earnedAt: Record<string, string>
  spanFull?: boolean
}) {
  const metric = AWARDS[path[0]].metric
  const got = path.filter((index) => awardEarned(AWARDS[index], values, earnedAt)).length
  const full = path.length >= 5 || spanFull
  const trophySize = path.length >= 5 ? 72 : path.length === 4 ? 64 : 70
  return (
    <div
      className={cn(
        "flex flex-col gap-1.5 rounded-xl border border-border bg-card p-2.5",
        full ? "w-full" : "w-[calc(50%-6px)]"
      )}
    >
      <div className="flex items-baseline gap-2 px-0.5">
        <span className="text-[12px] font-bold text-foreground">{pathTitle(metric)}</span>
        <span className="text-[11px] text-muted-foreground">{standing(metric, values)}</span>
        <span className="flex-1" />
        <span className="tabular text-[10px] font-bold text-tertiary">
          {got} / {path.length}
        </span>
      </div>
      <div className="flex w-full items-start">
        {path.map((index, position) => {
          const award = AWARDS[index]
          const way = pathWay(path, position, values, earnedAt)
          const active = index === selected
          return (
            <button
              key={award.key}
              type="button"
              onClick={() => onSelect(index)}
              className={cn(
                "flex min-w-0 flex-1 flex-col items-center gap-1 rounded-lg border p-0.5 transition-colors",
                active
                  ? "border-primary/[0.32] bg-primary/[0.08]"
                  : "border-transparent hover:bg-secondary/50"
              )}
            >
              <TrophyBadge award={award} size={trophySize} values={values} earnedAt={earnedAt} />
              <ProgressBar
                fraction={way}
                height={3}
                color={awardEarned(award, values, earnedAt) ? tierColor(award.tier) : ACCENT}
              />
              <span
                className={cn(
                  "text-center text-[10.5px] font-medium leading-tight",
                  awardEarned(award, values, earnedAt) || active
                    ? "text-foreground"
                    : "text-tertiary"
                )}
              >
                {awardHidden(award, values, earnedAt) ? "???" : t(award.name)}
              </span>
              <span className="text-center text-[9.5px] leading-tight text-tertiary">
                {statusLine(award, values, earnedAt)}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function CardGrid({
  indices,
  selected,
  onSelect,
  earnedOnly,
  values,
  earnedAt,
}: {
  indices: number[]
  selected: number
  onSelect: (index: number) => void
  earnedOnly: boolean
  values: AwardValues
  earnedAt: Record<string, string>
}) {
  const { t } = useLocale()
  if (indices.length === 0) {
    return (
      <div className="flex min-h-[220px] flex-col items-center justify-center gap-1 text-center">
        <div className="text-[13px] font-medium text-foreground">
          {earnedOnly ? t("还没有获得成就") : t("全部成就已解锁")}
        </div>
        <div className="text-[11px] text-muted-foreground">
          {t("切换筛选查看完整成就目录")}
        </div>
      </div>
    )
  }
  return (
    <div className="grid items-start gap-3 [grid-template-columns:repeat(auto-fill,minmax(170px,1fr))]">
      {indices.map((index) => {
        const award = AWARDS[index]
        const active = index === selected
        const earned = awardEarned(award, values, earnedAt)
        return (
          <button
            key={award.key}
            type="button"
            onClick={() => onSelect(index)}
            className={cn(
              "flex h-[214px] flex-col items-center gap-[5px] rounded-xl border p-2.5 transition-colors",
              active
                ? "border-primary/[0.38] bg-primary/[0.07]"
                : "border-border bg-card hover:bg-secondary/50"
            )}
          >
            <TrophyBadge award={award} size={104} values={values} earnedAt={earnedAt} />
            <span
              className={cn(
                "text-center text-[12.5px] font-semibold leading-tight",
                earned || active ? "text-foreground" : "text-muted-foreground"
              )}
            >
              {awardHidden(award, values, earnedAt) ? "???" : t(award.name)}
            </span>
            {!earned &&
            award.group !== "Secret" &&
            progressText(award, values) ? (
              <div className="w-full px-2.5">
                <ProgressBar
                  fraction={awardFraction(award, values, earnedAt)}
                  height={4}
                  color={ACCENT}
                />
              </div>
            ) : null}
            <span
              className={cn(
                "text-center text-[10px] leading-tight",
                earned ? "text-muted-foreground" : "text-tertiary"
              )}
            >
              {statusLine(award, values, earnedAt)}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function AllAwards({
  selected,
  onSelect,
  values,
  earnedAt,
}: {
  selected: number
  onSelect: (index: number) => void
  values: AwardValues
  earnedAt: Record<string, string>
}) {
  const { t } = useLocale()
  const nearest = useMemo(
    () =>
      AWARDS.map((award, index) => ({ award, index }))
        .filter(
          ({ award }) =>
            !awardEarned(award, values, earnedAt) &&
            award.group !== "Secret" &&
            awardFraction(award, values, earnedAt) > 0
        )
        .sort(
          (left, right) =>
            awardFraction(right.award, values, earnedAt) -
            awardFraction(left.award, values, earnedAt)
        )
        .slice(0, 3)
        .map(({ index }) => index),
    [values, earnedAt]
  )

  const onPath = useMemo(() => {
    const flags = new Array<boolean>(AWARDS.length).fill(false)
    const rows: number[][] = []
    for (const metric of PATH_ORDER) {
      const path = pathFor(metric)
      if (path.length > 1) {
        path.forEach((index) => (flags[index] = true))
        rows.push(path)
      }
    }
    return { flags, rows }
  }, [])

  const singles = useMemo(
    () =>
      AWARDS.map((award, index) => ({ award, index }))
        .filter(({ award, index }) => award.group !== "Secret" && !onPath.flags[index])
        .map(({ index }) => index),
    [onPath]
  )
  const secrets = useMemo(
    () =>
      AWARDS.map((award, index) => ({ award, index }))
        .filter(({ award }) => award.group === "Secret")
        .map(({ index }) => index),
    []
  )

  const foundSecrets = secrets.filter((index) => awardEarned(AWARDS[index], values, earnedAt))
  const hiddenSecrets = secrets.filter((index) => !awardEarned(AWARDS[index], values, earnedAt))
  const gotSingles = singles.filter((index) => awardEarned(AWARDS[index], values, earnedAt)).length

  return (
    <div className="flex w-full flex-col gap-3 pb-2">
      {nearest.length >= 2 ? (
        <div className="flex w-full items-stretch gap-3">
          {nearest.map((index) => (
            <NearestCard
              key={AWARDS[index].key}
              index={index}
              selected={selected}
              onSelect={onSelect}
              values={values}
              earnedAt={earnedAt}
            />
          ))}
        </div>
      ) : null}

      <div className="flex w-full flex-wrap items-start gap-3">
        {onPath.rows.map((path, rowIndex) => (
          <PathTile
            key={AWARDS[path[0]].metric}
            path={path}
            selected={selected}
            onSelect={onSelect}
            values={values}
            earnedAt={earnedAt}
            spanFull={
              onPath.rows.length % 2 === 1 && rowIndex === onPath.rows.length - 1
            }
          />
        ))}
      </div>

      {singles.length > 0 ? (
        <div className="flex w-full flex-col gap-2 rounded-xl border border-border bg-card p-2.5">
          <div className="flex items-baseline gap-2 px-0.5">
            <span className="text-[12px] font-bold text-foreground">{t("独一无二")}</span>
            <span className="flex-1" />
            <span className="tabular text-[10px] font-bold text-tertiary">
              {gotSingles} / {singles.length}
            </span>
          </div>
          <div className="flex w-full flex-wrap gap-1">
            {singles.map((index) => (
              <StepCell
                key={AWARDS[index].key}
                index={index}
                selected={selected}
                onSelect={onSelect}
                width={146}
                trophySize={72}
                values={values}
                earnedAt={earnedAt}
              />
            ))}
          </div>
        </div>
      ) : null}

      <div className="flex w-full flex-col gap-2 rounded-xl border border-border bg-card p-2.5">
        <div className="flex items-baseline gap-2 px-0.5">
          <span className="text-[12px] font-bold text-foreground">{t("隐藏成就")}</span>
          <span className="text-[10.5px] text-tertiary">{t("尚未解锁时只显示提示")}</span>
          <span className="flex-1" />
          <span className="tabular text-[10px] font-bold text-tertiary">
            {foundSecrets.length} / {secrets.length}
          </span>
        </div>
        {foundSecrets.length > 0 ? (
          <div className="flex w-full flex-wrap gap-1">
            {foundSecrets.map((index) => (
              <StepCell
                key={AWARDS[index].key}
                index={index}
                selected={selected}
                onSelect={onSelect}
                width={146}
                trophySize={72}
                values={values}
                earnedAt={earnedAt}
              />
            ))}
          </div>
        ) : null}
        <div className="grid w-full grid-cols-3 gap-1.5">
          {hiddenSecrets.map((index) => {
            const award = AWARDS[index]
            const active = index === selected
            return (
              <button
                key={award.key}
                type="button"
                onClick={() => onSelect(index)}
                className={cn(
                  "flex min-w-0 items-center gap-2 rounded-lg border p-1.5 text-left transition-colors",
                  active
                    ? "border-primary/[0.28] bg-primary/[0.07]"
                    : "border-transparent bg-card/50 hover:bg-secondary/50"
                )}
              >
                <TrophyBadge award={award} size={40} values={values} earnedAt={earnedAt} />
                <span className="text-[11.5px] text-muted-foreground">{t(award.hint)}</span>
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function DetailPanel({
  selected,
  onSelect,
  values,
  earnedAt,
}: {
  selected: number
  onSelect: (index: number) => void
  values: AwardValues
  earnedAt: Record<string, string>
}) {
  const { t } = useLocale()
  const award = AWARDS[selected]
  const hidden = awardHidden(award, values, earnedAt)
  const earned = awardEarned(award, values, earnedAt)
  const kicker =
    award.tier && !hidden
      ? `${tierLabel(award.tier)} · ${groupLabel(award.group)}`
      : groupLabel(award.group)

  const earnedRank = useMemo(() => {
    if (!earned) return { rank: 1, count: 0 }
    const earnedIndices = AWARDS.map((item, index) => ({ item, index }))
      .filter(({ item }) => awardEarned(item, values, earnedAt))
      .sort((left, right) =>
        (earnedAt[left.item.key] ?? "").localeCompare(earnedAt[right.item.key] ?? "")
      )
    return {
      rank: earnedIndices.findIndex(({ index }) => index === selected) + 1,
      count: earnedIndices.length,
    }
  }, [earned, selected, values, earnedAt])

  const path = award.group === "Secret" ? [] : pathFor(award.metric)

  return (
    <aside className="sticky top-0 flex w-[350px] shrink-0 flex-col rounded-[14px] border border-border bg-card">
      <div className="flex flex-col items-center gap-2.5 px-[18px] pb-6 pt-[18px]">
        <TrophyBadge award={award} size={210} values={values} earnedAt={earnedAt} />
        <span
          className="text-[12px] font-semibold"
          style={{ color: hidden ? TEXT_3 : tierColor(award.tier) }}
        >
          {kicker}
        </span>
        <span className="text-center text-[22px] font-bold text-foreground">
          {hidden ? "???" : t(award.name)}
        </span>
        <span className="text-center text-[13px] text-muted-foreground">
          {hidden ? t(award.hint) : t(award.desc)}
        </span>

        <div className="w-full pt-0.5">
          {earned ? (
            <div className="flex w-full flex-col items-center gap-[7px]">
              <div className="flex items-center gap-[7px]">
                <Check className="size-[15px] text-primary" strokeWidth={2.2} />
                <span className="text-[12.5px] font-semibold text-foreground">
                  {t("已获得 · {date}", { date: earnedAt[award.key] ?? t("已达成") })}
                </span>
              </div>
              <span className="text-[11.5px] text-muted-foreground">
                {t("第 {n} 枚成就 · 共 {total} 枚已获得", {
                  n: earnedRank.rank,
                  total: earnedRank.count,
                })}
              </span>
            </div>
          ) : hidden ? (
            <div className="flex w-full flex-col items-center gap-1.5">
              <span className="size-1.5 rounded-full bg-primary/70" />
              <span className="text-[12.5px] font-semibold text-foreground">
                {t("尚未发现")}
              </span>
              <span className="text-[11.5px] text-muted-foreground">
                {t("继续使用启动器探索隐藏条件")}
              </span>
            </div>
          ) : (
            <div className="flex w-full flex-col gap-[7px]">
              {progressText(award, values) ? (
                <>
                  <ProgressBar
                    fraction={awardFraction(award, values, earnedAt)}
                    height={6}
                    color={ACCENT}
                  />
                  <div className="flex w-full justify-between">
                    <span className="text-[11.5px] text-muted-foreground">
                      {progressText(award, values)}
                    </span>
                    <span className="tabular text-[11px] font-bold text-muted-foreground">
                      {`${Math.round(awardFraction(award, values, earnedAt) * 100)}%`}
                    </span>
                  </div>
                </>
              ) : null}
              <span className="text-[11.5px] text-tertiary">{remainingText(award, values)}</span>
            </div>
          )}
        </div>

        {path.length > 1 ? (
          <div className="mt-1 flex w-full flex-col gap-2 border-t border-border pt-3">
            <span className="text-center text-[11.5px] font-bold text-foreground">
              {t("{title} · 第 {position} / {total} 步", {
                title: pathTitle(award.metric),
                position: path.indexOf(selected) + 1,
                total: path.length,
              })}
            </span>
            <div className="flex w-full justify-center gap-[3px]">
              {path.map((index) => {
                const item = AWARDS[index]
                const active = index === selected
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => onSelect(index)}
                    className={cn(
                      "flex w-[46px] flex-col items-center gap-0.5 rounded-lg border p-[3px] transition-colors",
                      active
                        ? "border-primary/45 bg-primary/[0.12]"
                        : "border-transparent hover:bg-secondary/50"
                    )}
                  >
                    <TrophyBadge
                      award={item}
                      size={38}
                      values={values}
                      earnedAt={earnedAt}
                    />
                  </button>
                )
              })}
            </div>
            {(() => {
              const position = path.indexOf(selected)
              const next = path
                .slice(position + 1)
                .find((index) => !awardEarned(AWARDS[index], values, earnedAt))
              if (next === undefined) return null
              const item = AWARDS[next]
              return (
                <span className="text-center text-[10.5px] text-tertiary">
                  {t("下一步：{name} · {status}", {
                    name: item.name,
                    status: statusLine(item, values, earnedAt),
                  })}
                </span>
              )
            })()}
          </div>
        ) : null}
      </div>
    </aside>
  )
}

export function AchievementsPage({
  metrics,
  earnedAt,
}: {
  metrics: AchievementMetrics
  earnedAt: Record<string, string>
}) {
  const { t } = useLocale()
  const [section, setSection] = useState<"awards" | "eve">("awards")
  const [selectedState, setSelected] = useState<number | null>(null)
  const [filter, setFilter] = useState<0 | 1 | 2>(0)
  const eveProgress = useMemo(
    () => eveProgressFromValues(metrics.values),
    [metrics.values]
  )
  const eveEarnedAt = useEveBadgeEarnedAt(eveProgress)
  const selected = selectedState ?? defaultSelected(metrics.values, earnedAt)
  const safeSelected = Math.min(Math.max(selected, 0), AWARDS.length - 1)
  const earned = AWARDS.filter((award) => awardEarned(award, metrics.values, earnedAt)).length
  const total = AWARDS.length

  const filterIndices = useMemo(() => {
    if (filter === 1) {
      return AWARDS.map((award, index) => ({ award, index }))
        .filter(({ award }) => awardEarned(award, metrics.values, earnedAt))
        .sort((left, right) =>
          (earnedAt[right.award.key] ?? "").localeCompare(earnedAt[left.award.key] ?? "")
        )
        .map(({ index }) => index)
    }
    if (filter === 2) {
      return AWARDS.map((award, index) => ({ award, index }))
        .filter(({ award }) => !awardEarned(award, metrics.values, earnedAt))
        .sort((left, right) => {
          const leftHidden = awardHidden(left.award, metrics.values, earnedAt) ? 1 : 0
          const rightHidden = awardHidden(right.award, metrics.values, earnedAt) ? 1 : 0
          if (leftHidden !== rightHidden) return leftHidden - rightHidden
          return (
            awardFraction(right.award, metrics.values, earnedAt) -
            awardFraction(left.award, metrics.values, earnedAt)
          )
        })
        .map(({ index }) => index)
    }
    return []
  }, [filter, metrics.values, earnedAt])

  const tiers: (Tier | null)[] = ["Bronze", "Silver", "Gold", "Platinum", null]

  return (
    <div className="flex flex-col gap-3 pb-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="h-4 w-[3px] shrink-0 rounded-sm bg-primary" />
        <h2 className="text-[18px] font-semibold text-foreground">{t("成就")}</h2>
        <span className="tabular text-[11px] tracking-[0.1em] text-tertiary">
          AWARDS &amp; TROPHIES
        </span>
        <span className="flex-1" />
        <div className="flex items-center gap-0.5 rounded-lg bg-card p-[3px]">
          <FilterPill active={section === "awards"} onClick={() => setSection("awards")}>
            {t("启动器成就")}
          </FilterPill>
          <FilterPill active={section === "eve"} onClick={() => setSection("eve")}>
            {t("EVE 徽章")}
          </FilterPill>
        </div>
      </div>

      {section === "eve" ? (
        <EveBadgesPanel
          earnedAt={eveEarnedAt}
          progress={eveProgress}
          loading={metrics.loading}
          error={metrics.error}
          onRetry={() => void metrics.refresh()}
        />
      ) : (
      <div className="flex items-start gap-3.5">
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <div className="flex w-full flex-wrap items-center gap-3">
            <div className="flex items-center gap-0.5 rounded-lg bg-card p-[3px]">
              <FilterPill active={filter === 0} onClick={() => setFilter(0)}>
                {`${t("全部")} ${total}`}
              </FilterPill>
              <FilterPill active={filter === 1} onClick={() => setFilter(1)}>
                {`${t("已获得")} ${earned}`}
              </FilterPill>
              <FilterPill active={filter === 2} onClick={() => setFilter(2)}>
                {`${t("未获得")} ${total - earned}`}
              </FilterPill>
            </div>
            <div className="flex-1" />
            <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
              {tiers.map((tier) => {
                const all = AWARDS.filter((award) => award.tier === tier).length
                const got = AWARDS.filter(
                  (award) =>
                    award.tier === tier && awardEarned(award, metrics.values, earnedAt)
                ).length
                return (
                  <span key={tier ?? "special"} className="flex items-center gap-[5px]">
                    <span
                      className="size-2 rounded-full"
                      style={{ background: tierColor(tier) }}
                    />
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {`${tierLabel(tier)} ${got}/${all}`}
                    </span>
                  </span>
                )
              })}
            </div>
          </div>

          <div className="pb-4">
            {filter === 0 ? (
              <AllAwards
                selected={safeSelected}
                onSelect={setSelected}
                values={metrics.values}
                earnedAt={earnedAt}
              />
            ) : (
              <CardGrid
                indices={filterIndices}
                selected={safeSelected}
                onSelect={setSelected}
                earnedOnly={filter === 1}
                values={metrics.values}
                earnedAt={earnedAt}
              />
            )}
          </div>
        </div>

        <DetailPanel
          selected={safeSelected}
          onSelect={setSelected}
          values={metrics.values}
          earnedAt={earnedAt}
        />
      </div>
      )}
    </div>
  )
}
