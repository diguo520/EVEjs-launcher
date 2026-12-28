import { describe, expect, it } from "vitest"

import {
  SPRING_FESTIVAL_END_MS,
  SPRING_FESTIVAL_START_MS,
  isSpringFestivalActive,
} from "./spring-festival"

describe("春节皮肤开放时间", () => {
  it("2 月 3 日北京时间零点前不显示", () => {
    expect(isSpringFestivalActive(SPRING_FESTIVAL_START_MS - 1, "")).toBe(false)
  })

  it("2 月 3 日零点到 2 月 14 日零点之间显示", () => {
    expect(isSpringFestivalActive(SPRING_FESTIVAL_START_MS, "")).toBe(true)
    expect(isSpringFestivalActive(SPRING_FESTIVAL_END_MS - 1, "")).toBe(true)
  })

  it("2 月 14 日零点起截止", () => {
    expect(isSpringFestivalActive(SPRING_FESTIVAL_END_MS, "")).toBe(false)
  })

  it("支持 URL 预览覆盖", () => {
    expect(isSpringFestivalActive(0, "?festival=1")).toBe(true)
    expect(isSpringFestivalActive(SPRING_FESTIVAL_START_MS + 1000, "?festival=0")).toBe(false)
  })
})
