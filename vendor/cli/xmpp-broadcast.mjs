#!/usr/bin/env node
// XMPP 本地聊天广播发送器（零依赖，只用 node 内置模块）。
//
// 通过 evejs 服务端的本地 XMPP 聊天 stub（默认 127.0.0.1:5222，直接 TLS）以玩家角色身份
// 向其 Local 房间（local@conference.localhost，服务端按该角色当前星系解析成 local_<sys>）
// 发送一条群聊消息。给启动器 Rust sidecar 调起使用。
//
// 用法：
//   node vendor/cli/xmpp-broadcast.mjs --character-id <id> --text "<消息>"
//        [--host 127.0.0.1] [--port 5222] [--ca <certs/xmpp-ca-cert.pem>] [--timeout-ms 5000]
//
// 参数：
//   --character-id  必填，必须有活跃游戏会话的角色 characterID（纯数字，来自账号 roles[] 或 online.json）
//   --text          必填，非空；不能以 '/' 开头（服务端会当聊天命令执行）；发送前自动做 XML 转义
//   --host          默认 127.0.0.1
//   --port          默认 5222
//   --ca            可选，本地 CA 证书路径。evejs 服务端默认在
//                   <evejs>\_local\certs\xmpp-ca-cert.pem（启动器常量 src-tauri/src/clientcert.rs SERVER_CA_REL）。
//                   传了 --ca：校验证书（rejectUnauthorized:true）。
//                   不传 --ca：rejectUnauthorized:false（接受服务端自签的 xmpp-dev-cert.pem，仅限本机回环）。
//   --timeout-ms    默认 5000，整个握手+发送+确认的总超时
//
// 退出码 / 输出：
//   成功   0   stdout: {"ok":true}
//   失败   1   运行时失败（连接 / TLS / auth / bind / session / 服务端拒收 / 超时）
//        2   参数或正文校验失败
//   stderr 统一为一行：xmpp-broadcast: [<CODE>] <原因>
//
// 协议（7 步，与服务端 xmppStubServer.js 的字符串状态机严格对齐）：
//   1. TLS 连 127.0.0.1:5222（直接 TLS，无 STARTTLS）
//   2. 发 <stream:stream ...> → 收 <stream:features>（含 PLAIN）
//   3. 发 SASL PLAIN base64("\0<characterID>\0x") → 收 <success/>
//   4. 重发 <stream:stream ...> → 收 <stream:features>（含 bind/session）
//   5. 发 bind（resource=eveclient）→ 收 <iq type='result'>（含 jid）
//   6. 发 session → 收 <iq type='result'>
//   7. 发 <message to='local@conference.localhost' type='groupchat'><body>...</body></message>
//      等服务端回显/拒收提示（最多 600ms），然后关闭连接
//
// 注意：消息归属就是该角色本人（Local 里显示为玩家自己说的话），且会进房间 backlog 并计数聊天成就。

import fs from "node:fs";
import net from "node:net";
import process from "node:process";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

const STREAM_HEADER =
  "<?xml version='1.0'?><stream:stream to='localhost' xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' version='1.0'>";
const ROOM_JID = "local@conference.localhost";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 5222;
const DEFAULT_TIMEOUT_MS = 5000;
const CONFIRM_WINDOW_MS = 600;

