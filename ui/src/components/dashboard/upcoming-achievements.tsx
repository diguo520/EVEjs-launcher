import { useMemo } from "react"
import { ArrowRight, Trophy } from "lucide-react"

import { TrophyBadge } from "@/components/achievements/trophy-badge"
import { Panel } from "@/components/common/panel"
import { useLocale } from "@/components/shell/locale-provider"
import { Button } from "@/components/ui/button"
import type { AchievementMetrics } from "@/hooks/use-achievement-metrics"
import {
  AWARDS,
  awardEarned,
  awardFraction,
  remainingText,
} from "@/lib/achievements"

export function UpcomingAchievements({
  metrics,
  earnedAt,
  onOpenAchievements,
}: {
  metrics: AchievementMetrics
  earnedAt: Record<string, string>
  onOpenAchievements: () => void
}) {
  const { t } = useLocale()

  const upcoming = useMemo(
    () =>
      AWARDS.map((award, index) => ({ award, index }))
        .filter(
          ({ award }) =>
            award.group !== "Secret" &&
            !awardEarned(award, metrics.values, earnedAt) &&
            awardFraction(award, metrics.values, earnedAt) > 0
        )
        .sort(
          (left, right) =>
            awardFraction(right.award, metrics.values, earnedAt) -
            awardFraction(left.award, metrics.values, earnedAt)
        )
        .slice(0, 3)
        .map(({ award }) => award),
    [metrics.values, earnedAt]
  )

  return (
    <Panel
      tag="// NEXT ACHIEVEMENTS"
      title={t("即将获得的成就")}
      meta={
        upcoming.length > 0
          ? t("最接近解锁的 {count} 项", { count: upcoming.length })
          : undefined
      }
      actions={
        <Button variant="ghost" size="sm" onClick={onOpenAchievements}>
          <Trophy />
          {t("查看成就")}
          <ArrowRight />
        </Button>
      }
    >
      {upcoming.length === 0 ? (
        <p className="py-3 text-center text-[11px] text-muted-foreground">
          {t("继续使用启动器即可解锁成就")}
        </p>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {upcoming.map((award) => {
            const fraction = awardFraction(award, metrics.values, earnedAt)
            return (
              <button
                key={award.key}
                type="button"
                onClick={onOpenAchievements}
                className="flex min-w-0 items-center gap-2.5 rounded-lg border border-border bg-card/60 p-2.5 text-left transition-colors hover:bg-secondary/50"
              >
                <TrophyBadge
                  award={award}
                  size={48}
                  values={metrics.values}
                  earnedAt={earnedAt}
                />
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="truncate text-[12px] font-semibold text-foreground">
                    {award.name}
                  </span>
                  <span className="block h-1 w-full overflow-hidden rounded-full bg-input">
                    <span
                      className="block h-full rounded-full bg-primary"
                      style={{ width: `${Math.max(fraction * 100, 2.5)}%` }}
                    />
                  </span>
                  <span className="truncate text-[10px] text-muted-foreground">
                    {remainingText(award, metrics.values)}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      )}
    </Panel>
  )
}
