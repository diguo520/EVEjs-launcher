import type { RawAllianceLogoEntry } from "./ipc"

export type AllianceLogoStatus = "custom" | "default" | "none"

/** 自定义 > 服务端默认（有预览图）> 无徽标 */
export function allianceLogoStatus(entry: RawAllianceLogoEntry): AllianceLogoStatus {
  if (entry.custom) return "custom"
  if (entry.preview) return "default"
  return "none"
}

/** 按名称 / 简称 / ID 过滤（大小写不敏感，空查询返回全部） */
export function filterAllianceLogos(
  list: RawAllianceLogoEntry[],
  query: string
): RawAllianceLogoEntry[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return list
  return list.filter((entry) => {
    return (
      entry.id.toLowerCase().includes(needle) ||
      (entry.name ?? "").toLowerCase().includes(needle) ||
      (entry.shortName ?? "").toLowerCase().includes(needle)
    )
  })
}

/** 没有徽标时的占位文字：优先简称，其次名称，取前 3 个字符 */
export function allianceLogoInitials(entry: RawAllianceLogoEntry): string {
  const source = (entry.shortName || entry.name || "").trim()
  if (!source) return "?"
  return Array.from(source).slice(0, 3).join("").toUpperCase()
}

const BYTE_UNITS = ["B", "KB", "MB", "GB"] as const

/** 人类可读体积，例如 512 B / 48 KB / 1.3 MB */
export function formatAllianceLogoBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  const text = Number.isInteger(value)
    ? String(value)
    : value >= 10
      ? String(Math.round(value))
      : value.toFixed(1)
  return `${text} ${BYTE_UNITS[unit]}`
}

export function customAllianceLogoCount(list: RawAllianceLogoEntry[]): number {
  return list.filter((entry) => entry.custom).length
}
