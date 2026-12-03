import { describe, expect, it } from "vitest"

import { itemImageUrl } from "@/lib/item-icon"

describe("itemImageUrl", () => {
  it("builds official EVE item and ship image URLs", () => {
    expect(itemImageUrl(34, "icon", 64)).toBe(
      "https://images.evetech.net/types/34/icon?size=64",
    )
    expect(itemImageUrl(670, "render", 128)).toBe(
      "https://images.evetech.net/types/670/render?size=128",
    )
  })

  it("rejects missing type ids and clamps image sizes", () => {
    expect(itemImageUrl(0)).toBe("")
    expect(itemImageUrl(Number.NaN)).toBe("")
    expect(itemImageUrl(34, "icon", 1)).toContain("size=32")
    expect(itemImageUrl(34, "icon", 4096)).toContain("size=512")
  })

  it("snaps arbitrary component sizes to the sizes accepted by EVE image service", () => {
    // 列表 30px / 详情 42px 会按 2x 请求，旧实现生成 60 / 84，服务直接返回 400。
    expect(itemImageUrl(34, "icon", 60)).toContain("size=64")
    expect(itemImageUrl(34, "icon", 84)).toContain("size=128")
    expect(itemImageUrl(670, "render", 92)).toContain("size=128")
    expect(itemImageUrl(34, "icon", 65)).toContain("size=128")
  })
})
