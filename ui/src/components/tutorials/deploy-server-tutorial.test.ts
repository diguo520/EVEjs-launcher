import { describe, expect, it } from "vitest"

import {
  TUTORIAL_DIR,
  parseTutorialManifest,
  tutorialAssetUrl,
  tutorialPageUrl,
} from "./deploy-server-tutorial"

/** 运行时从 ui/public 静态目录读取，验证随包的素材与清单对得上。 */
const assets = import.meta.glob("../../../public/static/deploy-tutorial/*", {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>

function asset(name: string): string | undefined {
  const suffix = `/${TUTORIAL_DIR}/${name}`
  const key = Object.keys(assets).find((item) => item.replace(/\\/g, "/").endsWith(suffix))
  return key ? assets[key] : undefined
}

describe("部署教程素材", () => {
  it("随包的 manifest.json 可解析，且每段的 SVG 与教程页都在同目录", () => {
    const raw = asset("manifest.json")
    expect(raw).toBeTruthy()
    const manifest = parseTutorialManifest(JSON.parse(raw as string))
    expect(manifest.segments).toHaveLength(7)
    expect(manifest.segments[0].key).toBe("cover")
    expect(manifest.segments[1].step).toBe(1)
    expect(asset("tutorial.html")).toBeTruthy()
    for (const segment of manifest.segments) {
      expect(asset(segment.file), segment.file).toBeTruthy()
    }
  })

  it("不合格的清单直接抛错（界面据此显示 error 态）", () => {
    expect(() => parseTutorialManifest(null)).toThrow()
    expect(() => parseTutorialManifest({ title: "x" })).toThrow()
    expect(() =>
      parseTutorialManifest({
        title: "x",
        totalDuration: 1,
        segments: [],
      })
    ).toThrow()
    expect(() =>
      parseTutorialManifest({
        title: "x",
        totalDuration: 1,
        segments: [{ key: "a", title: "a", file: "a.svg", dur: 0 }],
      })
    ).toThrow()
  })

  it("资源路径按 base 相对拼接，教程页带 step 参数", () => {
    expect(tutorialAssetUrl("./", "cover.svg")).toBe("./static/deploy-tutorial/cover.svg")
    expect(tutorialAssetUrl("/", "/manifest.json")).toBe("/static/deploy-tutorial/manifest.json")
    expect(tutorialAssetUrl("./sub", "manifest.json")).toBe(
      "./sub/static/deploy-tutorial/manifest.json"
    )
    expect(tutorialPageUrl("./", 1)).toBe("./static/deploy-tutorial/tutorial.html?step=1")
    expect(tutorialPageUrl("./", "cover")).toBe("./static/deploy-tutorial/tutorial.html?step=cover")
    expect(tutorialPageUrl("./", "")).toBe("./static/deploy-tutorial/tutorial.html")
    expect(tutorialPageUrl("./", 1, true)).toBe(
      "./static/deploy-tutorial/tutorial.html?controls=0&step=1"
    )
  })
})
