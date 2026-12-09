import { describe, expect, it } from "vitest"

import { modNavGroups, modNavIcon } from "@/lib/mod-nav"
import { Wrench, Radar } from "lucide-react"

describe("modNavGroups", () => {
  it("把后端导航树映射成分组，并保留 view id 与页面信息", () => {
    const groups = modNavGroups({
      ok: true,
      nav: {
        groups: [
          {
            id: "demo-mod:demo",
            title: "演示组",
            order: 20,
            items: [
              {
                viewId: "mod:demo-mod:page",
                modId: "demo-mod",
                label: "演示",
                sub: "DEMO",
                icon: "radar",
                page: { type: "panel" },
              },
            ],
          },
        ],
      },
    })
    expect(groups).toHaveLength(1)
    expect(groups[0].order).toBe(20)
    const item = groups[0].items[0]
    expect(item.id).toBe("mod:demo-mod:page")
    expect(item.modPage).toEqual({
      modId: "demo-mod",
      type: "panel",
      title: "演示",
      url: undefined,
    })
  })

  it("丢掉缺 viewId / 缺 label / 未知页面类型 / web 缺 url 的项", () => {
    const groups = modNavGroups({
      nav: {
        groups: [
          {
            id: "g",
            title: "组",
            items: [
              { label: "没有 viewId", page: { type: "panel" } },
              { viewId: "mod:x:a", label: "", page: { type: "panel" } },
              { viewId: "mod:x:b", label: "B", page: { type: "iframe" } },
              { viewId: "mod:x:c", label: "C", page: { type: "web" } },
            ],
          },
        ],
      },
    })
    expect(groups).toHaveLength(0)
  })

  it("图标白名单：认识的用对应图标，不认识的回退扳手", () => {
    expect(modNavIcon("radar")).toBe(Radar)
    expect(modNavIcon("something-else")).toBe(Wrench)
    expect(modNavIcon(undefined)).toBe(Wrench)
  })
})
