import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react"
import { Loader2, RefreshCw, Search, Trash2, Upload } from "lucide-react"
import { toast } from "sonner"

import { useLocale } from "@/components/shell/locale-provider"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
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
import { ScrollArea } from "@/components/ui/scroll-area"
import { call } from "@/lib/ipc"
import type { RawAllianceLogoEntry, RawAllianceLogoList, RawAllianceLogoResult } from "@/lib/ipc"
import {
  allianceLogoInitials,
  allianceLogoStatus,
  customAllianceLogoCount,
  filterAllianceLogos,
  formatAllianceLogoBytes,
  type AllianceLogoStatus,
} from "@/lib/alliance-logo-model"

/** 与 Rust/服务端读取徽标用的尺寸一致：上传时一次导出全套，避免游戏内不同尺寸缺图 */
const LOGO_EXPORT_SIZES = [1024, 512, 256, 128, 64, 32] as const
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024
const PAGE_SIZE = 60

/**
 * 把用户选的图片按正方形中心裁切，导出 6 个尺寸的 PNG（去掉 data URL 前缀，只留 base64）。
 * 用 canvas 在渲染层缩放，Rust 侧不需要图片库。
 */
async function renderLogoSizeSet(file: File): Promise<Record<string, string>> {
  const bitmap = await createImageBitmap(file)
  try {
    const side = Math.min(bitmap.width, bitmap.height)
    const sx = Math.floor((bitmap.width - side) / 2)
    const sy = Math.floor((bitmap.height - side) / 2)
    const images: Record<string, string> = {}
    for (const size of LOGO_EXPORT_SIZES) {
      const canvas = document.createElement("canvas")
      canvas.width = size
      canvas.height = size
      const ctx = canvas.getContext("2d")
      if (!ctx) throw new Error("canvas 2d context unavailable")
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = "high"
      ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, size, size)
      images[String(size)] = canvas
        .toDataURL("image/png")
        .replace(/^data:image\/png;base64,/, "")
    }
    return images
  } finally {
    bitmap.close()
  }
}

/** 把单条结果并回列表：保留原名称/简称，新 ID（按 ID 上传）插到最前面 */
function mergeEntry(
  list: RawAllianceLogoEntry[],
  id: string,
  updated: RawAllianceLogoEntry
): RawAllianceLogoEntry[] {
  const index = list.findIndex((entry) => entry.id === id)
  if (index >= 0) {
    const next = [...list]
    next[index] = {
      ...next[index],
      ...updated,
      name: updated.name || next[index].name,
      shortName: updated.shortName || next[index].shortName,
    }
    return next
  }
  return [{ ...updated, id: updated.id || id }, ...list]
}

