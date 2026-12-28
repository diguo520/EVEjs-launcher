import { useEffect, useState } from "react"
import { getCurrentWindow } from "@tauri-apps/api/window"

import { NotificationCard } from "@/components/notifications/notification-card"
import type { NotifyPayload } from "@/lib/notifications"

export function NotificationWindow({ id }: { id: string }) {
  const [payload, setPayload] = useState<NotifyPayload | null>(null)

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(`evejs.notify.${id}`)
      window.localStorage.removeItem(`evejs.notify.${id}`)
      if (raw) setPayload(JSON.parse(raw) as NotifyPayload)
    } catch {
      /* ignore */
    }
    document.documentElement.style.background = "transparent"
    document.body.style.background = "transparent"
    let closed = false
    const close = async () => {
      if (closed) return
      closed = true
      try {
        await getCurrentWindow().close()
      } catch {
        window.close()
      }
    }
    const timer = window.setTimeout(() => void close(), 5200)
    ;(window as unknown as { __closeNotifyWindow__?: () => void }).__closeNotifyWindow__ = () => {
      window.clearTimeout(timer)
      void close()
    }
    return () => window.clearTimeout(timer)
  }, [id])

  function close() {
    const fn = (window as unknown as { __closeNotifyWindow__?: () => void }).__closeNotifyWindow__
    if (fn) fn()
  }

  if (!payload) return <div className="h-screen w-screen" onClick={close} />
  return (
    <div
      className="flex h-screen w-screen items-center justify-center bg-transparent p-2"
      onClick={close}
    >
      <NotificationCard
        tag={payload.tag}
        title={payload.title}
        body={payload.body}
        iconKey={payload.iconKey}
        tone={payload.tone}
      />
    </div>
  )
}
