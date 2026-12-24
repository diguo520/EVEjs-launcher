#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

const [,, cmd, repoRoot, arg1, arg2] = process.argv;
const APPLY = process.argv.includes("--apply");

function rootOf(value) {
  return path.resolve(value || ".");
}

function dbOf(root) {
  return path.join(root, "_local", "gameStore", "gamestore.sqlite");
}

function betterSqlite(root) {
  const modulePath = path.join(root, "server", "node_modules", "better-sqlite3");
  if (!fs.existsSync(path.join(modulePath, "package.json"))) {
    throw new Error("未找到 server/node_modules/better-sqlite3");
  }
  return require(modulePath);
}

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => String(row.name));
}

function assertTable(db, table) {
  const name = String(table || "");
  if (!name || !tableNames(db).includes(name)) throw new Error(`数据表不存在: ${name}`);
  return name;
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all();
}

function primaryKeyColumns(columns) {
  return columns.filter((column) => Number(column.pk) > 0).sort((left, right) => Number(left.pk) - Number(right.pk));
}

function databaseOverview(root) {
  const dbPath = dbOf(root);
  if (!fs.existsSync(dbPath)) throw new Error(`数据库不存在: ${dbPath}`);
  const stat = fs.statSync(dbPath);
  const Database = betterSqlite(root);
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = tableNames(db).map((name) => {
      const quoted = quoteIdentifier(name);
      const columns = tableColumns(db, name);
      let rows = 0;
      let sizeBytes = null;
      let indexes = 0;
      try { rows = Number(db.prepare(`SELECT COUNT(*) AS count FROM ${quoted}`).get().count) || 0; } catch { /* ignore */ }
      try { indexes = db.prepare(`PRAGMA index_list(${quoted})`).all().length; } catch { /* ignore */ }
      try { sizeBytes = Number(db.prepare("SELECT SUM(pgsize) AS size FROM dbstat WHERE name = ?").get(name).size) || 0; } catch { /* dbstat unavailable */ }
      return {
        name,
        rows,
        columns: columns.length,
        indexes,
        sizeBytes
      };
    });
    const pageCount = Number(db.prepare("PRAGMA page_count").get().page_count) || 0;
    const pageSize = Number(db.prepare("PRAGMA page_size").get().page_size) || 0;
    // schema 版本：261130.2 起服务端会把存档升级到 schema 36；页面上要能直接看出当前版本
    const userVersion = Number(db.prepare("PRAGMA user_version").get().user_version) || 0;
    const applicationId = Number(db.prepare("PRAGMA application_id").get().application_id) || 0;
    return {
      ok: true,
      path: dbPath,
      sizeBytes: stat.size,
      modifiedAt: stat.mtimeMs,
      tables,
      tableCount: tables.length,
      totalRows: tables.reduce((sum, table) => sum + table.rows, 0),
      pageCount,
      pageSize,
      journalMode: String(db.prepare("PRAGMA journal_mode").get().journal_mode || "unknown"),
      userVersion,
      applicationId
    };
  } finally {
    db.close();
  }
}

function escapeLike(value) {
  return String(value).replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_");
}