export class XmppBroadcastError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "XmppBroadcastError";
    this.code = code;
  }
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function decodeXml(value) {
  return String(value)
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

export function validateBroadcastOptions(options) {
  const characterId = String(options.characterId ?? "").trim();
  if (!characterId) {
    throw new XmppBroadcastError("USAGE", "--character-id 必填");
  }
  if (!/^\d+$/.test(characterId)) {
    throw new XmppBroadcastError("USAGE", `--character-id 必须是数字，收到: ${JSON.stringify(characterId)}`);
  }
  const text = typeof options.text === "string" ? options.text : "";
  if (text.trim() === "") {
    throw new XmppBroadcastError("USAGE", "--text 不能为空");
  }
  if (text.trim().startsWith("/")) {
    throw new XmppBroadcastError("USAGE", "正文不能以 '/' 开头：服务端会把它当聊天命令执行");
  }
  const host = String(options.host ?? DEFAULT_HOST).trim() || DEFAULT_HOST;
  const port = Number(options.port ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new XmppBroadcastError("USAGE", `--port 非法: ${options.port}`);
  }
  const timeoutMs = Number(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new XmppBroadcastError("USAGE", `--timeout-ms 非法: ${options.timeoutMs}`);
  }
  return { characterId, text, host, port, timeoutMs };
}

function extractAdminMessage(xml) {
  const bodyMatch = /<body>([\s\S]*?)<\/body>/i.exec(xml);
  if (!bodyMatch) return "";
  const decoded = decodeXml(bodyMatch[1]);
  try {
    const payload = JSON.parse(decoded);
    if (payload && typeof payload.messageText === "string") {
      return payload.messageText;
    }
  } catch {
    // 不是 JSON，回退成正文
  }
  return decoded;
}

function isAdminMessage(xml) {
  const fromMatch = /<message\b[^>]*\bfrom=['"]([^'"]*)['"]/i.exec(xml);
  return Boolean(fromMatch && /\/admin$/i.test(fromMatch[1]));
}

function hasIqStanza(buffer) {
  if (/<iq\b[^>]*\/>/i.test(buffer)) return true;
  return /<iq\b/i.test(buffer) && /<\/iq>/i.test(buffer);
}

function iqType(xml) {
  const match = /<iq\b[^>]*\btype=['"]([^'"]*)['"]/i.exec(xml);
  return match ? match[1].toLowerCase() : "";
}

export function buildStanzas(options) {
  const { characterId, text } = options;
  const authToken = Buffer.from(`\0${characterId}\0x`, "utf8").toString("base64");
  return {
    stream: STREAM_HEADER,
    auth: `<auth xmlns='urn:ietf:params:xml:ns:xmpp-sasl' mechanism='PLAIN'>${authToken}</auth>`,
    bind: "<iq type='set' id='b1'><bind xmlns='urn:ietf:params:xml:ns:xmpp-bind'><resource>eveclient</resource></bind></iq>",
    session: "<iq type='set' id='s1'><session xmlns='urn:ietf:params:xml:ns:xmpp-session'/></iq>",
    message:
      `<message to='${ROOM_JID}' type='groupchat' id='ach1'><body>${escapeXml(text)}</body></message>`,
  };
}

function defaultConnect(tlsOptions) {
  return tls.connect(tlsOptions);
}

export function broadcast(rawOptions) {
  const { characterId, text, host, port, timeoutMs } = validateBroadcastOptions(rawOptions);
  const stanzas = buildStanzas({ characterId, text });

  let ca;
  if (rawOptions.caPath) {
    try {
      ca = fs.readFileSync(rawOptions.caPath);
    } catch (error) {
      throw new XmppBroadcastError("USAGE", `无法读取 --ca 文件 ${rawOptions.caPath}: ${error.message}`);
    }
  }

  const connect = rawOptions.connect || defaultConnect;
  const tlsOptions = {
    host,
    port,
    servername: net.isIP(host) ? "localhost" : host,
    rejectUnauthorized: Boolean(ca),
    ...(ca ? { ca } : {}),
  };

  return new Promise((resolve, reject) => {
    let socket;
    try {
      socket = connect(tlsOptions);
    } catch (error) {
      reject(new XmppBroadcastError("CONNECTION", `无法发起连接 ${host}:${port}: ${error.message}`));
      return;
    }

    let settled = false;
    let stage = "connecting";
    let buffer = "";
    let totalTimer = null;
    let confirmTimer = null;
    let messageSent = false;

    const cleanup = () => {
      if (totalTimer) clearTimeout(totalTimer);
      if (confirmTimer) clearTimeout(confirmTimer);
      totalTimer = null;
      confirmTimer = null;
      socket.removeListener?.("secureConnect", onSecureConnect);
      socket.removeListener?.("data", onData);
      socket.removeListener?.("error", onError);
      socket.removeListener?.("close", onClose);
      try {
        socket.end?.();
      } catch {
        // ignore
      }
      try {
        socket.destroy?.();
      } catch {
        // ignore
      }
    };

    const fail = (code, message) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new XmppBroadcastError(code, message));
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: true, characterId, room: ROOM_JID });
    };

    const write = (data) => {
      try {
        socket.write(data);
      } catch (error) {
        fail("CONNECTION", `发送失败（阶段 ${stage}）: ${error.message}`);
      }
    };

    const onSecureConnect = () => {
      stage = "wait-stream-features-1";
      write(stanzas.stream);
    };

    const startConfirmWindow = () => {
      stage = "wait-message-outcome";
      messageSent = true;
      confirmTimer = setTimeout(() => succeed(), CONFIRM_WINDOW_MS);
    };

    const process = () => {
      if (settled) return;
      if (/<stream:error\b/i.test(buffer)) {
        fail("PROTOCOL", `服务端返回 stream error: ${buffer.slice(0, 200)}`);
        return;
      }

      if (stage === "wait-stream-features-1") {
        if (!buffer.includes("<stream:features")) return;
        if (!buffer.includes("PLAIN")) {
          fail("AUTH", "服务端 features 未提供 SASL PLAIN 机制");
          return;
        }
        buffer = "";
        stage = "wait-auth-success";
        write(stanzas.auth);
        return;
      }

      if (stage === "wait-auth-success") {
        if (/<failure\b/i.test(buffer)) {
          fail("AUTH", `SASL 认证失败: ${extractFailureCondition(buffer) || "server rejected auth"}`);
          return;
        }
        if (!buffer.includes("<success")) return;
        buffer = "";
        stage = "wait-stream-features-2";
        write(stanzas.stream);
        return;
      }

      if (stage === "wait-stream-features-2") {
        if (!buffer.includes("<stream:features")) return;
        if (!buffer.includes("<bind")) {
          fail("BIND", "服务端 features 未提供 resource bind");
          return;
        }
        buffer = "";
        stage = "wait-bind-result";
        write(stanzas.bind);
        return;
      }

      if (stage === "wait-bind-result") {
        if (!hasIqStanza(buffer)) return;
        const type = iqType(buffer);
        if (type === "error") {
          fail("BIND", "resource bind 失败（服务端返回 iq error）");
          return;
        }
        if (type !== "result") return;
        buffer = "";
        stage = "wait-session-result";
        write(stanzas.session);
        return;
      }

      if (stage === "wait-session-result") {
        if (!hasIqStanza(buffer)) return;
        const type = iqType(buffer);
        if (type === "error") {
          fail("SESSION", "session 建立失败（服务端返回 iq error）");
          return;
        }
        if (type !== "result") return;
        buffer = "";
        write(stanzas.message);
        startConfirmWindow();
        return;
      }

      if (stage === "wait-message-outcome") {
        if (!/<message\b/i.test(buffer)) return;
        if (isAdminMessage(buffer)) {
          const serverMessage = extractAdminMessage(buffer) || buffer.slice(0, 200);
          fail("MESSAGE", `服务端拒收消息: ${serverMessage}`);
          return;
        }
        succeed();
      }
    };

    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      process();
    };

    const onError = (error) => {
      if (messageSent && !settled) {
        succeed();
        return;
      }
      const code = stage === "connecting" ? "TLS" : "CONNECTION";
      fail(code, `${stage === "connecting" ? "TLS 连接失败" : "连接出错"}（${host}:${port}）: ${error.message}`);
    };

    const onClose = () => {
      if (settled) return;
      if (messageSent && stage === "wait-message-outcome") {
        succeed();
        return;
      }
      fail("CONNECTION", `连接在阶段 ${stage} 被关闭`);
    };

    totalTimer = setTimeout(() => {
      if (messageSent && stage === "wait-message-outcome") {
        succeed();
        return;
      }
      fail("TIMEOUT", `等待超时（${timeoutMs}ms，阶段 ${stage}）`);
    }, timeoutMs);

    socket.on("secureConnect", onSecureConnect);
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

