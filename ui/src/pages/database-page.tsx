import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { ChevronDown, ChevronRight, FolderOpen } from "lucide-react"

import { formatBytes, toMB } from "@/lib/format"

import { Panel, SectionHeading, StatTile } from "@/components/common/panel"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { TableList } from "@/components/database/table-list"
import { TableBrowser } from "@/components/database/table-browser"
import { RowInspector } from "@/components/database/row-inspector"
import { DbPathBar } from "@/components/database/db-path-bar"
import {
  listModel,
  rowKey,
  tableFromRaw,
  type DbRow,
  type DbTableModel,
  type DbValue,
} from "@/components/database/db-model"
import { callOr, hasIpc } from "@/lib/ipc"
import type { RawAck, RawDbBackups, RawDbOverview, RawDbTable } from "@/lib/ipc"
import { DB_META, DB_TABLES } from "@/lib/mock"
import { useLocale } from "@/components/shell/locale-provider"
import { useMediaQuery } from "@/hooks/use-media-query"

const WIDE_QUERY = "(min-width: 1024px)"

const EMPTY_TABLE: DbTableModel = { name: "", rows: 0, columns: [], data: [] }

/** 浏览器预览（没有桥）时退回原型自带的演示模型 */
function demoModels(): DbTableModel[] {
  return DB_TABLES.map((table) => ({
    name: table.name,
    rows: table.rows,
    columns: table.columns,
    data: table.data.map((row, index) => ({
      key: rowKey(table.columns, table.name, row, index),
      values: row,
    })),
  }))
}

// B2（2026-10-29）：实现收在 lib/format —— 这张表要的是数字不是文案，所以用 toMB 而不是 formatBytes

