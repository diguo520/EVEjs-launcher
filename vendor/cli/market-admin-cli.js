#!/usr/bin/env node
"use strict";
/**
 * 玩家市场挂单侧车。
 *
 * 业务规则、市场服务器协议和订单校验全部复用服务端自带的
 * `tools/ConfigEditor/core/editorCore.js`（market-status / market-orders /
 * market-place / market-modify / market-cancel）。启动器只做命令白名单、
 * JSON 搬运与超时，不在 Rust 或渲染层复制第二套市场规则，也不直接写 market.sqlite。
 *
 * 用法：
 *   node market-admin-cli.js status --root <服务端根目录>
 *   node market-admin-cli.js orders --root <服务端根目录> --owner <角色 ID> [--corp]
 *   node market-admin-cli.js place  --root <服务端根目录>   # stdin: {...}
 *   node market-admin-cli.js modify --root <服务端根目录>   # stdin: {...}
 *   node market-admin-cli.js cancel --root <服务端根目录> --order <挂单 ID>
 */
const fs = require("fs");
const path = require("path");

// 服务端 core 可能往 stdout 打日志；先把它改到 stderr，最后只用 rawStdoutWrite 输出结果。
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = function writeToStderr(chunk, encoding, callback) {
  return process.stderr.write(chunk, encoding, callback);
};

function emit(payload) {
  rawStdoutWrite(JSON.stringify(payload));
}

function fail(reason, supported = true) {
  emit({ ok: false, supported, reason: String(reason) });
}

function parseArgs(argv) {
  const result = { command: argv[0] || "", root: "", owner: "", order: "", corp: false };
  for (let index = 1; index < argv.length; index += 1) {
    const key = argv[index];
    const value = argv[index + 1] ?? "";
    if (key === "--root") {
      result.root = value;
      index += 1;
    } else if (key === "--owner") {
      result.owner = value;
      index += 1;
    } else if (key === "--order") {
      result.order = value;
      index += 1;
    } else if (key === "--corp") {
      result.corp = true;
    }
  }
  return result;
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
      `这个服务端没有 ${path.relative(root, corePath)}，无法读写玩家挂单`,
    );
    error.unsupported = true;
    throw error;
  }
  process.env.EVEJS_EDITOR_REPO_ROOT = root;
  require(stdioPath).silenceConsole();
  return require(corePath);
}

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch (error) {
    return "";
  }
}

function readPayload(raw) {
  const text = String(raw || "").trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`stdin 不是合法 JSON：${(error && error.message) || error}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("挂单载荷必须是 JSON 对象");
  }
  return parsed;
}

function requireText(value, label) {
  const text = String(value ?? "").trim();
  if (!text) throw new Error("缺少" + label);
  return text;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  try {
    const core = loadCore(args.root);
    switch (args.command) {
      case "status": {
        const status = await core.runCommand("market-status", [], {});
        emit({ ok: true, supported: true, ...status });
        break;
      }
      case "orders": {
        const owner = requireText(args.owner, "角色 ID");
        const result = await core.runCommand(
          "market-orders",
          [owner, args.corp ? "corp" : "char"],
          {},
        );
        emit({ ok: true, supported: true, ...result });
        break;
      }
      case "place": {
        const result = await core.runCommand("market-place", [], readPayload(readStdin()));
        emit({ ok: true, supported: true, ...result });
        break;
      }
      case "modify": {
        const result = await core.runCommand("market-modify", [], readPayload(readStdin()));
        emit({ ok: true, supported: true, ...result });
        break;
      }
      case "cancel": {
        const orderId = requireText(args.order, "挂单 ID");
        const result = await core.runCommand("market-cancel", [orderId], {});
        emit({ ok: true, supported: true, ...result });
        break;
      }
      default:
        fail(
          `未知命令：${args.command || "(空)"}；可用：status / orders / place / modify / cancel`,
        );
        break;
    }
  } catch (error) {
    fail((error && error.message) || error, !(error && error.unsupported));
  }
}

main().catch((error) => fail((error && error.message) || error));
