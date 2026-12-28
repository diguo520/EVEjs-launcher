import assert from "node:assert/strict"
import test from "node:test"

import worker from "../src/index.js"
import { chinaDay, pickPrize, validateDrawInput } from "../src/lottery.js"

function lotteryEnv() {
  const rows = []
  const prepare = (sql) => {
    let args = []
    const statement = {
      bind: (...values) => {
        args = values
        return statement
      },
      first: async () => {
        if (sql.includes("SELECT COUNT(*) AS used")) {
          return {
            used: rows.filter((row) => row.device_id === args[0] && row.day === args[1]).length,
          }
        }
        if (sql.includes("FROM lottery_draws WHERE device_id")) {
          return rows.find((row) => row.device_id === args[0] && row.day === args[1]) ?? null
        }
        return null
      },
      all: async () => {
        if (sql.includes("FROM lottery_draws ORDER BY")) {
          return {
            results: rows
              .slice()
              .sort((a, b) => b.created_at - a.created_at)
              .slice(0, Number(args[0]) || 20)
              .map((row) => ({
                id: row.id,
                nickname: row.nickname,
                prizeId: row.prize_id,
                label: row.prize_label,
                at: row.created_at,
              })),
          }
        }
        return { results: [] }
      },
      run: async () => {
        if (sql.includes("INSERT INTO lottery_draws")) {
          const [device_id, nickname, prize_id, prize_label, day, created_at] = args
          if (sql.includes("WHERE (SELECT COUNT(*) FROM lottery_draws")) {
            const used = rows.filter((row) => row.device_id === device_id && row.day === day).length
            const limit = Number(args[8])
            if (used >= limit) return { success: true, meta: { changes: 0 } }
          }
          rows.push({
            id: rows.length + 1,
            device_id,
            nickname,
            prize_id,
            prize_label,
            day,
            created_at,
          })
          return { success: true, meta: { last_row_id: rows.length, changes: 1 } }
        }
        return { success: true }
      },
    }
    return statement
  }
  return { DB: { prepare }, rows }
}

const ctxSpy = () => ({ waitUntil() {}, passThroughOnException() {} })

test("抽奖入参校验：设备号 / 昵称长度", () => {
  assert.equal(validateDrawInput({ deviceId: "short", nickname: "小明" }).ok, false)
  assert.equal(
    validateDrawInput({ deviceId: "device-12345678", nickname: "一二三四五六七八九十一二三四五六七" }).ok,
    false
  )
  const ok = validateDrawInput({ deviceId: "device-12345678", nickname: "  小明  " })
  assert.equal(ok.ok, true)
  assert.equal(ok.nickname, "小明")
  assert.equal(validateDrawInput({ deviceId: "device-12345678", nickname: "   " }).nickname, "匿名舰长")
})

test("按权重抽奖与北京时间日期", () => {
  assert.equal(pickPrize(() => 0).id, "rich")
  assert.equal(pickPrize(() => 0.9999).id, "wish")
  assert.equal(chinaDay(Date.UTC(2026, 11, 28, 16, 30)), "2026-12-29")
})

test("POST /lottery/draw 每天可抽 3 次，第 4 次返回 429；feed / status 可读", async () => {
  const env = lotteryEnv()
  for (let i = 1; i <= 3; i++) {
    const response = await worker.fetch(
      new Request("https://evejs.5318.cm/lottery/draw", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceId: "device-12345678", nickname: "小明" }),
      }),
      env,
      ctxSpy()
    )
    assert.equal(response.status, 200)
    const draw = await response.json()
    assert.equal(draw.ok, true)
    assert.equal(draw.remaining, 3 - i)
  }
  const fourth = await worker.fetch(
    new Request("https://evejs.5318.cm/lottery/draw", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "device-12345678", nickname: "小明" }),
    }),
    env,
    ctxSpy()
  )
  assert.equal(fourth.status, 429)

  const status = await worker.fetch(
    new Request("https://evejs.5318.cm/lottery/status?deviceId=device-12345678"),
    env,
    ctxSpy()
  )
  const statusBody = await status.json()
  assert.equal(statusBody.remaining, 0)
  assert.equal(statusBody.limit, 3)

  const feed = await worker.fetch(
    new Request("https://evejs.5318.cm/lottery/feed"),
    env,
    ctxSpy()
  )
  assert.equal(feed.status, 200)
  const body = await feed.json()
  assert.equal(body.items.length, 3)
  assert.equal(body.items[0].nickname, "小明")
  assert.equal(feed.headers.get("access-control-allow-origin"), "*")
})

test("OPTIONS 预检返回 204 + CORS", async () => {
  const response = await worker.fetch(
    new Request("https://evejs.5318.cm/lottery/draw", { method: "OPTIONS" }),
    lotteryEnv(),
    ctxSpy()
  )
  assert.equal(response.status, 204)
  assert.equal(response.headers.get("access-control-allow-origin"), "*")
})
