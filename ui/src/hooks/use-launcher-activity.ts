import { useEffect, useMemo, useRef, useState } from "react"

/** 启动器里的用户动作统计：成就进度全部从这里来 */
export interface LauncherActivity {
  launcherSeconds: number
  gameSeconds: number
  serviceStarts: number
  activeDays: number
  streakDays: number
  nightFlag: number
  weekendFlag: number
  allServicesFlag: number
}

interface StoredActivity {
  launcherSeconds: number
  gameSeconds: number
  serviceStarts: number
  activeDates: string[]
  nightFlag: number
  weekendFlag: number
  allServicesFlag: number
  lastTick: number
}

export const ACTIVITY_STORAGE_KEY = "evejs-achievement-activity-v2"
const TICK_MS = 10_000
/** 单次补记上限：休眠 / 长时间挂起醒来后不把停机的几个小时算成在线 */
const MAX_TICK_SECONDS = 30

export function localDateKey(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

export function computeStreak(dates: string[], todayKey: string): number {
  const set = new Set(dates)
  const cursor = new Date(
    Number(todayKey.slice(0, 4)),
    Number(todayKey.slice(5, 7)) - 1,
    Number(todayKey.slice(8, 10))
  )
  if (!set.has(todayKey)) {
    cursor.setDate(cursor.getDate() - 1)
    if (!set.has(localDateKey(cursor))) return 0
  }
  let streak = 0
  while (set.has(localDateKey(cursor))) {
    streak += 1
    cursor.setDate(cursor.getDate() - 1)
  }
  return streak
}

function readStored(): StoredActivity {
  try {
    const raw = window.localStorage.getItem(ACTIVITY_STORAGE_KEY)
    if (!raw) throw new Error("empty")
    const parsed = JSON.parse(raw) as Partial<StoredActivity>
    const safe = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
    const dates = Array.isArray(parsed.activeDates)
      ? parsed.activeDates.filter((item): item is string => typeof item === "string")
      : []
    return {
      launcherSeconds: safe(parsed.launcherSeconds),
      gameSeconds: safe(parsed.gameSeconds),
      serviceStarts: safe(parsed.serviceStarts),
      activeDates: dates,
      nightFlag: safe(parsed.nightFlag),
      weekendFlag: safe(parsed.weekendFlag),
      allServicesFlag: safe(parsed.allServicesFlag),
      lastTick: safe(parsed.lastTick),
    }
  } catch {
    return {
      launcherSeconds: 0,
      gameSeconds: 0,
      serviceStarts: 0,
      activeDates: [],
      nightFlag: 0,
      weekendFlag: 0,
      allServicesFlag: 0,
      lastTick: 0,
    }
  }
}

function writeStored(value: StoredActivity): void {
  try {
    window.localStorage.setItem(ACTIVITY_STORAGE_KEY, JSON.stringify(value))
  } catch {
    /* 写不进去时本次会话仍按内存累加 */
  }
}

/** 读出来并补上今天的日期与时间相关标记 */
function normalizeStored(now: Date = new Date()): StoredActivity {
  const stored = readStored()
  const today = localDateKey(now)
  if (!stored.activeDates.includes(today)) {
    stored.activeDates = [...stored.activeDates, today].sort()
  }
  const hour = now.getHours()
  if (hour < 5) stored.nightFlag = 1
  const day = now.getDay()
  if (day === 0 || day === 6) stored.weekendFlag = 1
  return stored
}

function toActivity(stored: StoredActivity, now: Date = new Date()): LauncherActivity {
  const today = localDateKey(now)
  return {
    launcherSeconds: Math.floor(stored.launcherSeconds),
    gameSeconds: Math.floor(stored.gameSeconds),
    serviceStarts: Math.floor(stored.serviceStarts),
    activeDays: stored.activeDates.length,
    streakDays: computeStreak(stored.activeDates, today),
    nightFlag: stored.nightFlag,
    weekendFlag: stored.weekendFlag,
    allServicesFlag: stored.allServicesFlag,
  }
}

export interface UseLauncherActivityInput {
  mainServerRunning: boolean
  runningServiceIds: string[]
  allServicesRunning: boolean
}

/**
 * 在 App 顶层常驻，累计启动器使用时长、主服务器运行时长、服务启动次数、
 * 使用天数 / 连续天数、夜间与周末使用、四服务同时运行标记。
 */
export function useLauncherActivity(input: UseLauncherActivityInput): LauncherActivity {
  const [activity, setActivity] = useState<LauncherActivity>(() => toActivity(normalizeStored()))
  const runningRef = useRef(input.mainServerRunning)
  const allServicesRef = useRef(input.allServicesRunning)
  const previousRunningRef = useRef<Set<string> | null>(null)
  const runningKey = input.runningServiceIds.slice().sort().join("|")

  useEffect(() => {
    runningRef.current = input.mainServerRunning
  }, [input.mainServerRunning])

  useEffect(() => {
    allServicesRef.current = input.allServicesRunning
  }, [input.allServicesRunning])

  useEffect(() => {
    const stored = normalizeStored()
    stored.lastTick = Date.now()
    writeStored(stored)
    let last = Date.now()

    const tick = () => {
      const now = Date.now()
      const delta = Math.min(Math.max(now - last, 0), MAX_TICK_SECONDS * 1000) / 1000
      last = now
      if (delta <= 0) return
      const next = normalizeStored(new Date(now))
      next.launcherSeconds += delta
      if (runningRef.current) next.gameSeconds += delta
      if (allServicesRef.current) next.allServicesFlag = 1
      next.lastTick = now
      writeStored(next)
      setActivity(toActivity(next, new Date(now)))
    }

    const timer = window.setInterval(tick, TICK_MS)
    const onVisible = () => {
      last = Date.now()
    }
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [])

  useEffect(() => {
    const next = new Set(runningKey ? runningKey.split("|") : [])
    const previous = previousRunningRef.current
    previousRunningRef.current = next
    if (previous === null) return
    let started = 0
    for (const id of next) if (!previous.has(id)) started += 1
    if (started <= 0) return
    const stored = normalizeStored()
    stored.serviceStarts += started
    writeStored(stored)
    queueMicrotask(() => setActivity(toActivity(stored)))
  }, [runningKey])

  return useMemo(() => activity, [activity])
}
