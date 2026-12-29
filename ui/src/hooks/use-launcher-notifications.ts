import { useEffect, useRef } from "react"

import { t } from "@/lib/i18n"
import type { Service } from "@/lib/mock"
import { AWARDS, type AwardValues } from "@/lib/achievements"
import { notifyUser } from "@/lib/notifications"

const AUTHOR_SEEN_KEY = "evejs-author-notify-seen-v1"

interface AuthorSeen {
  reviewsReceived: number
  starsReceived: number
}

function loadAuthorSeen(): AuthorSeen | null {
  try {
    const raw = window.localStorage.getItem(AUTHOR_SEEN_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<AuthorSeen>
    return {
      reviewsReceived:
        typeof parsed.reviewsReceived === "number" && Number.isFinite(parsed.reviewsReceived)
          ? Math.max(0, Math.floor(parsed.reviewsReceived))
          : 0,
      starsReceived:
        typeof parsed.starsReceived === "number" && Number.isFinite(parsed.starsReceived)
          ? Math.max(0, Math.floor(parsed.starsReceived))
          : 0,
    }
  } catch {
    return null
  }
}

function saveAuthorSeen(seen: AuthorSeen): void {
  try {
    window.localStorage.setItem(AUTHOR_SEEN_KEY, JSON.stringify(seen))
  } catch {
    /* 写不进去时下次打开重新记录一次 */
  }
}

/** 全局通知：成就解锁、主服务器启停、作者收到评论与星标 */
export function useLauncherNotifications({
  values,
  earnedAt,
  services,
  refresh,
}: {
  values: AwardValues
  earnedAt: Record<string, string>
  services: Service[]
  refresh: () => Promise<void>
}): void {
  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), 5 * 60 * 1000)
    const onVisible = () => {
      if (!document.hidden) void refresh()
    }
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [refresh])

  const previousEarnedRef = useRef<Record<string, string> | null>(null)

  useEffect(() => {
    const previous = previousEarnedRef.current
    previousEarnedRef.current = earnedAt
    if (previous === null) return
    for (const award of AWARDS) {
      if (earnedAt[award.key] && !previous[award.key]) {
        void notifyUser({
          tag: t("新成就已解锁"),
          title: t(award.name),
          body: t(award.desc),
          iconKey: award.icon,
          tone: "success",
        })
      }
    }
  }, [earnedAt])

  const previousNodeStateRef = useRef<string | null>(null)
  useEffect(() => {
    const node = services.find((service) => service.id === "node")
    if (!node) return
    const previous = previousNodeStateRef.current
    previousNodeStateRef.current = node.state
    if (previous === null || previous === node.state) return
    if (node.state === "running") {
      void notifyUser({
        tag: t("服务状态"),
        title: t("主服务器已启动"),
        body: t("端口 {port} · PID {pid}", { port: node.port, pid: node.pid ?? "—" }),
        tone: "success",
      })
    } else if (previous === "running") {
      void notifyUser({
        tag: t("服务状态"),
        title: t("主服务器已断开"),
        body: t("主服务器已停止运行"),
        tone: "info",
      })
    }
  }, [services])

  useEffect(() => {
    const previous = loadAuthorSeen()
    const next: AuthorSeen = {
      reviewsReceived: values.reviewsReceived,
      starsReceived: values.starsReceived,
    }
    if (!previous) {
      saveAuthorSeen(next)
      return
    }
    if (next.reviewsReceived > previous.reviewsReceived) {
      void notifyUser({
        tag: t("模组动态"),
        title: t("你的模组收到新评论"),
        body: t("累计评论 {n} 条", { n: next.reviewsReceived }),
        tone: "info",
      })
    }
    if (next.starsReceived > previous.starsReceived) {
      void notifyUser({
        tag: t("模组动态"),
        title: t("你的模组收到新星标"),
        body: t("累计星标 {n} 个", { n: next.starsReceived }),
        tone: "success",
      })
    }
    if (
      next.reviewsReceived !== previous.reviewsReceived ||
      next.starsReceived !== previous.starsReceived
    ) {
      saveAuthorSeen(next)
    }
  }, [values.reviewsReceived, values.starsReceived])
}