export function DatabasePage() {
  const { t } = useLocale()
  const ipc = hasIpc()
  const [overview, setOverview] = useState<RawDbOverview | null>(null)
  const [tables, setTables] = useState<DbTableModel[]>(() => (ipc ? [] : demoModels()))
  const [activeName, setActiveName] = useState<string>(() => (ipc ? "" : DB_TABLES[0].name))
  const [loaded, setLoaded] = useState<DbTableModel | null>(null)
  const [tableLoading, setTableLoading] = useState(false)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [backups, setBackups] = useState<RawDbBackups | null>(null)
  const [backupOpen, setBackupOpen] = useState(false)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [searchInput, setSearchInput] = useState("")
  const [search, setSearch] = useState("")
  const [mobileTab, setMobileTab] = useState("tables")
  const tableRequest = useRef(0)
  const wide = useMediaQuery(WIDE_QUERY)

  /* ---------------- 读：概览 → 表清单 ---------------- */

  const loadOverview = useCallback(async () => {
    if (!ipc) return
    const reply = await callOr<RawDbOverview>("databaseOverview", null)
    if (!reply?.ok) {
      toast.error("读数据库概览失败", { description: reply?.reason ?? "后端没说明原因" })
      return
    }
    setOverview(reply)
    const list = (reply.tables ?? []).map(listModel)
    setTables(list)
    setActiveName((prev) => prev || list[0]?.name || "")
  }, [ipc])

  const loadBackups = useCallback(async () => {
    if (!ipc) return
    const reply = await callOr<RawDbBackups>("databaseBackups", null)
    if (reply?.ok) setBackups(reply)
  }, [ipc])

  useEffect(() => {
    void loadOverview()
    void loadBackups()
  }, [loadOverview, loadBackups])

  /* ---------------- 读：当前表（整表分页） ---------------- */

  const loadTable = useCallback(
    async (name: string, nextPage = page, nextPageSize = pageSize, nextSearch = search) => {
      if (!ipc || !name) return
      const request = ++tableRequest.current
      setTableLoading(true)
      const offset = (Math.max(1, nextPage) - 1) * nextPageSize
      const reply = await callOr<RawDbTable>(
        "databaseTable",
        null,
        name,
        nextPageSize,
        offset,
        nextSearch.trim()
      )
      if (request !== tableRequest.current) return
      setTableLoading(false)
      if (!reply?.ok) {
        toast.error(t("读表 {name} 失败", { name }), {
          description: reply?.reason ?? "后端没说明原因",
        })
        return
      }
      setLoaded(tableFromRaw(reply))
      setSelectedKey(null)
    },
    [ipc, page, pageSize, search, t]
  )

  useEffect(() => {
    if (!ipc || !activeName) return
    setSelectedKey(null)
    void loadTable(activeName, page, pageSize, search)
  }, [ipc, activeName, page, pageSize, search, loadTable])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setPage(1)
      setSearch(searchInput.trim())
    }, 250)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  /* ---------------- 视图模型 ---------------- */

  const activeTable = useMemo<DbTableModel>(() => {
    if (!ipc) return tables.find((t) => t.name === activeName) ?? tables[0] ?? EMPTY_TABLE
    if (loaded && loaded.name === activeName) return loaded
    const info = tables.find((t) => t.name === activeName)
    return info ?? EMPTY_TABLE
  }, [ipc, tables, activeName, loaded])

  const selectedRow: DbRow | null =
    activeTable.data.find((r) => r.key === selectedKey) ?? null

  const columnsOf = useCallback(
    (name: string) => {
      const info = overview?.tables?.find((entry) => entry.name === name)
      return info?.columns ?? 0
    },
    [overview]
  )

  const activeColumns = ipc ? columnsOf(activeTable.name) : activeTable.columns.length

  /* ---------------- 写 ---------------- */

  function selectTable(name: string) {
    setActiveName(name)
    setPage(1)
    setSearchInput("")
    setSearch("")
    setSelectedKey(null)
    setMobileTab("data")
  }

  function changePageSize(size: number) {
    setPageSize(size)
    setPage(1)
    setSelectedKey(null)
  }

  function changePage(nextPage: number) {
    setPage(Math.max(1, nextPage))
    setSelectedKey(null)
  }

  async function deleteRow(key: string) {
    const row = activeTable.data.find((r) => r.key === key)
    if (!row) return
    if (!ipc) {
      toast.error("没有连接后端，无法删除行")
      return
    }
    // 入口名是契约里的 api 名：通道 database:delete → databaseDeleteRow（写成通道名时 api[name] 是 undefined，这一行永远失败）
    const reply = await callOr<RawAck>("databaseDeleteRow", null, activeTable.name, row.values)
    if (!reply?.ok) {
      toast.error("删除失败", { description: reply?.reason ?? "后端没说明原因" })
      return
    }
    setSelectedKey(null)
    toast.success("已删除 1 行")
    await loadTable(activeTable.name, page, pageSize, search)
    await loadOverview()
  }

  async function backup() {
    if (!ipc) {
      toast.error("没有连接后端，无法创建备份")
      return
    }
    const reply = await callOr<RawAck>("databaseBackup", null)
    if (!reply?.ok) {
      toast.error("备份失败", { description: reply?.reason ?? "后端没说明原因" })
      return
    }
    const name = typeof reply.name === "string" ? reply.name : "（后端未返回文件名）"
    toast.success(t("已创建备份 {name}", { name }))
    await loadBackups()
  }

  async function restore() {
    if (!ipc) {
      toast.error("没有连接后端，无法恢复备份")
      return
    }
    const list = backups?.backups ?? []
    if (list.length === 0) {
      toast.error("还没有可恢复的备份", { description: "先点「备份」生成一份。" })
      return
    }
    const newest = list.reduce((best, item) =>
      (item.createdAt ?? 0) > (best.createdAt ?? 0) ? item : best
    )
    if (!window.confirm(t("用备份「{name}」覆盖当前世界存档？服务端运行时会拒绝。", { name: newest.name })))
      return
    const reply = await callOr<RawAck>("databaseRestore", null, newest.name)
    if (!reply?.ok) {
      toast.error("恢复失败", { description: reply?.reason ?? "后端没说明原因" })
      return
    }
    toast.success(t("已从 {name} 恢复", { name: newest.name }))
    await loadOverview()
    await loadTable(activeName, page, pageSize, search)
  }

  /** 打开 `_local/gameStore`：主库、WAL 与服务端 schema 升级自动备份都在这里 */
  async function openGameStore() {
    if (!ipc) {
      toast.error("没有连接后端，无法打开目录")
      return
    }
    const reply = await callOr<{ ok: boolean; reason?: string; dir?: string }>(
      "databaseOpenFolder",
      null
    )
    if (!reply?.ok) {
      toast.error(t("打开目录失败"), { description: reply?.reason ?? "后端没说明原因" })
    }
  }

  /** 新增行：后端要整行值，这里先取一次结构，再按列名给空值骨架 */
  async function insertRow() {
    if (!ipc) {
      toast.error("没有连接后端，无法新增行")
      return
    }
    if (!activeTable.columns.length) {
      toast.error("先选中一张表")
      return
    }
    const skeleton: Record<string, DbValue> = {}
    for (const column of activeTable.columns) skeleton[column.name] = null
    const reply = await callOr<RawAck>("databaseInsertRow", null, activeTable.name, skeleton)
    if (!reply?.ok) {
      toast.error("新增行失败", { description: reply?.reason ?? "后端会拒绝空行或必填列" })
      return
    }
    toast.success("已新增 1 行（各列为空，请在表结构里补值）")
    await loadTable(activeTable.name, page, pageSize, search)
    await loadOverview()
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <SectionHeading
        className="shrink-0"
        title="数据库"
        sub="// PERSISTENCE LAYER"
        actions={
          <span className="tabular truncate text-[11px] text-muted-foreground">
            {ipc ? overview?.path ?? "正在读取…" : DB_META.file}
          </span>
        }
      />

      <div className="grid shrink-0 gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <StatTile
          label="DB SIZE"
          value={ipc ? toMB(overview?.sizeBytes) : DB_META.sizeMB}
          unit="MB"
          tone="telemetry"
          delta="SQLite"
        />
        <StatTile
          label="数据表"
          value={ipc ? overview?.tableCount ?? 0 : DB_META.tableCount}
          tone="primary"
          delta="REAL"
        />
        <StatTile
          label="总行数"
          value={ipc ? (overview?.totalRows ?? 0).toLocaleString("en-US") : DB_META.rowTotal.toLocaleString("en-US")}
          tone="primary"
          delta="TOTAL"
        />
        <StatTile
          label="日志模式"
          value={ipc ? overview?.journalMode ?? "—" : DB_META.journal}
          tone="warning"
          delta="MODE"
        />
        <StatTile
          label={t("存档 schema")}
          value={ipc ? (overview ? `v${overview.userVersion ?? 0}` : "—") : "v36"}
          tone="primary"
          delta="SQLITE"
        />
      </div>

      <Panel
        tag="// STORAGE"
        title={t("存档与备份")}
        meta={
          backups?.autoBackups?.length
            ? t("自动备份 {n} 份", { n: backups.autoBackups.length })
            : undefined
        }
        actions={
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setBackupOpen((open) => !open)}
              aria-expanded={backupOpen}
            >
              {backupOpen ? <ChevronDown /> : <ChevronRight />}
              {backupOpen ? t("收起") : t("展开")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void openGameStore()} disabled={!ipc}>
              <FolderOpen />
              {t("打开目录")}
            </Button>
          </div>
        }
      >
        {!backupOpen ? null : ipc ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px]">
              <span className="tabular text-tertiary">
                {t("应用 ID {id}", { id: overview?.applicationId ?? 0 })}
              </span>
              <span className="text-tertiary">
                {t("服务端升级前会把旧存档备份在这里；启动器只读，不会删除。")}
              </span>
            </div>
            <div>
              <div className="panel-label">{t("服务端自动备份")}</div>
              <div className="mt-1 max-h-[220px] space-y-1 overflow-y-auto pr-1">
                {(backups?.autoBackups ?? []).length === 0 ? (
                  <div className="py-2 text-[11px] text-tertiary">{t("暂无服务端自动备份")}</div>
                ) : (
                  (backups?.autoBackups ?? []).map((item) => (
                    <div
                      key={item.name}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-input/60 bg-card/40 px-2 py-1.5 text-[11.5px]"
                    >
                      <span className="min-w-0 flex-1 truncate text-foreground" title={item.name}>
                        {item.name}
                      </span>
                      {item.targetSchema ? (
                        <span className="text-tertiary">
                          {t("升级到 schema {version} 前", { version: item.targetSchema })}
                        </span>
                      ) : null}
                      <span className="tabular text-tertiary">
                        {formatBytes(item.sizeBytes, { maxUnit: "GB" })}
                      </span>
                      <span className="tabular text-tertiary">
                        {new Date(item.createdAt).toLocaleString()}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="py-3 text-[12px] text-muted-foreground">
            {t("没有连接后端，无法读取存档备份。")}
          </div>
        )}
      </Panel>

      <Panel
        flush
        tag="// WORKBENCH"
        title={t("数据浏览器")}
        meta={
          ipc
            ? t("{count} 张表已挂载{extra}", {
                count: tables.length,
                extra:
                  activeTable.loaded !== undefined
                    ? t(" · 本页 {loaded} / {rows} 行", {
                        loaded: activeTable.loaded.toLocaleString("en-US"),
                        rows: activeTable.rows.toLocaleString("en-US"),
                      })
                    : "",
              })
            : t("{count} 张表已挂载", { count: tables.length })
        }
        className="min-h-0 flex-1"
        bodyClassName="flex min-h-0 flex-1"
      >
        {wide ? (
          <div className="grid min-h-0 w-full flex-1 grid-cols-[180px_minmax(0,1fr)_220px]">
            <TableList
              tables={tables}
              activeName={activeTable.name}
              onSelect={selectTable}
              className="min-h-0 overflow-hidden border-r border-input"
            />
            <TableBrowser
              table={activeTable}
              selectedKey={selectedKey}
              onSelectRow={setSelectedKey}
              onBackup={() => void backup()}
              onRestore={() => void restore()}
              onRefresh={() => {
                void loadOverview()
                void loadTable(activeTable.name, page, pageSize, search)
              }}
              onInsert={() => void insertRow()}
              loading={tableLoading}
              extra={t("{count} 列", { count: activeColumns })}
              page={page}
              pageSize={pageSize}
              search={searchInput}
              onSearchChange={setSearchInput}
              onPageChange={changePage}
              onPageSizeChange={changePageSize}
              className="min-h-0 min-w-0 overflow-hidden border-r border-input"
            />
            <RowInspector
              table={activeTable}
              row={selectedRow}
              onDelete={(key) => void deleteRow(key)}
              onRefresh={() => void loadTable(activeTable.name, page, pageSize, search)}
              className="min-h-0 overflow-hidden"
            />
          </div>
        ) : (
          <Tabs
            value={mobileTab}
            onValueChange={setMobileTab}
            className="flex min-h-0 w-full flex-1 flex-col"
          >
            <TabsList className="shrink-0 px-3">
              <TabsTrigger value="tables">{t("数据表")}</TabsTrigger>
              <TabsTrigger value="data">{t("数据")}</TabsTrigger>
              <TabsTrigger value="row">{t("行详情")}</TabsTrigger>
            </TabsList>
            <TabsContent value="tables" className="flex min-h-0 flex-1 flex-col">
              <TableList
                tables={tables}
                activeName={activeTable.name}
                onSelect={selectTable}
                className="min-h-0 flex-1 overflow-hidden"
              />
            </TabsContent>
            <TabsContent value="data" className="flex min-h-0 flex-1 flex-col">
              <TableBrowser
                table={activeTable}
                selectedKey={selectedKey}
                onSelectRow={setSelectedKey}
                onBackup={() => void backup()}
                onRestore={() => void restore()}
                onRefresh={() => {
                  void loadOverview()
                  void loadTable(activeTable.name, page, pageSize, search)
                }}
                onInsert={() => void insertRow()}
                loading={tableLoading}
                extra={t("{count} 列", { count: activeColumns })}
                page={page}
                pageSize={pageSize}
                search={searchInput}
                onSearchChange={setSearchInput}
                onPageChange={changePage}
                onPageSizeChange={changePageSize}
                className="min-h-0 min-w-0 overflow-hidden"
              />
            </TabsContent>
            <TabsContent value="row" className="flex min-h-0 flex-1 flex-col">
              <RowInspector
                table={activeTable}
                row={selectedRow}
                onDelete={(key) => void deleteRow(key)}
                onRefresh={() => void loadTable(activeTable.name, page, pageSize, search)}
                className="min-h-0 flex-1 overflow-hidden"
              />
            </TabsContent>
          </Tabs>
        )}
      </Panel>

      <DbPathBar
        path={ipc ? overview?.path ?? "" : DB_META.path}
        backupDir={backups?.directory ?? ""}
        backupCount={backups?.backups?.length ?? 0}
        className="shrink-0"
        onRefresh={() => {
          void loadOverview()
          void loadBackups()
          void loadTable(activeTable.name, page, pageSize, search)
        }}
      />
    </div>
  )
}
