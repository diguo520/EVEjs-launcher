import { useCallback, useEffect, useRef, useState } from "react"
import { Gift, Sparkles, X } from "lucide-react"

import {
  LOTTERY_PRIZES,
  getLotteryDeviceId,
  pickPrizeIndex,
  readLotteryNickname,
  requestLotteryDraw,
  requestLotteryFeed,
  requestLotteryStatus,
  writeLotteryNickname,
  type LotteryPrize,
} from "@/lib/lottery"
import { SkinFlower } from "@/components/shell/skin-ornaments"

const CX = 210
const CY = 210
const RAD = 200
const SEG = 360 / LOTTERY_PRIZES.length
const SPIN_MS = 4600
const RED_FILLS = ["#8f1418", "#a81a1e"]
const GOLD_FILLS = ["#f3c66a", "#e7b152"]

function polar(angle: number, radius = RAD): [number, number] {
  const rad = ((angle - 90) * Math.PI) / 180
  return [CX + Math.cos(rad) * radius, CY + Math.sin(rad) * radius]
}

function wedgePath(start: number, end: number): string {
  const [x0, y0] = polar(start)
  const [x1, y1] = polar(end)
  const largeArc = end - start > 180 ? 1 : 0
  return `M ${x0} ${y0} A ${RAD} ${RAD} 0 ${largeArc} 1 ${x1} ${y1} L ${CX} ${CY} Z`
}

function WheelArt() {
  return (
    <svg viewBox="0 0 420 420" className="size-full drop-shadow-[0_18px_38px_rgba(0,0,0,0.45)]">
      <defs>
        <linearGradient id="lotteryRim" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#fff0bf" />
          <stop offset="0.45" stopColor="#e9bd63" />
          <stop offset="1" stopColor="#a87426" />
        </linearGradient>
        <radialGradient id="lotteryHub" cx="38%" cy="30%" r="75%">
          <stop offset="0" stopColor="#fff3c8" />
          <stop offset="0.5" stopColor="#efc46b" />
          <stop offset="1" stopColor="#bd8832" />
        </radialGradient>
      </defs>

      {/* 外圈金边 */}
      <circle cx={CX} cy={CY} r={RAD + 10} fill="#5c0e12" stroke="url(#lotteryRim)" strokeWidth="9" />
      <circle cx={CX} cy={CY} r={RAD + 2} fill="#3f080b" />

      {/* 扇区 */}
      {LOTTERY_PRIZES.map((prize, i) => {
        const start = i * SEG
        const end = start + SEG
        const gold = i % 2 === 1
        const fill = gold ? GOLD_FILLS[i % 2] : RED_FILLS[i % 2]
        const center = start + SEG / 2
        return (
          <g key={prize.id}>
            <path d={wedgePath(start, end)} fill={fill} stroke="#f3d58e" strokeOpacity="0.55" strokeWidth="1.4" />
            <g transform={`rotate(${center} ${CX} ${CY})`}>
              <text
                x={CX}
                y={CY - 132}
                textAnchor="middle"
                dominantBaseline="middle"
                fontSize="21"
                fontWeight="700"
                letterSpacing="1"
                fill={gold ? "#6b1010" : "#ffe6a8"}
                style={{ fontFamily: "var(--font-body)" }}
              >
                {prize.label}
              </text>
              <text
                x={CX}
                y={CY - 106}
                textAnchor="middle"
                dominantBaseline="middle"
                fontSize="9"
                letterSpacing="1.6"
                fill={gold ? "#8a5a1c" : "#f3d58e"}
                opacity="0.8"
              >
                {`0${i + 1}`}
              </text>
            </g>
          </g>
        )
      })}

      {/* 分隔处的小金珠 */}
      {LOTTERY_PRIZES.map((prize, i) => {
        const [x, y] = polar(i * SEG, RAD + 4)
        return <circle key={prize.id} cx={x} cy={y} r="5" fill="url(#lotteryRim)" stroke="#7c1114" strokeWidth="1.5" />
      })}

      {/* 内圈装饰 */}
      <circle cx={CX} cy={CY} r="92" fill="none" stroke="#f3d58e" strokeOpacity="0.4" strokeWidth="1.5" strokeDasharray="3 7" />
      <circle cx={CX} cy={CY} r="78" fill="url(#lotteryHub)" stroke="#8a5a1c" strokeWidth="2" />
      <circle cx={CX} cy={CY} r="68" fill="none" stroke="#fff2c8" strokeOpacity="0.65" strokeWidth="1.4" />
    </svg>
  )
}

