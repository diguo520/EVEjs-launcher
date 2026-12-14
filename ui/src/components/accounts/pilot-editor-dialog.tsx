import { type ReactNode, useEffect, useMemo, useState } from "react"
import {
  Ban,
  Boxes,
  BrainCircuit,
  Code2,
  Crown,
  Loader2,
  MapPin,
  Package,
  Plus,
  Save,
  Search,
  Ship,
  Trash2,
  Undo2,
  UserRound,
  Wallet,
} from "lucide-react"
import { toast } from "sonner"

import { useLocale } from "@/components/shell/locale-provider"
import { CategoryTree } from "@/components/market/category-tree"
import { ItemIcon } from "@/components/market/item-icon"
import { ItemTooltip } from "@/components/market/item-tooltip"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useManualData } from "@/hooks/use-manual-data"
import { usePilotEditor } from "@/hooks/use-pilot-editor"
import { loadSharedTypeInfo } from "@/hooks/use-market"
import { t, type LocaleCode } from "@/lib/i18n"
import { callOr } from "@/lib/ipc"
import type { RawMarketCatalog, RawMarketTypeInfo } from "@/lib/ipc"
import { markUnsaved } from "@/lib/unsaved"
import {
  filterTypeRows,
  namePair,
  toCatalog,
  type MarketCatalog,
} from "@/lib/market-logic"
import {
  MAX_WALLET,
  addItem,
  addShip,
  movePilotItem,
  pilotContentsOf,
  pilotCurrentLocationValue,
  pilotGoods,
  pilotIsActiveShip,
  pilotItemName,
  pilotLocationOptions,
  pilotShips,
  pilotSkillPoints,
  removePilotItem,
  removeSkill,
  renamePilotShip,
  setItemQuantity,
  setShipQuantity,
  setSkillLevel,
  type PilotDetail,
  type PilotDraftData,
  type PilotItem,
  type PilotLocationOption,
  type PilotSkillCatalogEntry,
  type PilotTypeSearchEntry,
} from "@/lib/pilot-editor-model"
import { cn } from "@/lib/utils"

type PilotTab = "overview" | "account" | "skills" | "hangar" | "advanced"

export function PilotEditorDialog({
  detail,
  onClose,
  onSaved,
}: {
  detail: { characterId: string; characterName: string }
  onClose: () => void
  onSaved: () => void
}) {
  const { t: tr, locale } = useLocale()
  const editor = usePilotEditor(detail.characterId, locale, onSaved)
  const [tab, setTab] = useState<PilotTab>("overview")
  const [picker, setPicker] = useState<"item" | "ship" | null>(null)

  async function save() {
    const reply = await editor.save()
    if (!reply.ok) {
      toast.error(tr("角色数据保存失败"), { description: tr(reply.reason ?? "") })
      return
    }
    toast.success(tr("角色数据保存成功"), {
      description: reply.backupPath
        ? tr("保存前备份：{path}", { path: reply.backupPath })
        : undefined,
    })
  }

  const draft = editor.draft
  const pilotDetail = editor.detail

  // 关窗口也要拦：App 的 beforeunload 只认这个登记处（H4），不登记就静默丢改动。
  useEffect(() => {
    markUnsaved("pilot-editor", editor.dirty)
    return () => markUnsaved("pilot-editor", false)
  }, [editor.dirty])

  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (open) return
          // 有未保存改动时先问一句，别让点遮罩/按 Esc 把编辑结果静默丢掉。
          if (editor.dirty && !window.confirm(tr("放弃未保存的改动？"))) return
          onClose()
        }}
      >
        <DialogContent className="max-w-6xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UserRound className="size-4 text-primary" />
              {tr("角色资产管理")} · {detail.characterName}
            </DialogTitle>
            <DialogDescription>
              {tr(
                "修改账号、钱包、技能和机库。服务端运行中只读；停止主服务器后才能保存。保存会生成完整 SQLite 备份。",
              )}
            </DialogDescription>
          </DialogHeader>

          {editor.error ? (
            <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3">
              <p className="text-[12px] font-medium text-destructive">{tr("角色数据读取失败")}</p>
              <p className="mt-1 text-[11px] text-muted-foreground">{editor.error}</p>
              <Button className="mt-3" size="sm" variant="secondary" onClick={editor.reload}>
                {editor.loading ? <Loader2 className="animate-spin" /> : <Undo2 />}
                {tr("重新读取")}
              </Button>
            </div>
          ) : editor.loading || !draft || !pilotDetail ? (
            <div className="flex h-72 items-center justify-center gap-2 text-[12px] text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              {tr("正在读取角色数据…")}
            </div>
          ) : (
            <Tabs value={tab} onValueChange={(next) => setTab(next as PilotTab)}>
              <TabsList className="w-full justify-start">
                <TabsTrigger value="overview">
                  <UserRound /> {tr("概览")}
                </TabsTrigger>
                <TabsTrigger value="account">
                  <Crown /> {tr("账号")}
                </TabsTrigger>
                <TabsTrigger value="skills">
                  <BrainCircuit /> {tr("技能")}
                </TabsTrigger>
                <TabsTrigger value="hangar">
                  <Package /> {tr("机库")}
                </TabsTrigger>
                <TabsTrigger value="advanced">
                  <Code2 /> {tr("高级")}
                </TabsTrigger>
              </TabsList>
              <TabsContent value="overview" className="mt-3">
                <ScrollArea className="h-[62vh] pr-3">
                  <PilotOverviewTab detail={pilotDetail} draft={draft} editor={editor} />
                </ScrollArea>
              </TabsContent>
              <TabsContent value="account" className="mt-3">
                <ScrollArea className="h-[62vh] pr-3">
                  <PilotAccountTab detail={pilotDetail} draft={draft} editor={editor} />
                </ScrollArea>
              </TabsContent>
              <TabsContent value="skills" className="mt-3">
                <PilotSkillsTab draft={draft} editor={editor} />
              </TabsContent>
              <TabsContent value="hangar" className="mt-3">
                <PilotHangarTab
                  detail={pilotDetail}
                  draft={draft}
                  editor={editor}
                  onPick={setPicker}
                />
              </TabsContent>
              <TabsContent value="advanced" className="mt-3">
                <PilotAdvancedTab draft={draft} editor={editor} />
              </TabsContent>
            </Tabs>
          )}

          <DialogFooter className="items-center gap-2 sm:justify-between">
            <span
              className={cn(
                "text-[11px]",
                editor.errors.length > 0 ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {editor.errors[0] ??
                (editor.dirty ? tr("有未保存的角色改动") : tr("还没有改动"))}
            </span>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" disabled={!editor.dirty} onClick={editor.discard}>
                <Undo2 /> {tr("放弃改动")}
              </Button>
              <Button
                size="sm"
                disabled={!editor.dirty || editor.saving || editor.errors.length > 0}
                onClick={() => void save()}
              >
                {editor.saving ? <Loader2 className="animate-spin" /> : <Save />}
                {tr("保存角色")}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {picker && draft ? (
        <PilotTypePicker
          kind={picker}
          draft={draft}
          editor={editor}
          onClose={() => setPicker(null)}
        />
      ) : null}
    </>
  )
}

