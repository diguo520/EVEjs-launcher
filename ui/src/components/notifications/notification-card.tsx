import { trophyAssetUrl } from "@/components/achievements/trophy-badge"
import { cn } from "@/lib/utils"

export interface NotificationCardProps {
  tag: string
  title: string
  body: string
  iconKey?: string
  tone?: "info" | "success"
}

export function NotificationCard({
  tag,
  title,
  body,
  iconKey,
  tone = "info",
}: NotificationCardProps) {
  const icon = iconKey ? trophyAssetUrl(iconKey) : ""
  return (
    <div className="w-[360px] max-w-[calc(100vw-24px)] rounded-xl border border-border bg-card/95 p-3 shadow-lg backdrop-blur">
      <div className="flex items-center gap-3">
        <span className="relative flex size-12 shrink-0 items-center justify-center rounded-full border border-primary/30 bg-primary/10">
          {icon ? (
            <img
              src={icon}
              alt=""
              draggable={false}
              className="size-10 object-contain"
            />
          ) : (
            <span className="text-[15px] font-bold text-primary">E</span>
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span
              className={cn(
                "text-[10px] font-semibold tracking-wide",
                tone === "success" ? "text-success" : "text-primary"
              )}
            >
              {tag}
            </span>
            <span className="text-[10px] text-tertiary">EvEJS</span>
          </div>
          <div className="mt-0.5 truncate text-[14px] font-semibold text-foreground">
            {title}
          </div>
          <div className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-muted-foreground">
            {body}
          </div>
        </div>
      </div>
    </div>
  )
}
