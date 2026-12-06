#!/usr/bin/env node
"use strict";
/**
 * 角色资产编辑器侧车。
 *
 * 业务规则、SQLite 表结构和保存校验全部复用服务端自带的
 * `tools/ConfigEditor/core/editorCore.js`。启动器只做命令白名单、JSON 搬运与超时，
 * 不在 Rust 或渲染层复制第二套账号 / 技能 / 机库规则。
 *
 * 用法：
 *   node pilot-cli.js list --root <服务端根目录>
 *   node pilot-cli.js read --root <服务端根目录> --id <角色 ID> [--locale zh]
 *   node pilot-cli.js catalog --root <服务端根目录> [--locale zh]
 *   node pilot-cli.js search --root <服务端根目录> --kind item|ship --query <文本> [--locale zh]
 *   node pilot-cli.js portrait --root <服务端根目录> --id <角色 ID> --size 256
 *   node pilot-cli.js save --root <服务端根目录>  # stdin: {...pilot save payload}
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");
const zlib = require("zlib");

const rawStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = function writeToStderr(chunk, encoding, callback) {
  return process.stderr.write(chunk, encoding, callback);
};

// stdout 统一压成 gzip：Rust 侧车看到 gzip 魔数会解压，并且不再受 8 MB 明文上限约束。
// 否则一个角色只要物品/舰船记录多，JSON 回包超过 8 MB 就打不开角色资产管理。
function emit(payload) {
  rawStdoutWrite(
    zlib.gzipSync(Buffer.from(JSON.stringify(payload)), { level: 9 }),
  );
}

function fail(reason, supported = true) {
  emit({ ok: false, supported, reason: String(reason) });
}

function parseArgs(argv) {
  const result = {
    command: argv[0] || "",
    root: "",
    id: "",
    size: "256",
    kind: "item",
    query: "",
    locale: "en",
  };
  for (let index = 1; index < argv.length; index += 1) {
    const key = argv[index];
    const value = argv[index + 1] ?? "";
    if (key === "--root") {
      result.root = value;
      index += 1;
    } else if (key === "--id") {
      result.id = value;
      index += 1;
    } else if (key === "--size") {
      result.size = value;
      index += 1;
    } else if (key === "--kind") {
      result.kind = value;
      index += 1;
    } else if (key === "--query") {
      result.query = value;
      index += 1;
    } else if (key === "--locale") {
      result.locale = value;
      index += 1;
    }
  }
  return result;
}

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch (error) {
    return "";
  }
}

function loadCore(root) {
  if (!root) {
    throw new Error("缺少 --root（服务端根目录）");
  }
  const coreDir = path.join(root, "tools", "ConfigEditor", "core");
  const corePath = path.join(coreDir, "editorCore.js");
  const stdioPath = path.join(coreDir, "stdio.js");
  if (!fs.existsSync(corePath) || !fs.existsSync(stdioPath)) {
    const error = new Error(
      `这个服务端没有 ${path.relative(root, corePath)}，无法读取角色数据`,
    );
    error.unsupported = true;
    throw error;
  }
  process.env.EVEJS_EDITOR_REPO_ROOT = root;
  require(stdioPath).silenceConsole();
  return require(corePath);
}

const SDE_LOCALES = new Set(["zh", "ja", "ko", "fr", "de", "ru"]);

function normalizeLocale(value) {
  const code = String(value || "en")
    .trim()
    .toLowerCase()
    .split(/[-_]/)[0];
  return SDE_LOCALES.has(code) ? code : "en";
}

function findSdeDir(root) {
  const parents = [
    path.join(root, "_local", "sde"),
    path.join(root, "sde"),
    path.join(root, "_local"),
  ];
  const found = [];
  for (const parent of parents) {
    if (!fs.existsSync(parent)) continue;
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^eve-online-static-data-/i.test(entry.name)) continue;
      const dir = path.join(parent, entry.name);
      if (
        fs.existsSync(path.join(dir, "types.jsonl")) &&
        fs.existsSync(path.join(dir, "groups.jsonl"))
      ) {
        const match = /eve-online-static-data-(\d+)/i.exec(entry.name);
        found.push({ dir, name: entry.name, version: Number(match?.[1]) || 0 });
      }
    }
    if (found.length > 0) break;
  }
  found.sort(
    (left, right) =>
      right.version - left.version || right.name.localeCompare(left.name),
  );
  return found[0]?.dir || "";
}

async function readJsonLines(file, onRow) {
  const reader = readline.createInterface({
    input: fs.createReadStream(file),
    crlfDelay: Infinity,
  });
  for await (const line of reader) {
    if (line) onRow(JSON.parse(line));
  }
}

function indexSdePayload(payload) {
  const typesByID = new Map();
  for (const row of payload.types || []) {
    if (Array.isArray(row) && row.length >= 9) typesByID.set(Number(row[0]), row);
  }
  const groupsByID = new Map();
  for (const [rawGroupID, row] of Object.entries(payload.groups || {})) {
    if (Array.isArray(row) && row.length >= 3) groupsByID.set(Number(rawGroupID), row);
  }
  return { ...payload, typesByID, groupsByID };
}

async function buildLocalizedSde(root, locale, sdeDir, cacheFile) {
  const types = [];
  await readJsonLines(path.join(sdeDir, "types.jsonl"), (row) => {
    if (row?.published === true && row?.name?.en) types.push(row);
  });

  const wantedGroups = new Set(types.map((row) => Number(row.groupID)));
  const groups = new Map();
  await readJsonLines(path.join(sdeDir, "groups.jsonl"), (row) => {
    const groupID = Number(row?._key);
    if (wantedGroups.has(groupID) && row?.name?.en) groups.set(groupID, row);
  });

  const build =
    /eve-online-static-data-(\d+)/i.exec(path.basename(sdeDir))?.[1] ||
    path.basename(sdeDir);
  const payload = {
    build,
    groups: Object.fromEntries(
      [...groups.entries()].map(([groupID, group]) => {
        const english = group.name.en;
        const localized = group.name[locale] || english;
        return [
          groupID,
          [Number(group.categoryID) || 0, english, localized],
        ];
      }),
    ),
    types: types.map((type) => {
      const english = type.name.en;
      return [
        Number(type._key),
        Number(type.groupID),
        Number(type.mass) || 0,
        Number(type.volume) || 0,
        Number(type.capacity) || 0,
        Number(type.radius) || 0,
        Number(type.portionSize) || 1,
        english,
        type.name[locale] || english,
      ];
    }),
  };

  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  const tempFile = `${cacheFile}.${process.pid}.tmp`;
  fs.writeFileSync(
    tempFile,
    zlib.gzipSync(Buffer.from(JSON.stringify(payload)), { level: 9 }),
  );
  try {
    fs.renameSync(tempFile, cacheFile);
  } catch (error) {
    if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    if (!fs.existsSync(cacheFile)) throw error;
  }
  return indexSdePayload(payload);
}

/**
 * SDE 名称只在首次使用时建一次压缩缓存，放在系统临时目录。
 * 不写服务端目录；服务端换 SDE 后 build 目录名变了，会自动生成新缓存。
 */
