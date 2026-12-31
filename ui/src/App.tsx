import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"

import { cn } from "@/lib/utils"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import {
  LauncherVersionProvider,
  useLauncherVersionState,
} from "@/components/shell/launcher-version"
import {
  ServerUpdateProvider,
  useServerUpdateState,
} from "@/components/shell/server-update"
import { TopBar } from "@/components/shell/top-bar"
import { ServerUpgradeHint } from "@/components/shell/side-nav"
import { BottomDock } from "@/components/shell/bottom-dock"
import { AppContextMenu } from "@/components/shell/app-menu"
import { SkinOrnaments } from "@/components/shell/skin-ornaments"
import { LotteryWheel } from "@/components/lottery/lottery-wheel"
import { isSpringFestivalActive } from "@/lib/spring-festival"
import { LegalNoticeDialog } from "@/components/shell/legal-notice-dialog"
import { BackupMigrationDialog } from "@/components/shell/backup-migration-dialog"
import { useLocale } from "@/components/shell/locale-provider"
import { StatusBar } from "@/components/shell/status-bar"
import {
  NAV_GROUPS,
  flattenNavItems,
  orderNavGroups,
  type NavBadges,
  type StaticViewId,
  type ViewId,
} from "@/components/shell/nav-config"
import { useLauncher } from "@/hooks/use-launcher"
import { useLauncherAccounts } from "@/hooks/use-launcher-accounts"
import { useEnvCheck } from "@/hooks/use-env-check"
import { useInstalledMods } from "@/hooks/use-installed-mods"
import { useLauncherActivity } from "@/hooks/use-launcher-activity"
import { useAchievementAnnouncements } from "@/hooks/use-achievement-announcements"
import { useGmTaint } from "@/hooks/use-gm-taint"
import { EMPTY_VALUES } from "@/lib/achievements"
import { useAchievementMetrics } from "@/hooks/use-achievement-metrics"
import { useEarnedAwards } from "@/hooks/use-earned-awards"
import { useLauncherNotifications } from "@/hooks/use-launcher-notifications"
import { useModNav } from "@/hooks/use-mod-nav"
import { hasUnsaved } from "@/lib/unsaved"
import { markLegalNoticeSeen, needsLegalNotice } from "@/lib/legal-notice"
import { readSplashEnabled } from "@/lib/splash-setting"
import { DashboardPage } from "@/pages/dashboard-page"
import { AchievementsPage } from "@/pages/achievements-page"
import { ConsolePage } from "@/pages/console-page"
import { ClosePrompt } from "@/components/shell/close-prompt"
import { GameConfigPage } from "@/pages/game-config-page"
import { StaticDataPage } from "@/pages/static-data-page"
import { AccountsPage } from "@/pages/accounts-page"
import { CommandsPage } from "@/pages/commands-page"
import { DatabasePage } from "@/pages/database-page"
import { MarketPage } from "@/pages/market-page"
import { ModulesPage } from "@/pages/modules-page"
import { ModPanelPage } from "@/pages/mod-panel-page"
import { ModWebPage } from "@/pages/mod-web-page"
import { ConfigPage } from "@/pages/config-page"
import { SettingsPage } from "@/pages/settings-page"

/**
 * 启动器外壳：顶栏（服务状态 + 时钟）/ 侧栏（八页导航）/ 内容区 / 状态栏。
 * 服务与日志状态提升到这里，供主控台、服务器日志、顶栏、状态栏共用。
 */
