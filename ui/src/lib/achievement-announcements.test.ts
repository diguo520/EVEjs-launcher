import { describe, expect, it } from "vitest"

import {
  announcementAuthorName,
  announcementItemKey,
  announcementReportAuthor,
  nextAnnouncements,
  parseAnnouncements,
  sanitizeAnnouncementName,
  selfAnnouncementKey,
  xmppAnnouncementText,
  type AchievementAnnouncement,
} from "@/lib/achievement-announcements"

const item = (
  authorId: string,
  achievementId: string,
  at: number
): AchievementAnnouncement => ({
  authorId,
  achievementId,
  achievementName: "烟花鉴赏家",
  at,
})

describe("achievement announcements", () => {
  it("parses verified feed payloads and ignores malformed entries", () => {
    const items = parseAnnouncements({
      ok: true,
      payload: {
        items: [
          { authorId: "au-1", achievementId: "kill_5k", achievementName: "烟花鉴赏家", at: 1 },
          { authorId: "au-1", achievementId: "" },
          null,
        ],
      },
    })
    expect(items).toHaveLength(1)
    expect(parseAnnouncements({ ok: false })).toEqual([])
    expect(sanitizeAnnouncementName("<script>/evil\n" + "x".repeat(80))).toBe("script/evil" + "x".repeat(29))
    expect(parseAnnouncements({ payload: { items: [{ authorId: "a", achievementId: "k", achievementName: "/shutdown" }] } })).toEqual([])
  })

  it("formats game chat text with the author signature and achievement name", () => {
    expect(xmppAnnouncementText("影歌", "烟花鉴赏家")).toBe("影歌 获得了成就：烟花鉴赏家")
    expect(xmppAnnouncementText(undefined, "烟花鉴赏家")).toBe("指挥官 获得了成就：烟花鉴赏家")
  })

  it("uses the identity signature and falls back when it is unset", () => {
    expect(announcementAuthorName("影歌")).toBe("影歌")
    expect(announcementAuthorName("")).toBe("指挥官")
    expect(announcementAuthorName("指挥官")).toBe("指挥官")
    expect(announcementReportAuthor("影歌")).toBe("影歌")
    expect(announcementReportAuthor("")).toBeUndefined()
    expect(announcementReportAuthor("指挥官")).toBeUndefined()
  })

  it("reminds each announcement once and skips the one we reported ourselves", () => {
    const first = item("au-2", "kill_5k", 100)
    const own = item("au-1", "kill_5k", 200)
    const seen = [selfAnnouncementKey("au-1", "kill_5k")]
    const result = nextAnnouncements([own, first], seen)
    expect(result.fresh.map(announcementItemKey)).toEqual([announcementItemKey(first)])
    expect(result.seen).toContain(announcementItemKey(own))
    expect(result.seen).toContain(selfAnnouncementKey("au-1", "kill_5k"))
    const again = nextAnnouncements([own, first], result.seen)
    expect(again.fresh).toHaveLength(0)
  })
})