async function loadLocalizedSde(root, locale) {
  const normalized = normalizeLocale(locale);
  if (normalized === "en") return null;
  const sdeDir = findSdeDir(root);
  if (!sdeDir) return null;

  const build =
    /eve-online-static-data-(\d+)/i.exec(path.basename(sdeDir))?.[1] ||
    path.basename(sdeDir);
  const cacheFile = path.join(
    os.tmpdir(),
    "evejs-launcher",
    "pilot-sde",
    build,
    `${normalized}.json.gz`,
  );
  if (fs.existsSync(cacheFile)) {
    try {
      const payload = JSON.parse(zlib.gunzipSync(fs.readFileSync(cacheFile)).toString("utf8"));
      if (payload?.build === build && Array.isArray(payload.types)) {
        return indexSdePayload(payload);
      }
    } catch (_) {
      try {
        fs.unlinkSync(cacheFile);
      } catch (_) {
        /* 让后面的重建逻辑决定是否可写 */
      }
    }
  }
  return buildLocalizedSde(root, normalized, sdeDir, cacheFile);
}

function localizedTypeInfo(data, typeID) {
  const row = data?.typesByID?.get(Number(typeID));
  if (!row) return null;
  const group = data.groupsByID.get(Number(row[1]));
  return {
    name: row[8] || row[7],
    groupName: group?.[2] || group?.[1] || "",
  };
}

