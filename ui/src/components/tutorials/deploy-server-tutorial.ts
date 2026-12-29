/**
 * 「完整部署服务端」动画教程的数据模型与纯逻辑。
 *
 * 素材（tutorial.html + 7 个 SVG + manifest.json）原样放在
 * `ui/public/static/deploy-tutorial/`，由 Vite 拷进静态产物、随 Tauri 打包，
 * 运行时按 `base` 相对路径取。`tutorial.html` 以 `?controls=0`（纯画面）嵌进弹窗，
 * 由弹窗自己的控件通过 postMessage 驱动，两边状态实时同步。
 */

export interface TutorialSegment {
  index: number
  step: number | string
  key: string
  title: string
  dur: number
  rest: number
  file: string
}

export interface TutorialManifest {
  title: string
  totalDuration: number
  segments: TutorialSegment[]
}

export const TUTORIAL_DIR = "static/deploy-tutorial"

/** `base` 取 Vite 的 BASE_URL（`./`），拼出兼容 Vite dev 与 Tauri 打包页的相对地址。 */
export function tutorialAssetUrl(base: string, file: string): string {
  const prefix = base.endsWith("/") ? base : `${base}/`
  return `${prefix}${TUTORIAL_DIR}/${file.replace(/^\/+/, "")}`
}

/** 教程页地址；`step` 为数字（1..6）、`cover`、键名或 `all`（连播）；`bare` 隐藏页内控件。 */
export function tutorialPageUrl(
  base: string,
  step: number | string = 1,
  bare = false
): string {
  const url = tutorialAssetUrl(base, "tutorial.html")
  const params = new URLSearchParams()
  if (bare) params.set("controls", "0")
  const value = String(step).trim()
  if (value) params.set("step", value)
  const query = params.toString()
  return query ? `${url}?${query}` : url
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseSegment(raw: unknown, position: number): TutorialSegment {
  if (!isRecord(raw)) throw new Error("invalid segment")
  const { key, title, file, dur, rest, index, step } = raw
  if (typeof key !== "string" || !key) throw new Error("invalid segment key")
  if (typeof title !== "string" || !title) throw new Error("invalid segment title")
  if (typeof file !== "string" || !file) throw new Error("invalid segment file")
  if (typeof dur !== "number" || !Number.isFinite(dur) || dur <= 0) {
    throw new Error("invalid segment duration")
  }
  if (rest !== undefined && (typeof rest !== "number" || !Number.isFinite(rest) || rest < 0)) {
    throw new Error("invalid segment rest")
  }
  if (index !== undefined && (typeof index !== "number" || !Number.isInteger(index))) {
    throw new Error("invalid segment index")
  }
  if (step !== undefined && typeof step !== "number" && typeof step !== "string") {
    throw new Error("invalid segment step")
  }
  return {
    index: typeof index === "number" ? index : position,
    step: step ?? (typeof index === "number" ? index : position),
    key,
    title,
    dur,
    rest: typeof rest === "number" ? rest : 0,
    file,
  }
}

/** 校验并规整教程清单；结构不合格时抛错，由界面落到 error 态。 */
export function parseTutorialManifest(raw: unknown): TutorialManifest {
  if (!isRecord(raw)) throw new Error("invalid manifest")
  const { title, totalDuration, segments } = raw
  if (typeof title !== "string" || !title) throw new Error("invalid manifest title")
  if (typeof totalDuration !== "number" || !Number.isFinite(totalDuration) || totalDuration <= 0) {
    throw new Error("invalid manifest duration")
  }
  if (!Array.isArray(segments) || segments.length === 0) throw new Error("empty segments")
  return {
    title,
    totalDuration,
    segments: segments.map(parseSegment),
  }
}

/** 当前段在清单里的下标；匹配不到时退到封面（0）。 */
export function activeSegmentIndex(manifest: TutorialManifest, key: string): number {
  const index = manifest.segments.findIndex((segment) => segment.key === key)
  return index >= 0 ? index : 0
}
