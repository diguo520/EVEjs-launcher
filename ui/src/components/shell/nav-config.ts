import {
  Command,
  Database,
  FileJson,
  LayoutDashboard,
  Package,
  Settings,
  SlidersHorizontal,
  Store,
  Terminal,
  Trophy,
  Users,
  Wrench,
  type LucideIcon,
} from "lucide-react"

/** 启动器自带的固定页面。模组页面不属于这里，见 `ViewId`。 */
export type StaticViewId =
  | "dashboard"
  | "achievements"
  | "console"
  | "gameconfig"
  | "staticdata"
  | "accounts"
  | "commands"
  | "database"
  | "market"
  | "modules"
  | "config"
  | "settings"

/**
 * 当前视图 id。
 *   - 内置页：`StaticViewId`；
 *   - 模组页：`mod:<modId>:<itemId>`（由模组清单 `launcherUI` 声明，见 `ModPage`）。
 */
export type ViewId = StaticViewId | `mod:${string}`

/** 模组自建页面的渲染方式：声明式 CLI 面板，或模组本机网页容器。 */
export interface ModPage {
  modId: string
  type: "panel" | "web"
  /** `type=web` 时的本机回环地址（后端已校验只允许 127.0.0.1 / localhost） */
  url?: string
  /** 页面标题（面板页头用） */
  title: string
}

export interface NavItem {
  id: ViewId
  label: string
  sub: string
  icon: LucideIcon
  /** 仅模组页有：渲染时据此选择面板 / 网页容器 */
  modPage?: ModPage
}

/** 各项右上角的计数徽标：由外壳喂真数据（0 / 缺省 = 不画） */
export type NavBadges = Partial<Record<string, number>>

export interface NavGroup {
  /** 稳定 key：内置组固定，模组组由后端命名空间化成 `<modId>:<groupId>` */
  id: string
  title: string
  items: NavItem[]
  /** 排序位次：控制 10 / 模组 20 / 管理 30 / 系统 40 */
  order?: number
  /**
   * 需要装了哪个模组才显示这一组（模组清单 `evejs-launcher.mod.json` 里的 `id`）。
   * 判据见 `visibleNavGroups`。
   */
  requiresMod?: string
}

/**
 * 按「装了哪些模组」过滤导航分组。
 *
 * 三条规则，顺序即优先级：
 *   1. 没有 `requiresMod` 的分组永远显示；
 *   2. `installed === null` 表示拿不到模组清单（浏览器里预览、桥不可用）——
 *      这种情况一律显示，否则 `npm run dev` 的预览会平白少掉一整组，开发时反而看不见；
 *   3. 有清单就按 id 判：装了就显示，没装就整组隐藏（连分组标题一起）。
 */
export function visibleNavGroups(
  groups: NavGroup[],
  installed: ReadonlySet<string> | null
): NavGroup[] {
  if (installed === null) return groups
  return groups.filter((group) => !group.requiresMod || installed.has(group.requiresMod))
}

/**
 * 合并静态组与模组动态组，并按 `order` 升序排（同序保持原有先后：静态在前）。
 * 只用 `Array.prototype.sort` 的稳定性（ES2019 起保证），不额外引入 index。
 */
export function orderNavGroups(groups: NavGroup[]): NavGroup[] {
  return [...groups].sort((a, b) => (a.order ?? 20) - (b.order ?? 20))
}

/** 扁平化所有导航项，给「当前 view 是哪个模组页」查表用。 */
export function flattenNavItems(groups: NavGroup[]): Map<ViewId, NavItem> {
  const index = new Map<ViewId, NavItem>()
  for (const group of groups) {
    for (const item of group.items) index.set(item.id, item)
  }
  return index
}

export const NAV_GROUPS: NavGroup[] = [
  {
    id: "control",
    title: "控制",
    order: 10,
    items: [
      { id: "dashboard", label: "主控台", sub: "CORE SERVICE CONTROL", icon: LayoutDashboard },
      { id: "achievements", label: "成就", sub: "AWARDS & TROPHIES", icon: Trophy },
      { id: "console", label: "服务器日志", sub: "SERVER LOGS", icon: Terminal },
      {
        id: "gameconfig",
        label: "宇宙配置",
        sub: "UNIVERSE CONFIGURATION",
        icon: SlidersHorizontal,
      },
      {
        id: "staticdata",
        label: "静态数据",
        sub: "STATIC DATA HOT RELOAD",
        icon: FileJson,
      },
    ],
  },
  {
    id: "manage",
    title: "管理",
    order: 30,
    items: [
      { id: "accounts", label: "账号管理", sub: "ACCOUNTS & CHARACTERS", icon: Users },
      { id: "commands", label: "指令手册", sub: "GM COMMAND REFERENCE", icon: Command },
      { id: "database", label: "数据库", sub: "PERSISTENCE LAYER", icon: Database },
      { id: "market", label: "物品市场", sub: "ITEM & MARKET CATALOG", icon: Store },
      { id: "modules", label: "工坊", sub: "MOD MARKETPLACE", icon: Package },
    ],
  },
  {
    id: "system",
    title: "系统",
    order: 40,
    items: [
      { id: "config", label: "配置中心", sub: "SERVER & CLIENT CONFIG", icon: Wrench },
      { id: "settings", label: "设置", sub: "LAUNCHER PREFERENCES", icon: Settings },
    ],
  },
]

export const VIEW_META: Record<StaticViewId, { title: string; sub: string }> = NAV_GROUPS.reduce(
  (acc, group) => {
    group.items.forEach((item) => {
      acc[item.id as StaticViewId] = { title: item.label, sub: item.sub }
    })
    return acc
  },
  {} as Record<StaticViewId, { title: string; sub: string }>
)