/** 顶部指针 */
function Pointer() {
  return (
    <svg
      viewBox="0 0 64 78"
      className="pointer-events-none absolute left-1/2 top-[-16px] z-10 h-[78px] w-[64px] -translate-x-1/2 drop-shadow-[0_5px_8px_rgba(0,0,0,0.45)]"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="lotteryPointer" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#fff2c4" />
          <stop offset="0.5" stopColor="#efc46b" />
          <stop offset="1" stopColor="#b5802c" />
        </linearGradient>
      </defs>
      <path d="M32 76 L8 22 C8 10 18 6 32 6 C46 6 56 10 56 22 Z" fill="url(#lotteryPointer)" stroke="#7c1114" strokeWidth="3" />
      <circle cx="32" cy="26" r="11" fill="#a8171b" stroke="#f6d998" strokeWidth="2.5" />
      <circle cx="32" cy="26" r="3.2" fill="#ffe9b0" />
    </svg>
  )
}

type ModalPhase = "in" | "idle" | "out"

function LotteryModal({
  phase,
  deviceId,
  refreshKey,
  nickname,
  anonymousName,
  onNicknameChange,
  onMinimize,
  onEntered,
  onResult,
}: {
  phase: ModalPhase
  deviceId: string
  refreshKey: number
  nickname: string
  anonymousName: string
  onNicknameChange: (value: string) => void
  onMinimize: () => void
  onEntered: () => void
  onResult?: (prize: LotteryPrize, info: { id?: number | string; jackpot: boolean }) => void
}) {
  const [rotation, setRotation] = useState(0)
  const [spinning, setSpinning] = useState(false)
  const [result, setResult] = useState<LotteryPrize | null>(null)
  const [notice, setNotice] = useState("")
  const [remaining, setRemaining] = useState<number | null>(null)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    let cancelled = false
    void requestLotteryStatus(deviceId)
      .then((left) => {
        if (!cancelled && typeof left === "number") setRemaining(left)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [deviceId, refreshKey])

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    },
    []
  )

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onMinimize()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onMinimize])

  async function spin() {
    if (spinning) return
    setResult(null)
    setNotice("")
    setSpinning(true)

    let prize: LotteryPrize | null = null
    let serverId: number | string | undefined
    try {
      const reply = await requestLotteryDraw(deviceId, nickname.trim() || anonymousName)
      if (typeof reply.remaining === "number") setRemaining(reply.remaining)
      if (reply.ok && reply.prizeId) {
        prize =
          LOTTERY_PRIZES.find((item) => item.id === reply.prizeId) ??
          LOTTERY_PRIZES[pickPrizeIndex(LOTTERY_PRIZES)]
        serverId = reply.id
      } else {
        setSpinning(false)
        setNotice(reply.reason ?? "活动服务暂时不可用，请稍后再试")
        return
      }
    } catch {
      // 服务未部署或网络不可达时，预览阶段仍允许本地滚动；服务上线后以服务端结果为准
      prize = LOTTERY_PRIZES[pickPrizeIndex(LOTTERY_PRIZES)]
      setNotice("离线模式：结果未同步到公共播报")
    }

    if (!prize) {
      setSpinning(false)
      return
    }
    const index = LOTTERY_PRIZES.findIndex((item) => item.id === prize.id)
    const segmentCenter = index * SEG + SEG / 2
    const targetMod = ((-segmentCenter % 360) + 360) % 360
    const currentMod = ((rotation % 360) + 360) % 360
    let delta = targetMod - currentMod
    if (delta < 0) delta += 360
    const turns = 6 + Math.floor(Math.random() * 2)
    setRotation(rotation + turns * 360 + delta)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      setSpinning(false)
      setResult(prize)
      onResult?.(prize, {
        id: serverId,
        jackpot: prize.id === "rich" || prize.id === "love",
      })
    }, SPIN_MS)
  }

  return (
    <div
      className={`fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[3px] ${
        phase === "in" ? "lottery-backdrop-in" : phase === "out" ? "lottery-backdrop-out" : ""
      }`}
      onClick={onMinimize}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="新春抽奖转盘"
        className={`relative flex w-full max-w-[620px] flex-col items-center overflow-hidden rounded-2xl border border-[#e8bd57]/75 bg-[#4a0c11]/95 px-6 pb-5 pt-5 shadow-[0_24px_80px_rgba(0,0,0,0.6),inset_0_0_0_1px_rgba(255,226,160,0.16)] ${
          phase === "in" ? "lottery-dialog-in" : phase === "out" ? "lottery-dialog-out" : ""
        }`}
        onClick={(event) => event.stopPropagation()}
        onAnimationEnd={(event) => {
          if (event.target !== event.currentTarget) return
          if (phase === "in") onEntered()
        }}
      >
        <button
          type="button"
          onClick={onMinimize}
          aria-label="关闭抽奖转盘"
          className="absolute right-3 top-3 grid size-8 place-items-center rounded-full border border-[#e8bd57]/50 text-[#f6d998] transition-colors hover:bg-[#e8bd57]/15 hover:text-[#fff3cf]"
        >
          <X className="size-4" />
        </button>

        <div className="flex items-center gap-2 text-[#f8d88f]">
          <Sparkles className="size-4" />
          <span className="text-[11px] font-semibold tracking-[0.28em]">2027 羊年春节活动</span>
          <Sparkles className="size-4" />
        </div>
        <h2 className="mt-1 text-[24px] font-bold tracking-wide text-[#fff0c2]">
          新春抽奖 · 转出好运气
        </h2>
        <p className="mt-1 text-[12px] text-[#ead5b8]/80">
          点击中间金色按钮抽奖，关闭后可在左下角重新打开
        </p>

        <label className="mt-3 flex w-full max-w-[360px] items-center gap-2 text-[11px] text-[#f0cf85]">
          <span className="shrink-0 tracking-wider">展示昵称</span>
          <input
            value={nickname}
            onChange={(event) => onNicknameChange(event.target.value)}
            maxLength={16}
            placeholder={anonymousName}
            className="h-7 min-w-0 flex-1 rounded-md border border-[#e8bd57]/50 bg-[#3f0a0e]/70 px-2 text-[12px] text-[#fff0c2] outline-none placeholder:text-[#ead5b8]/40 focus:border-[#f3d58e]"
          />
        </label>
        <div className="relative mt-2 aspect-square w-[min(52vh,450px)] max-w-full">
          <Pointer />
          <div className="absolute inset-0 overflow-hidden rounded-full">
            <div
              className="size-full will-change-transform"
              style={{
                transform: `rotate(${rotation}deg)`,
                transition: `transform ${SPIN_MS}ms cubic-bezier(0.12, 0.8, 0.16, 1)`,
              }}
            >
              <WheelArt />
            </div>
          </div>

          <button
            type="button"
            onClick={spin}
            disabled={spinning || (remaining !== null && remaining <= 0)}
            aria-label="开始抽奖"
            className="absolute left-1/2 top-1/2 grid size-[27%] -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border-2 border-[#fff0c2]/85 bg-[radial-gradient(circle_at_35%_30%,#fff3c8_0%,#efc46b_50%,#bd8832_100%)] text-[#6b1010] shadow-[0_6px_18px_rgba(0,0,0,0.45),inset_0_2px_0_rgba(255,255,255,0.55)] transition-transform hover:scale-[1.04] active:scale-[0.98] disabled:cursor-wait disabled:hover:scale-100"
          >
            <span className="flex flex-col items-center leading-none">
              <Gift className="mb-1 size-5" />
              <span className="text-[19px] font-black tracking-widest">{spinning ? "转动中" : "好运来"}</span>
              <span className="mt-1 text-[10px] font-semibold tracking-[0.12em] opacity-75">
                {remaining !== null
                  ? remaining > 0
                    ? `今日剩 ${remaining} 次`
                    : "今日已抽完"
                  : "LUCKY DRAW"}
              </span>
            </span>
          </button>
        </div>

        <div
          aria-live="polite"
          className={`mt-4 min-h-[64px] w-full max-w-[460px] rounded-xl border px-5 py-3 text-center transition-all ${
            result
              ? "border-[#f3d58e]/70 bg-[#6a1418]/85 shadow-[0_0_28px_rgba(243,197,106,0.16)]"
              : "border-dashed border-[#e8bd57]/30 bg-transparent"
          }`}
        >
          {result ? (
            <>
              <div className="text-[12px] tracking-[0.2em] text-[#f0cf85]">恭喜抽中</div>
              <div className="mt-0.5 text-[22px] font-bold text-[#fff2c8]">{result.label}</div>
              <div className="mt-0.5 text-[12px] text-[#ead5b8]/85">{result.hint}</div>
              {notice ? (
                <div className="mt-1 text-[10px] text-[#f0cf85]/75">{notice}</div>
              ) : null}
            </>
          ) : (
            <div className="flex h-[44px] items-center justify-center text-[12px] text-[#f6d998]/70">
              {spinning
                ? "转盘正在转动，看看今天的手气……"
                : notice || "奖品已就位，试试今年的第一份好运"}
            </div>
          )}
        </div>

        <div className="mt-3 text-[10px] tracking-[0.16em] text-[#ead5b8]/45">
          EVEJS 新春抽奖 · 好运常在
        </div>
      </div>
    </div>
  )
}

