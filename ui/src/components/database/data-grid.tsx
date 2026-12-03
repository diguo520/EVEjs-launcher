import { useMemo } from "react"
import { Loader2 } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { DbValueText } from "@/components/database/value-text"
import type { DbTableModel } from "@/components/database/db-model"
import { useLocale } from "@/components/shell/locale-provider"

const PAGE_SIZES = [25, 50, 100, 200]

/** 中栏「数据」页签：整表搜索 + 真分页 + 可点选的数据表 */
export function DataGrid({
  table,
  selectedKey,
  onSelect,
  page,
  pageSize,
  search,
  loading = false,
  onSearchChange,
  onPageChange,
  onPageSizeChange,
}: {
  table: DbTableModel
  selectedKey: string | null
  onSelect: (key: string | null) => void
  page: number
  pageSize: number
  search: string
  loading?: boolean
  onSearchChange: (value: string) => void
  onPageChange: (page: number) => void
  onPageSizeChange: (size: number) => void
}) {
  const { t } = useLocale()
  const localPreview = table.loaded === undefined
  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase()
    if (!localPreview || !query) return table.data
    return table.data.filter((row) =>
      table.columns.some((column) =>
        String(row.values[column.name] ?? "")
          .toLowerCase()
          .includes(query)
      )
    )
  }, [localPreview, search, table])

  const totalRows = localPreview ? filtered.length : table.rows
  const pageCount = Math.max(1, Math.ceil(totalRows / pageSize))
  const current = Math.min(page, pageCount)
  const rows = localPreview
    ? filtered.slice((current - 1) * pageSize, current * pageSize)
    : table.data

  return (
    <div className="flex min-h-0 flex-1 flex-col" aria-busy={loading}>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-input px-3 py-2">
        <Input
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={t("搜索整张表…")}
          className="h-8 max-w-[240px] text-[12px]"
          aria-label={t("搜索整张表")}
        />

        <Select
          value={String(pageSize)}
          onValueChange={(value) => onPageSizeChange(Number(value))}
        >
          <SelectTrigger className="h-8 w-[112px] text-[12px]" aria-label="每页行数">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PAGE_SIZES.map((value) => (
              <SelectItem key={value} value={String(value)}>
                {value} {t("行 / 页")}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="min-w-2 flex-1" />

        <span className="tabular text-[11px] text-muted-foreground">
          {t("第 {current} / {pageCount} 页", { current, pageCount })}
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={loading || current <= 1}
          onClick={() => onPageChange(current - 1)}
        >
          {t("上一页")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={loading || current >= pageCount}
          onClick={() => onPageChange(current + 1)}
        >
          {t("下一页")}
        </Button>
        {loading ? (
          <Loader2 className="size-3.5 animate-spin text-primary" aria-hidden="true" />
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {table.columns.map((column) => (
                <TableHead key={column.name} className="sticky top-0 z-10 bg-card">
                  <div className="tabular inline-flex items-center gap-1.5 text-foreground/70">
                    {column.name}
                    {column.pk ? <Badge variant="telemetry">PK</Badge> : null}
                  </div>
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>

          <TableBody>
            {rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell
                  colSpan={Math.max(1, table.columns.length)}
                  className="py-8 text-center text-[12px] text-tertiary"
                >
                  {t("没有匹配的行")}
                </TableCell>
              </TableRow>
            ) : null}

            {rows.map((row) => {
              const selected = row.key === selectedKey
              return (
                <TableRow
                  key={row.key}
                  data-state={selected ? "selected" : undefined}
                  onClick={() => onSelect(selected ? null : row.key)}
                  className={selected ? "cursor-pointer bg-primary/10" : "cursor-pointer"}
                >
                  {table.columns.map((column) => (
                    <TableCell key={column.name} className="whitespace-nowrap py-1.5">
                      <DbValueText value={row.values[column.name]} />
                    </TableCell>
                  ))}
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>

      <div className="tabular shrink-0 border-t border-input px-3 py-1.5 text-[11px] text-tertiary">
        {t("当前页 {loaded} / 共 {rows} 行", {
          loaded: rows.length.toLocaleString("en-US"),
          rows: totalRows.toLocaleString("en-US"),
        })}
      </div>
    </div>
  )
}
