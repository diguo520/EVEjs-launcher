#!/usr/bin/env node
"use strict";
/**
 * 联盟徽标侧车：**只负责读出联盟列表**（名称 / 简称 / ID）。
 *
 * 上传 / 替换 / 删除由启动器 Rust 侧直接写运行时图片目录
 * `_local/gameStore/images/Alliance/<id>_<size>.<ext>`，不在这里做，也不碰服务端源码。
 *
 * 联盟清单来自游戏库 `_local/gameStore/gamestore.sqlite` 的 `alliances` 表
 * （与 account-cli.js 的 nameIndex 同一套 KV 结构：既可能是 records 映射，也可能是单条记录）。
 *
 * 用法：
 *   node alliance-logo-cli.js list --root <服务端根目录>
 *
 * 输出（stdout 单行 JSON）：
 *   { ok: true, supported: true, alliances: [{ id, name, shortName }] }
 */
const fs = require("fs");
const path = require("path");

function emit(payload) {
  process.stdout.write(JSON.stringify(payload));
}

function fail(reason, supported = true) {
  emit({ ok: false, supported, reason: String(reason) });
}

function parseArgs(argv) {
  let root = "";
  for (let index = 1; index < argv.length; index += 1) {
    if (argv[index] === "--root") {
      root = argv[index + 1] ?? "";
      index += 1;
    }
  }
  return { command: argv[0] || "", root };
}

function betterSqlite(root) {
  const modulePath = path.join(root, "server", "node_modules", "better-sqlite3");
  if (!fs.existsSync(path.join(modulePath, "package.json"))) {
    throw new Error("未找到 server/node_modules/better-sqlite3（服务端依赖不完整）");
  }
  return require(modulePath);
}

/** 把 alliances 表读成 id → { name, shortName }，兼容映射行与单条记录两种 KV 形态。 */
function collectAlliances(db) {
  const index = new Map();
  const add = (record, fallbackKey) => {
    if (!record || typeof record !== "object") return;
    const id = record.allianceID != null ? record.allianceID : fallbackKey;
    if (id == null || String(id).trim() === "") return;
    const name = record.allianceName != null ? String(record.allianceName) : "";
    const shortName =
      record.shortName != null
        ? String(record.shortName)
        : record.ticker != null
          ? String(record.ticker)
          : "";
    if (!name && !shortName) return;
    const key = String(id);
    const prev = index.get(key) || { id: key, name: "", shortName: "" };
    if (!prev.name && name) prev.name = name;
    if (!prev.shortName && shortName) prev.shortName = shortName;
    index.set(key, prev);
  };

  let rows;
  try {
    rows = db.prepare("SELECT key, json FROM alliances").all();
  } catch (_error) {
    return []; // 老服务端没有这张表：返回空清单，不算错误
  }

  for (const row of rows) {
    let data;
    try {
      data = JSON.parse(row.json);
    } catch (_error) {
      continue;
    }
    if (!data || typeof data !== "object") continue;
    if (data.allianceID != null || data.allianceName != null) {
      add(data, null);
      continue;
    }
    const map = data.records && typeof data.records === "object" ? data.records : data;
    for (const [key, record] of Object.entries(map)) add(record, key);
  }

  return [...index.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

function main() {
  const { command, root } = parseArgs(process.argv.slice(2));
  if (command !== "list") return fail("未知命令：" + command);
  if (!root) return fail("缺少 --root（服务端根目录）");

  const database = path.join(root, "_local", "gameStore", "gamestore.sqlite");
  if (!fs.existsSync(database)) return fail("游戏库不存在：" + database);

  let db;
  try {
    const Database = betterSqlite(root);
    db = new Database(database, { readonly: true, fileMustExist: true });
    db.pragma("busy_timeout = 3000");
  } catch (error) {
    return fail((error && error.message) || error);
  }

  try {
    emit({ ok: true, supported: true, alliances: collectAlliances(db) });
  } catch (error) {
    fail((error && error.message) || error);
  } finally {
    try {
      db.close();
    } catch (_error) {
      /* ignore */
    }
  }
}

main();