type PilotEditor = ReturnType<typeof usePilotEditor>

function PilotOverviewTab({
  detail,
  draft,
  editor,
}: {
  detail: PilotDetail
  draft: PilotDraftData
  editor: PilotEditor
}) {
  const { t: tr } = useLocale()
  const character = draft.character
  const activeShip = pilotShips(draft).find((ship) => pilotIsActiveShip(draft, ship))

  function characterField<K extends keyof typeof character>(key: K, value: (typeof character)[K]) {
    editor.update((current) => ({
      ...current,
      character: { ...current.character, [key]: value },
    }))
  }

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Panel icon={UserRound} title={tr("角色身份")}>
        <Field label={tr("角色名")}>
          <Input
            value={String(character.characterName ?? "")}
            onChange={(event) => characterField("characterName", event.target.value)}
          />
        </Field>
        <Field label={tr("当前舰船名")}>
          <Input
            value={String(character.shipName ?? "")}
            onChange={(event) => {
              const name = event.target.value
              editor.update((current) => {
                const next = {
                  ...current,
                  character: { ...current.character, shipName: name },
                }
                return activeShip && name.trim() ? renamePilotShip(next, activeShip, name) : next
              })
            }}
          />
        </Field>
        <Field label={tr("个人简介")}>
          <Textarea
            rows={4}
            value={String(character.description ?? "")}
            onChange={(event) => characterField("description", event.target.value)}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3 text-[11px]">
          <Readout label={tr("军团")} value={detail.summary.corporationName} />
          <Readout label={tr("空间站")} value={detail.summary.stationName} />
          <Readout label={tr("星系")} value={detail.summary.solarSystemName} />
          <Readout label={tr("舰船")} value={detail.summary.shipName} />
        </div>
      </Panel>

      <Panel icon={Wallet} title={tr("钱包")}>
        <MoneyField
          label="ISK"
          value={Number(character.balance) || 0}
          max={MAX_WALLET}
          onChange={(value) => characterField("balance", value)}
        />
        <MoneyField
          label="PLEX"
          value={Number(character.plexBalance) || 0}
          onChange={(value) => characterField("plexBalance", value)}
        />
        <MoneyField
          label="AUR"
          value={Number(character.aurBalance) || 0}
          onChange={(value) => characterField("aurBalance", value)}
        />
        <div className="mt-4 rounded-lg border border-input/60 bg-background/30 p-3">
          <div className="flex items-center justify-between">
            <Label>{tr("安全等级")}</Label>
            <b className="tabular text-[12px]">
              {(Number(character.securityStatus) || 0).toFixed(1)}
            </b>
          </div>
          <input
            type="range"
            min={-10}
            max={5}
            step={0.1}
            value={Number(character.securityStatus) || 0}
            onChange={(event) => characterField("securityStatus", Number(event.target.value))}
            className="mt-3 w-full accent-primary"
          />
          <div className="mt-1 flex justify-between text-[9px] text-tertiary">
            <span>-10</span>
            <span>0</span>
            <span>+5</span>
          </div>
        </div>
      </Panel>
    </div>
  )
}

function PilotAccountTab({
  detail,
  draft,
  editor,
}: {
  detail: PilotDetail
  draft: PilotDraftData
  editor: PilotEditor
}) {
  const { t: tr } = useLocale()
  const accountGM = typeof draft.account.isGM === "boolean" ? draft.account.isGM : detail.summary.isGM
  const banned = typeof draft.account.banned === "boolean" ? draft.account.banned : detail.summary.banned

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Panel icon={Crown} title={tr("账号信息")}>
        <Field label={tr("账号名")}>
          <Input
            value={draft.accountName}
            onChange={(event) =>
              editor.update((current) => ({ ...current, accountName: event.target.value }))
            }
          />
        </Field>
        <div className="grid grid-cols-2 gap-3 text-[11px]">
          <Readout label={tr("账号 ID")} value={String(draft.account.id ?? "—")} />
          <Readout label={tr("角色 ID")} value={detail.characterId} />
          <Readout label={tr("技能数量")} value={String(Object.keys(draft.skills).length)} />
          <Readout label={tr("物品数量")} value={String(Object.keys(draft.items).length)} />
        </div>
      </Panel>

      <Panel icon={Crown} title={tr("权限与游戏时间")}>
        <ToggleRow
          icon={Crown}
          label={tr("授予 GM 权限")}
          checked={Boolean(accountGM)}
          onChange={(checked) =>
            editor.update((current) => ({
              ...current,
              account: { ...current.account, isGM: checked },
            }))
          }
        />
        <ToggleRow
          icon={Ban}
          label={tr("封禁账号")}
          checked={Boolean(banned)}
          onChange={(checked) =>
            editor.update((current) => ({
              ...current,
              account: { ...current.account, banned: checked },
            }))
          }
        />
        <Field label={tr("剩余游戏天数")}>
          <Input
            type="number"
            min={0}
            max={36500}
            value={Number(draft.character.daysLeft) || 0}
            onChange={(event) =>
              editor.update((current) => ({
                ...current,
                character: {
                  ...current.character,
                  daysLeft: Math.max(0, Number(event.target.value) || 0),
                },
              }))
            }
          />
        </Field>
      </Panel>
    </div>
  )
}