function decorateCatalog(data, catalog) {
  if (!data || !catalog || typeof catalog !== "object") return catalog;
  const decorate = (row) => {
    const info = localizedTypeInfo(data, row?.typeID);
    return info
      ? { ...row, displayName: info.name, displayGroupName: info.groupName }
      : row;
  };
  return {
    ...catalog,
    skills: Array.isArray(catalog.skills) ? catalog.skills.map(decorate) : [],
    ships: Array.isArray(catalog.ships) ? catalog.ships.map(decorate) : [],
  };
}

function localizedTypesForPilot(data, pilot) {
  if (!data || !pilot) return {};
  const out = {};
  const add = (typeID) => {
    const key = String(typeID ?? "");
    if (!key || out[key]) return;
    const info = localizedTypeInfo(data, typeID);
    if (info) out[key] = info;
  };
  for (const skill of Object.values(pilot.skills || {})) add(skill?.typeID);
  for (const item of Object.values(pilot.items || {})) add(item?.typeID);
  add(pilot.summary?.shipTypeID);
  return out;
}

function searchLocalizedSde(data, kind, queryText, limit = 80) {
  if (!data) return [];
  const needle = String(queryText || "").trim().toLowerCase();
  if (!needle) return [];
  const scored = [];
  for (const row of data.typesByID.values()) {
    const group = data.groupsByID.get(Number(row[1]));
    const categoryID = Number(group?.[0] || 0);
    if ((kind === "ship") !== (categoryID === 6)) continue;
    const name = row[7] || `Type ${row[0]}`;
    const localizedName = row[8] || name;
    const groupName = group?.[1] || "";
    const localizedGroupName = group?.[2] || groupName;
    const haystack = `${name} ${localizedName} ${groupName} ${localizedGroupName} ${row[0]}`.toLowerCase();
    if (!haystack.includes(needle)) continue;
    const exact = name.toLowerCase() === needle || localizedName.toLowerCase() === needle;
    const starts =
      name.toLowerCase().startsWith(needle) ||
      localizedName.toLowerCase().startsWith(needle);
    scored.push({
      rank: exact ? 0 : starts ? 1 : 2,
      display: localizedName,
      row: {
        typeID: row[0],
        name,
        displayName: localizedName,
        groupID: row[1],
        groupName,
        displayGroupName: localizedGroupName,
        categoryID,
        mass: row[2],
        volume: row[3],
        capacity: row[4],
        radius: row[5],
        portionSize: row[6],
      },
    });
  }
  return scored
    .sort(
      (left, right) =>
        left.rank - right.rank ||
        left.display.localeCompare(right.display) ||
        left.row.typeID - right.row.typeID,
    )
    .slice(0, limit)
    .map((item) => item.row);
}

function mergeTypeSearchRows(data, localizedRows, coreRows) {
  const merged = new Map();
  for (const row of Array.isArray(localizedRows) ? localizedRows : []) {
    merged.set(Number(row.typeID), row);
  }
  for (const row of Array.isArray(coreRows) ? coreRows : []) {
    const typeID = Number(row?.typeID);
    if (merged.has(typeID)) continue;
    const info = localizedTypeInfo(data, typeID);
    merged.set(
      typeID,
      info
        ? { ...row, displayName: info.name, displayGroupName: info.groupName }
        : row,
    );
  }
  return [...merged.values()];
}

function requireID(value) {
  const id = String(value || "").trim();
  if (!/^\d+$/.test(id) || id === "0") {
    throw new Error("角色 ID 必须是正整数");
  }
  return id;
}

function isSensitiveKey(key) {
  return /(password|passwd|secret|token|api[_-]?key|private[_-]?key)/i.test(String(key));
}

/**
 * 角色编辑只需要账号的业务字段，不需要密码哈希等凭据。保存时再把原记录里的
 * 敏感字段补回去，所以渲染层永远拿不到、也不需要篡改这些值。
 */
