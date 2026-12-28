import { useEffect, useState } from "react"
import { toast } from "sonner"
import { Check, Minus, Square, X } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useLocale } from "@/components/shell/locale-provider"
import { LogoMark } from "@/components/shell/logo-mark"
import { ServiceChip } from "@/components/shell/service-chip"
import { useLauncherVersion } from "@/components/shell/launcher-version"
import { call, callOr, type RawSponsorsSnapshot } from "@/lib/ipc"
import { localeFlagCode, localeName } from "@/lib/i18n"
import { PlayerFlag } from "@/lib/player-name"
import { LAUNCHER_META, type Service } from "@/lib/mock"
import { sponsorEntriesFrom } from "@/lib/sponsors"
import { recordSponsorVerified } from "@/lib/achievement-counters"

function useClock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return now.toLocaleTimeString("zh-CN", { hour12: false })
}

/**
 * 赞助渠道的收款码。两张图各自带说明文字，比例也不一样，所以统一按高度contain，
 * 底衬一块白板：二维码在深色底上会扫不出来，白底是功能需要不是配色选择。
 */
const SPONSOR_CODES = [
  // 相对路径：React 页挂在 react/ 子目录下，根路径 / 取不到这两张图
  { id: "wechat", label: "微信", src: "./sponsor-wechat.jpg", hint: "扫码赞赏" },
  { id: "paypal", label: "PayPal", src: "./sponsor-paypal.jpg", hint: "海外赞助" },
]

