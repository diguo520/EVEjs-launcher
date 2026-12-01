import type { RawMarketOrderRow } from "./ipc"

export type MarketOrderSide = "buy" | "sell"

/** 与服务端 Config Editor 的 Duration 选项一致（天） */
export const MARKET_ORDER_DURATIONS = [1, 3, 7, 14, 30, 90] as const

/**
 * 与服务端 Config Editor 的 Range 选项一致：
 * -1 本站、0 星系、5 / 10 跳、32767 星域。
 */
export const MARKET_ORDER_RANGES = [-1, 0, 5, 10, 32767] as const

export interface MarketOrderDraft {
  side: MarketOrderSide
  typeId: number
  typeName: string
  stationId: number
  /** 单价，保留输入文本，提交时再解析，避免小数被输入框吃掉 */
  price: string
  quantity: string
  minVolume: string
  durationDays: number
  rangeValue: number
}

export type MarketOrderErrorCode =
  | "type"
  | "station"
  | "price"
  | "quantity"
  | "minVolume"

export function emptyMarketOrderDraft(): MarketOrderDraft {
  return {
    side: "sell",
    typeId: 0,
    typeName: "",
    stationId: 0,
    price: "",
    quantity: "1",
    minVolume: "1",
    durationDays: 90,
    rangeValue: -1,
  }
}

export function draftFromMarketOrder(order: RawMarketOrderRow): MarketOrderDraft {
  return {
    side: order.bid ? "buy" : "sell",
    typeId: order.typeId,
    typeName: order.typeName,
    stationId: order.stationId,
    price: String(order.price ?? ""),
    quantity: String(order.volRemaining ?? order.volEntered ?? 1),
    minVolume: String(order.minVolume || 1),
    durationDays: order.durationDays || 90,
    rangeValue: Number.isFinite(order.rangeValue) ? order.rangeValue : -1,
  }
}

function positiveNumber(value: string): number | null {
  const number = Number(String(value ?? "").trim())
  if (!Number.isFinite(number) || number <= 0) return null
  return number
}

function positiveInteger(value: string): number | null {
  const number = positiveNumber(value)
  if (number == null || !Number.isInteger(number)) return null
  return number
}

/** 返回所有不合法项；空数组表示可以提交 */
export function validateMarketOrderDraft(draft: MarketOrderDraft): MarketOrderErrorCode[] {
  const errors: MarketOrderErrorCode[] = []
  if (!Number.isInteger(draft.typeId) || draft.typeId <= 0) errors.push("type")
  if (!Number.isInteger(draft.stationId) || draft.stationId <= 0) errors.push("station")
  if (positiveNumber(draft.price) == null) errors.push("price")
  if (positiveInteger(draft.quantity) == null) errors.push("quantity")
  const minVolume = positiveInteger(draft.minVolume)
  if (minVolume == null) errors.push("minVolume")
  return errors
}

/**
 * 转成服务端 Config Editor market-place / market-modify 的载荷。
 *
 * 这里的字段名与 editorCore.buildPlaceOrderRequest 一一对应；未做额外裁剪，
 * 合法性由调用前的 validateMarketOrderDraft 负责。
 */
export function marketOrderPayload(
  draft: MarketOrderDraft,
  ownerId: string,
  isCorp: boolean
): Record<string, unknown> {
  return {
    ownerId: Number(ownerId) || 0,
    isCorp,
    stationId: draft.stationId,
    typeId: draft.typeId,
    price: Number(draft.price),
    quantity: Number(draft.quantity),
    minVolume: Number(draft.minVolume) || 1,
    durationDays: draft.durationDays,
    rangeValue: draft.rangeValue,
    bid: draft.side === "buy",
    source: "player",
  }
}

/** 买一 / 卖一价差；任一缺失时返回 null */
export function orderSpread(
  bestAsk: number | null | undefined,
  bestBid: number | null | undefined
): number | null {
  if (bestAsk == null || bestBid == null) return null
  if (!Number.isFinite(bestAsk) || !Number.isFinite(bestBid)) return null
  if (bestAsk <= 0 || bestBid <= 0) return null
  return bestAsk - bestBid
}

/** 挂单实际可成交量的显示值：总量扣除已经成交的部分 */
export function orderRemaining(order: RawMarketOrderRow): number {
  return Math.max(0, Number(order.volRemaining) || 0)
}