function PilotSkillsTab({
  draft,
  editor,
}: {
  draft: PilotDraftData
  editor: PilotEditor
}) {
  const { t: tr, locale } = useLocale()
  const [query, setQuery] = useState("")
  const [mode, setMode] = useState<"all" | "known" | "missing">("all")
  const catalog = editor.catalog?.skills ?? []

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return catalog
      .filter((skill) => {
        const owned = Boolean(draft.skills[String(skill.typeID)])
        if (mode === "known" && !owned) return false
        if (mode === "missing" && owned) return false
        if (!needle) return true
        return [
          skill.displayName,
          skill.displayGroupName,
          skill.itemName,
          skill.groupName,
        ]
          .join(" ")
          .toLowerCase()
          .includes(needle)
      })
      .sort((left, right) => {
        const group = (left.displayGroupName ?? left.groupName).localeCompare(
          right.displayGroupName ?? right.groupName,
          locale === "zh" ? "zh-CN" : locale,
        )
        if (group !== 0) return group
        return (left.displayName ?? left.itemName).localeCompare(
          right.displayName ?? right.itemName,
          locale === "zh" ? "zh-CN" : locale,
        )
      })
  }, [catalog, draft.skills, locale, mode, query])

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Metric label={tr("已学技能")} value={String(Object.keys(draft.skills).length)} />
        <Metric label={tr("技能点")} value={pilotSkillPoints(draft.skills).toLocaleString("en-US")} />
        <Metric label={tr("目录技能")} value={String(catalog.length)} />
        <Metric label={tr("达到 V")} value={String(Object.values(draft.skills).filter((skill) => Number(skill.skillLevel) >= 5).length)} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-tertiary" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={tr("搜索技能名或分组")}
            className="h-8 pl-8"
          />
        </div>
        {(["all", "known", "missing"] as const).map((item) => (
          <Button
            key={item}
            size="sm"
            variant={mode === item ? "secondary" : "ghost"}
            onClick={() => setMode(item)}
          >
            {item === "all" ? tr("全部") : item === "known" ? tr("已学") : tr("未学")}
          </Button>
        ))}
      </div>
      <ScrollArea className="h-[50vh] rounded-lg border border-input/60">
        <ul className="divide-y divide-border/60">
          {rows.map((skill) => (
            <SkillRow
              key={skill.typeID}
              skill={skill}
              draft={draft}
              onChange={(level) =>
                editor.update((current) => setSkillLevel(current, skill, level))
              }
              onRemove={() =>
                editor.update((current) => removeSkill(current, String(skill.typeID)))
              }
            />
          ))}
          {rows.length === 0 ? (
            <li className="p-8 text-center text-[12px] text-tertiary">{tr("没有匹配的技能")}</li>
          ) : null}
        </ul>
      </ScrollArea>
    </div>
  )
}

function SkillRow({
  skill,
  draft,
  onChange,
  onRemove,
}: {
  skill: PilotSkillCatalogEntry
  draft: PilotDraftData
  onChange: (level: number) => void
  onRemove: () => void
}) {
  const { t: tr } = useLocale()
  const owned = draft.skills[String(skill.typeID)]
  const level = owned ? Number(owned.skillLevel ?? owned.trainedSkillLevel ?? 0) : 0
  return (
    <li className="flex items-center gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12px] font-medium">
          {skill.displayName ?? skill.itemName}
        </div>
        <div className="text-[10px] text-tertiary">
          {skill.displayGroupName ?? skill.groupName} ·{" "}
          {tr("等级 {value}", { value: skill.skillRank })}
        </div>
      </div>
      <div className="flex items-center gap-1">
        {[1, 2, 3, 4, 5].map((target) => (
          <button
            key={target}
            type="button"
            title={tr("等级 {value}", { value: target })}
            onClick={() => onChange(level === target ? target - 1 : target)}
            className={cn(
              "size-6 rounded-sm border text-[10px] transition-colors",
              level >= target
                ? "border-primary bg-primary/20 text-primary"
                : "border-input bg-background/40 text-tertiary hover:border-primary/45",
            )}
          >
            {target}
          </button>
        ))}
      </div>
      <span className="tabular w-24 text-right text-[10px] text-tertiary">
        {owned ? Number(owned.skillPoints || 0).toLocaleString("en-US") : "—"}
      </span>
      <Button
        size="icon-sm"
        variant="ghost"
        className="size-7"
        disabled={!owned}
        onClick={onRemove}
        title={t("移除技能")}
      >
        <Trash2 />
      </Button>
    </li>
  )
}

