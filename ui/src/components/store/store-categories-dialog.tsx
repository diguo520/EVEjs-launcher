import { useMemo, useState } from "react"
import { ChevronDown, ChevronUp, Pencil, Plus, Tags, Trash2 } from "lucide-react"
import { toast } from "sonner"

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
import { t } from "@/lib/i18n"
import {
  categoriesOf,
  categoryChildCount,
  categoryOfferCount,
  categoryParentID,
  splitTags,
  type StoreAuthority,
  type StoreCategory,
  type StoreCategoryDraft,
} from "@/lib/store-editor-model"

interface CategoryReply {
  ok: boolean
  reason?: string
}

/**
 * 分类与商品分开管理：空商城恢复官方种子后可以继续改名、改上级和排序；
 * 删除只允许在分类没有商品、也没有下级分类时进行，避免留下客户端点不开的空分类。
 */
export function StoreCategoriesDialog({
  authority,
  onAdd,
  onEdit,
  onRemove,
  onMove,
  onClose,
}: {
  authority: StoreAuthority | undefined
  onAdd: (draft: StoreCategoryDraft) => CategoryReply
  onEdit: (id: number, draft: StoreCategoryDraft) => CategoryReply
  onRemove: (id: number) => CategoryReply
  onMove: (id: number, direction: -1 | 1) => void
  onClose: () => void
}) {
  const categories = useMemo(() => categoriesOf(authority), [authority])
  const ordered = useMemo(() => flattenCategories(categories), [categories])
  const [editingID, setEditingID] = useState<number | null>(null)
  const [name, setName] = useState("")
  const [tags, setTags] = useState("")
  const [parentID, setParentID] = useState<number | null>(null)
  const [confirmingID, setConfirmingID] = useState<number | null>(null)

  function resetForm() {
    setEditingID(null)
    setName("")
    setTags("")
    setParentID(null)
  }

  function beginEdit(category: StoreCategory) {
    setEditingID(category.id)
    setName(String(category.name ?? ""))
    setTags(Array.isArray(category.tags) ? category.tags.join(" ") : "")
    setParentID(categoryParentID(category))
    setConfirmingID(null)
  }

  function submit() {
    const draft: StoreCategoryDraft = {
      name,
      tags: splitTags(tags),
      parentID,
    }
    const reply = editingID === null ? onAdd(draft) : onEdit(editingID, draft)
    if (!reply.ok) {
      toast.error(t("分类没有保存"), { description: t(reply.reason ?? "") })
      return
    }
    toast.success(editingID === null ? t("分类已加入待保存清单") : t("分类修改已加入待保存清单"))
    resetForm()
  }

  function remove(category: StoreCategory) {
    if (confirmingID !== category.id) {
      setConfirmingID(category.id)
      return
    }
    const reply = onRemove(category.id)
    if (!reply.ok) {
      toast.error(t("无法删除这个分类"), { description: t(reply.reason ?? "") })
      setConfirmingID(null)
      return
    }
    if (editingID === category.id) resetForm()
    setConfirmingID(null)
    toast.success(t("分类已从待保存清单删除"))
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>{t("商城分类管理")}</DialogTitle>
          <DialogDescription>
            {t(
              "分类名和标签必须使用英文。修改只在商城编辑器内暂存，点击「保存商城」后才写入服务端。",
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
          <div className="rounded-lg border border-border/60 p-3">
            <div className="mb-3 flex items-center gap-2">
              <Tags className="size-3.5 text-primary" />
              <span className="text-[12px] font-medium">
                {editingID === null ? t("新增分类") : t("编辑分类")}
              </span>
            </div>
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="store-category-name">{t("分类名称")}</Label>
                <Input
                  id="store-category-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Featured"
                  className="h-8 text-[12px]"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="store-category-tags">{t("标签（空格分隔）")}</Label>
                <Input
                  id="store-category-tags"
                  value={tags}
                  onChange={(event) => setTags(event.target.value)}
                  placeholder="featured ships"
                  className="h-8 text-[12px]"
                />
              </div>
              <div className="space-y-1.5">
                <Label>{t("上级分类")}</Label>
                <Select
                  value={parentID === null ? "root" : String(parentID)}
                  onValueChange={(value) => setParentID(value === "root" ? null : Number(value))}
                >
                  <SelectTrigger className="h-8 text-[12px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="root">{t("顶级分类")}</SelectItem>
                    {categories
                      .filter((category) => category.id !== editingID)
                      .map((category) => (
                        <SelectItem key={category.id} value={String(category.id)}>
                          {String(category.name ?? category.id)}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex gap-2">
                <Button size="sm" onClick={submit}>
                  {editingID === null ? <Plus /> : <Pencil />}
                  {editingID === null ? t("添加分类") : t("保存分类")}
                </Button>
                {editingID !== null ? (
                  <Button size="sm" variant="ghost" onClick={resetForm}>
                    {t("取消编辑")}
                  </Button>
                ) : null}
              </div>
            </div>
          </div>

          <ScrollArea className="h-[420px] rounded-lg border border-border/60">
            {ordered.length === 0 ? (
              <div className="flex h-full min-h-48 flex-col items-center justify-center gap-2 p-6 text-center">
                <Tags className="size-7 text-tertiary" />
                <p className="text-[12px] text-muted-foreground">{t("商城还没有分类")}</p>
                <p className="max-w-sm text-[11px] leading-relaxed text-tertiary">
                  {t("可以手动新增，空商城也可以直接点击「恢复官方商城」导入完整分类和商品。")}
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-border/60">
                {ordered.map(({ category, depth }) => {
                  const offers = categoryOfferCount(authority, category.id)
                  const children = categoryChildCount(authority, category.id)
                  const siblings = ordered.filter(
                    (entry) => categoryParentID(entry.category) === categoryParentID(category),
                  )
                  const siblingIndex = siblings.findIndex((entry) => entry.category.id === category.id)
                  return (
                    <li key={category.id} className="flex items-center gap-2 px-3 py-2">
                      <div
                        className="min-w-0 flex-1"
                        style={{ paddingLeft: `${Math.min(depth, 5) * 18}px` }}
                      >
                        <div className="flex items-center gap-2">
                          <span className="truncate text-[12px] font-medium">
                            {String(category.name ?? category.id)}
                          </span>
                          <span className="font-mono text-[10px] text-tertiary">{category.id}</span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap gap-x-2 text-[10px] text-tertiary">
                          <span>{t("{count} 件商品", { count: offers })}</span>
                          {children > 0 ? <span>{t("{count} 个下级", { count: children })}</span> : null}
                          {Array.isArray(category.tags) && category.tags.length > 0 ? (
                            <span>{category.tags.join(" · ")}</span>
                          ) : null}
                        </div>
                      </div>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-7"
                        disabled={siblingIndex <= 0}
                        title={t("上移")}
                        onClick={() => onMove(category.id, -1)}
                      >
                        <ChevronUp />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-7"
                        disabled={siblingIndex < 0 || siblingIndex >= siblings.length - 1}
                        title={t("下移")}
                        onClick={() => onMove(category.id, 1)}
                      >
                        <ChevronDown />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-7"
                        title={t("编辑")}
                        onClick={() => beginEdit(category)}
                      >
                        <Pencil />
                      </Button>
                      <Button
                        size="sm"
                        variant={confirmingID === category.id ? "destructive" : "ghost"}
                        className="h-7 px-2 text-[10px]"
                        onClick={() => remove(category)}
                      >
                        <Trash2 />
                        {confirmingID === category.id ? t("确认删除") : null}
                      </Button>
                    </li>
                  )
                })}
              </ul>
            )}
          </ScrollArea>
        </div>

        <DialogFooter>
          <Button variant="secondary" size="sm" onClick={onClose}>
            {t("关闭")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function flattenCategories(categories: StoreCategory[]) {
  const byParent = new Map<number | null, StoreCategory[]>()
  for (const category of categories) {
    const parent = categoryParentID(category)
    const list = byParent.get(parent) ?? []
    list.push(category)
    byParent.set(parent, list)
  }
  const out: { category: StoreCategory; depth: number }[] = []
  const seen = new Set<number>()
  const visit = (parent: number | null, depth: number) => {
    for (const category of byParent.get(parent) ?? []) {
      if (seen.has(category.id)) continue
      seen.add(category.id)
      out.push({ category, depth })
      visit(category.id, depth + 1)
    }
  }
  visit(null, 0)
  for (const category of categories) {
    if (!seen.has(category.id)) out.push({ category, depth: 0 })
  }
  return out
}
