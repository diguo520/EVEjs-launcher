import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react"
import lottie from "lottie-web"

import { EVE_RARITY_COLOR, type EveBadge } from "@/lib/eve-badges"
import { cn } from "@/lib/utils"

const ICON_URLS = import.meta.glob("../../images/eve-badges/*.{webp,svg,png}", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>

const ICON_BY_KEY: Record<string, string> = {}
for (const [path, url] of Object.entries(ICON_URLS)) {
  const key = path.split("/").pop()?.replace(/\.(webp|svg|png)$/, "")
  if (key) ICON_BY_KEY[key] = url
}

const ANIM_URLS = import.meta.glob("../../images/eve-badges-anim/*.tgs", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>

const ANIM_BY_KEY: Record<string, string> = {}
for (const [path, url] of Object.entries(ANIM_URLS)) {
  const key = path.split("/").pop()?.replace(/\.tgs$/, "")
  if (key) ANIM_BY_KEY[key] = url
}

const animDataCache = new Map<string, Promise<unknown>>()

async function loadAnimationData(key: string): Promise<unknown | null> {
  const url = ANIM_BY_KEY[key]
  if (!url) return null
  const cached = animDataCache.get(key)
  if (cached) return cached
  const pending = (async () => {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const compressed = await response.arrayBuffer()
    const stream = new Blob([compressed])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"))
    const text = await new Response(stream).text()
    return JSON.parse(text) as unknown
  })().catch((error) => {
    animDataCache.delete(key)
    throw error
  })
  animDataCache.set(key, pending)
  return pending
}

function eveBadgeIconUrl(icon: string): string {
  return ICON_BY_KEY[icon] ?? ""
}

/** 未解锁：整枚暗银浮雕（保持轮廓完整，不是半透明灰图标） */
const LOCKED_FILTER =
  "grayscale(1) brightness(.82) contrast(1.02) drop-shadow(0 1px 0 rgba(226,236,247,.28)) drop-shadow(0 2px 4px rgba(0,0,0,.55))"

function reducedMotion(): boolean {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
}

/**
 * EVE 徽章：hover / 键盘聚焦时随机播 _play 或 _play2，loop:false，播完销毁节点；
 * prefers-reduced-motion 下不播动画，只显示静态图标。
 */
export interface EveBadgeArtHandle {
  play: () => void
}

export const EveBadgeArt = forwardRef<
  EveBadgeArtHandle,
  {
    badge: EveBadge
    earned: boolean
    size: number
    className?: string
  }
>(function EveBadgeArt({ badge, earned, size, className }, ref) {
  const [animating, setAnimating] = useState(false)
  const overlayRef = useRef<HTMLSpanElement | null>(null)
  const animationRef = useRef<{ destroy: () => void } | null>(null)
  const busyRef = useRef(false)

  useEffect(
    () => () => {
      animationRef.current?.destroy()
      animationRef.current = null
    },
    []
  )

  function playAnimation() {
    if (busyRef.current || reducedMotion()) return
    const candidates = [`${badge.icon}_play`, `${badge.icon}_play2`].filter(
      (key) => ANIM_BY_KEY[key]
    )
    if (candidates.length === 0) return
    const key = candidates[Math.floor(Math.random() * candidates.length)]
    busyRef.current = true
    setAnimating(true)
    void loadAnimationData(key)
      .then((data) => {
        const container = overlayRef.current
        if (!data || !container) throw new Error("missing animation data")
        container.replaceChildren()
        const animation = lottie.loadAnimation({
          container,
          renderer: "svg",
          loop: false,
          autoplay: true,
          animationData: data as object,
        })
        animationRef.current = { destroy: () => animation.destroy() }
        animation.addEventListener("complete", () => {
          animationRef.current?.destroy()
          animationRef.current = null
          busyRef.current = false
          setAnimating(false)
        })
      })
      .catch(() => {
        busyRef.current = false
        setAnimating(false)
      })
  }

  useImperativeHandle(ref, () => ({ play: playAnimation }))

  const iconUrl = eveBadgeIconUrl(badge.icon)
  const rarity = EVE_RARITY_COLOR[badge.rarity]

  return (
    <span
      className={cn("relative inline-flex shrink-0 select-none", className)}
      style={{ width: size, height: size }}
      onMouseEnter={playAnimation}
      onFocus={playAnimation}
    >
      <span
        className="absolute inset-0 transition-opacity"
        style={{
          filter: earned
            ? `drop-shadow(0 0 10px ${rarity.soft})`
            : LOCKED_FILTER,
          opacity: earned ? 1 : animating ? 0 : 0.94,
        }}
        aria-hidden="true"
      >
        {iconUrl ? (
          <img
            src={iconUrl}
            alt=""
            width={size}
            height={size}
            draggable={false}
            className="size-full object-contain"
          />
        ) : null}
      </span>
      <span
        ref={overlayRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 [&>svg]:size-full"
        style={{ filter: earned ? undefined : LOCKED_FILTER }}
      />
    </span>
  )
})

export function EveBadgeProgressBar({
  value,
  badge,
  className,
}: {
  value: number
  badge: EveBadge
  className?: string
}) {
  const safe = Math.min(Math.max(value, 0), 1)
  const pct = Math.round(safe * 100)
  const rarity = EVE_RARITY_COLOR[badge.rarity]
  return (
    <div className={cn("flex w-full items-center gap-2", className)}>
      <div className="h-1 flex-1 overflow-hidden rounded-full bg-input">
        <div
          className="h-full rounded-full transition-[width] duration-700"
          style={{
            width: `${pct}%`,
            background: `linear-gradient(90deg, ${rarity.color}, ${rarity.hi})`,
          }}
        />
      </div>
      <span className="tabular w-8 shrink-0 text-right text-[10.5px] font-medium text-muted-foreground">
        {`${pct}%`}
      </span>
    </div>
  )
}
