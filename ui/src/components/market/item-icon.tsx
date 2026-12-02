import { useEffect, useState, type ReactNode } from "react"
import { Package, Ship } from "lucide-react"

import { itemImageUrl } from "@/lib/item-icon"
import { cn } from "@/lib/utils"

/**
 * 物品 / 舰船缩略图。图片来自 EVE 官方图片服务；离线、未知 typeID 或自定义物品
 * 拉不到图时退回启动器自己的图标，不让列表出现破图。
 */
export function ItemIcon({
  typeId,
  categoryId,
  kind,
  size = 32,
  className,
  fallback,
}: {
  typeId?: number | null
  categoryId?: number | null
  kind?: "item" | "ship"
  size?: number
  className?: string
  fallback?: ReactNode
}) {
  const ship = kind === "ship" || (kind == null && Number(categoryId) === 6)
  const [stage, setStage] = useState(0)
  const sources = ship
    ? [itemImageUrl(Number(typeId), "render", size * 2), itemImageUrl(Number(typeId), "icon", size * 2)]
    : [itemImageUrl(Number(typeId), "icon", size * 2)]
  const src = sources[stage] ?? ""

  useEffect(() => {
    setStage(0)
  }, [typeId, ship, size])

  const frame = cn(
    "grid shrink-0 place-items-center overflow-hidden rounded-md border border-input/60 bg-black/25 text-tertiary",
    className,
  )

  if (!src) {
    return (
      <span className={frame} style={{ width: size, height: size }} aria-hidden="true">
        {fallback ??
          (ship ? (
            <Ship style={{ width: size / 2, height: size / 2 }} />
          ) : (
            <Package style={{ width: size / 2, height: size / 2 }} />
          ))}
      </span>
    )
  }

  return (
    <span className={frame} style={{ width: size, height: size }} aria-hidden="true">
      <img
        src={src}
        alt=""
        width={size}
        height={size}
        loading="lazy"
        decoding="async"
        draggable={false}
        referrerPolicy="no-referrer"
        className="size-full object-contain"
        onError={() => setStage((current) => current + 1)}
      />
    </span>
  )
}
