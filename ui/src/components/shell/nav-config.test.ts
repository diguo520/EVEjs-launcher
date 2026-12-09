import { describe, expect, it } from "vitest"

import {
  NAV_GROUPS,
  VIEW_META,
  flattenNavItems,
  orderNavGroups,
  visibleNavGroups,
  type NavGroup,
  type StaticViewId,
} from "@/components/shell/nav-config"

const icon = NAV_GROUPS[0].items[0].icon

describe("导航分组按模组显隐", () => {
  const groups: NavGroup[] = [
    {
      id: "control",
      title: "控制",
      items: [{ id: "dashboard", label: "主控台", sub: "X", icon }],
    },
    {
      id: "demo:g",
      title: "演示",
      requiresMod: "demo-mod",
      items: [{ id: "mod:demo:page", label: "页", sub: "Y", icon }],
    },
  ]

  it("装了模组就显示依赖它的那一组", () => {
    const visible = visibleNavGroups(groups, new Set(["demo-mod"]))
    expect(visible.map((group) => group.title)).toEqual(["控制", "演示"])
  })

  it("没装就整组隐藏（连标题一起），不依赖模组的分组照常显示", () => {
    expect(visibleNavGroups(groups, new Set<string>()).map((g) => g.title)).toEqual(["控制"])
    expect(visibleNavGroups(groups, new Set(["other-mod"])).map((g) => g.title)).toEqual(["控制"])
  })

  it("拿不到清单（浏览器预览）时全都显示，别让预览平白少一组", () => {
    expect(visibleNavGroups(groups, null).map((g) => g.title)).toEqual(["控制", "演示"])
  })
})

describe("内置导航不再硬编码旧页面", () => {
  it("faction / starmap / km 都不是内置页（改由模组 launcherUI 接入）", () => {
    const ids = NAV_GROUPS.flatMap((group) => group.items.map((item) => item.id))
    expect(ids).not.toContain("faction")
    expect(ids).not.toContain("starmap")
    expect(ids).not.toContain("km")
  })

  it("内置分组 order：控制 10 / 管理 30 / 系统 40", () => {
    expect(NAV_GROUPS.map((group) => group.order)).toEqual([10, 30, 40])
  })

  it("每个内置导航项都有标题元数据（页头要按 view 取标题）", () => {
    for (const group of NAV_GROUPS) {
      for (const item of group.items) {
        expect(VIEW_META[item.id as StaticViewId]?.title).toBe(item.label)
      }
    }
  })
})

describe("orderNavGroups / flattenNavItems", () => {
  const modGroup: NavGroup = {
    id: "demo-mod:demo",
    title: "演示组",
    order: 20,
    items: [
      {
        id: "mod:demo-mod:page",
        label: "演示",
        sub: "DEMO",
        icon,
        modPage: { modId: "demo-mod", type: "panel", title: "演示" },
      },
    ],
  }

  it("按 order 升序排：模组自建组插到控制与管理之间", () => {
    const ordered = orderNavGroups([...NAV_GROUPS, modGroup])
    expect(ordered.map((group) => group.id)).toEqual(["control", modGroup.id, "manage", "system"])
  })

  it("扁平化后能按 view id 找到模组页", () => {
    const index = flattenNavItems([...NAV_GROUPS, modGroup])
    const item = index.get("mod:demo-mod:page")
    expect(item?.modPage?.type).toBe("panel")
    expect(item?.modPage?.modId).toBe("demo-mod")
  })
})
