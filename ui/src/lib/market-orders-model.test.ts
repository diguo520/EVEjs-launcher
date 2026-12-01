import { describe, expect, it } from "vitest"

import {
  draftFromMarketOrder,
  emptyMarketOrderDraft,
  marketOrderPayload,
  orderSpread,
  validateMarketOrderDraft,
} from "./market-orders-model"
import type { RawMarketOrderRow } from "./ipc"

const ORDER: RawMarketOrderRow = {
  orderId: "2257714186837035293",
  ownerId: 90000001,
  isCorp: false,
  state: "open",
  typeId: 34,
  typeName: "Tritanium",
  bid: false,
  side: "sell",
  price: 5.5,
  volEntered: 1000,
  volRemaining: 750,
  minVolume: 10,
  durationDays: 30,
  rangeValue: -1,
  stationId: 60003760,
  stationName: "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
  regionId: 10000002,
  regionName: "The Forge",
  solarSystemId: 30000142,
  solarSystemName: "Jita",
  source: "player",
  issuedAt: "2026-12-01T00:00:00Z",
}

describe("market-orders-model", () => {
  it("空草稿默认是本站卖出 90 天", () => {
    const draft = emptyMarketOrderDraft()
    expect(draft.side).toBe("sell")
    expect(draft.rangeValue).toBe(-1)
    expect(draft.durationDays).toBe(90)
    expect(validateMarketOrderDraft(draft)).toEqual(["type", "station", "price"])
  })

  it("从服务器挂单还原可编辑草稿", () => {
    const draft = draftFromMarketOrder(ORDER)
    expect(draft.typeId).toBe(34)
    expect(draft.stationId).toBe(60003760)
    expect(draft.price).toBe("5.5")
    expect(draft.quantity).toBe("750")
    expect(draft.minVolume).toBe("10")
    expect(validateMarketOrderDraft(draft)).toEqual([])
  })

  it("数量、最小成交量和价格必须是正数", () => {
    const draft = {
      ...emptyMarketOrderDraft(),
      typeId: 34,
      stationId: 60003760,
      price: "0",
      quantity: "1.5",
      minVolume: "-1",
    }
    expect(validateMarketOrderDraft(draft)).toEqual(["price", "quantity", "minVolume"])
  })

  it("买单按 bid 提交，卖单按 bid=false 提交", () => {
    const base = { ...emptyMarketOrderDraft(), typeId: 34, stationId: 60003760, price: "12.5", quantity: "100" }
    const buy = marketOrderPayload({ ...base, side: "buy" }, "90000001", false)
    expect(buy).toMatchObject({
      ownerId: 90000001,
      isCorp: false,
      stationId: 60003760,
      typeId: 34,
      price: 12.5,
      quantity: 100,
      bid: true,
      source: "player",
    })
    const sell = marketOrderPayload({ ...base, side: "sell" }, "90000001", true)
    expect(sell.bid).toBe(false)
    expect(sell.isCorp).toBe(true)
  })

  it("价差只在买卖两边都有效时给出，避免把缺盘口算成负价差", () => {
    expect(orderSpread(10, 8)).toBe(2)
    expect(orderSpread(null, 8)).toBeNull()
    expect(orderSpread(10, 0)).toBeNull()
  })
})
