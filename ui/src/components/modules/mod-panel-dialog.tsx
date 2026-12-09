import * as React from "react"
import { Loader2, SlidersHorizontal } from "lucide-react"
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { callOr, hasIpc } from "@/lib/ipc"
import { t } from "@/lib/i18n"

type FieldType =
  | "switch"
  | "number"
  | "slider"
  | "text"
  | "select"
  | "button"
  | "status"
  | "table"

interface PanelField {
  key: string
  type: FieldType
  label?: string
  help?: string
  default?: unknown
  min?: number
  max?: number
  step?: number
  options?: unknown
  action?: string
  params?: Record<string, unknown>
  secret?: boolean
  columns?: string[]
  rows?: unknown[][]
}

interface PanelGroup {
  title?: string
  description?: string
  fields?: PanelField[]
}

interface PanelSchema {
  ok?: boolean
  title?: string
  groups?: PanelGroup[]
  reason?: string
}

interface PanelState {
  ok?: boolean
  values?: Record<string, unknown>
  reason?: string
}

/** 选项允许 `[value, label]` 或 `{ value, label }` 两种写法 */
function optionsOf(field: PanelField): [string, string][] {
  if (!Array.isArray(field.options)) return []
  const out: [string, string][] = []
  for (const item of field.options) {
    if (Array.isArray(item) && item.length >= 2) {
      out.push([String(item[0]), String(item[1])])
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>
      if (obj.value !== undefined) out.push([String(obj.value), String(obj.label ?? obj.value)])
    }
  }
  return out
}

function textOf(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value)
}

/**
 * 声明式面板的渲染主体：既给模组页的弹窗用，也给侧栏「整页面板」复用。
 * 只认后端白名单过的控件类型；未知类型回退成文本输入。
 */
