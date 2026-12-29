import { forwardRef, Fragment, useEffect, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from "react"
import lottie from "lottie-web"

import { cn } from "@/lib/utils"
import { t } from "@/lib/i18n"
import { LauncherUpdate } from "@/components/shell/launcher-update"
import { useLauncherVersion } from "@/components/shell/launcher-version"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import type { NavBadges, NavGroup, NavItem, ViewId } from "@/components/shell/nav-config"

const DOCK_ANIM_URLS = import.meta.glob("../../images/dock-anim/*.json", {
  eager: true,
  import: "default",
}) as Record<string, unknown>

const DOCK_ANIMS: Record<string, unknown> = {}
for (const [path, data] of Object.entries(DOCK_ANIM_URLS)) {
  const key = path.split("/").pop()?.replace(/\.json$/, "")
  if (key) DOCK_ANIMS[key] = data
}

const DOCK_ICON_PARTS: Record<string, ReactNode> = {
  dashboard: (
    <>
      <rect className="p j1" x="3" y="3" width="7" height="7" rx="1" />
      <rect className="p j2" x="14" y="3" width="7" height="7" rx="1" />
      <rect className="p j3" x="3" y="14" width="7" height="7" rx="1" />
      <rect className="p j4" x="14" y="14" width="7" height="7" rx="1" />
    </>
  ),
  achievements: (
    <>
      <g className="cup">
        <path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4Z" />
        <path d="M7 6H4a3 3 0 0 0 3 5M17 6h3a3 3 0 0 1-3 5" />
      </g>
      <path className="sp sp1" d="M3 3l.6 1.4L5 5l-1.4.6L3 7l-.6-1.4L1 5l1.4-.6Z" />
      <path className="sp sp2" d="M21 2l.5 1.2L22.7 4l-1.2.5L21 5.7l-.5-1.2L19.3 4l1.2-.8Z" />
    </>
  ),
  console: (
    <>
      <rect className="frame" x="3" y="4" width="18" height="16" rx="1" />
      <path className="prompt" d="m7 9 3 3-3 3" />
      <path className="line" d="M13 15h4" />
      <path className="cursor" d="M18.5 9.5v4" />
    </>
  ),
  gameconfig: (
    <>
      <path className="track" d="M4 6h16M4 12h16M4 18h16" />
      <circle className="k k1" cx="8" cy="6" r="2" fill="currentColor" stroke="none" />
      <circle className="k k2" cx="16" cy="12" r="2" fill="currentColor" stroke="none" />
      <circle className="k k3" cx="10" cy="18" r="2" fill="currentColor" stroke="none" />
    </>
  ),
  staticdata: (
    <g className="sheet">
      <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z" />
      <path d="M14 3v6h6" />
      <path className="ln l1" d="M8 13h8" />
      <path className="ln l2" d="M8 17h5" />
    </g>
  ),
  accounts: (
    <>
      <circle className="u u1" cx="9" cy="8" r="3" />
      <path className="u u1b" d="M3 20a6 6 0 0 1 12 0" />
      <circle className="u u2" cx="16" cy="8" r="2.4" />
      <path className="u u2b" d="M17 20a5 5 0 0 0-2-4" />
    </>
  ),
  commands: (
    <g className="loop">
      <path d="M9 6v12a3 3 0 1 1-3-3h12a3 3 0 1 1-3 3V6a3 3 0 1 1 3 3H6a3 3 0 1 1 3-3Z" />
    </g>
  ),
  database: (
    <>
      <ellipse className="dk d1" cx="12" cy="6" rx="8" ry="3" />
      <path className="dk d2" d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6" />
      <path className="dk d3" d="M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" />
    </>
  ),
  market: (
    <g className="shop">
      <path className="roof" d="M4 10 5 4h14l1 6M4 10h16v10H4Z" />
      <path className="door" d="M9 20v-5h6v5" />
    </g>
  ),
  modules: (
    <g className="boxg">
      <path className="boxbody" d="m12 3 8 4.5v9L12 21l-8-4.5v-9Z" />
      <path className="boxtop" d="m4 7.5 8 4.5 8-4.5M12 12v9" />
    </g>
  ),
  config: (
    <g className="wrenchg">
      <path d="M14.5 6.5a4 4 0 0 0 5 5L21 21l-2 0-9.5-9.5a4 4 0 0 1-5-5l2.8 2.8 2.2-2.2Z" />
    </g>
  ),
  settings: (
    <g className="gearg">
      <circle className="gearhub" cx="12" cy="12" r="3" />
      <path
        className="gearouter"
        d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6V21h-4v-.2a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.6-1H3v-4h.2a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3 1.7 1.7 0 0 0 1-1.6V3h4v.2a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1Z"
      />
    </g>
  ),
}


const DockNavButton = forwardRef<
  HTMLButtonElement,
  {
    item: NavItem
    isActive: boolean
    badge: number
    iconParts: ReactNode
    onNavigate: (id: ViewId) => void
  } & Omit<ComponentPropsWithoutRef<"button">, "onClick">
>(function DockNavButton({ item, isActive, badge, iconParts, onNavigate, ...rest }, ref) {
  const { onMouseEnter: triggerEnter, ...buttonProps } = rest
  const [animating, setAnimating] = useState(false)
  const overlayRef = useRef<HTMLSpanElement | null>(null)
  const animationRef = useRef<{ destroy: () => void } | null>(null)
  const busyRef = useRef(false)
  const Icon = item.icon

  useEffect(
    () => () => {
      animationRef.current?.destroy()
      animationRef.current = null
    },
    []
  )

  function play() {
    if (busyRef.current) return
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return
    const data = DOCK_ANIMS[item.id as string]
    const container = overlayRef.current
    if (!data || !container) return
    busyRef.current = true
    setAnimating(true)
    animationRef.current?.destroy()
    animationRef.current = null
    container.replaceChildren()
    try {
      const animation = lottie.loadAnimation({
        container,
        renderer: "svg",
        loop: false,
        autoplay: true,
        animationData: data as object,
      })
      animationRef.current = { destroy: () => animation.destroy() }
      animation.addEventListener("complete", () => {
        const current = animationRef.current
        busyRef.current = false
        setAnimating(false)
        window.setTimeout(() => {
          if (animationRef.current !== current) return
          current?.destroy()
          animationRef.current = null
        }, 160)
      })
    } catch {
      busyRef.current = false
      setAnimating(false)
    }
  }

  return (
    <button
      ref={ref}
      {...buttonProps}
      type="button"
      data-nav-id={item.id}
      data-guide-target={item.id === "settings" ? "settings" : undefined}
      onClick={() => onNavigate(item.id)}
      onMouseEnter={(event) => {
        triggerEnter?.(event)
        play()
      }}
      aria-label={item.label}
      aria-current={isActive ? "page" : undefined}
      className={cn(
        "dock-item relative grid size-10 shrink-0 place-items-center rounded text-tertiary transition-colors duration-150 ease-out",
        "hover:text-primary focus-visible:outline-none focus-visible:shadow-focus",
        isActive && "text-primary"
      )}
    >
      <span
        aria-hidden="true"
        className={cn("grid place-items-center transition-opacity duration-150", animating && "opacity-0")}
      >
        {iconParts ? (
          <svg
            viewBox="0 0 24 24"
            className="size-[18px]"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            {iconParts}
          </svg>
        ) : (
          <Icon className="size-[18px]" aria-hidden="true" />
        )}
      </span>
      <span
        ref={overlayRef}
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute left-1/2 top-1/2 size-[18px] -translate-x-1/2 -translate-y-1/2 transition-opacity duration-150 [&>svg]:size-full",
          animating ? "opacity-100" : "opacity-0"
        )}
      />
      {isActive ? (
        <span
          aria-hidden="true"
          className="absolute bottom-0 left-1/2 -ml-[9px] h-0.5 w-[18px] bg-primary shadow-[0_0_8px_hsl(var(--primary))]"
        />
      ) : null}
      {badge ? (
        <span
          aria-hidden="true"
          className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-telemetry shadow-[0_0_6px_rgba(255,184,0,0.8)]"
        />
      ) : null}
    </button>
  )
})

