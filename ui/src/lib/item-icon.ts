export type ItemImageVariant = "icon" | "render"

/** EVE 官方图片服务：物品用 icon，舰船优先用 render。 */
export function itemImageUrl(
  typeId: number,
  variant: ItemImageVariant = "icon",
  size = 64,
): string {
  if (!Number.isInteger(typeId) || typeId <= 0) return ""
  const safeSize = Number.isFinite(size) ? Math.max(32, Math.min(512, Math.round(size))) : 64
  return `https://images.evetech.net/types/${typeId}/${variant}?size=${safeSize}`
}