function tableRows(root, table, limit = 100, offset = 0, search = "") {
  const Database = betterSqlite(root);
  const db = new Database(dbOf(root), { readonly: true });
  try {
    const name = assertTable(db, table);
    const columns = tableColumns(db, name);
    const primaryKeys = primaryKeyColumns(columns);
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const query = String(search || "").trim();
    const where = query
      ? ` WHERE (${columns
          .map((column) => `CAST(${quoteIdentifier(column.name)} AS TEXT) LIKE ? ESCAPE '!'`)
          .join(" OR ")})`
      : "";
    const params = query
      ? columns.map(() => `%${escapeLike(query)}%`)
      : [];
    let orderBy = primaryKeys.length
      ? ` ORDER BY ${primaryKeys.map((column) => quoteIdentifier(column.name)).join(", ")}`
      : "";
    if (!primaryKeys.length) {
      const schema = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name);
      if (schema?.sql && !/\bWITHOUT\s+ROWID\b/i.test(schema.sql)) orderBy = " ORDER BY rowid";
    }
    const rows = db
      .prepare(`SELECT * FROM ${quoteIdentifier(name)}${where}${orderBy} LIMIT ? OFFSET ?`)
      .all(...params, safeLimit, safeOffset);
    const total =
      Number(
        db
          .prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(name)}${where}`)
          .get(...params).count
      ) || 0;
    return {
      ok: true,
      table: name,
      columns,
      primaryKeys,
      rows,
      total,
      limit: safeLimit,
      offset: safeOffset,
      search: query
    };
  } finally {
    db.close();
  }
}

function normalizeValue(value) {
  if (value == null) return null;
  if (typeof value === "object") return JSON.stringify(value);
  return value;
}

function ensureBackup(root, db) {
  const dbPath = dbOf(root);
  const backup = path.join(backupDirectory(root), "gamestore.sqlite.launcher-backup");
  if (!fs.existsSync(backup)) {
    try { db.pragma("wal_checkpoint(FULL)"); } catch { /* best effort */ }
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.copyFileSync(dbPath, backup);
  }
  return backup;
}

function primaryKeyValues(columns, values) {
  const primaryKeys = primaryKeyColumns(columns);
  if (!primaryKeys.length) throw new Error("该数据表没有可编辑主键");
  const result = [];
  for (const key of primaryKeys) {
    if (!Object.prototype.hasOwnProperty.call(values, key.name)) throw new Error(`缺少主键字段: ${key.name}`);
    result.push({ column: key.name, value: values[key.name] });
  }
  return result;
}

function writeRow(root, table, values, update) {
  const Database = betterSqlite(root);
  const db = new Database(dbOf(root));
  db.pragma("busy_timeout = 5000");
  try {
    const name = assertTable(db, table);
    const columns = tableColumns(db, name);
    const columnNames = new Set(columns.map((column) => column.name));
    const data = values && typeof values === "object" ? values : {};
    if (!update) {
      const keys = Object.keys(data).filter((key) => columnNames.has(key));
      if (!keys.length) throw new Error("没有可写入字段");
      ensureBackup(root, db);
      const sql = `INSERT INTO ${quoteIdentifier(name)} (${keys.map(quoteIdentifier).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`;
      db.prepare(sql).run(...keys.map((key) => normalizeValue(data[key])));
      return { ok: true, action: "insert" };
    }
    const primaryKeys = primaryKeyValues(columns, data);
    const editableKeys = Object.keys(data).filter((key) => columnNames.has(key) && !primaryKeys.some((item) => item.column === key));
    if (!editableKeys.length) throw new Error("没有可更新字段");
    ensureBackup(root, db);
    const sql = `UPDATE ${quoteIdentifier(name)} SET ${editableKeys.map((key) => `${quoteIdentifier(key)} = ?`).join(", ")} WHERE ${primaryKeys.map((item) => `${quoteIdentifier(item.column)} = ?`).join(" AND ")}`;
    const result = db.prepare(sql).run(...editableKeys.map((key) => normalizeValue(data[key])), ...primaryKeys.map((item) => normalizeValue(item.value)));
    if (!result.changes) throw new Error("没有找到要更新的行");
    return { ok: true, action: "update", changes: result.changes };
  } finally {
    db.close();
  }
}

function deleteRow(root, table, values) {
  const Database = betterSqlite(root);
  const db = new Database(dbOf(root));
  db.pragma("busy_timeout = 5000");
  try {
    const name = assertTable(db, table);
    const primaryKeys = primaryKeyValues(tableColumns(db, name), values || {});
    ensureBackup(root, db);
    const sql = `DELETE FROM ${quoteIdentifier(name)} WHERE ${primaryKeys.map((item) => `${quoteIdentifier(item.column)} = ?`).join(" AND ")}`;
    const result = db.prepare(sql).run(...primaryKeys.map((item) => item.value));
    if (!result.changes) throw new Error("没有找到要删除的行");
    return { ok: true, action: "delete", changes: result.changes };
  } finally {
    db.close();
  }
}

function backupDirectory(root) {
  return path.join(root, "__backup", "db");
}

/** 统一备份时间前缀 `YYYY-MM-DD_HHMMSS`（UTC，可排序）。 */
function backupTimestamp(date = new Date()) {
  return date.toISOString().slice(0, 19).replace("T", "_").replace(/:/g, "");
}

function uniqueBackupPath(root, prefix) {
  const directory = backupDirectory(root);
  fs.mkdirSync(directory, { recursive: true });
  const base = `${backupTimestamp()}_${prefix}`;
  let candidate = path.join(directory, `${base}.sqlite.bak`);
  let suffix = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(directory, `${base}-${String(suffix).padStart(2, "0")}.sqlite.bak`);
    suffix += 1;
  }
  return candidate;
}

const BACKUP_RETENTION = 20;
/** 只留最近 20 份数据库备份。 */
function pruneBackups(root, keep = BACKUP_RETENTION) {
  const directory = backupDirectory(root);
  if (!fs.existsSync(directory)) return;
  const files = fs
    .readdirSync(directory)
    .filter((name) => name.endsWith(".sqlite.bak"))
    .map((name) => {
      const file = path.join(directory, name);
      return { file, at: fs.statSync(file).mtimeMs };
    })
    .sort((left, right) => right.at - left.at);
  for (const item of files.slice(keep)) {
    try {
      fs.unlinkSync(item.file);
    } catch {
      /* 清理失败不影响这次备份 */
    }
  }
}

async function createBackup(root, prefix = "gamestore") {
  const dbPath = dbOf(root);
  if (!fs.existsSync(dbPath)) throw new Error(`数据库不存在: ${dbPath}`);
  const destination = uniqueBackupPath(root, prefix);
  const Database = betterSqlite(root);
  const db = new Database(dbPath, { readonly: true });
  try {
    await db.backup(destination);
  } finally {
    db.close();
  }
  pruneBackups(root);
  const stat = fs.statSync(destination);
  return {
    ok: true,
    name: path.basename(destination),
    path: destination,
    sizeBytes: stat.size,
    createdAt: stat.mtimeMs,
    directory: backupDirectory(root)
  };
}

function listBackups(root) {
  const directory = backupDirectory(root);
  const backups = fs.existsSync(directory)
    ? fs.readdirSync(directory)
        .filter((name) => name.endsWith(".sqlite.bak"))
        .map((name) => {
          const file = path.join(directory, name);
          const stat = fs.statSync(file);
          return { name, path: file, sizeBytes: stat.size, createdAt: stat.mtimeMs };
        })
        .sort((left, right) => right.createdAt - left.createdAt)
    : [];
  return { ok: true, directory, backups, autoDirectory: gameStoreDirectory(root), autoBackups: schemaBackups(root) };
}

/** 游戏库目录：主库、WAL 与服务端 schema 升级自动备份都在这里 */
function gameStoreDirectory(root) {
  return path.join(root, "_local", "gameStore");
}

/**
 * 服务端 schema 升级前自动重建的备份目录 `_local/gameStore/backup-<date>-pre-schema-<n>`。
 *
 * 这是服务端写的，启动器只读：只统计目录总大小与最近写入时间，不打开、不改名、不删除。
 * `targetSchema` 是目录名里的 n（升级后的目标版本），不是备份本身的 schema；
 * 页面文案会把这一点说清楚，避免把「pre-schema-36」误读成「schema 36」。
 */
function schemaBackups(root) {
  const directory = gameStoreDirectory(root);
  if (!fs.existsSync(directory)) return [];
  const rows = [];
  let entries = [];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^backup-/.test(entry.name)) continue;
    const folder = path.join(directory, entry.name);
    let sizeBytes = 0;
    let modifiedAt = 0;
    let fallbackMtime = 0;
    try {
      fallbackMtime = fs.statSync(folder).mtimeMs;
    } catch {
      continue;
    }
    const walk = (current) => {
      for (const item of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, item.name);
        if (item.isDirectory()) {
          walk(full);
          continue;
        }
        try {
          const stat = fs.statSync(full);
          sizeBytes += stat.size;
          modifiedAt = Math.max(modifiedAt, stat.mtimeMs);
        } catch { /* 单个文件读不到不影响整个列表 */ }
      }
    };
    try {
      walk(folder);
    } catch { /* 目录被服务端占用 / 权限不足时跳过 */ }
    const target = /^backup-.*-pre-schema-(\d+)$/.exec(entry.name);
    rows.push({
      name: entry.name,
      path: folder,
      sizeBytes,
      createdAt: modifiedAt || fallbackMtime,
      targetSchema: target ? Number(target[1]) : null
    });
  }
  return rows.sort((left, right) => right.createdAt - left.createdAt);
}

async function restoreBackup(root, name) {
  const directory = backupDirectory(root);
  const safeName = path.basename(String(name || ""));
  const source = path.join(directory, safeName);
  const resolvedDirectory = path.resolve(directory) + path.sep;
  if (!path.resolve(source).startsWith(resolvedDirectory) || !fs.existsSync(source)) {
    throw new Error(`备份不存在: ${safeName}`);
  }
  const safety = await createBackup(root, "pre-restore");
  const dbPath = dbOf(root);
  fs.copyFileSync(source, dbPath);
  for (const suffix of ["-wal", "-shm"]) {
    try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
  }
  return { ok: true, restored: safeName, safetyBackup: safety.name };
}

(async () => {
  const root = rootOf(repoRoot);
  if (cmd === "overview") console.log(JSON.stringify(databaseOverview(root)));
  else if (cmd === "table")
    console.log(
      JSON.stringify(
        tableRows(root, arg1, arg2 || 100, process.argv[6] || 0, process.argv[7] || "")
      )
    );
  else if (cmd === "save") {
    const values = JSON.parse(arg2 || "{}");
    console.log(JSON.stringify(writeRow(root, arg1, values, true)));
  } else if (cmd === "insert") {
    const values = JSON.parse(arg2 || "{}");
    console.log(JSON.stringify(writeRow(root, arg1, values, false)));
  } else if (cmd === "delete") {
    if (!APPLY) throw new Error("delete 需要 --apply");
    const values = JSON.parse(arg2 || "{}");
    console.log(JSON.stringify(deleteRow(root, arg1, values)));
  } else if (cmd === "backup") {
    console.log(JSON.stringify(await createBackup(root, arg1 || "gamestore")));
  } else if (cmd === "backups") {
    console.log(JSON.stringify(listBackups(root)));
  } else if (cmd === "restore") {
    if (!APPLY) throw new Error("restore 需要 --apply");
    if (!arg1) throw new Error("restore 需要备份文件名");
    console.log(JSON.stringify(await restoreBackup(root, arg1)));
  } else {
    throw new Error(`未知命令: ${cmd}`);
  }
})().catch((error) => {
  console.error(`[database-cli] ${error && error.message ? error.message : error}`);
  process.exit(1);
});
