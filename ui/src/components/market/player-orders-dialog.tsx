import { type ReactNode, useEffect, useMemo, useState } from "react"
import { Loader2, Pencil, Plus, RefreshCw, Search, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { useLocale } from "@/components/shell/locale-provider"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { call } from "@/lib/ipc"
import type { RawMarketOrderMutation, RawMarketOrderRow, RawMarketOrders, RawMarketStatus } from "@/lib/ipc"
import { formatIsk, formatQty, namePair, type MarketCatalog } from "@/lib/market-logic"
import {
  MARKET_ORDER_DURATIONS,
  MARKET_ORDER_RANGES,
  draftFromMarketOrder,
  emptyMarketOrderDraft,
  marketOrderPayload,
  orderSpread,
  validateMarketOrderDraft,
  type MarketOrderDraft,
  type MarketOrderErrorCode,
} from "@/lib/market-orders-model"
import { cn } from "@/lib/utils"

interface PilotRow {
  characterId: string
  characterName: string
  corporationName?: string
  accountName?: string
}

interface PilotListReply {
  ok: boolean
  supported?: boolean
  reason?: string
  pilots?: PilotRow[]
}

interface TypeSearchRow {
  typeID: number
  name: string
  groupName?: string
  displayName?: string
  displayGroupName?: string
}

interface TypeSearchReply {
  ok: boolean
  supported?: boolean
  reason?: string
  rows?: TypeSearchRow[]
}

const ERROR_KEY: Record<MarketOrderErrorCode, string> = {
  type: "请选择物品",
  station: "请选择空间站",
  price: "价格必须大于 0",
  quantity: "数量必须是大于 0 的整数",
  minVolume: "最小成交量必须是大于 0 的整数",
}

export function PlayerOrdersDialog({
  open,
  onOpenChange,
  catalog,
  cnNames,
  onChanged,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  catalog: MarketCatalog
  cnNames: Map<number, string>
  onChanged?: () => void
}) {
  const { t: tr, locale } = useLocale()
  const [pilots, setPilots] = useState<PilotRow[]>([])
  const [owner, setOwner] = useState("")
  const [corp, setCorp] = useState(false)
  const [orders, setOrders] = useState<RawMarketOrderRow[]>([])
  const [ordersLoading, setOrdersLoading] = useState(false)
  const [ordersError, setOrdersError] = useState<string | null>(null)
  const [status, setStatus] = useState<RawMarketStatus | null>(null)
  const [tab, setTab] = useState<"orders" | "editor">("orders")
  const [draft, setDraft] = useState<MarketOrderDraft>(() => emptyMarketOrderDraft())
  const [editingId, setEditingId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [query, setQuery] = useState("")
  const [searchRows, setSearchRows] = useState<TypeSearchRow[]>([])
  const [searchLoading, setSearchLoading] = useState(false)

  const typeIndex = useMemo(() => {
    const index = new Map<number, number>()
    const table = catalog.types
    for (let i = 0; i < table.length; i += 1) index.set(table.typeId[i], i)
    return index
  }, [catalog])

  const stations = useMemo(
    () => [...catalog.stations].sort((left, right) => left.name.localeCompare(right.name)),
    [catalog]
  )

  const selectedIndex = draft.typeId > 0 ? typeIndex.get(draft.typeId) : undefined
  const bestAsk = selectedIndex == null ? null : catalog.types.bestAsk[selectedIndex]
  const bestBid = selectedIndex == null ? null : catalog.types.bestBid[selectedIndex]
  const spread = orderSpread(bestAsk, bestBid)

  function displayName(typeId: number, fallback: string): string {
    const index = typeIndex.get(typeId)
    const english = index == null ? fallback : catalog.types.name[index] || fallback
    return namePair(cnNames.get(typeId), english, locale).main
  }

  useEffect(() => {
    if (!open) return
    let alive = true
    setTab("orders")
    setOrders([])
    setOrdersError(null)
    setEditingId(null)
    setDraft(emptyMarketOrderDraft())
    void (async () => {
      try {
        const [listReply, statusReply] = await Promise.all([
          call<PilotListReply>("pilotEditorList"),
          call<RawMarketStatus>("marketAdminStatus").catch(() => null),
        ])
        if (!alive) return
        setStatus(statusReply)
        if (listReply?.ok === true && Array.isArray(listReply.pilots)) {
          setPilots(listReply.pilots)
          setOwner((current) => current || listReply.pilots?.[0]?.characterId || "")
        } else {
          setPilots([])
          setOrdersError(listReply?.reason ?? tr("角色列表读取失败"))
        }
      } catch (reason) {
        if (!alive) return
        setOrdersError(reason instanceof Error ? reason.message : String(reason))
      }
    })()
    return () => {
      alive = false
    }
  }, [open, tr])

  useEffect(() => {
    if (!open || !owner) return
    let alive = true
    setOrdersLoading(true)
    setOrdersError(null)
    void (async () => {
      try {
        const reply = await call<RawMarketOrders>("marketAdminOrders", owner, corp)
        if (!alive) return
        if (reply?.ok === true) {
          setOrders(reply.orders ?? [])
        } else {
          setOrders([])
          setOrdersError(reply?.reason ?? tr("读取挂单失败"))
        }
      } catch (reason) {
        if (!alive) return
        setOrders([])
        setOrdersError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        if (alive) setOrdersLoading(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [open, owner, corp, tr])

  useEffect(() => {
    if (!open) return
    let alive = true
    if (!query.trim()) {
      setSearchRows([])
      setSearchLoading(false)
      return () => {
        alive = false
      }
    }
    const timer = window.setTimeout(() => {
      setSearchLoading(true)
      void call<TypeSearchReply>("pilotEditorSearch", "item", query, locale)
        .then((reply) => {
          if (!alive) return
          setSearchRows(reply?.ok === true ? reply.rows ?? [] : [])
          setSearchLoading(false)
        })
        .catch(() => {
          if (!alive) return
          setSearchRows([])
          setSearchLoading(false)
        })
    }, 180)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [open, query, locale])

  function refreshOrders() {
    if (!owner) return
    setOrdersLoading(true)
    setOrdersError(null)
    void call<RawMarketOrders>("marketAdminOrders", owner, corp)
      .then((reply) => {
        if (reply?.ok === true) {
          setOrders(reply.orders ?? [])
        } else {
          setOrders([])
          setOrdersError(reply?.reason ?? tr("读取挂单失败"))
        }
      })
      .catch((reason) => {
        setOrders([])
        setOrdersError(reason instanceof Error ? reason.message : String(reason))
      })
      .finally(() => setOrdersLoading(false))
  }

  function startCreate() {
    setEditingId(null)
    setDraft(emptyMarketOrderDraft())
    setQuery("")
    setSearchRows([])
    setTab("editor")
  }

  function startEdit(order: RawMarketOrderRow) {
    setEditingId(order.orderId)
    setDraft(draftFromMarketOrder(order))
    setQuery("")
    setSearchRows([])
    setTab("editor")
  }

  async function submit() {
    if (!owner) {
      toast.warning(tr("请先选择角色"))
      return
    }
    const errors = validateMarketOrderDraft(draft)
    if (errors.length > 0) {
      toast.warning(tr(ERROR_KEY[errors[0]]))
      return
    }
    setSaving(true)
    try {
      const payload = marketOrderPayload(draft, owner, corp)
      const reply = editingId
        ? await call<RawMarketOrderMutation>("marketAdminModify", { ...payload, orderId: editingId })
        : await call<RawMarketOrderMutation>("marketAdminPlace", payload)
      if (reply?.ok === true) {
        toast.success(tr(editingId ? "挂单已修改" : "挂单已创建"))
        setEditingId(null)
        setDraft(emptyMarketOrderDraft())
        setTab("orders")
        refreshOrders()
        onChanged?.()
      } else {
        toast.error(reply?.reason ?? tr("挂单失败"))
      }
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(false)
    }
  }

  async function cancelOrder(order: RawMarketOrderRow) {
    if (!window.confirm(tr("确定撤销这条挂单吗？"))) return
    try {
      const reply = await call<RawMarketOrderMutation>("marketAdminCancel", order.orderId)
      if (reply?.ok === true) {
        toast.success(tr("挂单已撤销"))
        refreshOrders()
        onChanged?.()
      } else {
        toast.error(reply?.reason ?? tr("挂单失败"))
      }
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const online = status?.reachable === true

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>{tr("玩家挂单")}</DialogTitle>
          <DialogDescription>
            {tr("查看、创建、修改和撤销玩家挂单；需要市场服务在线。")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-[240px] flex-1 space-y-1.5">
            <Label className="text-[11px]">{tr("角色")}</Label>
            <Select value={owner} onValueChange={setOwner}>
              <SelectTrigger className="h-9">
                <SelectValue placeholder={tr("请选择角色")} />
              </SelectTrigger>
              <SelectContent>
                {pilots.map((pilot) => (
                  <SelectItem key={pilot.characterId} value={pilot.characterId}>
                    {pilot.characterName}
                    {pilot.corporationName ? ` · ${pilot.corporationName}` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <label className="flex h-9 items-center gap-2 text-[11px] text-foreground">
            <Checkbox checked={corp} onCheckedChange={(value) => setCorp(value === true)} />
            {tr("军团挂单")}
          </label>
          <span
            className={cn(
              "flex h-9 items-center gap-1.5 rounded-md border px-2.5 text-[10px]",
              online
                ? "border-primary/40 bg-primary/5 text-primary"
                : "border-destructive/40 bg-destructive/5 text-destructive"
            )}
          >
            <span className={cn("size-1.5 rounded-full", online ? "bg-primary" : "bg-destructive")} />
            {online ? tr("市场服务在线") : tr("市场服务离线")}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-9 gap-1.5 px-2 text-[11px]"
            onClick={refreshOrders}
            disabled={!owner || ordersLoading}
          >
            <RefreshCw className={ordersLoading ? "size-3 animate-spin" : "size-3"} />
            {tr("刷新挂单")}
          </Button>
        </div>

        <Tabs value={tab} onValueChange={(value) => setTab(value as "orders" | "editor")}>
          <TabsList>
            <TabsTrigger value="orders">{tr("挂单")}</TabsTrigger>
            <TabsTrigger value="editor">{editingId ? tr("编辑挂单") : tr("新建挂单")}</TabsTrigger>
          </TabsList>

          <TabsContent value="orders" className="mt-2">
            <div className="overflow-hidden rounded-lg border border-input/60">
              <div className="grid grid-cols-[60px_minmax(0,1fr)_120px_140px_180px_96px] gap-2 border-b border-border/60 bg-muted/25 px-3 py-2 text-[10px] text-tertiary">
                <span>{tr("方向")}</span>
                <span>{tr("物品")}</span>
                <span className="text-right">{tr("价格")}</span>
                <span className="text-right">{tr("数量")}</span>
                <span>{tr("空间站")}</span>
                <span className="text-right">{tr("操作")}</span>
              </div>
              <ScrollArea className="h-[320px]">
                {ordersLoading ? (
                  <div className="flex h-32 items-center justify-center gap-2 text-[11px] text-tertiary">
                    <Loader2 className="size-4 animate-spin" /> {tr("加载中…")}
                  </div>
                ) : ordersError ? (
                  <div className="px-3 py-6 text-center text-[11px] text-destructive">{ordersError}</div>
                ) : orders.length === 0 ? (
                  <div className="px-3 py-10 text-center text-[11px] text-tertiary">
                    {tr("当前角色没有挂单")}
                  </div>
                ) : (
                  orders.map((order) => (
                    <div
                      key={order.orderId}
                      className="grid grid-cols-[60px_minmax(0,1fr)_120px_140px_180px_96px] items-center gap-2 border-b border-border/60 px-3 py-2 text-[11px] last:border-b-0"
                    >
                      <span className={order.bid ? "text-primary" : "text-destructive"}>
                        {order.bid ? tr("买入") : tr("卖出")}
                      </span>
                      <span className="truncate" title={displayName(order.typeId, order.typeName)}>
                        {displayName(order.typeId, order.typeName)}
                      </span>
                      <span className="tabular text-right">{formatIsk(order.price)}</span>
                      <span className="tabular text-right">
                        {formatQty(order.volRemaining)} / {formatQty(order.volEntered)}
                      </span>
                      <span className="truncate" title={order.stationName}>
                        {order.stationName || order.stationId}
                      </span>
                      <span className="flex items-center justify-end gap-1">
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          className="size-7"
                          title={tr("改单")}
                          onClick={() => startEdit(order)}
                        >
                          <Pencil />
                        </Button>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          className="size-7 text-destructive"
                          title={tr("撤单")}
                          onClick={() => void cancelOrder(order)}
                        >
                          <Trash2 />
                        </Button>
                      </span>
                    </div>
                  ))
                )}
              </ScrollArea>
            </div>
            <div className="mt-3 flex justify-end">
              <Button type="button" size="sm" className="gap-1.5" onClick={startCreate}>
                <Plus className="size-3.5" /> {tr("新建挂单")}
              </Button>
            </div>
          </TabsContent>

          <TabsContent value="editor" className="mt-2">
            <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_300px]">
              <div className="space-y-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-tertiary" />
                  <Input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={tr("搜索物品")}
                    className="h-9 pl-8"
                    disabled={editingId != null}
                  />
                </div>
                {draft.typeId > 0 ? (
                  <div className="rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-[11px]">
                    {tr("已选物品")}：{draft.typeName || displayName(draft.typeId, "")}
                  </div>
                ) : null}
                <ScrollArea className="h-[280px] rounded-lg border border-input/60">
                  {searchLoading ? (
                    <div className="flex h-32 items-center justify-center gap-2 text-[11px] text-tertiary">
                      <Loader2 className="size-4 animate-spin" /> {tr("搜索中…")}
                    </div>
                  ) : searchRows.length === 0 ? (
                    <div className="p-6 text-center text-[11px] text-tertiary">
                      {query ? tr("没有匹配结果") : tr("先选择一个条目")}
                    </div>
                  ) : (
                    <ul className="divide-y divide-border/60">
                      {searchRows.map((row) => (
                        <li key={row.typeID}>
                          <button
                            type="button"
                            onClick={() => {
                              setDraft((current) => ({
                                ...current,
                                typeId: row.typeID,
                                typeName: row.displayName ?? row.name,
                              }))
                            }}
                            className={cn(
                              "flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-primary/5",
                              draft.typeId === row.typeID && "bg-primary/10"
                            )}
                          >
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
                  )}
                </ScrollArea>
              </div>

              <div className="space-y-2.5 rounded-lg border border-input/60 p-3">
                <Field label={tr("方向")}>
                  <div className="grid grid-cols-2 gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant={draft.side === "buy" ? "default" : "outline"}
                      onClick={() => setDraft((current) => ({ ...current, side: "buy" }))}
                    >
                      {tr("买入")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={draft.side === "sell" ? "default" : "outline"}
                      onClick={() => setDraft((current) => ({ ...current, side: "sell" }))}
                    >
                      {tr("卖出")}
                    </Button>
                  </div>
                </Field>
                <Field label={tr("空间站")}>
                  <Select
                    value={draft.stationId ? String(draft.stationId) : ""}
                    onValueChange={(value) =>
                      setDraft((current) => ({ ...current, stationId: Number(value) || 0 }))
                    }
                  >
                    <SelectTrigger className="h-8 text-[11px]">
                      <SelectValue placeholder={tr("请选择空间站")} />
                    </SelectTrigger>
                    <SelectContent>
                      {stations.map((station) => (
                        <SelectItem key={station.id} value={String(station.id)}>
                          {station.name}
                          {station.systemName ? ` · ${station.systemName}` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <div className="grid grid-cols-2 gap-2">
                  <Field label={tr("价格")}>
                    <Input
                      inputMode="decimal"
                      value={draft.price}
                      onChange={(event) =>
                        setDraft((current) => ({ ...current, price: event.target.value }))
                      }
                      className="h-8 text-[11px]"
                    />
                  </Field>
                  <Field label={tr("数量")}>
                    <Input
                      inputMode="numeric"
                      value={draft.quantity}
                      onChange={(event) =>
                        setDraft((current) => ({ ...current, quantity: event.target.value }))
                      }
                      className="h-8 text-[11px]"
                    />
                  </Field>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Field label={tr("最小成交量")}>
                    <Input
                      inputMode="numeric"
                      value={draft.minVolume}
                      onChange={(event) =>
                        setDraft((current) => ({ ...current, minVolume: event.target.value }))
                      }
                      className="h-8 text-[11px]"
                    />
                  </Field>
                  <Field label={tr("范围")}>
                    <Select
                      value={String(draft.rangeValue)}
                      onValueChange={(value) =>
                        setDraft((current) => ({ ...current, rangeValue: Number(value) }))
                      }
                    >
                      <SelectTrigger className="h-8 text-[11px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {MARKET_ORDER_RANGES.map((value) => (
                          <SelectItem key={value} value={String(value)}>
                            {rangeLabel(value, tr)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                </div>
                <Field label={tr("有效期")}>
                  <Select
                    value={String(draft.durationDays)}
                    onValueChange={(value) =>
                      setDraft((current) => ({ ...current, durationDays: Number(value) || 90 }))
                    }
                  >
                    <SelectTrigger className="h-8 text-[11px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {MARKET_ORDER_DURATIONS.map((days) => (
                        <SelectItem key={days} value={String(days)}>
                          {tr("{days} 天", { days })}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>

                <div className="rounded-md border border-input/60 bg-muted/20 px-2.5 py-2 text-[10px] text-tertiary">
                  <p className="mb-1 text-foreground">{tr("当前物品盘口")}</p>
                  <div className="flex justify-between">
                    <span>{tr("买一")}</span>
                    <span className="tabular">{formatIsk(bestBid ?? 0)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>{tr("卖一")}</span>
                    <span className="tabular">{formatIsk(bestAsk ?? 0)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>{tr("价差")}</span>
                    <span className="tabular">{spread == null ? "—" : formatIsk(spread)}</span>
                  </div>
                </div>

                <Button type="button" className="w-full gap-1.5" disabled={saving} onClick={() => void submit()}>
                  {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
                  {editingId ? tr("保存修改") : tr("创建挂单")}
                </Button>
              </div>
            </div>
          </TabsContent>
        </Tabs>

        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {tr("关闭")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <Label className="text-[10px] text-tertiary">{label}</Label>
      {children}
    </div>
  )
}

function rangeLabel(value: number, tr: (text: string) => string): string {
  if (value === -1) return tr("本站")
  if (value === 0) return tr("星系")
  if (value === 5) return tr("5 跳")
  if (value === 10) return tr("10 跳")
  if (value === 32767) return tr("星域")
  return String(value)
}
