import { useCallback, useEffect, useMemo, useState } from "react"

import { t, type LocaleCode } from "@/lib/i18n"
import { call, hasIpc } from "@/lib/ipc"
import {
  clonePilotValue,
  draftOfPilot,
  pilotDraftDirty,
  pilotDraftErrors,
  pilotSavePayload,
  type PilotCatalog,
  type PilotDetail,
  type PilotDraftData,
  type PilotTypeSearchEntry,
} from "@/lib/pilot-editor-model"

interface PilotReadReply {
  ok: boolean
  supported?: boolean
  reason?: string
  pilot?: PilotDetail
}

interface PilotCatalogReply {
  ok: boolean
  supported?: boolean
  reason?: string
  skills?: PilotCatalog["skills"]
  ships?: PilotCatalog["ships"]
}

interface PilotSearchReply {
  ok: boolean
  supported?: boolean
  reason?: string
  rows?: PilotTypeSearchEntry[]
}

interface PilotSaveReply {
  ok: boolean
  supported?: boolean
  reason?: string
  backupPath?: string
  pilot?: PilotDetail
}

export interface PilotEditorState {
  detail: PilotDetail | null
  catalog: PilotCatalog | null
  draft: PilotDraftData | null
  loading: boolean
  saving: boolean
  error: string | null
  dirty: boolean
  errors: string[]
  update: (mutator: (draft: PilotDraftData) => PilotDraftData) => void
  searchTypes: (kind: "item" | "ship", query: string) => Promise<PilotTypeSearchEntry[]>
  discard: () => void
  reload: () => void
  save: () => Promise<{ ok: boolean; reason?: string; backupPath?: string }>
}

export function usePilotEditor(
  characterId: string | null,
  locale: LocaleCode,
  onSaved?: () => void,
): PilotEditorState {
  const live = hasIpc()
  const [detail, setDetail] = useState<PilotDetail | null>(null)
  const [catalog, setCatalog] = useState<PilotCatalog | null>(null)
  const [draft, setDraft] = useState<PilotDraftData | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const reload = useCallback(() => {
    if (!characterId) {
      setDetail(null)
      setDraft(null)
      setError(null)
      return
    }
    if (!live) {
      setError(t("当前不在启动器窗口里，读不到角色数据"))
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    void (async () => {
      try {
        const [readReply, catalogReply] = await Promise.all([
          call<PilotReadReply>("pilotEditorRead", characterId, locale),
          call<PilotCatalogReply>("pilotEditorCatalog", locale),
        ])
        if (!alive) return
        if (readReply?.ok !== true || !readReply.pilot) {
          setError(readReply?.reason ?? t("角色数据读取失败"))
          setDetail(null)
          setDraft(null)
          return
        }
        setDetail(readReply.pilot)
        setDraft(draftOfPilot(readReply.pilot))
        if (catalogReply?.ok === true) {
          setCatalog({
            skills: catalogReply.skills ?? [],
            ships: catalogReply.ships ?? [],
          })
        } else {
          setCatalog({ skills: [], ships: [] })
        }
      } catch (reason) {
        if (!alive) return
        setError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [characterId, live, locale])

  useEffect(() => reload(), [reload])

  const update = useCallback((mutator: (draft: PilotDraftData) => PilotDraftData) => {
    setDraft((current) => (current ? mutator(current) : current))
  }, [])

  const searchTypes = useCallback(
    async (kind: "item" | "ship", query: string): Promise<PilotTypeSearchEntry[]> => {
      if (!live || !query.trim()) return []
      try {
        const reply = await call<PilotSearchReply>("pilotEditorSearch", kind, query, locale)
        return reply?.ok === true ? (reply.rows ?? []) : []
      } catch {
        return []
      }
    },
    [live, locale],
  )

  const errors = useMemo(() => pilotDraftErrors(draft), [draft])
  const dirty = useMemo(() => pilotDraftDirty(detail, draft), [detail, draft])

  const discard = useCallback(() => {
    if (!detail) return
    setDraft(draftOfPilot(detail))
    setError(null)
  }, [detail])

  const save = useCallback(async () => {
    if (!live) return { ok: false, reason: t("当前不在启动器窗口里") }
    if (!detail || !draft) return { ok: false, reason: t("角色数据尚未加载") }
    if (!dirty) return { ok: false, reason: t("没有需要保存的改动") }
    if (errors.length > 0) return { ok: false, reason: errors[0] }
    setSaving(true)
    try {
      const payload = pilotSavePayload(detail, draft)
      const reply = await call<PilotSaveReply>("pilotEditorSave", payload)
      if (!reply) return { ok: false, reason: "后端没有回包" }
      if (reply.ok !== true) {
        return { ok: false, reason: reply.reason ?? t("角色数据保存失败") }
      }
      if (reply.pilot) {
        const nextDetail = clonePilotValue(reply.pilot)
        setDetail(nextDetail)
        setDraft(draftOfPilot(nextDetail))
      } else {
        reload()
      }
      onSaved?.()
      return { ok: true, backupPath: reply.backupPath }
    } catch (reason) {
      return {
        ok: false,
        reason: reason instanceof Error ? reason.message : String(reason),
      }
    } finally {
      setSaving(false)
    }
  }, [live, detail, draft, dirty, errors, onSaved, reload])

  return {
    detail,
    catalog,
    draft,
    loading,
    saving,
    error,
    dirty,
    errors,
    update,
    searchTypes,
    discard,
    reload,
    save,
  }
}
