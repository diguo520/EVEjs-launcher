import { useEffect, useRef } from "react"
import lottie from "lottie-web"

import { cn } from "@/lib/utils"
import { isSpringFestivalActive } from "@/lib/spring-festival"

const ANIMATIONS = import.meta.glob("../../images/skin-anim/*.json", {
  eager: true,
  import: "default",
}) as Record<string, unknown>

function animationData(name: string): unknown | null {
  const hit = Object.entries(ANIMATIONS).find(([path]) => path.endsWith(`/${name}.json`))
  return hit?.[1] ?? null
}

type OrnamentName =
  | "lantern-sway-1"
  | "lantern-sway-2"
  | "lantern-sway-3"
  | "lantern-sway-4"
  | "flower-spin"
  | "goat-nod"

function LottieOrnament({
  name,
  className,
  startFrame = 0,
}: {
  name: OrnamentName
  className?: string
  startFrame?: number
}) {
  const containerRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    const container = containerRef.current
    const data = animationData(name)
    if (!container || !data) return
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    const animation = lottie.loadAnimation({
      container,
      renderer: "svg",
      loop: true,
      autoplay: !reduced,
      animationData: data as object,
    })
    if (reduced) animation.goToAndStop(0, true)
    else if (startFrame > 0) animation.goToAndPlay(startFrame, true)
    return () => animation.destroy()
  }, [name, startFrame])

  return (
    <span
      ref={containerRef}
      aria-hidden="true"
      className={cn("pointer-events-none select-none [&>svg]:size-full", className)}
    />
  )
}

const LANTERN_START_FRAMES = [0, 34, 52, 19]
const LANTERN_NAMES: OrnamentName[] = [
  "lantern-sway-1",
  "lantern-sway-2",
  "lantern-sway-3",
  "lantern-sway-4",
]

/** 挂在服务卡片顶部的福字灯笼（持续摆动；四张卡片用不同幅度与周期的动画错开） */
export function SkinLantern({ index = 0 }: { index?: number }) {
  if (!isSpringFestivalActive()) return null
  const variant = ((index % 4) + 4) % 4
  return (
    <LottieOrnament
      name={LANTERN_NAMES[variant]}
      startFrame={LANTERN_START_FRAMES[variant]}
      className="absolute right-[52px] top-[-2px] z-[5] h-[96px] w-[44px] drop-shadow-[0_6px_10px_rgba(0,0,0,0.45)]"
    />
  )
}

/** 左下角年轮/窗花（每 5 秒转一圈）——同时作为抽奖转盘的收起入口 */
export function SkinFlower({ className }: { className?: string }) {
  return <LottieOrnament name="flower-spin" className={className} />
}

/** 右下金羊（每 5 秒抬一次头） */
export function SkinOrnaments() {
  if (!isSpringFestivalActive()) return null
  return (
    <LottieOrnament
      name="goat-nod"
      className="fixed bottom-4 right-[6px] z-[45] h-[188px] w-[250px] opacity-90 drop-shadow-[0_8px_16px_rgba(0,0,0,0.4)]"
    />
  )
}
