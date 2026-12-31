import { useEffect, useRef, useState } from "react"
import lottie from "lottie-web"

import eveAnimBundleUrl from "../../images/eve-badges-anim.tgs?url"
import { awardEarned, awardFraction, awardHidden, type AwardDef, type AwardValues } from "@/lib/achievements"
import { t } from "@/lib/i18n"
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

const EVE_BADGE_URLS = import.meta.glob("../../images/eve-badges/*.{webp,svg}", {
  eager: true,
  query: "?url&no-inline",
  import: "default",
}) as Record<string, string>

const EVE_BADGE_BY_KEY: Record<string, string> = {}
for (const [path, url] of Object.entries(EVE_BADGE_URLS)) {
  const key = path.split("/").pop()?.replace(/\.(webp|svg)$/, "")
  if (key) EVE_BADGE_BY_KEY[key] = url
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

const oldAnimCache = new Map<string, Promise<unknown>>()

async function loadOldAnimation(key: string): Promise<unknown | null> {
  const url = ANIM_BY_KEY[key]
  if (!url) return null
  const cached = oldAnimCache.get(key)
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
    oldAnimCache.delete(key)
    throw error
  })
  oldAnimCache.set(key, pending)
  return pending
}

/** 51 枚 EVE 徽章的 102 段 Lottie 合并成一个 gzip 包（key = <icon>_play / _play2） */
let eveAnimBundle: Promise<Record<string, unknown>> | null = null

async function loadEveBundle(): Promise<Record<string, unknown>> {
  if (eveAnimBundle) return eveAnimBundle
  const pending = (async () => {
    const response = await fetch(eveAnimBundleUrl)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const compressed = await response.arrayBuffer()
    const stream = new Blob([compressed])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"))
    const text = await new Response(stream).text()
    return JSON.parse(text) as Record<string, unknown>
  })().catch((error) => {
    eveAnimBundle = null
    throw error
  })
  eveAnimBundle = pending
  return pending
}

async function loadAnimationData(key: string): Promise<unknown | null> {
  if (ANIM_BY_KEY[key]) return loadOldAnimation(key)
  const bundle = await loadEveBundle()
  return bundle[key] ?? null
}

function isEveBadge(award: AwardDef): boolean {
  return Boolean(EVE_BADGE_BY_KEY[award.icon])
}

export function trophyAssetUrl(key: string): string {
  return TROPHY_BY_KEY[key] ?? TROPHY_BY_KEY.hidden ?? ""
}

function eveBadgeUrl(icon: string): string {
  return EVE_BADGE_BY_KEY[icon] ?? TROPHY_BY_KEY.hidden ?? ""
}

/** 未解锁统一显示灰色隐藏徽章；解锁后显示该成就对应的奖杯 */
function trophySrc(award: AwardDef, values: AwardValues, earnedAt: Record<string, string>) {
  if (EVE_BADGE_BY_KEY[award.icon]) return eveBadgeUrl(award.icon)
  if (!awardEarned(award, values, earnedAt)) return TROPHY_BY_KEY.hidden ?? ""
  return TROPHY_BY_KEY[award.icon] ?? TROPHY_BY_KEY.hidden ?? ""
}

/** EVE 徽章未解锁：整枚暗银浮雕（保持轮廓完整，不裁切成半截） */
const EVE_LOCKED_FILTER =
  "grayscale(1) brightness(.82) contrast(1.02) drop-shadow(0 1px 0 rgba(226,236,247,.28)) drop-shadow(0 2px 4px rgba(0,0,0,.55))"

export function TrophyBadge({
  award,
  size,
  values,
  earnedAt,
  className,
  progress,
}: {
  award: AwardDef
  size: number
  values: AwardValues
  earnedAt: Record<string, string>
  className?: string
  /** 未解锁时按进度从底部填充彩色徽章；0–1（仅老奖杯使用） */
  progress?: number
}) {
  const hidden = awardHidden(award, values, earnedAt)
  const earned = awardEarned(award, values, earnedAt)
  const eve = isEveBadge(award)
  const fill = !eve && !earned
    ? Math.max(0, Math.min(100, (progress ?? awardFraction(award, values, earnedAt)) * 100))
    : null
  const animationKeyBase = eve ? award.icon : earned ? award.icon : "hidden"
  const [animating, setAnimating] = useState(false)
  const [shownFill, setShownFill] = useState(0)
  const overlayRef = useRef<HTMLSpanElement | null>(null)
  const animationRef = useRef<{ destroy: () => void } | null>(null)
  const busyRef = useRef(false)

  useEffect(
    () => () => {
      animationRef.current?.destroy()
      animationRef.current = null
      overlayRef.current?.replaceChildren()
    },
    []
  )

  useEffect(() => {
    if (fill === null) {
      setShownFill(0)
      return
    }
    const timer = window.setTimeout(() => setShownFill(fill), 80)
    return () => window.clearTimeout(timer)
  }, [fill])

  function playAnimation() {
    if (!eve && fill !== null && fill <= 0.001) return
    if (busyRef.current) return
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return
    const candidates = [`${animationKeyBase}_play`, `${animationKeyBase}_play2`].filter(
      (key) => eve || ANIM_BY_KEY[key]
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
          container.replaceChildren()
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
      {eve ? (
        <span
          className="absolute inset-0 transition-opacity"
          aria-hidden="true"
          style={{
            filter: earned ? undefined : EVE_LOCKED_FILTER,
            opacity: earned ? (animating ? 0 : 1) : animating ? 0 : 0.94,
          }}
        >
          <img
            src={trophySrc(award, values, earnedAt)}
            alt=""
            width={size}
            height={size}
            draggable={false}
            className="size-full select-none object-contain"
          />
        </span>
      ) : fill !== null ? (
        <span className="absolute inset-0 transition-opacity" aria-hidden="true">
          {shownFill < 99.5 ? (
            <img
              src={trophyAssetUrl("hidden")}
              alt=""
              width={size}
              height={size}
              draggable={false}
              className="absolute inset-0 size-full select-none object-contain opacity-40 grayscale"
            />
          ) : null}
          <span
            className="absolute inset-0 overflow-hidden"
            style={{
              clipPath: `inset(${100 - shownFill}% 0 0 0)`,
              transition: "clip-path 800ms cubic-bezier(0.22, 1, 0.36, 1)",
            }}
          >
            <img
              src={trophyAssetUrl("hidden")}
              alt=""
              width={size}
              height={size}
              draggable={false}
              className="size-full select-none object-contain"
            />
          </span>
        </span>
      ) : (
        <img
          src={trophySrc(award, values, earnedAt)}
          alt={hidden ? "" : t(award.name)}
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
      )}
      <span
        ref={overlayRef}
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-0 [&>svg]:block [&>svg]:size-full",
          !eve && (earned || fill !== null ? "" : "opacity-40 grayscale")
        )}
        style={
          eve
            ? { filter: earned ? undefined : EVE_LOCKED_FILTER }
            : fill !== null
              ? { clipPath: `inset(${100 - shownFill}% 0 0 0)` }
              : undefined
        }
      />
    </span>
  )
}