function PilotHangarTab({
  detail,
  draft,
  editor,
  onPick,
}: {
  detail: PilotDetail
  draft: PilotDraftData
  editor: PilotEditor
  onPick: (kind: "item" | "ship") => void
}) {
  const { t: tr, locale } = useLocale()
  const loadTypeInfo = usePilotTypeInfo(locale)
  const collator = locale === "zh" ? "zh-CN" : locale
  const ships = pilotShips(draft).sort((left, right) =>
    pilotItemDisplayName(draft, left).localeCompare(
      pilotItemDisplayName(draft, right),
      collator,
    ),
  )
  const goods = pilotGoods(draft).sort((left, right) =>
    pilotItemDisplayName(draft, left).localeCompare(
      pilotItemDisplayName(draft, right),
      collator,
    ),
  )
  // 正在驾驶的舰船删不掉（服务端也要它），清空舰船时保留它。
  const activeShipId = String(draft.character.shipID ?? "")
  const removableShipCount = ships.filter((ship) => String(ship.itemID) !== activeShipId).length

  function clearShips() {
    if (removableShipCount === 0) return
    if (!window.confirm(tr("确定清空全部舰船？正在驾驶的舰船会保留。"))) return
    editor.update((current) => {
      let next = current
      for (const ship of pilotShips(current)) {
        if (!pilotIsActiveShip(current, ship)) next = removePilotItem(next, ship)
      }
      return next
    })
  }

  function clearGoods() {
    if (goods.length === 0) return
    if (!window.confirm(tr("确定清空全部物品？"))) return
    editor.update((current) => {
      let next = current
      for (const item of pilotGoods(next)) next = removePilotItem(next, item)
      return next
    })
  }

  return (
    <ScrollArea className="h-[62vh] pr-3">
      <div className="space-y-4 pb-2">
        <SectionHeader
          icon={Ship}
          title={tr("舰船")}
          count={ships.length}
          action={
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive"
                disabled={removableShipCount === 0}
                title={tr("清空舰船")}
                onClick={clearShips}
              >
                <Trash2 /> {tr("清空舰船")}
              </Button>
              <Button size="sm" onClick={() => onPick("ship")}>
                <Plus /> {tr("添加舰船")}
              </Button>
            </div>
          }
        />
        <div className="grid grid-cols-[repeat(auto-fill,minmax(148px,1fr))] gap-2">
          {ships.map((ship) => (
            <ShipRow
              key={ship.itemID}
              ship={ship}
              detail={detail}
              draft={draft}
              editor={editor}
              loadTypeInfo={loadTypeInfo}
            />
          ))}
        </div>
        {ships.length === 0 ? <Empty text={tr("这个角色没有舰船")} /> : null}
        <SectionHeader
          icon={Boxes}
          title={tr("物品")}
          count={goods.length}
          action={
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive"
                disabled={goods.length === 0}
                title={tr("清空物品")}
                onClick={clearGoods}
              >
                <Trash2 /> {tr("清空物品")}
              </Button>
              <Button size="sm" onClick={() => onPick("item")}>
                <Plus /> {tr("添加物品")}
              </Button>
            </div>
          }
        />
        <div className="grid grid-cols-[repeat(auto-fill,minmax(148px,1fr))] gap-2">
          {goods.map((item) => (
            <ItemRow
              key={item.itemID}
              item={item}
              draft={draft}
              editor={editor}
              loadTypeInfo={loadTypeInfo}
            />
          ))}
        </div>
        {goods.length === 0 ? <Empty text={tr("这个角色没有物品")} /> : null}
      </div>
    </ScrollArea>
  )
}

function ShipRow({
  ship,
  detail,
  draft,
  editor,
  loadTypeInfo,
}: {
  ship: PilotItem
  detail: PilotDetail
  draft: PilotDraftData
  editor: PilotEditor
  loadTypeInfo: (typeId: number) => Promise<RawMarketTypeInfo | null>
}) {
  const { t: tr } = useLocale()
  const active = pilotIsActiveShip(draft, ship)
  const options = pilotLocationOptions(draft, { forShip: true, item: ship })
  const location = pilotCurrentLocationValue(ship, options)
  const contents = pilotContentsOf(draft, ship)
  // 单艘（quantity -1 / 1）显示 1；打包堆叠显示实际数量。
  const quantity = Number(ship.quantity) > 0 ? Number(ship.quantity) : 1
  const displayName = pilotItemDisplayName(draft, ship)
  const itemName = String(ship.itemName ?? "").trim()
  const sub = itemName && itemName !== displayName ? itemName : ""
  return (
    <div
      className={cn(
        "relative flex min-w-0 flex-col gap-2 rounded-lg border border-input/60 bg-background/30 p-2.5",
        active && "border-primary/45 bg-primary/5",
      )}
    >
      <Button
        size="icon-sm"
        variant="ghost"
        className="absolute right-1 top-1 z-10 size-6 text-destructive"
        disabled={active}
        title={active ? tr("不能删除正在驾驶的舰船") : tr("删除舰船")}
        onClick={() => {
          if (window.confirm(tr("删除舰船及其货舱内容？"))) {
            editor.update((current) => removePilotItem(current, ship))
          }
        }}
      >
        <Trash2 className="size-3" />
      </Button>
      <ItemTooltip
        typeId={Number(ship.typeID ?? 0)}
        name={displayName}
        sub={sub}
        volume={Number(ship.volume ?? 0)}
        catId={6}
        group={draft.localizedTypes[String(ship.typeID)]?.groupName ?? ""}
        load={loadTypeInfo}
      >
        <div className="flex min-w-0 items-center gap-2 pr-5">
          <ItemIcon typeId={ship.typeID} kind="ship" size={46} />
          <div className="min-w-0 flex-1">
            <Input
              value={displayName}
              onChange={(event) => {
                const name = event.target.value
                editor.update((current) => {
                  if (name.trim()) return renamePilotShip(current, ship, name)
                  return {
                    ...current,
                    character:
                      String(current.character.shipID) === String(ship.itemID)
                        ? { ...current.character, shipName: "" }
                        : current.character,
                    items: {
                      ...current.items,
                      [String(ship.itemID)]: { ...ship, shipName: "", itemName: "" },
                    },
                  }
                })
              }}
              className="h-6 border-transparent bg-transparent px-0 text-[11px] font-medium hover:border-input/60 focus-visible:border-primary/60"
            />
            <div className="mt-0.5 flex flex-wrap gap-x-1.5 text-[9px] text-tertiary">
              <span>{tr("Type {id}", { id: ship.typeID ?? "—" })}</span>
              {active ? <span className="text-primary">{tr("正在驾驶")}</span> : null}
              {contents.length > 0 ? (
                <span>{tr("货舱 {count} 项", { count: contents.length })}</span>
              ) : null}
            </div>
          </div>
        </div>
      </ItemTooltip>
      <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-1.5">
        <span className="text-[9px] text-tertiary">{tr("数量")}</span>
        <Input
          type="number"
          min={1}
          disabled={active}
          value={quantity}
          onChange={(event) =>
            editor.update((current) =>
              setShipQuantity(current, ship, Number(event.target.value)),
            )
          }
          className="h-6 text-[10px]"
        />
        <span className="text-[9px] text-tertiary">{tr("位置")}</span>
        {active ? (
          <span className="flex items-center gap-1 truncate text-[9px] text-primary">
            <MapPin className="size-3 shrink-0" />
            {tr("位置跟随角色")}
          </span>
        ) : options.length > 0 ? (
          <LocationSelect
            value={location}
            options={options}
            compact
            onChange={(next) =>
              editor.update((current) => movePilotItem(current, ship, next))
            }
          />
        ) : (
          <span className="truncate text-[9px] text-tertiary">{detail.summary.stationName}</span>
        )}
      </div>
    </div>
  )
}

