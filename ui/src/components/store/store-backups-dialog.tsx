import { useState } from "react"
import { History, Loader2, RefreshCw, RotateCcw } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { useLocale } from "@/components/shell/locale-provider"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { t } from "@/lib/i18n"
import type { StoreBackup } from "@/lib/store-editor-model"

interface RestoreReply {
  ok: boolean
  reason?: string
}

/** 商城目录快照。恢复动作会先在侧车里为当前目录再备份一次。 */
export function StoreBackupsDialog({
  backups,
  directory,
  loading,
  restoring,
  blockedByUnsaved,
  onRefresh,
  onRestore,
  onClose,
}: {
  backups: StoreBackup[]
  directory: string
  loading: boolean
  restoring: boolean
  blockedByUnsaved: boolean
  onRefresh: () => void
  onRestore: (id: string) => Promise<RestoreReply>
  onClose: () => void
}) {
  const { locale } = useLocale()
  const [confirming, setConfirming] = useState<string | null>(null)

  async function restore(backup: StoreBackup) {
    if (confirming !== backup.id) {
      setConfirming(backup.id)
      return
    }
    const reply = await onRestore(backup.id)
    if (!reply.ok) {
      toast.error(t("商城备份恢复失败"), { description: t(reply.reason ?? "") })
      setConfirming(null)
      return
    }
    setConfirming(null)
    toast.success(t("商城备份已恢复"))
    onClose()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t("商城备份与恢复")}</DialogTitle>
          <DialogDescription>
            {t(
              "每次保存商城、恢复官方种子或恢复旧备份前，启动器都会保存一份完整目录。默认保留最近 20 份。",
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-2">
          <History className="size-4 text-primary" />
          <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-tertiary">
            {directory || t("备份目录尚未创建")}
          </span>
          <Button size="sm" variant="secondary" onClick={onRefresh} disabled={loading || restoring}>
            {loading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
            {t("刷新")}
          </Button>
        </div>
        {blockedByUnsaved ? (
          <p className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-[11px] text-muted-foreground">
            {t("先保存或放弃当前改动，再恢复商城")}
          </p>
        ) : null}

        <ScrollArea className="h-[430px] rounded-lg border border-border/60">
          {backups.length === 0 ? (
            <div className="flex h-full min-h-48 flex-col items-center justify-center gap-2 p-6 text-center">
              <History className="size-7 text-tertiary" />
              <p className="text-[12px] text-muted-foreground">{t("还没有商城备份")}</p>
              <p className="text-[11px] text-tertiary">
                {t("下一次保存商城时会自动创建备份。")}
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-border/60">
              {backups.map((backup) => (
                <li key={backup.id} className="flex items-center gap-3 px-3 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[12px] font-medium">{backupLabel(backup.reason)}</span>
                      <span className="font-mono text-[10px] text-tertiary">{backup.id}</span>
                    </div>
                    <p className="mt-1 text-[10px] text-tertiary">
                      {formatBackupTime(backup.createdAt, locale)}
                      {backup.seedProfile ? ` · ${backup.seedProfile}` : ""}
                      {backup.summary
                        ? ` · ${t("{games} 件游戏内 · {checkout} 件收银台", {
                            games: backup.summary.legacyOffers ?? 0,
                            checkout: backup.summary.publicOffers ?? 0,
                          })}`
                        : ""}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant={confirming === backup.id ? "destructive" : "secondary"}
                    disabled={restoring || blockedByUnsaved}
                    onClick={() => void restore(backup)}
                  >
                    {restoring && confirming === backup.id ? (
                      <Loader2 className="animate-spin" />
                    ) : (
                      <RotateCcw />
                    )}
                    {confirming === backup.id ? t("确认恢复") : t("恢复")}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </ScrollArea>

        <DialogFooter>
          <Button variant="secondary" size="sm" onClick={onClose}>
            {t("关闭")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function backupLabel(reason: string): string {
  switch (reason) {
    case "before-official-seed":
      return t("恢复官方商城前")
    case "before-restore":
      return t("恢复旧备份前")
    default:
      return t("保存商城前")
  }
}

function formatBackupTime(value: string, locale: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(locale)
}