function sanitizeSecrets(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSecrets(item));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (isSensitiveKey(key)) continue;
    out[key] = sanitizeSecrets(item);
  }
  return out;
}

function restoreSensitiveAccountFields(nextAccount, currentAccount) {
  if (!nextAccount || !currentAccount || typeof nextAccount !== "object") {
    return nextAccount;
  }
  const out = { ...nextAccount };
  for (const [key, value] of Object.entries(currentAccount)) {
    if (isSensitiveKey(key)) {
      out[key] = value;
    } else if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      out[key] &&
      typeof out[key] === "object" &&
      !Array.isArray(out[key])
    ) {
      out[key] = restoreSensitiveAccountFields(out[key], value);
    }
  }
  return out;
}

async function commandList(root) {
  const core = loadCore(root);
  emit({ ok: true, supported: true, ...(await core.runCommand("pilots", [], {})) });
}

async function commandRead(root, id, locale) {
  const core = loadCore(root);
  const [pilot, localized] = await Promise.all([
    core.runCommand("pilot", [requireID(id)], {}),
    loadLocalizedSde(root, locale),
  ]);
  emit({
    ok: true,
    supported: true,
    pilot: {
      ...sanitizeSecrets(pilot),
      localizedTypes: localizedTypesForPilot(localized, pilot),
    },
  });
}

async function commandCatalog(root, locale) {
  const core = loadCore(root);
  const [catalog, localized] = await Promise.all([
    core.runCommand("pilot-catalog", [], {}),
    loadLocalizedSde(root, locale),
  ]);
  emit({
    ok: true,
    supported: true,
    ...decorateCatalog(localized, catalog),
  });
}

async function commandSearch(root, kind, query, locale) {
  const core = loadCore(root);
  const normalizedKind = String(kind || "item").toLowerCase();
  if (normalizedKind !== "item" && normalizedKind !== "ship") {
    return fail("搜索类型只能是 item 或 ship");
  }
  const [coreRows, localized] = await Promise.all([
    core.runCommand("type-search", [normalizedKind, String(query || "")], {}),
    loadLocalizedSde(root, locale),
  ]);
  const localizedRows = searchLocalizedSde(localized, normalizedKind, query);
  emit({
    ok: true,
    supported: true,
    kind: normalizedKind,
    rows: mergeTypeSearchRows(localized, localizedRows, coreRows),
  });
}

async function commandPortrait(root, id, size) {
  const core = loadCore(root);
  const numericSize = Math.max(64, Math.min(1024, Number(size) || 256));
  const portrait = await core.runCommand(
    "pilot-portrait",
    [requireID(id), String(numericSize)],
    {},
  );
  emit({ ok: true, supported: true, portrait });
}

async function commandSave(root, rawStdin) {
  const core = loadCore(root);
  let payload = null;
  try {
    payload = JSON.parse(rawStdin || "{}");
  } catch (error) {
    return fail(`stdin 不是合法 JSON：${(error && error.message) || error}`);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return fail("角色保存载荷必须是 JSON 对象");
  }
  const characterId = String(payload.characterId || "").trim();
  requireID(characterId);
  const current = await core.runCommand("pilot", [characterId], {});
  payload.account = restoreSensitiveAccountFields(payload.account, current.account);
  const result = await core.runCommand("pilot-save", [], payload);
  emit({
    ok: true,
    supported: true,
    ...result,
    pilot: result.pilot ? sanitizeSecrets(result.pilot) : null,
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  try {
    switch (args.command) {
      case "list":
        await commandList(args.root);
        break;
      case "read":
        await commandRead(args.root, args.id, args.locale);
        break;
      case "catalog":
        await commandCatalog(args.root, args.locale);
        break;
      case "search":
        await commandSearch(args.root, args.kind, args.query, args.locale);
        break;
      case "portrait":
        await commandPortrait(args.root, args.id, args.size);
        break;
      case "save":
        await commandSave(args.root, readStdin());
        break;
      default:
        fail(
          `未知命令：${args.command || "(空)"}；可用：list / read / catalog / search / portrait / save`,
        );
        break;
    }
  } catch (error) {
    fail(
      (error && error.message) || error,
      !(error && error.unsupported),
    );
  }
}

main().catch((error) => fail((error && error.message) || error));