function ItemRow({
  item,
  draft,
  editor,
  loadTypeInfo,
}: {
  item: PilotItem
  draft: PilotDraftData
  editor: PilotEditor
  loadTypeInfo: (typeId: number) => Promise<RawMarketTypeInfo | null>
}) {
  const { t: tr } = useLocale()
  const options = pilotLocationOptions(draft, { item })
  const displayName = pilotItemDisplayName(draft, item)
  const itemName = String(item.itemName ?? "").trim()
  const sub = itemName && itemName !== displayName ? itemName : ""
  return (
    <div className="relative flex min-w-0 flex-col gap-2 rounded-lg border border-input/60 bg-background/30 p-2.5">
      <Button
        size="icon-sm"
        variant="ghost"
        className="absolute right-1 top-1 z-10 size-6 text-destructive"
        title={tr("删除物品")}
        onClick={() => editor.update((current) => removePilotItem(current, item))}
      >
        <Trash2 className="size-3" />
      </Button>
      <ItemTooltip
        typeId={Number(item.typeID ?? 0)}
        name={displayName}
        sub={sub}
        volume={Number(item.volume ?? 0)}
        catId={Number(item.categoryID ?? 0)}
        group={draft.localizedTypes[String(item.typeID)]?.groupName ?? ""}
        load={loadTypeInfo}
      >
        <div className="flex min-w-0 items-center gap-2 pr-5">
          <ItemIcon typeId={item.typeID} categoryId={item.categoryID} size={46} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[11px] font-medium">{displayName}</p>
            <p className="text-[9px] text-tertiary">
              Type {item.typeID ?? "—"} · #{item.itemID}
            </p>
          </div>
        </div>
      </ItemTooltip>
      <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-1.5">
        <span className="text-[9px] text-tertiary">{tr("数量")}</span>
        <Input
          type="number"
          min={1}
          value={Number(item.quantity) > 0 ? Number(item.quantity) : 1}
          onChange={(event) =>
            editor.update((current) =>
              setItemQuantity(current, item, Number(event.target.value)),
            )
          }
          className="h-6 text-[10px]"
        />
        <span className="text-[9px] text-tertiary">{tr("位置")}</span>
        <LocationSelect
          value={pilotCurrentLocationValue(item, options)}
          options={options}
          compact
          onChange={(next) =>
            editor.update((current) => movePilotItem(current, item, next))
          }
        />
      </div>
    </div>
  )
}

function usePilotTypeInfo(locale: LocaleCode) {
  useEffect(() => {
    void loadSharedTypeInfo(0, locale)
  }, [locale])

  return (typeId: number) => loadSharedTypeInfo(typeId, locale)
}

function LocationSelect({
  value,
  options,
  compact = false,
  onChange,
}: {
  value: string
  options: PilotLocationOption[]
  compact?: boolean
  onChange: (location: PilotLocationOption) => void
}) {
  const { t: tr } = useLocale()
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        const option = options.find((item) => item.value === next)
        if (option) onChange(option)
      }}
    >
      <SelectTrigger className={compact ? "mt-0 h-7 text-[10px]" : "mt-2 h-8 text-[11px]"}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {locationLabel(option, tr)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function PilotAdvancedTab({ draft, editor }: { draft: PilotDraftData; editor: PilotEditor }) {
  const { t: tr } = useLocale()
  const [section, setSection] = useState<"account" | "character" | "skills" | "items">("character")
  const value =
    section === "account"
      ? draft.account
      : section === "character"
        ? draft.character
        : section === "skills"
          ? draft.skills
          : draft.items
  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-[11px] text-muted-foreground">
        {tr("高级 JSON 直接编辑。保存前服务端仍会校验角色、账号、技能点和物品归属。")}
      </div>
      <div className="flex flex-wrap gap-1">
        {(["account", "character", "skills", "items"] as const).map((item) => (
          <Button
            key={item}
            size="sm"
            variant={section === item ? "secondary" : "ghost"}
            onClick={() => setSection(item)}
          >
            {item}
          </Button>
        ))}
      </div>
      <JsonApplyEditor
        key={section}
        value={value}
        onApply={(next) =>
          editor.update((current) => ({ ...current, [section]: next }))
        }
      />
    </div>
  )
}

/** 打开一次「添加物品/舰船」后缓存的市场目录：2.3 MB，别再重复拉。 */
let PICKER_CATALOG_CACHE: MarketCatalog | null = null
const PICKER_BROWSE_LIMIT = 400

/** 找出「某类物品（SDE categoryID，舰船=6）数量最多」的根分类，用于打开舰船选择时自动定位。 */
function pickRootForCategory(catalog: MarketCatalog, categoryId: number): number | null {
  const table = catalog.types
  let bestId: number | null = null
  let bestCount = 0
  for (const root of catalog.roots) {
    const ids = new Set(catalog.idsUnder.get(root.id) ?? [])
    let count = 0
    for (let i = 0; i < table.length; i += 1) {
      if (table.catId[i] === categoryId && ids.has(table.mgId[i])) count += 1
    }
    if (count > bestCount) {
      bestCount = count
      bestId = root.id
    }
  }
  return bestId
}

