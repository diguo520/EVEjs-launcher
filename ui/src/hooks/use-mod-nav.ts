import { useEffect, useState } from "react"

import type { NavGroup } from "@/components/shell/nav-config"
import { callOr, hasIpc } from "@/lib/ipc"
import { modNavGroups, type RawModPanelList } from "@/lib/mod-nav"

/**
 * 读模组声明的侧栏导航（清单 `launcherUI`）。
 *
 * 与 `useInstalledMods` 一样靠 `refreshKey` 重新扫描（切页时顺手拉一次）：
 * 模组是用户现场装/卸的，这条路上没有「模组变了」的事件。浏览器预览里没有桥就返回空数组，
 * 静态分组不受影响。
 */
export function useModNav(refreshKey?: unknown): NavGroup[] {
  const [groups, setGroups] = useState<NavGroup[]>([])

  useEffect(() => {
    if (!hasIpc()) {
      setGroups([])
      return
    }
    let alive = true
    void callOr<RawModPanelList>("modPanelList", null).then((reply) => {
      if (!alive) return
      setGroups(modNavGroups(reply))
    })
    return () => {
      alive = false
    }
  }, [refreshKey])

  return groups
}
