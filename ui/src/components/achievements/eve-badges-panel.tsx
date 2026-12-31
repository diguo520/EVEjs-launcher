import { useMemo, useRef, useState } from "react"
import { Check, RefreshCw } from "lucide-react"

import {
  EveBadgeArt,
  EveBadgeProgressBar,
  type EveBadgeArtHandle,
} from "@/components/achievements/eve-badge-art"
import { useLocale } from "@/components/shell/locale-provider"
import {
  EVE_BADGES,
  EVE_CATEGORIES,
  EVE_RARITY_COLOR,
  eveBadgeCategoryLabel,
  eveBadgeCounts,
  eveBadgeEarned,
  eveBadgeProgress,
  eveBadgeRarityLabel,
  filterEveBadges,
  type EveBadge,
  type EveBadgeCategory,
  type EveBadgeEarnedAt,
} from "@/lib/eve-badges"
import { cn } from "@/lib/utils"

function CategoryPill({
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
      aria-pressed={active}
      className={cn(
        "h-7 rounded-md px-[11px] text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary",
        active
          ? "bg-secondary text-foreground"
          : "text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
      )}
    >
      {children}
    </button>
  )
}

function RarityTag({ badge }: { badge: EveBadge }) {
  const { t } = useLocale()
  const rarity = EVE_RARITY_COLOR[badge.rarity]
  return (
    <span
      className="rounded-sm border border-white/5 px-1.5 py-px text-[10px] tracking-[0.06em]"
      style={{ color: rarity.color, background: rarity.soft }}
    >
      {t(eveBadgeRarityLabel(badge.rarity))}
    </span>
  )
}

function EveBadgeCard({
  badge,
  earnedAt,
  progress,
  active,
  onSelect,
}: {
  badge: EveBadge
  earnedAt: EveBadgeEarnedAt
  progress: Record<string, number>
  active: boolean
  onSelect: () => void
}) {
  const { t } = useLocale()
  const artRef = useRef<EveBadgeArtHandle | null>(null)
  const earned = eveBadgeEarned(badge, earnedAt, progress)
  const value = eveBadgeProgress(badge, earnedAt, progress)
  return (
    <button
      type="button"
      onClick={onSelect}
      onFocus={() => artRef.current?.play()}
      aria-pressed={active}
      className={cn(
        "flex min-h-[224px] flex-col items-center gap-1.5 rounded-xl border p-2.5 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary",
        active
          ? "border-primary/[0.38] bg-primary/[0.07]"
          : "border-border bg-card hover:bg-secondary/50"
      )}
    >
      <EveBadgeArt ref={artRef} badge={badge} earned={earned} size={104} />
      <span
        className={cn(
          "text-center text-[12.5px] font-semibold leading-tight",
          earned || active ? "text-foreground" : "text-muted-foreground"
        )}
      >
        {t(badge.name)}
      </span>
      <RarityTag badge={badge} />
      {earned ? (
        <span className="text-[10.5px] text-muted-foreground">
          {earnedAt[badge.id] ?? t("已达成")}
        </span>
      ) : (
        <>
          <EveBadgeProgressBar value={value} badge={badge} className="px-1" />
          <span className="text-center text-[10px] leading-tight text-tertiary">
            {t(badge.condition)}
          </span>
        </>
      )}
    </button>
  )
}

function EveBadgeDetail({
  badge,
  earnedAt,
  progress,
}: {
  badge: EveBadge
  earnedAt: EveBadgeEarnedAt
  progress: Record<string, number>
}) {
  const { t } = useLocale()
  const earned = eveBadgeEarned(badge, earnedAt, progress)
  const value = eveBadgeProgress(badge, earnedAt, progress)
  const rarity = EVE_RARITY_COLOR[badge.rarity]
  return (
    <aside className="sticky top-0 flex w-[350px] shrink-0 flex-col rounded-[14px] border border-border bg-card">
      <div className="flex flex-col items-center gap-2.5 px-[18px] pb-6 pt-[18px]">
        <EveBadgeArt badge={badge} earned={earned} size={200} />
        <span
          className="text-[12px] font-semibold"
          style={{ color: rarity.color }}
        >
          {`${t(eveBadgeCategoryLabel(badge.category))} · ${t(eveBadgeRarityLabel(badge.rarity))}`}
        </span>
        <span className="text-center text-[22px] font-bold text-foreground">
          {t(badge.name)}
        </span>
        <span className="text-center text-[13px] text-muted-foreground">
          {t(badge.condition)}
        </span>
        {badge.flavor ? (
          <span className="text-center text-[11.5px] leading-relaxed text-tertiary">
            {t(badge.flavor)}
          </span>
        ) : null}
        <div className="w-full pt-1">
          {earned ? (
            <div className="flex items-center justify-center gap-[7px]">
              <Check className="size-[15px] text-primary" strokeWidth={2.2} />
              <span className="text-[12.5px] font-semibold text-foreground">
                {t("已获得 · {date}", {
                  date: earnedAt[badge.id] ?? t("已达成"),
                })}
              </span>
            </div>
          ) : (
            <EveBadgeProgressBar value={value} badge={badge} />
          )}
        </div>
      </div>
    </aside>
  )
}

