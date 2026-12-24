import { useEffect, useState } from "react"
import { Loader2 } from "lucide-react"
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
import { callOr } from "@/lib/ipc"
import { t } from "@/lib/i18n"

interface MigrateItem {
  key: string
  label: string
  path: string
  entries: number
}

interface MigrateStatus {
  ok: boolean
  pending: boolean
  entries: number
  items: MigrateItem[]
}

interface MigrateReply {
  ok: boolean
  moved: string[]
  failed: string[]
  reason?: string | null
}

/**
 * 更新后的一次性备份迁移：旧版把备份散在多个目录，新版统一到 `__backup/<类别>`。
 * 检测到旧目录就锁住弹框，用户点「开始迁移」后搬完并删除原文件与文件夹。
 */
export function BackupMigrationDialog() {
  const [status, setStatus] = useState<MigrateStatus | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void callOr<MigrateStatus>("backupMigrateStatus", null).then((reply) => {
      if (reply?.pending) setStatus(reply)
    })
  }, [])

  async function migrate() {
    setBusy(true)
    const reply = await callOr<MigrateReply>("backupMigrate", null)
    setBusy(false)
    if (!reply) {
      toast.error(t("备份迁移失败"), { description: t("后端没有响应") })
      return
    }
    if (!reply.ok) {
      toast.error(t("备份迁移失败"), { description: String(reply.reason ?? "") })
      return
    }
    setStatus(null)
    toast.success(t("备份迁移完成"), {
      description: t("已迁移 {n} 项", { n: String(reply.moved.length) }),
    })
  }

  if (!status?.pending) return null

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("备份目录迁移")}</DialogTitle>
          <DialogDescription>
            {t("检测到旧版备份目录（共 {n} 项）。统一迁移到 __backup 后会自动删除原文件与文件夹。", {
              n: String(status.entries),
            })}
          </DialogDescription>
        </DialogHeader>
        <ul className="grid gap-1 text-[12px] text-muted-foreground">
          {status.items.map((item) => (
            <li key={`${item.key}-${item.path}`} className="flex items-center justify-between gap-3">
              <span className="truncate" title={item.path}>
                {item.label}
              </span>
              <span className="shrink-0 tabular-nums">{item.entries}</span>
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button onClick={() => void migrate()} disabled={busy}>
            {busy ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
            {busy ? t("正在迁移…") : t("开始迁移")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
