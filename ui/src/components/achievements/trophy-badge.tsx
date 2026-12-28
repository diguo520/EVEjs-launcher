import { useEffect, useRef, useState } from "react"
import lottie from "lottie-web"

import { awardEarned, awardHidden, type AwardDef, type AwardValues } from "@/lib/achievements"
import { cn } from "@/lib/utils"

const TROPHY_URLS = import.meta.glob("../../images/trophies/*.webp", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>

const TROPHY_BY_KEY: Record<string, string> = {}
for (const [path, url] of Object.entries(TROPHY_URLS)) {
  const key = path.split("/").pop()?.replace(/\.webp$/, "")
  if (key) TROPHY_BY_KEY[key] = url
}

const ANIM_URLS = import.meta.glob("../../images/trophies-anim/*.tgs", {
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

export function trophyAssetUrl(key: string): string {
  return TROPHY_BY_KEY[key] ?? TROPHY_BY_KEY.hidden ?? ""
}

/** 未解锁统一显示灰色隐藏徽章；解锁后显示该成就对应的奖杯 */
function trophySrc(award: AwardDef, values: AwardValues, earnedAt: Record<string, string>) {
  if (!awardEarned(award, values, earnedAt)) return TROPHY_BY_KEY.hidden ?? ""
  return TROPHY_BY_KEY[award.icon] ?? TROPHY_BY_KEY.hidden ?? ""
}

export function TrophyBadge({
  award,
  size,
  values,
  earnedAt,
  className,
}: {
  award: AwardDef
  size: number
  values: AwardValues
  earnedAt: Record<string, string>
  className?: string
}) {
  const hidden = awardHidden(award, values, earnedAt)
  const earned = awardEarned(award, values, earnedAt)
  const animationKeyBase = earned ? award.icon : "hidden"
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
    if (busyRef.current) return
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return
    const candidates = [`${animationKeyBase}_play`, `${animationKeyBase}_play2`].filter(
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

  return (
    <span
      className={cn("relative inline-flex shrink-0 select-none", className)}
      style={{ width: size, height: size }}
      onMouseEnter={playAnimation}
    >
      <img
        src={trophySrc(award, values, earnedAt)}
        alt={hidden ? "" : award.name}
        width={size}
        height={size}
        draggable={false}
        aria-hidden={hidden || undefined}
        className={cn(
          "size-full select-none object-contain transition-opacity",
          earned ? "" : "opacity-40 grayscale",
          animating && "opacity-0"
        )}
      />
      <span
        ref={overlayRef}
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-0 [&>svg]:size-full",
          earned ? "" : "opacity-40 grayscale"
        )}
      />
    </span>
  )
}