export function AllianceLogoDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t: tr } = useLocale()
  const [list, setList] = useState<RawAllianceLogoEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [manualId, setManualId] = useState("")
  const [busyId, setBusyId] = useState<string | null>(null)
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  const [deleteTarget, setDeleteTarget] = useState<RawAllianceLogoEntry | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const pendingIdRef = useRef<string>("")

  const filtered = useMemo(() => filterAllianceLogos(list, query), [list, query])
  const visible = filtered.slice(0, visibleCount)
  const customCount = useMemo(() => customAllianceLogoCount(list), [list])

  const statusLabel = (status: AllianceLogoStatus) =>
    status === "custom" ? tr("自定义") : status === "default" ? tr("默认") : tr("无徽标")

  async function load() {
    setLoading(true)
    setError(null)
    try {
      const reply = await call<RawAllianceLogoList>("allianceLogoList")
      if (!reply || !reply.ok) {
        setList([])
        setError(reply?.reason || tr("无法读取联盟列表"))
        return
      }
      setList(reply.alliances ?? [])
    } catch (err) {
      setList([])
      setError(String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!open) return
    setQuery("")
    setManualId("")
    setVisibleCount(PAGE_SIZE)
    void load()
    // 每次打开只拉一次；load 依赖的 tr 随语言变化，不放进依赖避免循环
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  function pickFile(id: string) {
    const trimmed = id.trim()
    if (!/^\d+$/.test(trimmed)) {
      toast.error(tr("请输入联盟 ID"))
      return
    }
    pendingIdRef.current = trimmed
    fileInputRef.current?.click()
  }

  async function onFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ""
    const id = pendingIdRef.current
    if (!file || !id) return
    if (!/^image\/(png|jpeg)$/.test(file.type) || file.size > MAX_UPLOAD_BYTES) {
      toast.error(tr("请选择 4 MB 以内的 PNG 或 JPG 图片"))
      return
    }
    setBusyId(id)
    const loadingToast = toast.loading(tr("正在处理图片…"))
    try {
      const images = await renderLogoSizeSet(file)
      const reply = await call<RawAllianceLogoResult>("allianceLogoUpload", { id, images })
      toast.dismiss(loadingToast)
      if (!reply?.ok) {
        toast.error(tr("上传失败"), { description: reply?.reason })
        return
      }
      if (reply.alliance) setList((prev) => mergeEntry(prev, id, reply.alliance as RawAllianceLogoEntry))
      toast.success(tr("联盟 {id} 图标已更新", { id }))
      setManualId("")
    } catch (err) {
      toast.dismiss(loadingToast)
      toast.error(tr("上传失败"), { description: String(err) })
    } finally {
      setBusyId(null)
      pendingIdRef.current = ""
    }
  }

  async function doDelete() {
    const target = deleteTarget
    if (!target) return
    setBusyId(target.id)
    try {
      const reply = await call<RawAllianceLogoResult>("allianceLogoDelete", target.id)
      if (!reply?.ok) {
        toast.error(tr("操作失败"), { description: reply?.reason })
        return
      }
      if (reply.alliance) {
        const updated = reply.alliance
        setList((prev) => mergeEntry(prev, target.id, updated))
      }
      toast.success(tr("联盟 {id} 图标已恢复默认", { id: target.id }))
    } catch (err) {
      toast.error(tr("操作失败"), { description: String(err) })
    } finally {
      setBusyId(null)
      setDeleteTarget(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>{tr("联盟图标管理")}</DialogTitle>
          <DialogDescription>
            {tr(
              "为联盟替换专属徽标；上传后立即用于账号卡片的联盟图标，删除即恢复服务端默认徽标。"
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-tertiary" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={tr("搜索联盟名称 / 简称 / ID")}
              aria-label={tr("搜索联盟名称 / 简称 / ID")}
              className="pl-8"
            />
          </div>
          <Button variant="outline" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={loading ? "animate-spin" : undefined} />
            {tr("刷新")}
          </Button>
          <div className="flex items-center gap-1">
            <Input
              value={manualId}
              onChange={(event) => setManualId(event.target.value)}
              placeholder={tr("输入联盟 ID")}
              aria-label={tr("输入联盟 ID")}
              inputMode="numeric"
              className="w-[140px]"
            />
            <Button variant="outline" onClick={() => pickFile(manualId)} disabled={busyId != null}>
              <Upload />
              {tr("按联盟 ID 上传")}
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-tertiary">
          <span>
            {tr("共 {count} 个联盟 · {custom} 个自定义", {
              count: list.length,
              custom: customCount,
            })}
          </span>
          <span>{tr("建议使用正方形图片；非正方形会按中心裁切。")}</span>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg"
          className="hidden"
          onChange={onFileChange}
        />

        <ScrollArea className="h-[52vh] pr-3">
          {loading && list.length === 0 ? (
            <p className="py-10 text-center text-[12px] text-tertiary">
              {tr("正在读取联盟列表…")}
            </p>
          ) : error ? (
            <p className="py-10 text-center text-[12px] text-destructive">{error}</p>
          ) : visible.length === 0 ? (
            <p className="py-10 text-center text-[12px] text-tertiary">{tr("没有匹配的联盟")}</p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
              {visible.map((entry) => {
                const status = allianceLogoStatus(entry)
                return (
                  <div
                    key={entry.id}
                    className="flex items-center gap-3 rounded-md border border-border/60 bg-card/40 p-2.5"
                  >
                    <div className="relative flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border/60 bg-secondary/40">
                      {entry.preview ? (
                        <img
                          src={entry.preview}
                          alt={entry.name || entry.id}
                          className="size-full object-cover"
                        />
                      ) : (
                        <span className="text-[11px] font-semibold text-tertiary">
                          {allianceLogoInitials(entry)}
                        </span>
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[12px] font-medium">
                          {entry.name || tr("联盟 {id}", { id: entry.id })}
                        </span>
                        <Badge
                          variant={
                            status === "custom"
                              ? "success"
                              : status === "default"
                                ? "secondary"
                                : "outline"
                          }
                        >
                          {statusLabel(status)}
                        </Badge>
                      </div>
                      <div className="truncate text-[10px] text-tertiary">
                        {entry.shortName ? `${entry.shortName} · ` : ""}#{entry.id}
                        {entry.custom ? ` · ${formatAllianceLogoBytes(entry.sizeBytes)}` : ""}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-[11px]"
                        onClick={() => pickFile(entry.id)}
                        disabled={busyId === entry.id}
                      >
                        {busyId === entry.id ? (
                          <Loader2 className="size-3 animate-spin" />
                        ) : (
                          <Upload className="size-3" />
                        )}
                        {entry.custom ? tr("替换") : tr("上传")}
                      </Button>
                      {entry.custom ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-destructive"
                          onClick={() => setDeleteTarget(entry)}
                          disabled={busyId === entry.id}
                          aria-label={tr("恢复默认")}
                        >
                          <Trash2 className="size-3" />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          {visible.length < filtered.length ? (
            <div className="flex justify-center pt-3">
              <Button variant="outline" onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}>
                {tr("加载更多（剩余 {count} 个）", { count: filtered.length - visible.length })}
              </Button>
            </div>
          ) : null}
        </ScrollArea>

        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {tr("关闭")}
          </Button>
        </DialogFooter>
      </DialogContent>

      <AlertDialog
        open={deleteTarget != null}
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("恢复默认图标？")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tr("将删除联盟 {id} 的自定义徽标，恢复服务端默认图标。", {
                id: deleteTarget?.id ?? "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tr("取消")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void doDelete()}>{tr("恢复默认")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  )
}
