import { describe, expect, it } from "vitest"

import type { RawAllianceLogoEntry } from "./ipc"
import {
  allianceLogoInitials,
  allianceLogoStatus,
  customAllianceLogoCount,
  filterAllianceLogos,
  formatAllianceLogoBytes,
} from "./alliance-logo-model"

function entry(partial: Partial<RawAllianceLogoEntry>): RawAllianceLogoEntry {
  return {
    id: "99000000",
    name: "Elysian",
    shortName: "ELYSI",
    custom: false,
    preview: null,
    sizeBytes: 0,
    updatedAt: null,
    ...partial,
  }
}

describe("alliance-logo-model", () => {
  it("按名称 / 简称 / ID 过滤，大小写不敏感", () => {
    const list = [
      entry({ id: "99000000", name: "Elysian", shortName: "ELYSI" }),
      entry({ id: "99000001", name: "Test Alliance", shortName: "TEST" }),
    ]
    expect(filterAllianceLogos(list, "")).toHaveLength(2)
    expect(filterAllianceLogos(list, "elys")).toHaveLength(1)
    expect(filterAllianceLogos(list, "TEST")).toHaveLength(1)
    expect(filterAllianceLogos(list, "99000001")).toHaveLength(1)
    expect(filterAllianceLogos(list, "nope")).toHaveLength(0)
  })

  it("状态优先级：自定义 > 默认预览 > 无", () => {
    expect(allianceLogoStatus(entry({ custom: true, preview: "data:image/png;base64,x" }))).toBe("custom")
    expect(allianceLogoStatus(entry({ custom: false, preview: "data:image/png;base64,x" }))).toBe("default")
    expect(allianceLogoStatus(entry({ custom: false, preview: null }))).toBe("none")
  })

  it("占位文字优先简称并截断到 3 个字符", () => {
    expect(allianceLogoInitials(entry({ shortName: "ELYSI", name: "Elysian" }))).toBe("ELY")
    expect(allianceLogoInitials(entry({ shortName: "", name: "Elysian" }))).toBe("ELY")
    expect(allianceLogoInitials(entry({ shortName: "", name: "" }))).toBe("?")
  })

  it("体积换算与自定义计数", () => {
    expect(formatAllianceLogoBytes(0)).toBe("0 B")
    expect(formatAllianceLogoBytes(512)).toBe("512 B")
    expect(formatAllianceLogoBytes(1536)).toBe("1.5 KB")
    expect(formatAllianceLogoBytes(2 * 1024 * 1024)).toBe("2 MB")
    expect(
      customAllianceLogoCount([entry({ custom: true }), entry({ custom: false }), entry({ custom: true })])
    ).toBe(2)
  })
})
