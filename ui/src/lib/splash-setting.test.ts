import { describe, expect, it } from "vitest"

import { SPLASH_ENABLED_KEY, readSplashEnabled, writeSplashEnabled } from "@/lib/splash-setting"
import { fakeStorage, throwingStorage } from "@/test/fake-storage"

describe("启动器启动动画开关（localStorage）", () => {
  it("没存过默认开启，写 0 后关闭，写 1 后开启", () => {
    const store = fakeStorage()
    expect(readSplashEnabled(store)).toBe(true)

    writeSplashEnabled(false, store)
    expect(store.dump()[SPLASH_ENABLED_KEY]).toBe("0")
    expect(readSplashEnabled(store)).toBe(false)

    writeSplashEnabled(true, store)
    expect(store.dump()[SPLASH_ENABLED_KEY]).toBe("1")
    expect(readSplashEnabled(store)).toBe(true)
  })

  it("拿不到 localStorage 时按默认开启处理，写失败不抛", () => {
    expect(readSplashEnabled(throwingStorage)).toBe(true)
    expect(() => writeSplashEnabled(false, throwingStorage)).not.toThrow()
    expect(readSplashEnabled(null)).toBe(true)
    expect(() => writeSplashEnabled(false, null)).not.toThrow()
  })
})