export function EveBadgesPanel({
  earnedAt,
  progress,
  loading,
  error,
  onRetry,
}: {
  earnedAt: EveBadgeEarnedAt
  progress: Record<string, number>
  loading: boolean
  error: string | null
  onRetry: () => void
}) {
  const { t } = useLocale()
  const [category, setCategory] = useState<EveBadgeCategory | "all">("all")
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const visible = useMemo(
    () => filterEveBadges(category, earnedAt, progress),
    [category, earnedAt, progress]
  )
  const counts = useMemo(
    () => eveBadgeCounts(earnedAt, progress),
    [earnedAt, progress]
  )
  const selected =
    EVE_BADGES.find((badge) => badge.id === selectedId) ?? visible[0] ?? EVE_BADGES[0]

  return (
    <div className="flex flex-col gap-3 pb-6">
      <div className="flex w-full flex-wrap items-center gap-3">
        <div className="flex flex-wrap items-center gap-0.5 rounded-lg bg-card p-[3px]">
          <CategoryPill active={category === "all"} onClick={() => setCategory("all")}>
            {`${t("全部")} ${counts.total}`}
          </CategoryPill>
          {EVE_CATEGORIES.map((item) => {
            const total = EVE_BADGES.filter((badge) => badge.category === item.key).length
            return (
              <CategoryPill
                key={item.key}
                active={category === item.key}
                onClick={() => setCategory(item.key)}
              >
                {`${t(item.name)} ${total}`}
              </CategoryPill>
            )
          })}
        </div>
        <div className="flex-1" />
        <span className="tabular text-[11px] font-medium text-muted-foreground">
          {`${t("已获得")} ${counts.earned} / ${counts.total}`}
        </span>
      </div>

      {error ? (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2.5">
          <span className="text-[12px] text-foreground">{error}</span>
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-[11.5px] font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <RefreshCw className="size-3.5" />
            {t("重试")}
          </button>
        </div>
      ) : null}

      <div className="flex items-start gap-3.5">
        <div className="min-w-0 flex-1 pb-4">
          {loading ? (
            <div className="grid items-start gap-3 [grid-template-columns:repeat(auto-fill,minmax(170px,1fr))]">
              {Array.from({ length: 8 }).map((_, index) => (
                <div
                  key={index}
                  className="h-[224px] animate-pulse rounded-xl border border-border bg-card"
                  aria-hidden="true"
                />
              ))}
            </div>
          ) : visible.length === 0 ? (
            <div className="flex min-h-[220px] flex-col items-center justify-center gap-1 text-center">
              <div className="text-[13px] font-medium text-foreground">
                {t("还没有获得成就")}
              </div>
              <div className="text-[11px] text-muted-foreground">
                {t("切换筛选查看完整成就目录")}
              </div>
            </div>
          ) : (
            <div className="grid items-start gap-3 [grid-template-columns:repeat(auto-fill,minmax(170px,1fr))]">
              {visible.map((badge) => (
                <EveBadgeCard
                  key={badge.id}
                  badge={badge}
                  earnedAt={earnedAt}
                  progress={progress}
                  active={badge.id === selected?.id}
                  onSelect={() => setSelectedId(badge.id)}
                />
              ))}
            </div>
          )}
        </div>

        {selected ? (
          <EveBadgeDetail
            key={selected.id}
            badge={selected}
            earnedAt={earnedAt}
            progress={progress}
          />
        ) : null}
      </div>
    </div>
  )
}
