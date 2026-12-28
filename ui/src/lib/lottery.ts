/**
 * 春节抽奖转盘配置。
 * 奖项按权重抽取；改奖品只需改这里（label 是转盘扇区上的短名，hint 是结果弹层说明）。
 */
export interface LotteryPrize {
  id: string
  label: string
  hint: string
  weight: number
}

export const LOTTERY_PRIZES: LotteryPrize[] = [
  { id: "rich", label: "暴富体验", hint: "先体验一下财富自由的快乐，明年继续真香", weight: 1 },
  { id: "love", label: "脱单进度", hint: "月老正在加载 99%，预计明年准时到账", weight: 3 },
  { id: "koi", label: "锦鲤附体", hint: "好运已充满电，拼手气场合请随意使用", weight: 6 },
  { id: "fish", label: "摸鱼特权", hint: "今年允许合理摸鱼，工资照发不误", weight: 10 },
  { id: "hair", label: "发量稳固", hint: "头发和钱包一起稳住，一根都不能少", weight: 14 },
  { id: "food", label: "干饭自由", hint: "吃嘛嘛香不长肉，夜宵自动免单", weight: 8 },
  { id: "bed", label: "被窝自由", hint: "周末被窝自动续费，每天都能睡到自然醒", weight: 12 },
  { id: "wish", label: "万事顺遂", hint: "烦心事自动跳过，好消息自动续费", weight: 6 },
]

export function pickPrizeIndex(
  prizes: LotteryPrize[],
  random: () => number = Math.random
): number {
  if (prizes.length === 0) return -1
  const total = prizes.reduce((sum, prize) => sum + Math.max(0, prize.weight), 0)
  if (total <= 0) return Math.floor(random() * prizes.length) % prizes.length
  let roll = random() * total
  for (let i = 0; i < prizes.length; i++) {
    roll -= Math.max(0, prizes[i].weight)
    if (roll < 0) return i
  }
  return prizes.length - 1
}

/* ------------------------------ 公共抽奖服务 ------------------------------ */

export const LOTTERY_API_BASE = "https://evejs.5318.cm/lottery"
const DEVICE_KEY = "evejs_lottery_device"
const NICKNAME_KEY = "evejs_lottery_nickname"

export interface LotteryDrawReply {
  ok: boolean
  id?: number | string
  prizeId?: string
  label?: string
  hint?: string
  jackpot?: boolean
  at?: number
  reason?: string
  remaining?: number
  existing?: {
    id: number | string
    nickname: string
    prizeId: string
    label: string
    at: number
  }
}

export interface LotteryFeedItem {
  id: number | string
  nickname: string
  prizeId: string
  label: string
  at: number
  jackpot?: boolean
}

export function getLotteryDeviceId(): string {
  try {
    const stored = window.localStorage.getItem(DEVICE_KEY)
    if (stored && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) return stored
    const fresh =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID().replace(/-/g, "")
        : `dev${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
    window.localStorage.setItem(DEVICE_KEY, fresh)
    return fresh
  } catch {
    return `dev${Date.now().toString(36)}`
  }
}

export function readLotteryNickname(): string {
  try {
    return window.localStorage.getItem(NICKNAME_KEY) ?? ""
  } catch {
    return ""
  }
}

export function writeLotteryNickname(nickname: string): void {
  try {
    window.localStorage.setItem(NICKNAME_KEY, nickname)
  } catch {
    /* 隐私模式写不进去就只在本次会话生效 */
  }
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, ms = 6000) {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), ms)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    window.clearTimeout(timer)
  }
}

export async function requestLotteryDraw(
  deviceId: string,
  nickname: string
): Promise<LotteryDrawReply> {
  const response = await fetchWithTimeout(`${LOTTERY_API_BASE}/draw`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceId, nickname }),
  })
  const body = (await response.json()) as LotteryDrawReply
  return body
}

export async function requestLotteryFeed(): Promise<LotteryFeedItem[]> {
  const response = await fetchWithTimeout(`${LOTTERY_API_BASE}/feed?limit=20`, {
    method: "GET",
  })
  const body = (await response.json()) as { ok?: boolean; items?: LotteryFeedItem[] }
  return Array.isArray(body.items) ? body.items : []
}

export async function requestLotteryStatus(deviceId: string): Promise<number | null> {
  const response = await fetchWithTimeout(
    `${LOTTERY_API_BASE}/status?deviceId=${encodeURIComponent(deviceId)}`,
    { method: "GET" }
  )
  const body = (await response.json()) as { ok?: boolean; remaining?: number }
  return typeof body.remaining === "number" ? body.remaining : null
}