/** 左下角收起后的入口：直接复用年轮装饰，点一下放大成抽奖转盘 */
function MiniWheelButton({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label="打开新春抽奖转盘"
      title="新春抽奖"
      className="lottery-mini-float group fixed bottom-[34px] left-[72px] z-[55] grid size-16 place-items-center rounded-full border-2 border-[#f3d58e] bg-[#5a1014]/70 shadow-[0_8px_22px_rgba(0,0,0,0.45),0_0_18px_rgba(243,197,106,0.35)] backdrop-blur-sm transition-transform hover:scale-105 active:scale-95"
    >
      <SkinFlower className="absolute inset-[3px] drop-shadow-[0_2px_6px_rgba(0,0,0,0.45)]" />
      <span className="relative grid size-6 place-items-center rounded-full border border-[#fff0c2]/85 bg-[radial-gradient(circle_at_35%_30%,#fff3c8,#efc46b_55%,#bd8832)] text-[12px] font-black leading-none text-[#6b1010] shadow-inner">
        抽
      </span>
    </button>
  )
}

interface DanmakuBullet {
  id: number
  nickname: string
  prize: string
  jackpot: boolean
  self: boolean
  lane: number
  duration: number
}

const DEMO_FEED: Array<{ nickname: string; prize: string; jackpot?: boolean }> = [
  { nickname: "匿名舰长#0427", prize: "锦鲤附体" },
  { nickname: "匿名舰长#1839", prize: "发量稳固" },
  { nickname: "匿名舰长#7721", prize: "被窝自由" },
  { nickname: "匿名舰长#9056", prize: "暴富体验", jackpot: true },
  { nickname: "匿名舰长#3148", prize: "干饭自由" },
  { nickname: "匿名舰长#5290", prize: "脱单进度" },
  { nickname: "匿名舰长#6612", prize: "摸鱼特权" },
  { nickname: "匿名舰长#8843", prize: "万事顺遂" },
]

