import { useMemo } from "react"

import { TrophyBadge } from "@/components/achievements/trophy-badge"
import { useLocale } from "@/components/shell/locale-provider"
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
        .slice(0, 6)
        .map(({ award }) => award),
    [metrics.values, earnedAt]
  )

  return (
    <section className="flex min-w-0 flex-col justify-center rounded-lg border border-border bg-card p-4">
      {upcoming.length === 0 ? (
        <p className="py-3 text-center text-[11px] text-muted-foreground">
          {t("继续使用启动器即可解锁成就")}
        </p>
      ) : (
        <div className="grid grid-cols-3 gap-x-2 gap-y-3 sm:grid-cols-6">
          {upcoming.map((award) => (
            <button
              key={award.key}
              type="button"
              onClick={onOpenAchievements}
              className="flex min-w-0 flex-col items-center gap-1.5 rounded-md px-1 py-1.5 text-center transition-colors hover:bg-secondary/50"
            >
              <TrophyBadge
                award={award}
                size={52}
                values={metrics.values}
                earnedAt={earnedAt}
                progress={awardFraction(award, metrics.values, earnedAt)}
              />
              <span className="w-full truncate text-[11px] font-semibold text-foreground">
                {t(award.name)}
              </span>
              <span className="w-full truncate text-[10px] text-muted-foreground">
                {remainingText(award, metrics.values)}
              </span>
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
