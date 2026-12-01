import { useCallback, useEffect, useMemo, useState } from "react"

import { t } from "@/lib/i18n"
import { call, hasIpc } from "@/lib/ipc"
import {
  addCategory as addCategoryToAuthority,
  addOffer as addOfferToAuthority,
  applyEdits,
  categoryDraftErrors,
  centsPerPlexOf,
  changedRowIDs,
  draftErrorsOf,
  draftOfRow,
  knownGoodImages,
  moveCategory as moveCategoryInAuthority,
  removeCategory as removeCategoryFromAuthority,
  removeOffers,
  rowsOf,
  updateCategory as updateCategoryInAuthority,
  type StoreAuthority,
  type StoreBackup,
  type StoreBackupsReply,
  type StoreCategoryDraft,
  type StoreEditorSnapshot,
  type StoreItemInfo,
  type StoreNewOfferDraft,
  type StoreOfferEdit,
} from "@/lib/store-editor-model"

export interface StoreSaveReply {
  ok: boolean
  reason?: string
}

export interface StoreEditorState {
  snapshot: StoreEditorSnapshot | null
  /** 工作副本 = 磁盘上的整棵 + 新上架的 − 删掉的（保存前只存在内存里） */
  authority: StoreAuthority | null
  centsPerPlex: number
  /** 客户端「没有图标」时的占位图路径；界面用它把已知能用的图挑出来 */
  placeholderImageUrl: string
  /** 现有 offer 里已经证明能显示的图片路径 */
  knownImages: string[]
  drafts: Record<string, StoreOfferEdit>
  loading: boolean
  saving: boolean
  backups: StoreBackup[]
  backupDirectory: string
  backupsLoading: boolean
  restoring: boolean
  error: string | null
  /** 未保存的行：改过的 + 新上架的 + 删掉的 */
  pendingIDs: string[]
  addedIDs: string[]
  removedIDs: string[]
  /** 商品行之外，分类调整也算未保存改动 */
  dirty: boolean
  firstError: string | null
  editOffer: (id: string, patch: Partial<StoreOfferEdit>) => void
  addOffer: (draft: StoreNewOfferDraft) => string | null
  /** 删除一件商品（货架 / 商品目录 / 收银台一起删） */
  removeOffer: (id: string) => void
  addCategory: (draft: StoreCategoryDraft) => StoreSaveReply
  editCategory: (id: number, draft: StoreCategoryDraft) => StoreSaveReply
  removeCategory: (id: number) => StoreSaveReply
  moveCategory: (id: number, direction: -1 | 1) => void
  lookupItems: (typeIDs: number[]) => Promise<StoreItemInfo[]>
  discard: () => void
  reload: () => void
  reloadBackups: () => void
  restoreBackup: (id: string) => Promise<StoreSaveReply>
  restoreOfficial: (force?: boolean) => Promise<StoreSaveReply>
  save: () => Promise<StoreSaveReply>
}

function draftsOf(authority: StoreAuthority | null | undefined, centsPerPlex: number) {
  const out: Record<string, StoreOfferEdit> = {}
  for (const row of rowsOf(authority ?? undefined)) {
    out[row.id] = draftOfRow(row, centsPerPlex)
  }
  return out
}

/**
 * 商城的读写：读 `storeEditor:read`、写 `storeEditor:save`、查物品 `storeEditor:itemLookup`。
 *
 * 为什么工作副本要单独留一份：上架是往权威数据里**加**记录、删除是**拿掉**记录
 * （都不是改字段），而"未保存"的原判定是"草稿与磁盘不一致" —— 新加/删掉的行两边一致，
 * 会被判成没改动、保存按钮永远是灰的。所以 addedIDs / removedIDs 各记一笔，
 * 保存成功后连同工作副本一起重置。
 *
 * 服务在跑时后端会拒绝写，这里把原因原样透出来。
 */