export function ModPanelBody({ modId }: { modId: string }) {
  const [schema, setSchema] = React.useState<PanelSchema | null>(null)
  const [values, setValues] = React.useState<Record<string, unknown>>({})
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState("")
  const [running, setRunning] = React.useState<string | null>(null)

  const loadState = React.useCallback(
    async (initial: boolean) => {
      if (!hasIpc()) {
        setError(t("请在启动器中使用此功能"))
        return
      }
      if (initial) {
        setLoading(true)
        setSchema(null)
        setValues({})
        setError("")
      }
      if (initial) {
        const described = await callOr<PanelSchema>("modPanelDescribe", null, modId)
        if (!described) {
          setLoading(false)
          setError(t("加载面板失败"))
          return
        }
        if (described.ok !== true) {
          setLoading(false)
          setError(described.reason || t("加载面板失败"))
          return
        }
        setSchema(described)
      }
      const state = await callOr<PanelState>("modPanelState", null, modId)
      setLoading(false)
      if (!state) {
        setError(t("加载面板失败"))
        return
      }
      if (state.ok !== true) {
        setError(state.reason || t("加载面板失败"))
        return
      }
      setValues(state.values ?? {})
    },
    [modId]
  )

  React.useEffect(() => {
    void loadState(true)
  }, [loadState])

  function setValue(key: string, value: unknown) {
    setValues((prev) => ({ ...prev, [key]: value }))
  }

  async function runAction(field: PanelField) {
    if (!hasIpc()) return
    const action = (field.action || field.key || "").trim()
    if (!action) return
    setRunning(action)
    const params = { ...values, ...(field.params ?? {}) }
    const reply = await callOr<{ ok?: boolean; reason?: string; message?: string }>(
      "modPanelAction",
      null,
      modId,
      action,
      params
    )
    setRunning(null)
    if (!reply) {
      toast.error(t("操作失败"))
      return
    }
    if (reply.ok !== true) {
      toast.error(reply.reason || t("操作失败"))
      return
    }
    if (reply.message) toast.success(reply.message)
    else toast.success(t("已应用"))
    // 动作可能改了配置，重新读一次当前值
    void loadState(false)
  }

  function renderField(field: PanelField) {
    const label = field.label || field.key
    const value = values[field.key]
    switch (field.type) {
      case "switch":
        return (
          <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-background/40 px-3 py-2">
            <div className="min-w-0">
              <div className="text-[12px] font-medium text-foreground">{label}</div>
              {field.help ? (
                <div className="mt-0.5 text-[10px] text-muted-foreground">{field.help}</div>
              ) : null}
            </div>
            <Switch
              checked={value === true}
              onCheckedChange={(checked) => setValue(field.key, checked)}
            />
          </div>
        )
      case "number":
        return (
          <div className="space-y-1">
            <div className="text-[12px] font-medium text-foreground">{label}</div>
            <Input
              type="number"
              value={textOf(value ?? field.default)}
              min={field.min}
              max={field.max}
              step={field.step}
              onChange={(event) =>
                setValue(field.key, event.target.value === "" ? null : Number(event.target.value))
              }
            />
            {field.help ? (
              <div className="text-[10px] text-muted-foreground">{field.help}</div>
            ) : null}
          </div>
        )
      case "slider": {
        const current = typeof value === "number" ? value : Number(value ?? field.default ?? 0)
        return (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[12px]">
              <span className="font-medium text-foreground">{label}</span>
              <span className="tabular text-muted-foreground">{current}</span>
            </div>
            <input
              type="range"
              className="w-full accent-primary"
              min={field.min ?? 0}
              max={field.max ?? 100}
              step={field.step ?? 1}
              value={current}
              onChange={(event) => setValue(field.key, Number(event.target.value))}
            />
            {field.help ? (
              <div className="text-[10px] text-muted-foreground">{field.help}</div>
            ) : null}
          </div>
        )
      }
      case "select": {
        const options = optionsOf(field)
        return (
          <div className="space-y-1">
            <div className="text-[12px] font-medium text-foreground">{label}</div>
            <Select
              value={textOf(value ?? field.default)}
              onValueChange={(next) => setValue(field.key, next)}
            >
              <SelectTrigger>
                <SelectValue placeholder={label} />
              </SelectTrigger>
              <SelectContent>
                {options.map(([optionValue, optionLabel]) => (
                  <SelectItem key={optionValue} value={optionValue}>
                    {optionLabel}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {field.help ? (
              <div className="text-[10px] text-muted-foreground">{field.help}</div>
            ) : null}
          </div>
        )
      }
      case "button":
        return (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void runAction(field)}
            disabled={running !== null}
          >
            {running === (field.action || field.key) ? <Loader2 className="animate-spin" /> : null}
            {label}
          </Button>
        )
      case "status":
        return (
          <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-secondary/25 px-3 py-2 text-[12px]">
            <span className="text-muted-foreground">{label}</span>
            <span className="tabular text-foreground">{textOf(value ?? field.help ?? "—")}</span>
          </div>
        )
      case "table": {
        const columns = field.columns ?? []
        const rows = field.rows ?? []
        return (
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full text-left text-[11px]">
              <thead className="bg-secondary/40 text-muted-foreground">
                <tr>
                  {columns.map((column) => (
                    <th key={column} className="px-2 py-1 font-medium">
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => (
                  <tr key={index} className="border-t border-border/60">
                    {(Array.isArray(row) ? row : []).map((cell, cellIndex) => (
                      <td key={cellIndex} className="px-2 py-1 text-foreground">
                        {textOf(cell)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      }
      default:
        return (
          <div className="space-y-1">
            <div className="text-[12px] font-medium text-foreground">{label}</div>
            <Input
              type={field.secret ? "password" : "text"}
              value={textOf(value ?? field.default)}
              onChange={(event) => setValue(field.key, event.target.value)}
            />
            {field.help ? (
              <div className="text-[10px] text-muted-foreground">{field.help}</div>
            ) : null}
          </div>
        )
    }
  }

  const groups = schema?.groups ?? []

  if (loading) {
    return (
      <div className="flex h-[160px] items-center justify-center gap-2 text-[12px] text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        {t("正在加载面板…")}
      </div>
    )
  }
  if (error) {
    return <p className="py-6 text-center text-[12px] text-destructive">{error}</p>
  }
  if (groups.length === 0) {
    return <p className="py-6 text-center text-[12px] text-tertiary">{t("没有可显示的设置")}</p>
  }

  return (
    <div className="space-y-4">
      {groups.map((group, groupIndex) => (
        <section key={groupIndex} className="space-y-2.5">
          {group.title ? (
            <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
              {group.title}
            </div>
          ) : null}
          {group.description ? (
            <p className="text-[10px] text-tertiary">{group.description}</p>
          ) : null}
          {(group.fields ?? []).map((field) => (
            <div key={field.key}>{renderField(field)}</div>
          ))}
        </section>
      ))}
    </div>
  )
}

export function ModPanelDialog({
  open,
  onOpenChange,
  modId,
  title,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  modId: string
  title: string
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <SlidersHorizontal className="size-4 text-primary" />
            {title || t("模组面板")}
          </DialogTitle>
          <DialogDescription>{t("由模组提供的控制面板；修改后可立即应用或按模组提示重启。")}</DialogDescription>
        </DialogHeader>

        <div className="max-h-[60vh] min-h-[120px] overflow-y-auto pr-1">
          <ModPanelBody modId={modId} />
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t("关闭")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
