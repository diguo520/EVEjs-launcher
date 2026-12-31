import { useEffect, useState } from "react"

import { fetchGmTaint, type GmTaintHit } from "@/lib/eve-achievements"

export interface GmTaintState {
  tainted: boolean
  ready: boolean
  hits: GmTaintHit[]
}

/** 只读判定该角色是否有可检测的 GM 痕迹；命中即全部成就锁定。接口失败/不支持时不锁。 */
export function useGmTaint(characterId: string | null): GmTaintState {
  const [state, setState] = useState<GmTaintState>({ tainted: false, ready: false, hits: [] })

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) setState({ tainted: false, ready: false, hits: [] })
    })
    if (!characterId) {
      queueMicrotask(() => {
        if (alive) setState({ tainted: false, ready: true, hits: [] })
      })
      return
    }
    void fetchGmTaint(characterId).then((result) => {
      if (!alive) return
      setState({ tainted: result.verdict === "tainted", ready: true, hits: result.hits })
    })
    return () => {
      alive = false
    }
  }, [characterId])

  return state
}
