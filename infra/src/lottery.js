/**
 * 春节抽奖转盘的服务端逻辑（奖品与权重和 ui/src/lib/lottery.ts 保持一致）。
 *
 * 抽奖结果必须由服务端决定：客户端只传设备标识和展示昵称，抽到什么由这里按权重算完落库。
 * 每台设备每个自然日（北京时间）限抽一次，唯一约束在 lottery_draws(device_id, day)。
 */
export const LOTTERY_PRIZES = [
  { id: "rich", label: "暴富体验", hint: "先体验一下财富自由的快乐，明年继续真香", weight: 1 },
  { id: "love", label: "脱单进度", hint: "月老正在加载 99%，预计明年准时到账", weight: 3 },
  { id: "koi", label: "锦鲤附体", hint: "好运已充满电，拼手气场合请随意使用", weight: 6 },
  { id: "fish", label: "摸鱼特权", hint: "今年允许合理摸鱼，工资照发不误", weight: 10 },
  { id: "hair", label: "发量稳固", hint: "头发和钱包一起稳住，一根都不能少", weight: 14 },
  { id: "food", label: "干饭自由", hint: "吃嘛嘛香不长肉，夜宵自动免单", weight: 8 },
  { id: "bed", label: "被窝自由", hint: "周末被窝自动续费，每天都能睡到自然醒", weight: 12 },
  { id: "wish", label: "万事顺遂", hint: "烦心事自动跳过，好消息自动续费", weight: 6 },
]

export const MAX_NICKNAME_LENGTH = 16
export const FEED_LIMIT = 20
export const MAX_DAILY_DRAWS = 3
export const JACKPOT_IDS = new Set(["rich", "love"])

const DEVICE_RE = /^[A-Za-z0-9_-]{8,64}$/

export function chinaDay(now = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(
    new Date(now)
  )
}

export function pickPrize(random = Math.random) {
  const total = LOTTERY_PRIZES.reduce((sum, prize) => sum + prize.weight, 0)
  let roll = random() * total
  for (const prize of LOTTERY_PRIZES) {
    roll -= prize.weight
    if (roll < 0) return prize
  }
  return LOTTERY_PRIZES[LOTTERY_PRIZES.length - 1]
}

/** 校验请求：设备标识只允许字母数字和 -_，昵称去掉首尾空白、最多 16 个字 */
export function validateDrawInput(input) {
  if (!input || typeof input !== "object") return { ok: false, reason: "请求体不是对象" }
  const deviceId = typeof input.deviceId === "string" ? input.deviceId.trim() : ""
  if (!DEVICE_RE.test(deviceId)) return { ok: false, reason: "deviceId 不合法" }
  const rawNickname = typeof input.nickname === "string" ? input.nickname.trim() : ""
  if (/[\u0000-\u001f\u007f]/.test(rawNickname)) return { ok: false, reason: "昵称包含非法字符" }
  if ([...rawNickname].length > MAX_NICKNAME_LENGTH) {
    return { ok: false, reason: `昵称最多 ${MAX_NICKNAME_LENGTH} 个字` }
  }
  const nickname = rawNickname || "匿名舰长"
  return { ok: true, deviceId, nickname }
}

export async function handleLotteryDraw(env, input, now = Date.now()) {
  const checked = validateDrawInput(input)
  if (!checked.ok) return { status: 400, body: checked }
  const day = chinaDay(now)

  const usedRow = await env.DB.prepare(
    `SELECT COUNT(*) AS used FROM lottery_draws WHERE device_id = ? AND day = ?`
  )
    .bind(checked.deviceId, day)
    .first()
  const used = Number(usedRow?.used ?? 0)
  if (used >= MAX_DAILY_DRAWS) {
    return {
      status: 429,
      body: {
        ok: false,
        reason: `今天 ${MAX_DAILY_DRAWS} 次抽奖机会已经用完，明天再来`,
        remaining: 0,
      },
    }
  }

  const prize = pickPrize()
  const inserted = await env.DB.prepare(
    `INSERT INTO lottery_draws (device_id, nickname, prize_id, prize_label, day, created_at)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM lottery_draws WHERE device_id = ? AND day = ?) < ?`
  )
    .bind(
      checked.deviceId,
      checked.nickname,
      prize.id,
      prize.label,
      day,
      now,
      checked.deviceId,
      day,
      MAX_DAILY_DRAWS
    )
    .run()
  if (Number(inserted?.meta?.changes ?? 0) !== 1) {
    return {
      status: 429,
      body: {
        ok: false,
        reason: `今天 ${MAX_DAILY_DRAWS} 次抽奖机会已经用完，明天再来`,
        remaining: 0,
      },
    }
  }
  const id = inserted?.meta?.last_row_id ?? null
  return {
    status: 200,
    body: {
      ok: true,
      id,
      prizeId: prize.id,
      label: prize.label,
      hint: prize.hint,
      jackpot: JACKPOT_IDS.has(prize.id),
      at: now,
      remaining: Math.max(0, MAX_DAILY_DRAWS - used - 1),
    },
  }
}

export async function handleLotteryStatus(env, deviceId, now = Date.now()) {
  const checked = validateDrawInput({ deviceId, nickname: "查询" })
  if (!checked.ok) return { status: 400, body: checked }
  const day = chinaDay(now)
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS used FROM lottery_draws WHERE device_id = ? AND day = ?`
  )
    .bind(checked.deviceId, day)
    .first()
  const used = Math.min(Number(row?.used ?? 0), MAX_DAILY_DRAWS)
  return {
    status: 200,
    body: { ok: true, used, remaining: MAX_DAILY_DRAWS - used, limit: MAX_DAILY_DRAWS },
  }
}

export async function handleLotteryFeed(env, limit = FEED_LIMIT) {
  const capped = Math.min(Math.max(1, Number(limit) || FEED_LIMIT), 50)
  const result = await env.DB.prepare(
    `SELECT id, nickname, prize_id AS prizeId, prize_label AS label, created_at AS at
       FROM lottery_draws ORDER BY created_at DESC LIMIT ?`
  )
    .bind(capped)
    .all()
  const items = (result?.results ?? []).map((row) => ({
    id: row.id,
    nickname: row.nickname,
    prizeId: row.prizeId,
    label: row.label,
    at: row.at,
    jackpot: JACKPOT_IDS.has(row.prizeId),
  }))
  return { ok: true, items }
}