const DANMAKU_LANES = [10, 20, 30, 40, 52, 64, 74]

function LotteryDanmaku({
  bullets,
  onDone,
}: {
  bullets: DanmakuBullet[]
  onDone: (id: number) => void
}) {
  return (
    <div
      className="pointer-events-none fixed inset-0 z-[70] select-none overflow-hidden"
      aria-hidden="true"
    >
      {bullets.map((bullet) => (
        <div
          key={bullet.id}
          className={`lottery-danmaku ${
            bullet.jackpot
              ? "border-[#ffe9a8] bg-[#a8171b]/90 text-[#fff2c8] shadow-[0_0_20px_rgba(255,214,120,0.45)]"
              : bullet.self
                ? "border-[#f3d58e] bg-[#6a1418]/88 text-[#fff0c2] shadow-[0_0_16px_rgba(243,197,106,0.35)]"
                : "border-[#e8bd57]/55 bg-[#3f0a0e]/80 text-[#f7e2bd]"
          } flex items-center gap-2 whitespace-nowrap rounded-full border px-4 py-1.5 text-[13px] backdrop-blur-[2px]`}
          style={{
            top: `${bullet.lane}%`,
            animationDuration: `${bullet.duration}s`,
          }}
          onAnimationEnd={() => onDone(bullet.id)}
        >
          <Sparkles
            className={`size-3.5 shrink-0 ${bullet.jackpot ? "text-[#ffe9a8]" : "text-[#f3c66a]"}`}
          />
          <span className="font-semibold">
            {bullet.self ? "你" : bullet.nickname}
          </span>
          <span className="opacity-75">抽中了</span>
          <span className={`font-bold ${bullet.jackpot ? "text-[#ffe9a8]" : "text-[#f8d88f]"}`}>
            {bullet.prize}
          </span>
          {bullet.jackpot ? (
            <span className="rounded-full border border-[#ffe9a8]/80 bg-[#f2c162] px-1.5 py-[1px] text-[10px] font-black text-[#6b1010]">
              大奖
            </span>
          ) : null}
        </div>
      ))}
    </div>
  )
}

