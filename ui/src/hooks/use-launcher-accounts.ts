import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import { callOr, hasIpc, subscribe } from "@/lib/ipc"
import { t } from "@/lib/i18n"
import type {
  RawAccount,
  RawAccountList,
  RawAccountOnline,
  RawAck,
  RawLogotypeList,
  RawRole,
  RawService,
} from "@/lib/ipc"
import {
  MAX_CHARACTERS_PER_ACCOUNT,
  accountScope,
  accountStats,
  bloodlineFromId,
  genderFromCode,
  missingStoredCredential,
  needsPasswordOnce,
  raceFromId,
  seedAccounts,
  type Account,
  type AccountRole,
  type AccountStats,
  type Character,
  type CharacterDraft,
  type Guard,
  type InGameCreation,
  type PendingCredential,
} from "@/lib/launcher-logic"

/** 建号期间轮询账号列表的节拍与上限：客户端捏人慢，给足两分钟 */
const ROLE_POLL_MS = 5000
const ROLE_POLL_MAX = 24

function runOk(reply: unknown): reply is { ok: true } {
  return typeof reply === "object" && reply !== null && (reply as { ok?: unknown }).ok === true
}

function reasonOf(reply: unknown, fallback: string): string {
  if (typeof reply === "object" && reply !== null) {
    const reason = (reply as { reason?: unknown }).reason
    if (typeof reason === "string" && reason) return reason
  }
  return fallback
}

/**
 * 后端 `accounts:list` 的一条 → 页面视图模型。
 *
 * 后端给到 `characterId / characterName / avatar / shipName / skillPoints / isk /
 * securityStatus / location`，以及角色表里的 `raceID / bloodlineID / gender /
 * corporationID / allianceID`（军团与联盟名字由 CLI 反查）。换算不出来的
 * 字段就留空、界面画「未记录」，绝不拿演示数据顶替。
 */
function toCharacter(role: RawRole, online: boolean): Character {
  const where = role.location
  const system = typeof where?.solarSystemName === "string" ? where.solarSystemName : ""
  const location = [where?.solarSystemName, where?.stationName || where?.label]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" · ")
  const character: Character = {
    id: String(role.characterId ?? ""),
    name: role.characterName ?? "(未命名)",
    ship: role.shipName ?? "—",
    sp: typeof role.skillPoints === "number" ? role.skillPoints : 0,
    location: location || "—",
    online,
    bornAt: "—",
  }
  if (role.avatar) character.avatar = role.avatar
  if (typeof role.isk === "number") character.isk = role.isk
  if (system) character.system = system

  const race = raceFromId(role.raceID)
  if (race) character.race = race
  const bloodline = bloodlineFromId(role.bloodlineID)
  if (bloodline) character.bloodline = bloodline
  const gender = genderFromCode(role.gender)
  if (gender) character.gender = gender

  if (typeof role.corporationID === "number" && role.corporationID > 0) {
    character.corporationId = role.corporationID
    if (role.corporationName) character.corporationName = role.corporationName
    if (role.corporationTicker) character.corporationTicker = role.corporationTicker
  }
  if (typeof role.allianceID === "number" && role.allianceID > 0) {
    character.allianceId = role.allianceID
    if (role.allianceName) character.allianceName = role.allianceName
    if (role.allianceTicker) character.allianceTicker = role.allianceTicker
  }
  return character
}

function toAccount(raw: RawAccount, onlineId: string | null): Account {
  const roles = Array.isArray(raw.roles) ? raw.roles : []
  const characters = roles.map((role) => {
    const onlineKnown = role.onlineKnown === true
    const online = onlineKnown ? role.online === true : String(role.characterId) === onlineId
    return toCharacter(role, online)
  })
  const role: AccountRole = raw.isGM ? "GM" : "PLAYER"
  return {
    id: String(raw.accountId),
    name: raw.accountKey,
    role,
    status: raw.banned ? "SUSPENDED" : characters.length > 0 ? "READY" : "NEW",
    // 后端账号接口不返回创建时间 / 上次登录：界面画「—」，不拿演示值顶替
    createdAt: "—",
    lastLogin: "—",
    characters,
    // 后端从 0.3.0 起一直带着这个字段；真缺了就当「不知道」，别把用户拦在弹窗前
    hasStoredCredential:
      typeof raw.hasStoredCredential === "boolean" ? raw.hasStoredCredential : undefined,
  }
}

