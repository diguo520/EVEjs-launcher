import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import { call, callOr, hasIpc, subscribe, type RawEnvReport, type RawInitState } from "@/lib/ipc"
import { CERT_FIX_IDS, envItemsFrom, initKeyOf, itemIdOfInitKey } from "@/lib/live"
import { localizeEnvItem } from "@/lib/env-i18n"
import { setupText } from "@/lib/setup-text"
import { useLocale } from "@/components/shell/locale-provider"
import { CHECK_ITEMS, ENV_META, type CheckItem } from "@/lib/mock"
import { formatClock } from "@/lib/time"

/** 检测时间戳，格式与日志一致：14:05:32 */
function stampNow(): string {
  // B3：与日志面板同一个拼法（lib/time）
  return formatClock(new Date())
}

export interface EnvCheckState {
  items: CheckItem[]
  checking: boolean
  done: number
  checkedAt: string
  busy: { id: string; label: string } | null
  /** 正在跑的安装任务（带后端上报的百分比进度）；没在装就是 null */
  install: { key: string; label: string; progress: number | null } | null
  passCount: number
  warnCount: number
  missingCount: number
  blockers: string[]
  /** 运行时与机器读数（env:check 的真值；浏览器里退回原型常量） */
  runtime: string
  ramGB: string
  threads: number
  recheck: () => void
  retryOne: (id: string) => void
  fixOne: (id: string) => void
  clearWarnings: () => void
}

/**
 * 环境自检：跑的是后端真检查（env:check），修复动作走后端初始化（init:run）。
 *
 * 与原型最大的差别是「没有假的逐项动画」：每一项都是真结论，一秒钟之内一起回来；
 * 带修复按钮的项只在后端真有初始化动作时才给按钮（deps / db / market / client / ca），
 * Node、工具链这些只能人工装，所以只给结论与指引。
 *
 * 浏览器里（没有桥）退回原型自带的静态自检项，界面还是完整的。
 */