export function BottomDock({
  active,
  onNavigate,
  badges,
  groups,
}: {
  active: ViewId
  onNavigate: (id: ViewId) => void
  badges?: NavBadges
  groups: NavGroup[]
}) {
  const { outdated, updating } = useLauncherVersion()
  const showUpdate = outdated || updating
  return (
    <nav
      aria-label={t("导航")}
      className="pointer-events-none fixed inset-x-0 bottom-[42px] z-40 flex justify-center px-3"
    >
      <div className="pointer-events-auto flex max-w-[calc(100vw-24px)] items-center gap-1 overflow-x-auto rounded-md border border-border bg-card/95 px-2 py-1.5 shadow-[0_24px_72px_rgba(0,0,0,0.42)] backdrop-blur-sm">
        {groups.map((group, groupIndex) => (
          <Fragment key={group.id}>
            {groupIndex > 0 ? (
              <span className="mx-1 h-5 w-px shrink-0 bg-border" aria-hidden="true" />
            ) : null}
            {group.items.map((item) => {
              const isActive = active === item.id
              const badge = badges?.[item.id] ?? 0
              const iconParts = DOCK_ICON_PARTS[item.id as string]

              return (
                <Tooltip key={item.id}>
                  <TooltipTrigger asChild>
                    <DockNavButton
                      item={item}
                      isActive={isActive}
                      badge={badge}
                      iconParts={iconParts}
                      onNavigate={onNavigate}
                    />
                  </TooltipTrigger>
                  <TooltipContent side="top" sideOffset={10}>
                    {badge ? `${item.label} · ${badge}` : item.label}
                  </TooltipContent>
                </Tooltip>
              )
            })}
          </Fragment>
        ))}

        {showUpdate ? (
          <div className="ml-1 flex w-8 shrink-0 items-center border-l border-input pl-1">
            <LauncherUpdate compact />
          </div>
        ) : null}
      </div>
    </nav>
  )
}