export interface LauncherAccountsState {
  accounts: Account[]
  stats: AccountStats
  hydrated: boolean
  /** 正在读取账号列表（首屏、重试期间） */
  loading: boolean
  /** 最近一次读取失败的原因；null = 正常 */
  loadError: string | null
  /** 真后端读不到时（浏览器预览）用种子数据，界面照样能看 */
  offline: boolean
  addAccount: (input: {
    name: string
    password?: string
    role: AccountRole
    character?: CharacterDraft
  }) => Guard
  /**
   * 到游戏里建号：拉起客户端，角色在客户端内捏好后由轮询同步回来。
   * 期间 creating 指向那个账号与当前的步骤，槽位显示为进行中。
   */
  createInGame: (accountId: string) => Guard
  /** 正在建号的那个账号走到哪一步了，同时只允许一个 */
  creating: InGameCreation | null
  deleteCharacter: (accountId: string, characterId: string) => Guard
  /** 删掉账号本身（连带其中的角色）；有角色在线时拒绝 */
  deleteAccount: (accountId: string) => Guard
  /** 一键删除全部模拟账号：串行调用后端，在线账号跳过并汇总结果 */
  deleteAllSimulation: () => Guard
  enterGame: (accountId: string, characterId: string) => Guard
  exitGame: (accountId: string, characterId: string) => void
  verify: (accountId: string, password: string) => Promise<Guard>
  setPassword: (accountId: string, oldPassword: string, newPassword: string) => Promise<Guard>
  /**
   * 正等着补密码的那个账号（没有就是 null）。
   *
   * 本机没存过密码的账号（别的启动器建的、服务端直接建的）点「进游戏」时不报错，而是走这条：
   * 弹一次输入框，输完 `login:start` 直接进，并顺手把密码存到本机。
   */
  pendingCredential: PendingCredential | null
  /** 交一次密码；`remember` 打开时后端用 DPAPI 存回本机，下次回到一键路 */
  submitCredential: (password: string, remember: boolean) => Promise<Guard>
  /** 关掉输入框（用户放弃），什么都不做 */
  cancelCredential: () => void
  /** 重新从后端读一遍账号列表；true = 这次读成功 */
  reload: () => Promise<boolean>
  /** 只刷新 host 写入的在线角色快照，不启动 Node、不读完整账号库 */
  reloadOnline: () => void
  /**
   * 军团 / 联盟的**专属**徽标（data URL），键为 `kind:id`（如 `alliances:99000000`）。
   *
   * 值缺失或为 null = 服务端没有这个实体的专属徽标。这时界面画短标识
   * （军团 ticker / 联盟简称），**不要**回退到服务端那张兜底图 ——
   * `evejscorp.png` 与 `alliance-default.png` 是同一张画，画出来军团和联盟一模一样。
   */
  logotypes: Record<string, string | null>
}

/**
 * 账号数据源：真值全部来自后端 `accounts:*`（CLI 读写账号数据库）。
 *
 * 与老启动器的差别：账号与角色的增删改查都落到服务端账号库，不再是本地演示数据；
 * 密码由启动器 DPAPI 加密保存（`accounts:create` 时顺手记住），所以「一键进游戏」
 * 不需要每次重填密码。没有桥时（浏览器里看原型）退回种子数据。
 */