export function App() {
  // LocaleProvider 由 main.tsx 挂在最外层，这里能直接取当前语言与 `t()`
  const { t } = useLocale()
  const launcher = useLauncher()
  const launcherVersion = useLauncherVersionState()
  const serverUpdate = useServerUpdateState()
  /** 账号与角色：到游戏里建号要等客户端几秒，状态挂在外壳上，切页也不会丢 */
  const accounts = useLauncherAccounts()
  /** 服务端根目录：默认取后端 app:info（不再用原型里那串写死的路径），配置中心改过就用改过的 */
  const [rootOverride, setRootOverride] = useState<string | null>(null)
  const serverRoot = rootOverride ?? launcherVersion.repoRoot
  // 自检与修复都走后端（env:check / init:run），不再吃原型那套演示状态
  const env = useEnvCheck()
  const runningServiceIds = launcher.services
    .filter((service) => service.state === "running")
    .map((service) => service.id)
  const mainServerRunning = runningServiceIds.includes("node")
  const allServicesRunning =
    launcher.services.length > 0 &&
    launcher.services.every((service) => service.state === "running")
  const launcherActivity = useLauncherActivity({
    mainServerRunning,
    runningServiceIds,
    allServicesRunning,
  })
  const charactersCount = accounts.accounts.reduce(
    (count, account) => count + account.characters.length,
    0
  )
  const activeCharacterId =
    accounts.accounts.flatMap((account) => account.characters).find((character) => character.online)
      ?.id ??
    accounts.accounts[0]?.characters[0]?.id ??
    null
  const achievementMetrics = useAchievementMetrics({
    accountsCount: accounts.accounts.length,
    charactersCount,
    accountsReady: accounts.hydrated,
    activity: launcherActivity,
    characterId: activeCharacterId,
  })
  const gmTaint = useGmTaint(activeCharacterId)
  const gmLocked = !gmTaint.ready || gmTaint.tainted
  const achievementValues = gmLocked ? EMPTY_VALUES : achievementMetrics.values
  const viewMetrics = { ...achievementMetrics, values: achievementValues }
  const earnedAt = useEarnedAwards(achievementValues, activeCharacterId)
  const viewEarnedAt = gmLocked ? {} : earnedAt
  useAchievementAnnouncements(activeCharacterId)
  useLauncherNotifications({
    values: achievementValues,
    earnedAt,
    services: launcher.services,
    refresh: achievementMetrics.refresh,
  })
  const [view, setView] = useState<ViewId>("dashboard")
  /** 服务端升级引导是否进行中：为 true 时给内容层加模糊，突出聚焦卡片 */
  const [guideActive, setGuideActive] = useState(false)
  /**
   * 装了哪些模组：给侧栏「模组」计数用。刷新键用当前页 —— 模组是用户现场装/卸的，
   * 而这条路上没有「模组变了」的事件。
   */
  const installedMods = useInstalledMods(view)
  /**
   * 模组声明的侧栏分组（清单 `launcherUI`）。与内置组合并后按 order 排序：
   * 控制 10 / 模组 20 / 管理 30 / 系统 40 —— 模组自建组落在原来的第二组位置。
   */
  const modNav = useModNav(view)
  const navGroups = useMemo(() => orderNavGroups([...NAV_GROUPS, ...modNav]), [modNav])
  const navIndex = useMemo(() => flattenNavItems(navGroups), [navGroups])
  const navBadges = useMemo<NavBadges>(
    () => ({ accounts: accounts.accounts.length, modules: installedMods?.size ?? 0 }),
    [accounts.accounts.length, installedMods]
  )

  /**
   * 开机画面由 dsh 启动动画独立覆盖（见 boot/init.ts），收掉时派发 dsh-startup:done。
   * 设置里关掉启动动画后不播放：一开始就当作已收掉，避免主界面一直等事件。
   */
  const [splashMounted, setSplashMounted] = useState(() => readSplashEnabled())

  useEffect(() => {
    const onDone = () => setSplashMounted(false)
    window.addEventListener("dsh-startup:done", onDone)
    // 动画模块被关掉 / 没跑起来时也要放行（否则法律声明与引导永远等不到事件）
    const skipped = (window as unknown as Record<string, unknown>).__EVEJS_SPLASH_SKIPPED__
    if (skipped || !readSplashEnabled()) setSplashMounted(false)
    return () => window.removeEventListener("dsh-startup:done", onDone)
  }, [])

  /**
   * 法律声明：第一次启动自动弹一次；关掉之后缩成状态栏底部的一个入口，之后随时能再打开。
   * `legalAcknowledged` 既决定还要不要自动弹，也决定底部入口出不出现。
   */
  const [legalAcknowledged, setLegalAcknowledged] = useState(() => !needsLegalNotice())
  const [legalOpen, setLegalOpen] = useState(false)

  function closeLegalNotice() {
    setLegalOpen(false)
    if (legalAcknowledged) return
    markLegalNoticeSeen()
    setLegalAcknowledged(true)
  }

  // 等开机画面收掉再弹：盖在开机画面底下弹出来，看着像没弹
  useEffect(() => {
    if (splashMounted || legalAcknowledged) return
    setLegalOpen(true)
  }, [splashMounted, legalAcknowledged])

  /**
   * 关窗守卫（H4）：还有未保存的改动就拦一下。
   * 提示文案由**浏览器**给（我们只 preventDefault + 清空 returnValue），
   * 所以这条修复不需要新增 i18n 条目。
   * 切页那一半不靠它 —— 草稿已经搬到模块级会话缓存里，切页根本不丢。
   */
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasUnsaved()) return
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", onBeforeUnload)
    return () => window.removeEventListener("beforeunload", onBeforeUnload)
  }, [])

  function inspectService(name: string) {
    const svc = launcher.services.find((s) => s.name === name)
    if (!svc) return
    toast.info(t("{name} · {desc}", { name: t(svc.name), desc: t(svc.desc) }), {
      description: t("端口 {port} · {state} · PID {pid}", {
        port: svc.port,
        state:
          svc.state === "running"
            ? t("运行中")
            : svc.state === "starting"
              ? t("启动中")
              : svc.state === "stopping"
                ? t("正在停止…")
                : t("未启动"),
        pid: svc.pid ?? "—",
      }),
    })
  }

  function handleServerRootSaved(root: string) {
    setRootOverride(root)
    // 根目录换了，自检结论跟配置清单全都得重来一遍
    env.recheck()
  }

  function dashboardView() {
    return (
      <DashboardPage
        launcher={launcher}
        env={env}
        onServerRootChanged={handleServerRootSaved}
        metrics={viewMetrics}
        earnedAt={viewEarnedAt}
        onOpenAchievements={() => setView("achievements")}
      />
    )
  }

  function renderView() {
    // 模组动态页面：view = mod:<modId>:<itemId>（由清单 `launcherUI` 声明）
    if (view.startsWith("mod:")) {
      const item = navIndex.get(view)
      const page = item?.modPage
      if (page) {
        if (page.type === "web" && page.url) {
          return <ModWebPage url={page.url} title={page.title} sub={item?.sub ?? ""} />
        }
        return <ModPanelPage modId={page.modId} title={page.title} sub={item?.sub ?? ""} />
      }
      // 模组被卸载 / 签名失效后入口消失：退回主控台，别停在空白页
      return dashboardView()
    }
    switch (view as StaticViewId) {
      case "dashboard":
        return dashboardView()
      case "achievements":
        return <AchievementsPage
          metrics={viewMetrics}
          earnedAt={viewEarnedAt}
          locked={gmLocked}
        />
      case "console":
        return <ConsolePage launcher={launcher} />
      case "gameconfig":
        return <GameConfigPage />
      case "staticdata":
        return <StaticDataPage />
      case "accounts":
        return <AccountsPage store={accounts} />
      case "commands":
        return <CommandsPage />
      case "database":
        return <DatabasePage />
      case "market":
        return <MarketPage />
      case "modules":
        return <ModulesPage serverRoot={serverRoot} onNavigate={setView} />
      case "config":
        return (
          <ConfigPage
            serverRoot={serverRoot}
            onRootSaved={handleServerRootSaved}
          />
        )
      case "settings":
        return <SettingsPage />
      default:
        return dashboardView()
    }
  }

  return (
    <LauncherVersionProvider value={launcherVersion}>
      <ServerUpdateProvider value={serverUpdate}>
      <TooltipProvider delayDuration={180}>
        {/* data-evejs-renderer="react"：G1 运行时自检（src-tauri/src/ipc/smoke.rs）靠它判定 React
            渲染层真的挂载了（要求该节点有子元素）。属性不可改名、不可删除。 */}
        <div
          data-evejs-renderer="react"
          className="relative flex h-screen flex-col overflow-hidden bg-background text-foreground"
        >
          {/* 环境光与参考网格：低光指挥室里唯一的装饰层。
              星图只留在开机动画（boot/init.ts），进主界面之后不再跑 ——
              常驻动效会跟面板里的读数抢注意力，也白耗一个 30fps 的绘制循环。 */}
          <div
            className="mission-glow pointer-events-none fixed inset-0 z-0"
            aria-hidden="true"
          />
          <div
            className="mission-grid pointer-events-none fixed inset-0 z-0"
            aria-hidden="true"
          />
          {isSpringFestivalActive() ? (
            <>
              <SkinOrnaments />
              {legalAcknowledged ? <LotteryWheel /> : null}
            </>
          ) : null}

          {/* 右键只留 刷新 / 复制 / 粘贴：原生那套 WebView2 菜单在启动器里全是噪音 */}
          <AppContextMenu />

          <div className={cn("relative z-10 flex min-h-0 flex-1 flex-col", guideActive ? "guide-blur-content" : "")}>
            <TopBar onInspectService={inspectService} services={launcher.services} />

            <div className="flex min-h-0 flex-1">
              <main
                key={view}
                className="page-surface min-w-0 flex-1 scroll-smooth overflow-y-auto overscroll-contain p-5 pb-24"
              >
                {renderView()}
              </main>
            </div>
            <BottomDock
              active={view}
              onNavigate={setView}
              badges={navBadges}
              groups={navGroups}
            />

            <StatusBar
              env={env}
              services={launcher.services}
              session={launcher.session}
              warmup={launcher.warmup}
              metrics={launcher.metrics}
              onOpenLegalNotice={legalAcknowledged ? () => setLegalOpen(true) : undefined}
            />
          </div>

          <LegalNoticeDialog
            open={legalOpen}
            onOpenChange={(next) => (next ? setLegalOpen(true) : closeLegalNotice())}
          />

          {/* 服务端升级引导：整屏模糊遮罩 + 聚焦卡片，挂在根层级盖住所有内容 */}
          <ServerUpgradeHint
            onNavigate={setView}
            onActive={setGuideActive}
            version={launcherVersion.version}
            ready={!splashMounted}
          />
        </div>

        <BackupMigrationDialog />
        <Toaster />
        <ClosePrompt />
      </TooltipProvider>
      </ServerUpdateProvider>
    </LauncherVersionProvider>
  )
}

export default App
