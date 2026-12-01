#!/usr/bin/env node
/**
 * R2 下载清单体检：`index.json` / `client.json` 里的 `size` 必须与实际对象一致。
 *
 * 为什么要有它：2026-11-30 的 `EveJS-261130.2.zip` 在清单里写了 72 MB，
 * 桶里实际只有 31 MB —— 启动器只拿 `size` 做展示和余量估算，不校验包体，
 * 用户会看到一个「体积很大」的版本，下载完才发现不对。这个脚本在发版前
 * 把「清单 × 对象」逐条比对一遍，错了直接非零退出，别让坏清单上线。
 *
 * 用法：
 *   node scripts/check-download-index.mjs                  # 默认 https://evejs.5318.cm/down
 *   node scripts/check-download-index.mjs <baseUrl>        # 临时桶 / 自定义域
 *   EVEJS_DOWN_BASE=<baseUrl> node scripts/check-download-index.mjs
 *
 * 口径：
 *   · 清单里的 `file` 与下载器一致，只允许一个路径段；
 *   · `size` 缺失 / 0 的条目不算错（启动器本来就按「未知体积」处理），但会单独列出；
 *   · 对象读不到、HEAD 没有 Content-Length 时用 `Range: bytes=0-0` 回退，
 *     仍拿不到长度就记为「未知」，并让脚本失败 —— 不能把没体检过的包当合格。
 */

const DEFAULT_BASE = "https://evejs.5318.cm/down";
const INDEX_FILES = ["index.json", "client.json"];
const TIMEOUT_MS = 30_000;

const base = (process.argv[2] || process.env.EVEJS_DOWN_BASE || DEFAULT_BASE).replace(/\/+$/, "");

const COLOR = process.stdout.isTTY
  ? { red: "\u001b[31m", green: "\u001b[32m", yellow: "\u001b[33m", dim: "\u001b[2m", reset: "\u001b[0m" }
  : { red: "", green: "", yellow: "", dim: "", reset: "" };

function fail(message) {
  console.error(`${COLOR.red}✗ ${message}${COLOR.reset}`);
  process.exitCode = 1;
}

function human(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function cacheBust(url) {
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}cb=${Date.now()}`;
}

async function fetchWithTimeout(url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal, redirect: "follow" });
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(file) {
  const url = cacheBust(`${base}/${file}`);
  const response = await fetchWithTimeout(url, {
    headers: { accept: "application/json", "cache-control": "no-cache" },
  });
  if (!response.ok) throw new Error(`${file} 返回 HTTP ${response.status}`);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`${file} 不是合法 JSON`);
  }
  if (!Array.isArray(payload?.versions)) throw new Error(`${file} 缺少 versions[]`);
  return payload.versions;
}

/** HEAD 优先；没有 Content-Length 时退回 1 字节 Range，从 Content-Range 读总长 */
async function objectSize(file) {
  // 与清单同一口径：带 cache-bust，避免 Cloudflare 缓存的旧 Content-Length 骗过体检
  const url = cacheBust(`${base}/${encodeURIComponent(file)}`);
  const head = await fetchWithTimeout(url, { method: "HEAD" });
  if (head.ok) {
    const length = Number(head.headers.get("content-length"));
    if (Number.isFinite(length) && length > 0) return { size: length, via: "HEAD" };
  }

  const ranged = await fetchWithTimeout(url, {
    headers: { Range: "bytes=0-0" },
  });
  // 206 = 只回了 1 字节；200 = 服务端忽略了 Range，但 Content-Length 就是总长
  if (ranged.ok) {
    const contentRange = ranged.headers.get("content-range") || "";
    const total = Number(contentRange.split("/").pop());
    if (Number.isFinite(total) && total > 0) return { size: total, via: "RANGE" };
    const length = Number(ranged.headers.get("content-length"));
    if (Number.isFinite(length) && length > 0) return { size: length, via: "RANGE" };
  }
  return { size: null, via: "UNKNOWN", status: head.status || ranged.status };
}

async function checkManifest(manifestFile) {
  console.log(`\n${COLOR.dim}// ${manifestFile}${COLOR.reset}`);
  const versions = await readJson(manifestFile);
  if (versions.length === 0) {
    fail(`${manifestFile} 里没有任何版本`);
    return;
  }

  const seen = new Set();
  for (const entry of versions) {
    const file = typeof entry?.file === "string" ? entry.file.trim() : "";
    if (!file) {
      fail(`${manifestFile} 有一条缺少 file 字段`);
      continue;
    }
    if (file === "index.json" || file === "client.json") {
      console.log(`  ${COLOR.dim}skip${COLOR.reset}  ${file}（清单自身）`);
      continue;
    }
    if (file.includes("/") || file.includes("\\") || file.includes("..")) {
      fail(`${file} 不是单段对象名`);
      continue;
    }
    if (seen.has(file)) {
      console.log(`  ${COLOR.yellow}dup${COLOR.reset}   ${file}（清单内重复，启动器只会认第一条）`);
      continue;
    }
    seen.add(file);

    const declared = Number(entry?.size);
    const hasDeclared = Number.isFinite(declared) && declared > 0;
    let actual;
    try {
      actual = await objectSize(file);
    } catch (error) {
      fail(`${file} 读对象失败：${error?.message || error}`);
      continue;
    }

    if (!hasDeclared) {
      console.log(`  ${COLOR.dim}—${COLOR.reset}     ${file}  清单未写 size，实际 ${human(actual.size)}`);
      continue;
    }
    if (actual.size === null) {
      fail(`${file} 读不到对象长度（清单 ${human(declared)}，HTTP ${actual.status}）`);
      continue;
    }
    if (actual.size !== declared) {
      fail(
        `${file}  清单 ${human(declared)} ≠ 实际 ${human(actual.size)}` +
          `（差 ${human(Math.abs(actual.size - declared))}，via ${actual.via}）`
      );
      continue;
    }
    console.log(`  ${COLOR.green}✓${COLOR.reset}     ${file}  ${human(actual.size)}`);
  }
}

async function main() {
  console.log(`下载清单体检 · ${base}`);
  for (const manifest of INDEX_FILES) {
    try {
      await checkManifest(manifest);
    } catch (error) {
      fail(`${manifest} 读取失败：${error?.message || error}`);
    }
  }

  if (process.exitCode) {
    console.error(`\n${COLOR.red}清单体检未通过${COLOR.reset}`);
  } else {
    console.log(`\n${COLOR.green}清单体检通过${COLOR.reset}`);
  }
}

await main();
