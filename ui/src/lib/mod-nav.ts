/**
 * 模组导航（`launcherUI`）→ 侧栏视图模型的纯换算，与 React / IPC 无关。
 *
 * 后端 `modPanel:list` 已经做过信任与字段白名单（签名可信、字段长度、页面类型、
 * 回环地址），这里再做一层防御：不认识的东西一律丢掉，绝不因为一条模组清单写错就
 * 让整个侧栏崩掉。
 */
import {
  Command,
  Crosshair,
  Database,
  FileJson,
  Package,
  Radar,
  Settings,
  SlidersHorizontal,
  Store,
  Swords,
  Terminal,
  Users,
  Wrench,
  type LucideIcon,
} from "lucide-react"

import type { ModPage, NavGroup, NavItem, ViewId } from "@/components/shell/nav-config"

/** 后端 `modPanel:list` 里 `nav` 部分的最小形状（只写我们读的字段）。 */
export interface RawModNavPage {
  type?: string
  url?: string
}

export interface RawModNavItem {
  id?: string
  viewId?: string
  modId?: string
  label?: string
  sub?: string
  icon?: string
  page?: RawModNavPage
}

export interface RawModNavGroup {
  id?: string
  modId?: string
  title?: string
  order?: number
  items?: RawModNavItem[]
}

export interface RawModPanelList {
  ok?: boolean
  panels?: unknown[]
  nav?: { groups?: RawModNavGroup[] }
}

/**
 * 图标白名单：模组清单里写的是名字，这里才映射成真正的图标组件。
 * 认不出来一律回退扳手，而不是让某条模组清单把侧栏画崩。
 */
const ICONS: Record<string, LucideIcon> = {
  sliders: SlidersHorizontal,
  wrench: Wrench,
  radar: Radar,
  store: Store,
  terminal: Terminal,
  package: Package,
  settings: Settings,
  database: Database,
  users: Users,
  swords: Swords,
  crosshair: Crosshair,
  filejson: FileJson,
  command: Command,
}

export function modNavIcon(name: string | undefined): LucideIcon {
  return ICONS[(name ?? "").trim().toLowerCase()] ?? Wrench
}

/** 后端回包 → 侧栏分组；坏数据安静丢弃。 */
export function modNavGroups(reply: RawModPanelList | null | undefined): NavGroup[] {
  const rawGroups = reply?.nav?.groups
  if (!Array.isArray(rawGroups)) return []
  const out: NavGroup[] = []
  for (const group of rawGroups) {
    const id = (group.id ?? "").trim()
    const title = (group.title ?? "").trim()
    if (!id || !title || !Array.isArray(group.items)) continue
    const groupModId = (group.modId ?? "").trim()
    const items: NavItem[] = []
    for (const raw of group.items) {
      const viewId = (raw.viewId ?? "").trim()
      const label = (raw.label ?? "").trim()
      if (!viewId.startsWith("mod:") || !label) continue
      const type = raw.page?.type === "web" ? "web" : raw.page?.type === "panel" ? "panel" : null
      if (!type) continue
      const modId = (raw.modId ?? groupModId).trim()
      if (!modId) continue
      if (type === "web" && !raw.page?.url) continue
      const page: ModPage = { modId, type, title: label, url: raw.page?.url }
      items.push({
        id: viewId as ViewId,
        label,
        sub: (raw.sub ?? "").trim(),
        icon: modNavIcon(raw.icon),
        modPage: page,
      })
    }
    if (items.length === 0) continue
    out.push({
      id,
      title,
      order: typeof group.order === "number" ? group.order : 20,
      items,
    })
  }
  return out
}