export function useEnvCheck(): EnvCheckState {
  const { t, locale } = useLocale()
  const live = hasIpc()
  const [report, setReport] = useState<RawEnvReport | null>(null)
  const [checking, setChecking] = useState(false)
  const [checkedAt, setCheckedAt] = useState<string>(ENV_META.checkedAt)
  const [busy, setBusy] = useState<{ id: string; label: string } | null>(null)
  /** 任务进度（init:changed）落到这里，界面上的进度条用它 */
  const [job, setJob] = useState<RawInitState | null>(null)
  const jobRef = useRef<RawInitState | null>(null)
  jobRef.current = job
  const busyRef = useRef(false)
  busyRef.current = busy !== null || (job?.busy ?? false)
  /** 一键修复的待跑队列：后端 init 是单任务串行，必须一项跑完再跑下一项 */
  const fixQueue = useRef<string[]>([])
  /** onInitChanged 订阅里要用到 fixOne，但订阅在 fixOne 之前定义，用 ref 打通 */
  const fixOneRef = useRef<(id: string) => void>(() => {})

  const items = useMemo<CheckItem[]>(
    () => (live ? envItemsFrom(report) : CHECK_ITEMS).map(localizeEnvItem),
    // locale 进依赖：换语言要重算（重点是 `t()` 模板那几条带变量的读数）
    [live, report, locale]
  )

  const refresh = useCallback(async () => {
    if (!live) {
      setCheckedAt(stampNow())
      return
    }
    setChecking(true)
    const next = await callOr<RawEnvReport>("envCheck", null)
    if (next) {
      setReport(next)
      setCheckedAt(stampNow())
    }
    setChecking(false)
  }, [live])

  useEffect(() => {
    void refresh()
  }, [refresh])

  /* 初始化任务：后端跑完之后（busy=false）再拉一次自检，让结论跟着更新 */
  useEffect(() => {
    if (!live) return
    const off = subscribe("onInitChanged", (payload) => {
      const next = (payload ?? null) as RawInitState | null
      jobRef.current = next
      setJob(next)
      if (!next) return
      setBusy(
        next.busy
          ? {
              // 后端上报的是 init key（如 deps / db），换成自检项 id 才能点亮对应卡片
              id: itemIdOfInitKey(next.key ?? "") ?? next.key ?? "",
              label: next.label || "初始化中",
            }
          : null
      )
      if (!next.busy) {
        void refresh()
        // 一键修复：上一项跑完后，从队列取下一条继续（setTimeout 让本轮渲染先把 busy 清掉）
        const nextId = fixQueue.current.shift()
        if (nextId) setTimeout(() => fixOneRef.current(nextId), 0)
      }
    })
    return off
  }, [live, refresh])

  const recheck = useCallback(() => {
    if (busyRef.current) return
    void refresh()
  }, [refresh])

  /** 单项重测：真跑一次自检（不做假的「重测中」动画） */
  const retryOne = useCallback(
    (id: string) => {
      if (busyRef.current) return
      const item = items.find((entry) => entry.id === id)
      void refresh().then(() => {
        toast.info(item ? t("{name} 已重测", { name: item.name }) : t("已重测"), {
          description: "结果以刚刚这一轮自检为准。",
        })
      })
    },
    [items, refresh]
  )

  /**
   * 客户端证书：走**自动通道**（cert:ensure）—— 启动器先自愈脚本前置（安装根 node-forge 缺了就补一次
   * npm ci），再跑服务端证书脚本，最后读盘复检。没装过就装、装过就覆盖，结果如实报出来。
   */
  const ensureCert = useCallback(
    (id: string) => {
      const item = items.find((entry) => entry.id === id)
      if (busyRef.current) {
        toast.info("已有初始化任务在跑", { description: "等它结束再试。" })
        return
      }
      setBusy({ id, label: item?.fix?.action ?? t("正在重新为客户端安装证书") })
      void call<{
        ok?: boolean
        reason?: string
        hint?: string
        detail?: string
        status?: { installed?: boolean }
      }>("certEnsure", null)
        .then((result) => {
          if (result?.ok) {
            toast.success(t("证书已装入客户端"), {
              description: result.detail ?? t("没装过就装、装过就覆盖，两份信任包都已确认。"),
            })
            return
          }
          const parts = [result?.reason, result?.hint]
            .filter((value): value is string => Boolean(value))
            .map((value) => setupText(value))
          toast.error(t("证书安装失败"), {
            description: parts.length > 0 ? parts.join(" · ") : t("详情见环境自检与日志。"),
          })
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          toast.error(t("证书安装失败"), { description: setupText(message) })
        })
        .finally(() => {
          setBusy(null)
          refresh()
        })
    },
    [items, refresh]
  )

  /** 修复：调后端初始化（init:run），失败就如实报错 */
  const fixOne = useCallback(
    (id: string) => {
      if (CERT_FIX_IDS.has(id)) {
        ensureCert(id)
        return
      }
      const key = initKeyOf(id)
      const item = items.find((entry) => entry.id === id)
      if (!key) {
        const hint = item?.fix?.hint
        toast.warning("这一项需要手工处理", { description: hint ?? "按面板里的指引操作。" })
        return
      }
      if (busyRef.current) {
        toast.info("已有初始化任务在跑", { description: "等它结束再试。" })
        return
      }
      setBusy({ id, label: item?.fix?.action ?? "初始化中" })
      void call<{ ok?: boolean; reason?: string }>("initRun", key)
        .then((result) => {
          if (result && result.ok === false) {
            toast.error("初始化失败", { description: result.reason })
          } else {
            toast.success(t("{name} 初始化已提交", { name: item?.name ?? id }), {
              description: "跑完之后本文自检会自动刷新。",
            })
          }
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          toast.error("初始化失败", { description: message })
        })
        .finally(() => {
          // init:run 会立刻返回，但安装还在后台跑；有 job 在忙就别急着清掉，
          // 否则卡片上的「安装中」和进度条会提前消失，等 init:changed 收尾就好
          if (!jobRef.current?.busy) setBusy(null)
        })
    },
    [ensureCert, items]
  )
  fixOneRef.current = fixOne

  /** 一键修复：把所有「缺且有初始化动作」的项依次跑一遍（后端单任务串行，靠 init:changed 驱动队列） */
  const clearWarnings = useCallback(() => {
    const pending = items.filter((item) => !item.ok && initKeyOf(item.id))
    if (pending.length === 0) {
      toast.info("没有可由启动器自动处理的项目")
      return
    }
    fixQueue.current = pending.slice(1).map((item) => item.id)
    fixOne(pending[0].id)
  }, [items, fixOne])

  // Node 版本与内存/线程数都取真报告；报告还没回来时用原型常量兜底，避免出现 "NaN GB"
  const runtime = report ? `Node ${report.node.version}` : ENV_META.runtime
  const ramGB = report ? `${Math.round(report.sys.memGB)} GB` : ENV_META.ram
  const threads = report ? report.sys.cpuThreads : ENV_META.threads

  /** 正在安装的那一项：label + 后端上报的百分比（null 表示阶段未知，进度条按不确定画） */
  const install: EnvCheckState["install"] = job?.busy
    ? { key: job.key ?? "", label: job.label || t("初始化中"), progress: job.progress }
    : null

  const passCount = items.filter((i) => i.level === "ok").length
  const warnCount = items.filter((i) => i.level === "warn").length
  const missingCount = items.filter((i) => i.level === "missing" || i.level === "error").length

  return {
    items,
    checking,
    done: checking ? 0 : items.length,
    checkedAt,
    busy,
    install,
    passCount,
    warnCount,
    missingCount,
    runtime,
    ramGB,
    threads,
    blockers: items
      .filter((i) => (i.level === "missing" || i.level === "error") && i.blocking !== false)
      .map((i) => i.name),
    recheck,
    retryOne,
    fixOne,
    clearWarnings,
  }
}