function PilotTypePicker({
  kind,
  draft,
  editor,
  onClose,
}: {
  kind: "item" | "ship"
  draft: PilotDraftData
  editor: PilotEditor
  onClose: () => void
}) {
  const { t: tr, locale } = useLocale()
  const [query, setQuery] = useState("")
  const [rows, setRows] = useState<PilotTypeSearchEntry[]>([])
  const [selected, setSelected] = useState<PilotTypeSearchEntry | null>(null)
  const [loading, setLoading] = useState(false)
  const [quantity, setQuantity] = useState(1)
  const [shipName, setShipName] = useState("")
  const [catalog, setCatalog] = useState<MarketCatalog | null>(PICKER_CATALOG_CACHE)
  const [catalogLoading, setCatalogLoading] = useState(!PICKER_CATALOG_CACHE)
  const [nodeId, setNodeId] = useState<number | null>(null)
  const [resolving, setResolving] = useState(false)
  const options = pilotLocationOptions(draft, { forShip: kind === "ship" })
  const [locationValue, setLocationValue] = useState(options[0]?.value ?? "")
  const searchTypes = editor.searchTypes
  const ships = editor.catalog?.ships ?? []
  const shipByType = useMemo(
    () => new Map(ships.map((ship) => [ship.typeID, ship])),
    [ships],
  )
  const treeReady = Boolean(catalog?.sde && catalog.types.length > 0)
  // 物品名复用「物品市场」那一份中文对照表（ui/src/data/items.json）：和 market-page 走
  // 同一个 namePair 口径 —— 中文界面「中文名 / 英文名」两行，其它语言「英文名 / 中文名」。
  // 这样添加物品时看到的名称与市场页完全一致，不会退回到裸 SDE 英文名。
  const { rows: itemRows } = useManualData("items", kind === "item")
  const cnNames = useMemo(
    () => new Map(itemRows.map((row) => [row.typeID, row.nameCn] as const)),
    [itemRows],
  )
  /** 物品：拿到本地化主名（中文界面优先中文）。舰船沿用后端已本地化的 displayName。 */
  const localizedName = (typeId: number, english: string, fallback?: string) =>
    fallback ?? namePair(cnNames.get(typeId), english, locale).main

  // 复用「物品市场」的分类树：打开时就近拉一次市场目录（模块级缓存，只拉一次）。
  useEffect(() => {
    if (PICKER_CATALOG_CACHE) {
      setCatalog(PICKER_CATALOG_CACHE)
      setCatalogLoading(false)
      return
    }
    let alive = true
    setCatalogLoading(true)
    void callOr<RawMarketCatalog>("marketCatalog", null).then((raw) => {
      if (!alive) return
      const next = toCatalog(raw)
      PICKER_CATALOG_CACHE = next
      setCatalog(next)
      setCatalogLoading(false)
    })
    return () => {
      alive = false
    }
  }, [])

  // 添加舰船时默认跳到舰船所在的根分类，省得用户自己翻。
  useEffect(() => {
    if (!treeReady || catalog == null || kind !== "ship" || nodeId != null) return
    const root = pickRootForCategory(catalog, 6)
    if (root != null) setNodeId(root)
  }, [treeReady, catalog, kind, nodeId])

  // 名称搜索（保留原有本地化搜索路径）。
  useEffect(() => {
    let alive = true
    if (!query.trim()) {
      setRows([])
      setLoading(false)
      return () => {
        alive = false
      }
    }
    const timer = window.setTimeout(() => {
      setLoading(true)
      void searchTypes(kind, query)
        .then((remote) => {
          if (!alive) return
          setRows(remote)
          setLoading(false)
        })
        .catch(() => {
          if (!alive) return
          setRows([])
          setLoading(false)
        })
    }, 180)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [query, kind, searchTypes])

  // 分类浏览：所选分类节点下、与当前 kind 匹配的类型（按名称排序，渲染时再截断）。
  const browseIndices = useMemo(() => {
    if (!treeReady || catalog == null || nodeId == null || query.trim()) return []
    const table = catalog.types
    const out = filterTypeRows(catalog, { nodeId, query: "" }).filter((index) =>
      kind === "ship" ? table.catId[index] === 6 : table.catId[index] !== 6,
    )
    out.sort(
      (a, b) => table.name[a].localeCompare(table.name[b]) || table.typeId[a] - table.typeId[b],
    )
    return out
  }, [treeReady, catalog, nodeId, query, kind])
  const browseShown = browseIndices.slice(0, PICKER_BROWSE_LIMIT)

  /** 从分类列表里选中一条：舰船走已加载的舰船目录，物品用原搜索补齐本地化名与元数据。 */
  async function pickBrowse(index: number) {
    if (!catalog || resolving) return
    const table = catalog.types
    const typeId = table.typeId[index]
    const englishName = table.name[index]
    setResolving(true)
    try {
      if (kind === "ship") {
        const found = shipByType.get(typeId)
        if (found) {
          setSelected(found as unknown as PilotTypeSearchEntry)
          setShipName(found.displayName ?? found.name)
          return
        }
      }
      const remote = await searchTypes(kind, englishName)
      const hit = remote.find((row) => row.typeID === typeId)
      if (hit) {
        setSelected(hit)
        if (kind === "ship") setShipName(hit.displayName ?? hit.name)
        return
      }
      // 兜底：市场目录自带字段（物品足够；舰船缺 mass/capacity/radius 时退回 0）。
      setSelected({
        typeID: typeId,
        name: englishName,
        groupName: "",
        groupID: table.groupId[index],
        categoryID: table.catId[index],
        volume: table.volume[index],
        portionSize: table.portionSize[index],
      })
      if (kind === "ship") setShipName(englishName)
    } finally {
      setResolving(false)
    }
  }

  const location = options.find((option) => option.value === locationValue)

  function add() {
    if (!selected || !location) return
    if (kind === "ship") {
      editor.update((current) =>
        addShip(current, {
          typeID: selected.typeID,
          name: selected.name,
          groupName: selected.groupName,
          groupID: selected.groupID,
          categoryID: 6,
          mass: selected.mass ?? 0,
          volume: selected.volume ?? 0,
          capacity: selected.capacity ?? 0,
          radius: selected.radius ?? 0,
        }, shipName, location, quantity),
      )
    } else {
      editor.update((current) => addItem(current, selected, quantity, location))
    }
    onClose()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-6xl">
        <DialogHeader>
          <DialogTitle>
            {kind === "ship" ? tr("添加舰船") : tr("添加物品")}
          </DialogTitle>
          <DialogDescription>
            {tr("从服务端静态数据中搜索，物品不会写盘，直到点击保存角色。")}
          </DialogDescription>
        </DialogHeader>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-tertiary" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={kind === "ship" ? tr("搜索舰船") : tr("搜索物品")}
            className="h-9 pl-8"
            autoFocus
          />
        </div>
        <div
          className={cn(
            "grid gap-3",
            treeReady
              ? "md:grid-cols-[220px_minmax(0,1fr)_260px]"
              : "md:grid-cols-[minmax(0,1fr)_260px]",
          )}
        >
          {treeReady ? (
            <div className="h-[460px] overflow-hidden rounded-lg border border-input/60">
              <CategoryTree
                catalog={catalog as MarketCatalog}
                activeId={nodeId}
                onSelect={(id) => {
                  setNodeId(id)
                  setQuery("")
                }}
                locale={locale}
                className="h-full"
              />
            </div>
          ) : null}

          <ScrollArea className="h-[460px] rounded-lg border border-input/60">
            {query.trim() ? (
              loading ? (
                <div className="flex h-40 items-center justify-center gap-2 text-[11px] text-tertiary">
                  <Loader2 className="size-4 animate-spin" /> {tr("搜索中…")}
                </div>
              ) : rows.length === 0 ? (
                <div className="p-6 text-center text-[11px] text-tertiary">
                  {tr("没有匹配结果")}
                </div>
              ) : (
                <ul className="divide-y divide-border/60">
                  {rows.map((row) => (
                    <li key={row.typeID}>
                      <button
                        type="button"
                        onClick={() => {
                          setSelected(row)
                          if (kind === "ship") setShipName(row.displayName ?? row.name)
                        }}
                        className={cn(
                          "flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-primary/5",
                          selected?.typeID === row.typeID && "bg-primary/10",
                        )}
                      >
                        <ItemIcon
                          typeId={row.typeID}
                          categoryId={row.categoryID}
                          kind={kind}
                          size={28}
                          className="rounded-sm"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[11px] font-medium">
                            {row.displayName ?? row.name}
                          </p>
                          <p className="text-[9px] text-tertiary">
                            {row.displayGroupName ?? row.groupName} · Type {row.typeID}
                          </p>
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )
            ) : catalogLoading ? (
              <div className="flex h-40 items-center justify-center gap-2 text-[11px] text-tertiary">
                <Loader2 className="size-4 animate-spin" /> {tr("正在加载分类…")}
              </div>
            ) : !treeReady ? (
              <div className="p-6 text-center text-[11px] text-tertiary">
                {tr("输入名称开始搜索")}
              </div>
            ) : nodeId == null ? (
              <div className="p-6 text-center text-[11px] text-tertiary">
                {tr("在左侧选择分类，或输入名称搜索")}
              </div>
            ) : browseShown.length === 0 ? (
              <div className="p-6 text-center text-[11px] text-tertiary">
                {tr("该分类下没有匹配项")}
              </div>
            ) : (
              <>
                <ul className="divide-y divide-border/60">
                  {browseShown.map((index) => {
                    const table = (catalog as MarketCatalog).types
                    const typeId = table.typeId[index]
                    const shipMeta = kind === "ship" ? shipByType.get(typeId) : undefined
                    // 物品按 namePair 出「主名 + 副名」，与物品市场列表同一口径；
                    // 舰船沿用后端已本地化的 displayName + 群组名。
                    const pair =
                      kind === "ship"
                        ? { main: shipMeta?.displayName ?? table.name[index], sub: "" }
                        : namePair(cnNames.get(typeId), table.name[index], locale)
                    const label = pair.main
                    const sub = kind === "ship" ? (shipMeta?.displayGroupName ?? "") : pair.sub
                    return (
                      <li key={typeId}>
                        <button
                          type="button"
                          onClick={() => void pickBrowse(index)}
                          disabled={resolving}
                          className={cn(
                            "flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-primary/5",
                            selected?.typeID === typeId && "bg-primary/10",
                          )}
                        >
                          <ItemIcon
                            typeId={typeId}
                            categoryId={table.catId[index]}
                            kind={kind}
                            size={28}
                            className="rounded-sm"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[11px] font-medium">{label}</p>
                            <p className="text-[9px] text-tertiary">
                              {sub ? `${sub} · ` : ""}Type {typeId}
                            </p>
                          </div>
                        </button>
                      </li>
                    )
                  })}
                </ul>
                {browseIndices.length > PICKER_BROWSE_LIMIT ? (
                  <p className="border-t border-border/60 px-3 py-2 text-[10px] text-tertiary">
                    {tr("显示前 {shown} 条，输入关键词缩小范围", { shown: PICKER_BROWSE_LIMIT })}
                  </p>
                ) : null}
              </>
            )}
          </ScrollArea>

          <div className="h-[460px] space-y-3 overflow-y-auto rounded-lg border border-input/60 p-3">
            {resolving ? (
              <div className="flex h-full min-h-48 items-center justify-center gap-2 text-[11px] text-tertiary">
                <Loader2 className="size-4 animate-spin" /> {tr("搜索中…")}
              </div>
            ) : selected ? (
              <>
                <div className="flex items-center gap-2">
                  <ItemIcon
                    typeId={selected.typeID}
                    categoryId={selected.categoryID}
                    kind={kind}
                    size={48}
                  />
                  <div className="min-w-0">
                    <p className="truncate text-[12px] font-medium">
                      {kind === "item"
                        ? localizedName(selected.typeID, selected.name, selected.displayName)
                        : (selected.displayName ?? selected.name)}
                    </p>
                    <p className="truncate text-[10px] text-tertiary">
                      {selected.displayGroupName ?? selected.groupName}
                    </p>
                  </div>
                </div>
                {kind === "ship" ? (
                  <>
                    <Field label={tr("舰船名")}>
                      <Input value={shipName} onChange={(event) => setShipName(event.target.value)} />
                    </Field>
                    <Field label={tr("数量")}>
                      <Input
                        type="number"
                        min={1}
                        value={quantity}
                        onChange={(event) => setQuantity(Math.max(1, Number(event.target.value) || 1))}
                      />
                    </Field>
                  </>
                ) : (
                  <Field label={tr("数量")}>
                    <Input
                      type="number"
                      min={1}
                      value={quantity}
                      onChange={(event) => setQuantity(Math.max(1, Number(event.target.value) || 1))}
                    />
                  </Field>
                )}
                <Field label={tr("位置")}>
                  <Select value={locationValue} onValueChange={setLocationValue}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {options.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {locationLabel(option, tr)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Button className="w-full" disabled={!location} onClick={add}>
                  <Plus /> {tr("加入待保存清单")}
                </Button>
              </>
            ) : (
              <div className="flex h-full min-h-48 flex-col items-center justify-center text-center text-[11px] text-tertiary">
                <Package className="mb-2 size-6" />
                {tr("先选择一个条目")}
              </div>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>
            {tr("关闭")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function pilotItemDisplayName(
  draft: PilotDraftData,
  item: PilotItem,
): string {
  const customName = String(item.shipName ?? "").trim()
  if (customName) return customName
  return draft.localizedTypes[String(item.typeID)]?.name || pilotItemName(item)
}

function JsonApplyEditor({
  value,
  onApply,
}: {
  value: unknown
  onApply: (value: Record<string, unknown>) => void
}) {
  const { t: tr } = useLocale()
  const [text, setText] = useState(JSON.stringify(value, null, 2))
  const [error, setError] = useState("")
  return (
    <div className="space-y-2">
      <Textarea
        value={text}
        onChange={(event) => {
          setText(event.target.value)
          try {
            JSON.parse(event.target.value)
            setError("")
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason))
          }
        }}
        className="min-h-[44vh] font-mono text-[11px] leading-relaxed"
        spellCheck={false}
      />
      <div className="flex items-center justify-between gap-2">
        <span className={cn("text-[10px]", error ? "text-destructive" : "text-tertiary")}>
          {error || tr("JSON 格式有效")}
        </span>
        <Button
          size="sm"
          disabled={Boolean(error)}
          onClick={() => {
            const parsed = JSON.parse(text)
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              setError(tr("这里必须是 JSON 对象"))
              return
            }
            onApply(parsed as Record<string, unknown>)
            toast.success(tr("JSON 已应用到待保存副本"))
          }}
        >
          <Code2 /> {tr("应用 JSON")}
        </Button>
      </div>
    </div>
  )
}

function Panel({
  icon: Icon,
  title,
  children,
}: {
  icon: typeof UserRound
  title: string
  children: ReactNode
}) {
  return (
    <section className="rounded-xl border border-input/60 bg-background/30 p-4">
      <h3 className="mb-3 flex items-center gap-2 text-[12px] font-semibold">
        <Icon className="size-3.5 text-primary" />
        {title}
      </h3>
      <div className="space-y-3">{children}</div>
    </section>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label className="text-[10px] text-tertiary">{label}</Label>
      {children}
    </div>
  )
}

function Readout({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-md border border-input/50 bg-background/30 px-2 py-1.5">
      <div className="text-[9px] text-tertiary">{label}</div>
      <div className="truncate text-[10px] text-foreground">{value}</div>
    </div>
  )
}

function MoneyField({
  label,
  value,
  max,
  onChange,
}: {
  label: string
  value: number
  max?: number
  onChange: (value: number) => void
}) {
  return (
    <div className="grid grid-cols-[56px_minmax(0,1fr)_auto] items-center gap-2">
      <Label>{label}</Label>
      <Input
        type="number"
        min={0}
        max={max}
        step={label === "ISK" ? 1 : 1}
        value={value}
        onChange={(event) => onChange(Math.max(0, Number(event.target.value) || 0))}
      />
      <span className="tabular text-[9px] text-tertiary">
        {max ? `max ${max.toLocaleString("en-US")}` : ""}
      </span>
    </div>
  )
}

function ToggleRow({
  icon: Icon,
  label,
  checked,
  onChange,
}: {
  icon: typeof Crown
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-input/50 bg-background/30 px-3 py-2.5">
      <Icon className="size-4 text-tertiary" />
      <span className="flex-1 text-[11px]">{label}</span>
      <Switch checked={checked} onCheckedChange={onChange} />
    </div>
  )
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-input/60 bg-background/30 px-3 py-2">
      <div className="text-[9px] text-tertiary">{label}</div>
      <div className="tabular mt-1 text-[14px] font-semibold">{value}</div>
    </div>
  )
}

function SectionHeader({
  icon: Icon,
  title,
  count,
  action,
}: {
  icon: typeof Ship
  title: string
  count: number
  action: ReactNode
}) {
  return (
    <div className="flex items-center gap-2">
      <Icon className="size-4 text-primary" />
      <h3 className="text-[12px] font-semibold">{title}</h3>
      <span className="text-[10px] text-tertiary">{count}</span>
      <div className="flex-1" />
      {action}
    </div>
  )
}

function Empty({ text }: { text: string }) {
  return <div className="p-6 text-center text-[11px] text-tertiary">{text}</div>
}

function locationLabel(
  option: PilotLocationOption,
  tr: (text: string, vars?: Record<string, string | number>) => string,
): string {
  if (option.kind === "station") {
    return tr("空间站机库")
  }
  if (option.kind === "space") {
    return tr("太空")
  }
  return tr("舰船货舱")
}
