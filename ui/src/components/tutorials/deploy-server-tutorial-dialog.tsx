import * as React from "react"
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
} from "lucide-react"

import { t } from "@/lib/i18n"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  activeSegmentIndex,
  parseTutorialManifest,
  tutorialAssetUrl,
  tutorialPageUrl,
  type TutorialManifest,
} from "./deploy-server-tutorial"

const ASSET_BASE = import.meta.env.BASE_URL || "./"

interface TutorialFrameState {
  key: string
  playing: boolean
  reduce: boolean
}

/**
 * 「完整部署服务端」分步动画教程弹窗。
 *
 * 画面由自包含的 `tutorial.html?controls=0`（iframe，960×640 的 3:2 舞台）提供，
 * 步骤切换 / 暂停 / 重播由本弹窗的控件通过 postMessage 驱动，状态从
 * `deploy-tutorial:state` 回传同步；关闭沿用现有 Dialog 行为（Esc / 遮罩 / 关闭按钮）。
 */
export function DeployServerTutorialDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100vh-2rem)] max-w-4xl overflow-y-auto">
        <TutorialBody onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

/** 只在弹窗打开时挂载（DialogContent 关闭即卸载），每次打开都是新的加载状态。 */
function TutorialBody({ onClose }: { onClose: () => void }) {
  const [manifest, setManifest] = React.useState<TutorialManifest | null>(null)
  const [status, setStatus] = React.useState<"loading" | "ready" | "error">("loading")
  const [attempt, setAttempt] = React.useState(0)
  const [frameReady, setFrameReady] = React.useState(false)
  const [frameState, setFrameState] = React.useState<TutorialFrameState | null>(null)
  const frameRef = React.useRef<HTMLIFrameElement>(null)

  React.useEffect(() => {
    let cancelled = false
    fetch(tutorialAssetUrl(ASSET_BASE, "manifest.json"))
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.json() as Promise<unknown>
      })
      .then(parseTutorialManifest)
      .then((next) => {
        if (cancelled) return
        setManifest(next)
        setStatus("ready")
      })
      .catch(() => {
        if (cancelled) return
        setStatus("error")
      })
    return () => {
      cancelled = true
    }
  }, [attempt])

  React.useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return
      const data = event.data as { type?: string; key?: unknown; playing?: unknown; reduce?: unknown }
      if (!data || typeof data !== "object") return
      if (data.type === "deploy-tutorial:ready") {
        setFrameReady(true)
        // ready 只带 { steps }；立即读一次同源 API，避免首帧控件按空状态渲染。
        const api = frameRef.current.contentWindow as
          | (Window & {
              DeployTutorial?: {
                state?: () => { key?: unknown; playing?: unknown; reduce?: unknown }
              }
            })
          | null
        try {
          const initial = api?.DeployTutorial?.state?.()
          if (initial) {
            setFrameState({
              key: String(initial.key ?? ""),
              playing: Boolean(initial.playing),
              reduce: Boolean(initial.reduce),
            })
          }
        } catch {
          // 拿不到初始状态时，等第一次状态回传再同步。
        }
        return
      }
      if (data.type === "deploy-tutorial:state") {
        setFrameState({
          key: String(data.key ?? ""),
          playing: Boolean(data.playing),
          reduce: Boolean(data.reduce),
        })
        setFrameReady(true)
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [])

  const command = React.useCallback((action: string, extra?: Record<string, unknown>) => {
    frameRef.current?.contentWindow?.postMessage(
      { type: "deploy-tutorial", action, ...extra },
      "*"
    )
  }, [])

  const handleFrameLoad = (event: React.SyntheticEvent<HTMLIFrameElement>) => {
    try {
      // 焦点在 iframe 里时 Esc 不会冒泡到外层的 Dialog，这里补上同样的关闭行为。
      event.currentTarget.contentDocument?.addEventListener("keydown", (e) => {
        if (e.key === "Escape") onClose()
      })
    } catch {
      // 跨域时拿不到 contentDocument，仍可点关闭按钮或遮罩关闭。
    }
  }

  const segments = manifest?.segments ?? []
  const total = segments.length
  const activeIndex = manifest && frameState ? activeSegmentIndex(manifest, frameState.key) : 0
  const activeSegment = segments[activeIndex] ?? null
  const playing = Boolean(frameState?.playing)
  const reduced = Boolean(frameState?.reduce)
  const canStep = status === "ready" && frameReady && total > 0
  const title = manifest?.title || t("动画教程")

  const onStageKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!canStep) return
    if (event.key === "ArrowLeft" && activeIndex > 0) {
      event.preventDefault()
      command("step", { step: segments[activeIndex - 1].key })
    } else if (event.key === "ArrowRight" && activeIndex < total - 1) {
      event.preventDefault()
      command("step", { step: segments[activeIndex + 1].key })
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <Sparkles className="size-4 text-primary" />
          {title}
        </DialogTitle>
        <DialogDescription>
          {manifest && total > 0
            ? t("第 {index} / {total} 段", { index: activeIndex + 1, total })
            : t("动画教程")}
        </DialogDescription>
      </DialogHeader>

      <div
        className="relative mx-auto aspect-[3/2] w-full max-w-[min(100%,calc((100vh-21rem)*1.5))] overflow-hidden rounded-md border border-border bg-[#0B1120]"
        onKeyDown={onStageKeyDown}
      >
        {status === "ready" ? (
          <iframe
            ref={frameRef}
            src={tutorialPageUrl(ASSET_BASE, 1, true)}
            title={title}
            className="size-full border-0"
            allow="fullscreen"
            onLoad={handleFrameLoad}
          />
        ) : null}

        {status !== "ready" || !frameReady ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background/85 px-6 text-center">
            {status === "error" ? (
              <>
                <AlertTriangle className="size-6 text-warning" />
                <p className="text-xs text-muted-foreground">{t("教程加载失败")}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setStatus("loading")
                    setAttempt((value) => value + 1)
                  }}
                >
                  <RotateCcw />
                  {t("重试")}
                </Button>
              </>
            ) : (
              <>
                <Loader2 className="size-6 animate-spin text-primary" />
                <p className="text-xs text-muted-foreground">{t("正在加载教程…")}</p>
              </>
            )}
          </div>
        ) : null}
      </div>

      <div className="min-h-4 text-xs text-muted-foreground">
        {activeSegment?.title ?? ""}
      </div>

      {total > 0 ? (
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label={t("教程")}>
          {segments.map((segment, index) => {
            const active = index === activeIndex
            return (
              <button
                key={segment.key}
                type="button"
                role="tab"
                aria-selected={active}
                title={segment.title}
                disabled={!canStep}
                onClick={() => command("step", { step: segment.key })}
                className={`h-7 max-w-[9.5rem] truncate rounded-md border px-2 text-[11px] transition-colors focus-visible:outline-none focus-visible:shadow-focus disabled:pointer-events-none disabled:opacity-50 ${
                  active
                    ? "border-primary/60 bg-primary/15 text-primary"
                    : "border-border bg-secondary/30 text-muted-foreground hover:border-primary/40 hover:text-foreground"
                }`}
              >
                {segment.title}
              </button>
            )
          })}
        </div>
      ) : null}

      <DialogFooter className="gap-2 sm:justify-between">
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => command("replay")}
            disabled={!canStep}
          >
            <RotateCcw />
            {t("重播")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => command(playing ? "pause" : "play")}
            disabled={!canStep || reduced}
            aria-pressed={!playing && !reduced}
          >
            {playing ? <Pause /> : <Play />}
            {playing ? t("暂停") : t("继续")}
          </Button>
        </div>
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => command("prev")}
            disabled={!canStep || activeIndex <= 0}
          >
            <ChevronLeft />
            {t("上一步")}
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => command("next")}
            disabled={!canStep || activeIndex >= total - 1}
          >
            {t("下一步")}
            <ChevronRight />
          </Button>
        </div>
      </DialogFooter>
    </>
  )
}