export function LotteryWheel() {
  const [visible, setVisible] = useState(true)
  const [phase, setPhase] = useState<ModalPhase>("in")
  const [refreshKey, setRefreshKey] = useState(0)
  const closeTimer = useRef<number | null>(null)
  const bulletId = useRef(0)
  const [bullets, setBullets] = useState<DanmakuBullet[]>([])
  const deviceIdRef = useRef("")
  if (deviceIdRef.current === "") deviceIdRef.current = getLotteryDeviceId()
  const deviceId = deviceIdRef.current
  const anonymousName = `匿名舰长#${deviceId.slice(-4).toUpperCase()}`
  const [nickname, setNickname] = useState(() => readLotteryNickname())
  const seenFeedIds = useRef<Set<string>>(new Set())
  const demoIndex = useRef(0)

  function changeNickname(value: string) {
    setNickname(value)
    writeLotteryNickname(value)
  }

  const pushBullet = useCallback(
    (nicknameText: string, prize: string, opts?: { jackpot?: boolean; self?: boolean }) => {
      bulletId.current += 1
      const id = bulletId.current
      const lane = DANMAKU_LANES[Math.floor(Math.random() * DANMAKU_LANES.length)]
      const duration = 11 + Math.random() * 6
      setBullets((prev) => [
        ...prev.slice(-6),
        {
          id,
          nickname: nicknameText,
          prize,
          jackpot: opts?.jackpot ?? false,
          self: opts?.self ?? false,
          lane,
          duration,
        },
      ])
    },
    []
  )

  // 公共中奖播报：每 8 秒拉一次 /lottery/feed；接口不可用时用演示数据维持预览效果
  useEffect(() => {
    let cancelled = false
    let tick = 0
    async function pull() {
      try {
        const items = await requestLotteryFeed()
        if (cancelled) return
        const fresh = items
          .slice()
          .reverse()
          .filter((item) => !seenFeedIds.current.has(String(item.id)))
          .slice(-4)
        for (const item of fresh) {
          seenFeedIds.current.add(String(item.id))
          pushBullet(item.nickname, item.label, {
            jackpot: item.jackpot ?? (item.prizeId === "rich" || item.prizeId === "love"),
          })
        }
      } catch {
        if (cancelled) return
        const item = DEMO_FEED[demoIndex.current % DEMO_FEED.length]
        demoIndex.current += 1
        pushBullet(item.nickname, item.prize, { jackpot: item.jackpot })
      }
    }
    void pull()
    const timer = window.setInterval(() => {
      tick += 1
      void pull()
    }, 8000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [pushBullet])

  useEffect(
    () => () => {
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
    },
    []
  )

  useEffect(() => {
    let timer = 0
    function scheduleMidnight() {
      const now = Date.now()
      const beijingNow = new Date(now + 8 * 3600_000)
      const nextMidnight = Date.UTC(beijingNow.getUTCFullYear(), beijingNow.getUTCMonth(), beijingNow.getUTCDate() + 1) - 8 * 3600_000
      timer = window.setTimeout(() => {
        setRefreshKey((key) => key + 1)
        scheduleMidnight()
      }, Math.max(1000, nextMidnight - now))
    }
    scheduleMidnight()
    const onVisible = () => {
      if (document.visibilityState === "visible") setRefreshKey((key) => key + 1)
    }
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [])

  function minimize() {
    if (!visible || phase === "out") return
    setPhase("out")
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      setVisible(false)
      setPhase("idle")
    }, 300)
  }

  function expand() {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
    setVisible(true)
    setPhase("in")
    setRefreshKey((key) => key + 1)
  }

  return (
    <>
      <LotteryDanmaku
        bullets={bullets}
        onDone={(id) => setBullets((prev) => prev.filter((bullet) => bullet.id !== id))}
      />
      <div className={visible ? undefined : "hidden"}>
        <LotteryModal
          phase={phase}
          deviceId={deviceId}
          refreshKey={refreshKey}
          nickname={nickname}
          anonymousName={anonymousName}
          onNicknameChange={changeNickname}
          onMinimize={minimize}
          onEntered={() => setPhase("idle")}
          onResult={(prize, info) => {
            if (info.id !== undefined && info.id !== null) {
              seenFeedIds.current.add(String(info.id))
            }
            pushBullet("你", prize.label, { self: true, jackpot: info.jackpot })
          }}
        />
      </div>
      {visible ? null : <MiniWheelButton onOpen={expand} />}
    </>
  )
}