function extractFailureCondition(xml) {
  const match = /<failure\b[^>]*>([\s\S]*?)<\/failure>/i.exec(xml);
  if (!match) return "";
  const tag = /<([a-z0-9-]+)\b/i.exec(match[1]);
  return tag ? tag[1] : match[1].trim().slice(0, 120);
}

const USAGE = `用法: node vendor/cli/xmpp-broadcast.mjs --character-id <id> --text "<消息>" [--host 127.0.0.1] [--port 5222] [--ca <xmpp-ca-cert.pem>] [--timeout-ms 5000]`;

export function parseArgs(argv) {
  const args = {};
  const withValue = new Map([
    ["--character-id", "characterId"],
    ["--text", "text"],
    ["--host", "host"],
    ["--port", "port"],
    ["--ca", "caPath"],
    ["--timeout-ms", "timeoutMs"],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === "--help" || raw === "-h") {
      args.help = true;
      continue;
    }
    const eq = raw.indexOf("=");
    const key = eq >= 0 ? raw.slice(0, eq) : raw;
    const inlineValue = eq >= 0 ? raw.slice(eq + 1) : undefined;
    const field = withValue.get(key);
    if (!field) {
      throw new XmppBroadcastError("USAGE", `未知参数: ${raw}`);
    }
    let value;
    if (inlineValue !== undefined) {
      value = inlineValue;
    } else {
      if (i + 1 >= argv.length) {
        throw new XmppBroadcastError("USAGE", `参数 ${key} 缺少值`);
      }
      i += 1;
      value = argv[i];
    }
    args[field] = value;
  }
  return args;
}

async function main(argv) {
  try {
    const args = parseArgs(argv);
    if (args.help) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    await broadcast(args);
    process.stdout.write('{"ok":true}\n');
    return 0;
  } catch (error) {
    const code = error instanceof XmppBroadcastError ? error.code : "ERROR";
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`xmpp-broadcast: [${code}] ${message}\n`);
    if (code === "USAGE") {
      process.stderr.write(`${USAGE}\n`);
      return 2;
    }
    return 1;
  }
}

function selfPath() {
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return fileURLToPath(import.meta.url);
  }
}

const entry = process.argv[1] ? (() => {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return process.argv[1];
  }
})() : "";
if (entry && entry === selfPath()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