export function TopBar({
  onInspectService,
  services,
}: {
  onInspectService: (name: string) => void
  services: Service[]
}) {
  const clock = useClock()
  const { version } = useLauncherVersion()
  const { locale, setLocale, languages, t } = useLocale()
  const [sponsorName, setSponsorName] = useState("")
  const [sponsorChecking, setSponsorChecking] = useState(false)

  async function verifySponsor() {
    const name = sponsorName.trim()
    if (!name) {
      toast.error(t("请输入赞助时使用的名字"))
      return
    }
    setSponsorChecking(true)
    try {
      const raw = await callOr<RawSponsorsSnapshot>("sponsorsSnapshot", null, true)
      const entries = sponsorEntriesFrom(raw)
      const matched = entries.filter(
        (entry) => entry.name.trim().toLowerCase() === name.toLowerCase()
      )
      if (matched.length === 0) {
        toast.info(t("暂时没在赞助人名单里找到这个名字"), {
          description: t("名单由维护者定期更新，请稍后再试。"),
        })
        return
      }
      const cnyTotal = matched
        .filter((entry) => entry.currency.trim().toUpperCase() === "CNY")
        .reduce((sum, entry) => sum + entry.amount, 0)
      if (cnyTotal >= 100) {
        recordSponsorVerified(name, cnyTotal)
        setSponsorName("")
        toast.success(t("已确认赞助，成就已解锁"))
      } else {
        toast.info(t("赞助金额未满 100 元，暂不能解锁"))
      }
    } finally {
      setSponsorChecking(false)
    }
  }

  return (
    // data-tauri-drag-region="deep"：整条顶栏都能拖着走窗口（窗口无系统边框，
    // 见 src-tauri/src/lib.rs 的 decorations(false)）；按钮 / 输入框等可点元素自动豁免
    <header
      data-tauri-drag-region="deep"
      className="relative flex h-[58px] shrink-0 items-center gap-4 border-b border-border bg-card/85 px-4 backdrop-blur"
    >
      {/* 底部一条青色信号线，标出「这是活动界面」 */}
      <span className="pointer-events-none absolute inset-x-0 -bottom-px h-px bg-gradient-to-r from-transparent via-primary/60 to-transparent" />

      <div className="flex min-w-[230px] items-center gap-3">
        <LogoMark className="size-8 shrink-0" />
        <div className="leading-none">
          <div className="text-[14px] font-bold tracking-[0.16em] text-foreground">
            EVEJS COMMAND
          </div>
          <div className="tabular mt-1 text-[10px] tracking-[0.2em] text-primary/85">
            SERVER LAUNCHER · {version}
          </div>
        </div>
      </div>

      <Separator orientation="vertical" className="h-8" />

      <div className="hidden items-center gap-2 xl:flex">
        {services.map((s) => (
          <ServiceChip
            key={s.id}
            service={s}
            onClick={() => onInspectService(s.name)}
          />
        ))}
      </div>

      <div className="flex-1" />

      <div className="hidden text-right leading-none sm:block">
        <div className="tabular text-[14px] font-semibold text-foreground">{clock}</div>
        <div className="tabular mt-1 text-[10px] tracking-[0.2em] text-tertiary">
          本地时间
        </div>
      </div>

      <Separator orientation="vertical" className="hidden h-8 sm:block" />

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" className="gap-1.5">
            {/* 当前语言挂它自己的旗子；清单外的语言退化成地球图标 */}
            <PlayerFlag country={localeFlagCode(locale)} className="h-3 w-4" />
            <span data-i18n-skip className="hidden sm:inline">
              {localeName(locale)}
            </span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuLabel>界面语言</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {languages.map((item) => (
            <DropdownMenuItem key={item.code} onClick={() => void setLocale(item.code)}>
              {/* 语言名按各自母语显示，永不翻译：data-i18n-skip 挡住翻译桥 */}
              <PlayerFlag country={item.flagCode} className="mr-2" />
              <span data-i18n-skip>{item.name}</span>
              {item.code === locale ? (
                <Check className="ml-auto size-3.5 text-primary" />
              ) : null}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="hidden items-center gap-2.5 rounded-md border border-border bg-secondary/60 px-2.5 py-1.5 transition-colors hover:border-telemetry/45 focus-visible:outline-none focus-visible:shadow-focus lg:flex"
          >
            <span className="grid size-6 place-items-center rounded-sm border border-telemetry/40 bg-telemetry/10 text-[10px] font-bold text-telemetry">
              TS
            </span>
            <span className="text-left leading-none">
              {/* 两行都不许折：顶栏挤的时候 flex 会把 TOKEN SPONSOR 拆成两行，很难看 */}
              <span className="block whitespace-nowrap text-[12px] text-foreground">
                {LAUNCHER_META.sponsorTitle}
              </span>
              <span className="mt-0.5 block whitespace-nowrap font-mono text-[10px] tracking-[0.14em] text-telemetry">
                TOKEN SPONSOR
              </span>
            </span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-80 p-3">
          <div className="flex items-baseline gap-2">
            <span className="panel-label">赞助渠道</span>
            <span className="text-[10px] text-tertiary">
              扫码即可，金额随意
            </span>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {SPONSOR_CODES.map((channel) => (
              <div key={channel.id}>
                {/* 白板 + 原图自带的白底拼在一起，深色界面里不会剩一圈黑边 */}
                <div className="rounded-md border border-border bg-white p-1.5">
                  <img
                    src={channel.src}
                    alt={t("{label}收款码", { label: channel.label })}
                    className="h-40 w-full rounded-sm object-contain"
                  />
                </div>
                <div className="mt-1.5 flex items-baseline justify-center gap-1.5">
                  <span className="text-[11px] font-semibold text-foreground">
                    {channel.label}
                  </span>
                  <span className="text-[10px] text-tertiary">
                    {channel.hint}
                  </span>
                </div>
              </div>
            ))}
          </div>
          <p className="mt-2.5 text-[10px] leading-relaxed text-tertiary">
            启动器免费提供，赞助用于维持更新服务器开销。二维码来自{" "}
            {LAUNCHER_META.sponsor}，请核对收款人后再转账。
          </p>
          <div className="mt-3 border-t border-border pt-2.5">
            <div className="panel-label">{t("已付款？验证赞助成就")}</div>
            <div className="mt-1.5 flex gap-1.5">
              <Input
                value={sponsorName}
                onChange={(event) => setSponsorName(event.target.value)}
                placeholder={t("输入赞助时使用的名字")}
                className="h-8 text-[11px]"
              />
              <Button
                type="button"
                size="sm"
                disabled={sponsorChecking}
                onClick={() => void verifySponsor()}
                className="shrink-0"
              >
                {t("验证")}
              </Button>
            </div>
            <p className="mt-1.5 text-[10px] leading-relaxed text-tertiary">
              {t("付款后名字会出现在赞助人名单中，人民币累计金额达到对应档位即可解锁。")}
            </p>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>

      <Separator orientation="vertical" className="hidden h-8 lg:block" />

      <div className="hidden items-center gap-1 lg:flex">
        {[
          { icon: Minus, label: "最小化", action: "windowMinimize" },
          { icon: Square, label: "最大化", action: "windowToggleMaximize" },
          { icon: X, label: "关闭", action: "windowClose" },
        ].map(({ icon: Icon, label, action }) => (
          <Button
            key={label}
            variant="ghost"
            size="icon-sm"
            title={label}
            onClick={() => {
              // 窗口无系统边框（tauri.conf.json decorations:false），这三个按钮是唯一的窗口控制入口
              void call(action).catch(() =>
                toast.info(t("{label}：当前不在启动器窗口里", { label }))
              )
            }}
          >
            <Icon />
            <span className="sr-only">{label}</span>
          </Button>
        ))}
      </div>
    </header>
  )
}
