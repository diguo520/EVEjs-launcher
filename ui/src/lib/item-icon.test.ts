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
})