export function useLauncherAccounts(): LauncherAccountsState {
  const ipc = hasIpc()
  const [accounts, setAccounts] = useState<Account[]>(() => (ipc ? [] : seedAccounts()))
  const [creating, setCreating] = useState<InGameCreation | null>(null)
  /** 等着补密码的账号：本机没存过密文的号，输一次就能进，顺手补存到本机 */
  const [pendingCredential, setPendingCredential] = useState<PendingCredential | null>(null)
  const [hydrated, setHydrated] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  /** 本启动器这轮拉起过的角色：accountId → characterId；服务端在线状态不可用时的兜底 */
  const [onlineByAccount, setOnlineByAccount] = useState<Record<string, string>>({})
  /** 军团 / 联盟专属徽标：`kind:id` → data URL（null = 服务端没有专属徽标） */
  const [logotypes, setLogotypes] = useState<Record<string, string | null>>({})
  /** 已经问过外壳的徽标键：null 也是答案，不重复问 */
  const logotypeAsked = useRef<Set<string>>(new Set())
  /** 客户端进程此刻是否在跑（订阅外壳的 client 服务态，见下面的「关窗口」效应） */
  const clientAlive = useRef(false)

  const accountsRef = useRef(accounts)
  accountsRef.current = accounts
  const onlineRef = useRef(onlineByAccount)
  onlineRef.current = onlineByAccount
  const creatingRef = useRef(creating)
  creatingRef.current = creating
  const timers = useRef<number[]>([])

  /**
   * 用 host 的在线角色快照就地更新列表。
   *
   * `null` = known=false，保留当前状态；`[]` = 明确知道当前没有角色在线。
   */
  const applyOnline = useCallback((ids: string[] | null) => {
    if (ids === null) return
    const known = new Set(ids)
    const now = Date.now()

    setOnlineByAccount(() => {
      const next: Record<string, string> = {}
      for (const account of accountsRef.current) {
        const character = account.characters.find((item) => known.has(item.id))
        if (character) next[account.id] = character.id
      }
      return next
    })

    setAccounts((prev) =>
      prev.map((account) => {
        let changed = false
        const characters = account.characters.map((character) => {
          const online = known.has(character.id)
          if (character.online === online && (!online || character.onlineSince != null)) {
            return character
          }
          changed = true
          return {
            ...character,
            online,
            onlineSince: online ? character.onlineSince ?? now : undefined,
          }
        })
        return changed ? { ...account, characters } : account
      })
    )
  }, [])

  const reloadOnline = useCallback(() => {
    if (!ipc) return
    void callOr<RawAccountOnline>("accountsOnline", null).then((reply) => {
      if (!reply?.ok || !Array.isArray(reply.ids)) return
      applyOnline(reply.known ? reply.ids.map(String) : null)
    })
  }, [applyOnline, ipc])

  const load = useCallback(async (): Promise<boolean> => {
    if (!ipc) {
      setHydrated(true)
      setLoading(false)
      setLoadError(null)
      return true
    }
    setLoading(true)
    let lastReason = "没有读取到账号列表"
    // 游玩时主服务器/Node 侧车负载高，accounts:list 偶发一次失败就会把账号页显示成空。
    // 这里失败自动重试一次；仍失败则保留旧数据（点“同步”可再试），不要把已有账号清空。
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reply = await callOr<RawAccountList>("accountsList", null)
      if (reply?.ok && Array.isArray(reply.data)) {
        const online = onlineRef.current
        // 单条脏数据不该让整张表变空：逐条映射，坏行跳过、其余照常显示。
        const mapped = reply.data.flatMap((raw) => {
          try {
            return [toAccount(raw, online[String(raw.accountId)] ?? null)]
          } catch {
            return []
          }
        })
        setAccounts(mapped)
        setLoadError(null)
        setHydrated(true)
        setLoading(false)
        return true
      }
      lastReason = reasonOf(reply, lastReason)
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 1200))
    }
    // 两次都失败：保留旧数据不动，但把失败原因交给页面显示 —— 不能再装成「0 个账号」
    setLoadError(lastReason)
    setHydrated(true)
    setLoading(false)
    return false
  }, [ipc])

  useEffect(() => {
    void (async () => {
      await load()
      reloadOnline()
    })()
  }, [load, reloadOnline])

  /**
   * 军团 / 联盟徽标：外壳直接从服务端图片目录读盘（服务端关着也能画），
   * 拿不到专属徽标就回 null，界面改画短标识。问过的键（含 null）不再重复问。
   */
  useEffect(() => {
    if (!ipc) return
    const wanted = new Map<string, { kind: "corporations" | "alliances"; id: number }>()
    for (const account of accounts) {
      for (const character of account.characters) {
        if (character.corporationId) {
          wanted.set(`corporations:${character.corporationId}`, {
            kind: "corporations",
            id: character.corporationId,
          })
        }
        if (character.allianceId) {
          wanted.set(`alliances:${character.allianceId}`, {
            kind: "alliances",
            id: character.allianceId,
          })
        }
      }
    }
    const pending = [...wanted.entries()].filter(([key]) => !logotypeAsked.current.has(key))
    if (pending.length === 0) return
    for (const [key] of pending) logotypeAsked.current.add(key)
    let alive = true
    void callOr<RawLogotypeList>(
      "accountsLogotypes",
      null,
      pending.map(([, request]) => request)
    ).then((reply) => {
      // 失败就把键放回去：下次列表变化时重问一遍，别把一次失败当成「没有徽标」
      if (!alive || !reply?.ok || !Array.isArray(reply.data)) {
        for (const [key] of pending) logotypeAsked.current.delete(key)
        return
      }
      setLogotypes((prev) => {
        const next = { ...prev }
        for (const item of reply.data ?? []) next[`${item.kind}:${item.id}`] = item.dataUrl ?? null
        return next
      })
    })
    return () => {
      alive = false
    }
  }, [ipc, accounts])

  /**
   * 客户端进程退出 = 用户把游戏窗口关了：立刻把「在线」标记全清掉。
   *
   * 原先这里探的是**服务端端口**（accounts:checkRunning）：服务端只要开着就恒为 true，
   * 于是关掉游戏窗口后角色一直挂着在线徽标与「下线」按钮，永远不恢复。外壳其实已经把
   * 客户端进程的退出写进 client 服务态（子进程 wait 返回后置 error / 清 pid），订阅它才对。
   */
  useEffect(() => {
    if (!ipc) return
    return subscribe("onServicesChanged", (payload) => {
      const list = Array.isArray(payload) ? (payload as RawService[]) : null
      const client = list?.find((service) => service.id === "client")
      if (!client) return
      const alive = client.state === "running" || client.state === "starting"
      const was = clientAlive.current
      clientAlive.current = alive
      if (alive || !was) return
      // 连 ref 一起同步清零：紧接着的 load() 才不会按旧映射把在线又标回来
      onlineRef.current = {}
      setOnlineByAccount({})
      setCreating(null)
      setAccounts((prev) =>
        prev.map((account) => ({
          ...account,
          characters: account.characters.map((character) =>
            character.online ? { ...character, online: false, onlineSince: undefined } : character
          ),
        }))
      )
      void load()
    })
  }, [ipc, load])

  useEffect(() => {
    return () => {
      timers.current.forEach((t) => window.clearTimeout(t))
      timers.current = []
    }
  }, [])

  const stats = useMemo(() => accountStats(accounts), [accounts])

  const reload = useCallback(() => {
    return load()
  }, [load])

  const addAccount = useCallback<LauncherAccountsState["addAccount"]>(
    ({ name, password, role }) => {
      const trimmed = name.trim()
      if (!trimmed) return { ok: false, reason: "账号名不能为空" }
      if (accountsRef.current.some((a) => a.name.toLowerCase() === trimmed.toLowerCase())) {
        return { ok: false, reason: t("账号「{name}」已存在", { name: trimmed }) }
      }
      if (!ipc) return { ok: false, reason: "没有连接后端，无法创建账号" }
      const secret = password ?? ""
      if (!secret) return { ok: false, reason: "请填写账号密码" }
      void (async () => {
        const reply = await callOr<RawAck>("accountsCreate", null, trimmed, secret, role === "GM" || role === "ADMIN")
        if (!runOk(reply)) {
          toast.error("账号创建失败", { description: reasonOf(reply, "后端没说明原因") })
          return
        }
        await load()
        toast.success(t("账号「{name}」已创建", { name: trimmed }), {
          description: "密码已用当前 Windows 账户加密保存，进游戏不用重填。",
        })
      })()
      return { ok: true, reason: "" }
    },
    [ipc, load]
  )

  const deleteAccount = useCallback<LauncherAccountsState["deleteAccount"]>(
    (accountId) => {
      const account = accountsRef.current.find((a) => a.id === accountId)
      if (!account) return { ok: false, reason: "账号不存在" }
      if (account.characters.some((c) => c.online)) {
        return { ok: false, reason: "有角色正在线上，先让它下线再删除账号" }
      }
      if (!ipc) return { ok: false, reason: "没有连接后端，无法删除账号" }
      void (async () => {
        const reply = await callOr<RawAck>("accountsDelete", null, account.name, true)
        if (!runOk(reply)) {
          toast.error("删除账号失败", { description: reasonOf(reply, "后端没说明原因") })
          return
        }
        setOnlineByAccount((prev) => {
          const next = { ...prev }
          delete next[accountId]
          return next
        })
        await load()
      })()
      return { ok: true, reason: "" }
    },
    [ipc, load]
  )

  /** 一键删除全部模拟账号：串行删除避免并发写库，在线账号跳过并汇总。 */
  const deleteAllSimulation = useCallback<LauncherAccountsState["deleteAllSimulation"]>(
    () => {
      const targets = accountsRef.current.filter((a) => accountScope(a) === "simulation")
      if (targets.length === 0) {
        toast.info("没有可删除的模拟账号")
        return { ok: false, reason: "没有模拟账号" }
      }
      if (!ipc) return { ok: false, reason: "没有连接后端，无法删除模拟账号" }
      void (async () => {
        let removed = 0
        let skipped = 0
        for (const account of targets) {
          if (account.characters.some((character) => character.online)) {
            skipped += 1
            continue
          }
          const reply = await callOr<RawAck>("accountsDelete", null, account.name, true)
          if (runOk(reply)) removed += 1
          else skipped += 1
        }
        await load()
        if (removed > 0) {
          toast.success(t("已删除 {count} 个模拟账号", { count: removed }))
        }
        if (skipped > 0) {
          toast.error(t("有 {count} 个模拟账号未删除（在线或删除失败）", { count: skipped }))
        }
      })()
      return { ok: true, reason: "" }
    },
    [ipc, load]
  )

  /** 删单个角色：走 delete-character（只删角色，账号保留） */
  const deleteCharacter = useCallback<LauncherAccountsState["deleteCharacter"]>(
    (accountId, characterId) => {
      const account = accountsRef.current.find((a) => a.id === accountId)
      const character = account?.characters.find((c) => c.id === characterId)
      if (!character) return { ok: false, reason: "角色不存在" }
      if (character.online) return { ok: false, reason: "角色正在线上，先在客户端里退出" }
      if (!ipc) return { ok: false, reason: "没有连接后端，无法删除角色" }
      void (async () => {
        // 只删这一个角色：走 accounts:deleteCharacter（账号与其余角色都保留）。
        // 绝不能退回 accounts:delete —— 那条通道传角色名会反查出账号并**连账号一起删**。
        const reply = await callOr<RawAck>("accountsDeleteCharacter", null, character.id, true)
        if (!runOk(reply)) {
          toast.error("删除角色失败", { description: reasonOf(reply, "后端没说明原因") })
          return
        }
        await load()
      })()
      return { ok: true, reason: "" }
    },
    [ipc, load]
  )

  /**
   * 把某个角色标成在线：服务端 host 还没写入真实 sessionRegistry 状态时，先按本机拉起记账兜底。
   * 「点角色进游戏」与「补完密码进游戏」两条路共用。
   */
  const markOnline = useCallback((accountId: string, characterId: string | null) => {
    if (!characterId) return
    setOnlineByAccount((prev) => ({ ...prev, [accountId]: characterId }))
    setAccounts((prev) =>
      prev.map((a) =>
        a.id === accountId
          ? {
              ...a,
              characters: a.characters.map((c) => ({
                ...c,
                online: c.id === characterId,
                onlineSince: c.id === characterId ? Date.now() : undefined,
              })),
            }
          : a
      )
    )
  }, [])

  /**
   * 拉起客户端（本机存过密码时的一键路）。
   *
   * 成功交给调用方收尾（进游戏 → 标在线；建号 → 进轮询）；失败时如果后端说**本机没存过密码**
   * （别的启动器建的号、服务端直接建的号），不要甩一句错误了事 —— 挂起这次操作，让用户补一次密码：
   * `login:start` 带 remember，输完就会补存到本机，下次回到一键路。
   */
  const launchClient = useCallback(
    async (account: Account, characterId: string | null, onReady: () => void) => {
      const reply = await callOr<RawAck>("accountsLaunch", null, account.name, characterId)
      if (runOk(reply)) {
        onReady()
        // 进游戏的提示由这里发：本机没存过密码时要先走弹窗，页面那边同步返回值分不出
        // 「已经拉起来了」还是「等用户补密码」，先提示一句就成了误导。
        if (characterId) {
          const name = account.characters.find((c) => c.id === characterId)?.name ?? account.name
          toast.info(t("正在为 {name} 拉起客户端…", { name }), {
            description: "客户端将在数秒内启动，请勿关闭启动器。",
          })
        }
        return
      }
      const reason = reasonOf(reply, "客户端没能拉起")
      if (missingStoredCredential(reason)) {
        setPendingCredential({
          accountId: account.id,
          characterId,
          mode: characterId ? "enter" : "create",
        })
        return
      }
      toast.error(characterId ? "无法登录" : "无法进入角色创建界面", { description: reason })
    },
    []
  )

  const enterGame = useCallback<LauncherAccountsState["enterGame"]>(
    (accountId, characterId) => {
      const account = accountsRef.current.find((a) => a.id === accountId)
      if (!account) return { ok: false, reason: "账号不存在" }
      if (account.status === "SUSPENDED") return { ok: false, reason: "账号已停用，进不去客户端" }
      const online = account.characters.find((c) => c.online)
      if (online && online.id !== characterId) {
        return {
          ok: false,
          reason: t("同账号的 {name} 正在线上，先让它下线", { name: online.name }),
        }
      }
      if (!ipc) return { ok: false, reason: "没有连接后端，无法拉起客户端" }
      // 本机没存过这个号的密码：先问一次，别让它白跑一趟再报错
      if (needsPasswordOnce(account)) {
        setPendingCredential({ accountId, characterId, mode: "enter" })
        return { ok: true, reason: "", needsPassword: true }
      }
      void launchClient(account, characterId, () => markOnline(accountId, characterId))
      return { ok: true, reason: "" }
    },
    [ipc, launchClient, markOnline]
  )

  const exitGame = useCallback<LauncherAccountsState["exitGame"]>(
    (accountId, characterId) => {
      setOnlineByAccount((prev) => {
        const next = { ...prev }
        delete next[accountId]
        return next
      })
      setAccounts((prev) =>
        prev.map((a) =>
          a.id === accountId
            ? {
                ...a,
                characters: a.characters.map((c) =>
                  c.id === characterId ? { ...c, online: false, onlineSince: undefined } : c
                ),
              }
            : a
        )
      )
    },
    []
  )

  /**
   * 建号的收尾：等新角色从游戏里同步回来。客户端捏人慢，给足两分钟
   * （每 5 秒问一次账号列表，出现新角色就算成）。
   */
  const watchNewCharacter = useCallback(
    (accountId: string, before: number) => {
      setCreating({ accountId, step: "editing" })
      toast.info("正在把客户端拉起来", {
        description: "角色在游戏内捏好后会自动同步回账号列表。",
      })
      let ticks = 0
      const poll = window.setInterval(() => {
        ticks += 1
        void callOr<RawAccountList>("accountsList", null).then(async (list) => {
          if (!list?.ok || !Array.isArray(list.data)) return
          const fresh = list.data.find((raw) => String(raw.accountId) === accountId)
          const count = Array.isArray(fresh?.roles) ? fresh.roles.length : 0
          if (count > before) {
            window.clearInterval(poll)
            const name = fresh?.roles?.[count - 1]?.characterName ?? "新角色"
            setCreating(null)
            await load()
            toast.success(t("角色 {name} 已在游戏内创建", { name }), {
              description: "已同步回启动器。",
            })
            return
          }
          if (ticks >= ROLE_POLL_MAX) {
            window.clearInterval(poll)
            setCreating((current) => (current?.accountId === accountId ? null : current))
            void load()
          }
        })
      }, ROLE_POLL_MS)
      timers.current.push(poll)
    },
    [load]
  )

  /** 到游戏里建号：拉起客户端，然后轮询账号列表，等新角色出现 */
  const createInGame = useCallback<LauncherAccountsState["createInGame"]>(
    (accountId) => {
      const account = accountsRef.current.find((a) => a.id === accountId)
      if (!account) return { ok: false, reason: "账号不存在" }
      if (account.status === "SUSPENDED") return { ok: false, reason: "账号已停用，进不去客户端" }
      if (account.characters.length >= MAX_CHARACTERS_PER_ACCOUNT) {
        return { ok: false, reason: "槽位已满，已无法再建号" }
      }
      const online = account.characters.find((c) => c.online)
      if (online)
        return {
          ok: false,
          reason: t("同账号的 {name} 正在线上，先让它下线", { name: online.name }),
        }
      if (creatingRef.current?.accountId === accountId) {
        return { ok: false, reason: "客户端已经在角色创建界面" }
      }
      if (!ipc) return { ok: false, reason: "没有连接后端，无法拉起客户端" }
      // 同「进游戏」：本机没有密码就先问一次，建号这条路同样需要先登录
      if (needsPasswordOnce(account)) {
        setPendingCredential({ accountId, characterId: null, mode: "create" })
        return { ok: true, reason: "", needsPassword: true }
      }
      const before = account.characters.length
      void launchClient(account, null, () => watchNewCharacter(accountId, before))
      return { ok: true, reason: "" }
    },
    [ipc, launchClient, watchNewCharacter]
  )

  const verify = useCallback<LauncherAccountsState["verify"]>(
    async (accountId, password) => {
      const account = accountsRef.current.find((a) => a.id === accountId)
      if (!account) return { ok: false, reason: "账号不存在" }
      const reply = await callOr<RawAck>("accountsVerify", null, account.name, password)
      if (!runOk(reply)) return { ok: false, reason: reasonOf(reply, "密码不正确") }
      return { ok: true, reason: "" }
    },
    []
  )

  const setPassword = useCallback<LauncherAccountsState["setPassword"]>(
    async (accountId, oldPassword, newPassword) => {
      const account = accountsRef.current.find((a) => a.id === accountId)
      if (!account) return { ok: false, reason: "账号不存在" }
      const reply = await callOr<RawAck>(
        "accountsSetPassword",
        null,
        account.name,
        oldPassword,
        newPassword
      )
      if (!runOk(reply)) return { ok: false, reason: reasonOf(reply, "改密码失败") }
      await load()
      return { ok: true, reason: "" }
    },
    [load]
  )

  /**
   * 补一次密码：`login:start` 是「本地验证 + 直接拉起客户端」，`remember` 打开时后端顺便把密码
   * DPAPI 加密存回本机 —— 于是这一次能进，下次也回到一键路（这是别的启动器建的号唯一的入口）。
   */
  const submitCredential = useCallback<LauncherAccountsState["submitCredential"]>(
    async (password, remember) => {
      const pending = pendingCredential
      if (!pending) return { ok: false, reason: t("没有待补密码的账号") }
      const account = accountsRef.current.find((a) => a.id === pending.accountId)
      if (!account) return { ok: false, reason: "账号不存在" }
      const reply = await callOr<RawAck>(
        "loginStart",
        null,
        account.name,
        password,
        remember,
        pending.characterId
      )
      if (!runOk(reply)) return { ok: false, reason: reasonOf(reply, "密码不正确") }

      setPendingCredential(null)
      // 本机现在有密文了（没勾记住就还是老样子，下次再问一遍）
      setAccounts((prev) =>
        prev.map((a) =>
          a.id === account.id ? { ...a, hasStoredCredential: remember || a.hasStoredCredential } : a
        )
      )
      if (pending.mode === "create") {
        watchNewCharacter(account.id, account.characters.length)
      } else {
        markOnline(account.id, pending.characterId)
        // 与一键路同口径：优先报角色名，找不到（角色刚被删）再退回账号名
        const name =
          account.characters.find((c) => c.id === pending.characterId)?.name ?? account.name
        toast.success(t("正在为 {name} 拉起客户端…", { name }), {
          description: "客户端将在数秒内启动，请勿关闭启动器。",
        })
      }
      return { ok: true, reason: "" }
    },
    [markOnline, pendingCredential, watchNewCharacter]
  )

  const cancelCredential = useCallback(() => setPendingCredential(null), [])

  return {
    accounts,
    stats,
    hydrated,
    loading,
    loadError,
    offline: !ipc,
    addAccount,
    createInGame,
    creating,
    deleteCharacter,
    deleteAccount,
    deleteAllSimulation,
    enterGame,
    exitGame,
    verify,
    setPassword,
    pendingCredential,
    submitCredential,
    cancelCredential,
    reload,
    reloadOnline,
    logotypes,
  }
}
