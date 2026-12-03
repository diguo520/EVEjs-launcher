export type ItemImageVariant = "icon" | "render"

/** EVE 图片服务只接受这几档尺寸，其他值会返回 400。 */
const SUPPORTED_IMAGE_SIZES = [32, 64, 128, 256, 512] as const

/** EVE 官方图片服务：物品用 icon，舰船优先用 render。 */
export function itemImageUrl(
  typeId: number,
  variant: ItemImageVariant = "icon",
  size = 64,
): string {
  if (!Number.isInteger(typeId) || typeId <= 0) return ""
  const requested = Number.isFinite(size) ? Math.max(32, Math.min(512, Math.round(size))) : 64
  const safeSize =
    SUPPORTED_IMAGE_SIZES.find((supported) => supported >= requested) ?? 512
  return `https://images.evetech.net/types/${typeId}/${variant}?size=${safeSize}`
}