export function useStoreEditor(): StoreEditorState {
  const live = hasIpc()
  const [snapshot, setSnapshot] = useState<StoreEditorSnapshot | null>(null)
  const [authority, setAuthority] = useState<StoreAuthority | null>(null)
  const [addedIDs, setAddedIDs] = useState<string[]>([])
  const [removedIDs, setRemovedIDs] = useState<string[]>([])
  const [placeholderImageUrl, setPlaceholderImageUrl] = useState("")
  const [drafts, setDrafts] = useState<Record<string, StoreOfferEdit>>({})
  const [backups, setBackups] = useState<StoreBackup[]>([])
  const [backupDirectory, setBackupDirectory] = useState("")
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [backupsLoading, setBackupsLoading] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const centsPerPlex = useMemo(() => centsPerPlexOf(snapshot?.config), [snapshot])

  const applySnapshot = useCallback((reply: StoreEditorSnapshot) => {
    const nextAuthority = reply.authority ?? null
    setAuthority(nextAuthority)
    setDrafts(draftsOf(nextAuthority, centsPerPlexOf(reply.config)))
    setAddedIDs([])
    setRemovedIDs([])
  }, [])

  const reload = useCallback(() => {
    if (!live) {
      setError(t("当前不在启动器窗口里，读不到服务端配置"))
      return
    }
    setLoading(true)
    void (async () => {
      try {
        const reply = await call<StoreEditorSnapshot>("storeEditorRead")
        setSnapshot(reply ?? null)
        if (!reply || reply.ok !== true) {
          setError(reply?.reason ?? "后端没有回包")
          setAuthority(null)
          setDrafts({})
          setAddedIDs([])
          setRemovedIDs([])
        } else {
          setError(null)
          applySnapshot(reply)
        }
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        setLoading(false)
      }
    })()
  }, [live, applySnapshot])

  const reloadBackups = useCallback(() => {
    if (!live) return
    setBackupsLoading(true)
    void (async () => {
      try {
        const reply = await call<StoreBackupsReply>("storeEditorBackups")
        if (reply?.ok === true) {
          setBackups(reply.backups ?? [])
          setBackupDirectory(reply.directory ?? "")
        }
      } catch {
        // 备份列表不可用不应挡住主商城编辑；主错误区只展示商城读取和写入错误。
      } finally {
        setBackupsLoading(false)
      }
    })()
  }, [live])

  useEffect(() => {
    reload()
  }, [reload])

  useEffect(() => {
    reloadBackups()
  }, [reloadBackups])

  const editOffer = useCallback((id: string, patch: Partial<StoreOfferEdit>) => {
    setDrafts((prev) => {
      const current = prev[id]
      if (!current) return prev
      return { ...prev, [id]: { ...current, ...patch } }
    })
  }, [])

  const addOffer = useCallback(
    (draft: StoreNewOfferDraft): string | null => {
      const before = new Set(rowsOf(authority ?? undefined).map((row) => row.id))
      const next = addOfferToAuthority(authority ?? undefined, draft, centsPerPlex)
      if (!next) return null
      const added = rowsOf(next).find((row) => !before.has(row.id))
      setAuthority(next)
      setDrafts(draftsOf(next, centsPerPlex))
      if (added) {
        setAddedIDs((prev) => (prev.includes(added.id) ? prev : [...prev, added.id]))
        // 同一个 storeOfferID 之前被删过又加回来，墓碑要撤掉
        setRemovedIDs((prev) => prev.filter((id) => id !== added.id))
      }
      return added ? added.id : null
    },
    [authority, centsPerPlex],
  )

  const removeOffer = useCallback(
    (id: string) => {
      const next = removeOffers(authority ?? undefined, [id])
      if (!next) return
      setAuthority(next)
      setDrafts((prev) => {
        const copy = { ...prev }
        delete copy[id]
        return copy
      })
      setAddedIDs((prev) => prev.filter((item) => item !== id))
      // 从没落过盘（本次才加的）不需要墓碑；磁盘上有的才要记着删
      const onDisk = rowsOf(snapshot?.authority ?? undefined).some((row) => row.id === id)
      if (onDisk) setRemovedIDs((prev) => (prev.includes(id) ? prev : [...prev, id]))
    },
    [authority, snapshot],
  )

  const addCategory = useCallback(
    (draft: StoreCategoryDraft): StoreSaveReply => {
      const errors = categoryDraftErrors(authority ?? undefined, draft)
      if (errors.length > 0) return { ok: false, reason: errors[0] }
      const result = addCategoryToAuthority(authority ?? undefined, draft)
      if (!result.authority || result.id === null) {
        return { ok: false, reason: t("读不到商城分类") }
      }
      setAuthority(result.authority)
      return { ok: true }
    },
    [authority],
  )

  const editCategory = useCallback(
    (id: number, draft: StoreCategoryDraft): StoreSaveReply => {
      const errors = categoryDraftErrors(authority ?? undefined, draft, id)
      if (errors.length > 0) return { ok: false, reason: errors[0] }
      const next = updateCategoryInAuthority(authority ?? undefined, id, draft)
      if (!next) return { ok: false, reason: t("找不到这个商城分类") }
      setAuthority(next)
      return { ok: true }
    },
    [authority],
  )

  const removeCategory = useCallback(
    (id: number): StoreSaveReply => {
      const result = removeCategoryFromAuthority(authority ?? undefined, id)
      if (!result.authority) {
        return { ok: false, reason: t(result.reason ?? "无法删除这个分类") }
      }
      setAuthority(result.authority)
      return { ok: true }
    },
    [authority],
  )

  const moveCategory = useCallback(
    (id: number, direction: -1 | 1) => {
      const next = moveCategoryInAuthority(authority ?? undefined, id, direction)
      if (next) setAuthority(next)
    },
    [authority],
  )

  const lookupItems = useCallback(
    async (typeIDs: number[]): Promise<StoreItemInfo[]> => {
      if (!live || typeIDs.length === 0) return []
      try {
        const reply = await call<{ ok: boolean; items?: StoreItemInfo[]; placeholderImageUrl?: string }>(
          "storeEditorItemLookup",
          typeIDs,
        )
        if (reply?.ok !== true) return []
        if (typeof reply.placeholderImageUrl === "string") {
          setPlaceholderImageUrl(reply.placeholderImageUrl)
        }
        return reply.items ?? []
      } catch {
        return []
      }
    },
    [live],
  )

  const discard = useCallback(() => {
    setAuthority(snapshot?.authority ?? null)
    setDrafts(draftsOf(snapshot?.authority, centsPerPlex))
    setAddedIDs([])
    setRemovedIDs([])
  }, [snapshot, centsPerPlex])

  const pendingIDs = useMemo(() => {
    const changed = changedRowIDs(authority ?? undefined, drafts, centsPerPlex)
    return [...new Set([...addedIDs, ...removedIDs, ...changed])].sort((a, b) => a.localeCompare(b))
  }, [authority, drafts, centsPerPlex, addedIDs, removedIDs])

  const authorityChanged = useMemo(
    () => JSON.stringify(authority) !== JSON.stringify(snapshot?.authority ?? null),
    [authority, snapshot],
  )
  const dirty = pendingIDs.length > 0 || authorityChanged

  const firstError = useMemo(() => {
    for (const id of pendingIDs) {
      const draft = drafts[id]
      if (!draft) continue
      const errors = draftErrorsOf(draft)
      if (errors.length > 0) return errors[0]
    }
    return null
  }, [pendingIDs, drafts])

  const knownImages = useMemo(
    () => knownGoodImages(snapshot?.authority ?? undefined, placeholderImageUrl),
    [snapshot, placeholderImageUrl],
  )

  const save = useCallback(async (): Promise<StoreSaveReply> => {
    if (!live) return { ok: false, reason: t("当前不在启动器窗口里") }
    if (firstError) return { ok: false, reason: firstError }
    if (!dirty) return { ok: false, reason: t("没有需要保存的改动") }
    // 工作副本里已经包含了新增与删除，直接整棵写回
    const next = applyEdits(authority ?? undefined, drafts, centsPerPlex)
    if (!next) return { ok: false, reason: t("读不到商城目录") }

    setSaving(true)
    try {
      const reply = await call<StoreEditorSnapshot>("storeEditorSave", next)
      if (!reply) return { ok: false, reason: "后端没有回包" }
      if (reply.ok !== true) {
        return { ok: false, reason: reply.reason ?? t("服务端拒绝了这次写入") }
      }
      setSnapshot((prev) => ({ ...(prev ?? { ok: true }), ...reply }))
      applySnapshot(reply)
      reloadBackups()
      return { ok: true }
    } catch (reason) {
      return { ok: false, reason: reason instanceof Error ? reason.message : String(reason) }
    } finally {
      setSaving(false)
    }
  }, [live, firstError, dirty, authority, drafts, centsPerPlex, applySnapshot, reloadBackups])

  const restoreBackup = useCallback(
    async (id: string): Promise<StoreSaveReply> => {
      if (!live) return { ok: false, reason: t("当前不在启动器窗口里") }
      if (dirty) return { ok: false, reason: t("先保存或放弃当前改动，再恢复商城") }
      if (id.trim() === "") return { ok: false, reason: t("请选择要恢复的商城备份") }
      setRestoring(true)
      try {
        const reply = await call<StoreEditorSnapshot>("storeEditorRestore", id)
        if (!reply) return { ok: false, reason: "后端没有回包" }
        if (reply.ok !== true) {
          return { ok: false, reason: reply.reason ?? t("商城备份恢复失败") }
        }
        setSnapshot((prev) => ({ ...(prev ?? { ok: true }), ...reply }))
        applySnapshot(reply)
        reloadBackups()
        return { ok: true }
      } catch (reason) {
        return { ok: false, reason: reason instanceof Error ? reason.message : String(reason) }
      } finally {
        setRestoring(false)
      }
    },
    [live, dirty, applySnapshot, reloadBackups],
  )

  const restoreOfficial = useCallback(
    async (force = false): Promise<StoreSaveReply> => {
      if (!live) return { ok: false, reason: t("当前不在启动器窗口里") }
      if (dirty) return { ok: false, reason: t("先保存或放弃当前改动，再恢复商城") }
      setRestoring(true)
      try {
        const reply = await call<StoreEditorSnapshot>("storeEditorRestoreOfficial", force)
        if (!reply) return { ok: false, reason: "后端没有回包" }
        if (reply.ok !== true) {
          return { ok: false, reason: reply.reason ?? t("恢复官方商城失败") }
        }
        setSnapshot((prev) => ({ ...(prev ?? { ok: true }), ...reply }))
        applySnapshot(reply)
        reloadBackups()
        return { ok: true }
      } catch (reason) {
        return { ok: false, reason: reason instanceof Error ? reason.message : String(reason) }
      } finally {
        setRestoring(false)
      }
    },
    [live, dirty, applySnapshot, reloadBackups],
  )

  return {
    snapshot,
    authority,
    centsPerPlex,
    placeholderImageUrl,
    knownImages,
    drafts,
    loading,
    saving,
    backups,
    backupDirectory,
    backupsLoading,
    restoring,
    error,
    pendingIDs,
    addedIDs,
    removedIDs,
    dirty,
    firstError,
    editOffer,
    addOffer,
    removeOffer,
    addCategory,
    editCategory,
    removeCategory,
    moveCategory,
    lookupItems,
    discard,
    reload,
    reloadBackups,
    restoreBackup,
    restoreOfficial,
    save,
  }
}
