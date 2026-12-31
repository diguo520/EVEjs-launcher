import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

import {
  broadcast,
  buildStanzas,
  validateBroadcastOptions,
  XmppBroadcastError,
} from "../vendor/cli/xmpp-broadcast.mjs";

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../vendor/cli/xmpp-broadcast.mjs",
);

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const FEATURES_1 =
  "<?xml version='1.0'?><stream:stream from='localhost' id='evejs' version='1.0' xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams'><stream:features><mechanisms xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><mechanism>PLAIN</mechanism></mechanisms></stream:features>";
const FEATURES_2 =
  "<?xml version='1.0'?><stream:stream from='localhost' id='evejs2' version='1.0' xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams'><stream:features><bind xmlns='urn:ietf:params:xml:ns:xmpp-bind'/><session xmlns='urn:ietf:params:xml:ns:xmpp-session'/></stream:features>";

class FakeXmppPeer {
  constructor(socket, options = {}) {
    this.socket = socket;
    this.options = options;
    this.stage = "stream1";
    this.buffer = "";
    this.received = [];
    this.authPayload = "";
  }

  send(xml) {
    if (this.options.silent) return;
    const chunks = [];
    if (this.options.splitChunks && xml.length > 1) {
      const mid = Math.floor(xml.length / 2);
      chunks.push(xml.slice(0, mid), xml.slice(mid));
    } else {
      chunks.push(xml);
    }
    const deliver = (index) => {
      queueMicrotask(() => {
        if (this.options.realSocket) {
          this.socket.write(chunks[index]);
        } else {
          this.socket.emit("data", Buffer.from(chunks[index], "utf8"));
        }
        if (index + 1 < chunks.length) deliver(index + 1);
      });
    };
    deliver(0);
  }

  onClientData(chunk) {
    const text = chunk.toString("utf8");
    this.received.push(text);
    this.buffer += text;
    this.advance();
  }

  advance() {
    if (this.stage === "stream1" && this.buffer.includes("<stream:stream")) {
      this.buffer = "";
      this.stage = "auth";
      this.send(FEATURES_1);
      return;
    }
    if (this.stage === "auth" && this.buffer.includes("<auth")) {
      const match = /<auth[^>]*>([\s\S]*?)<\/auth>/i.exec(this.buffer);
      this.authPayload = match ? Buffer.from(match[1].trim(), "base64").toString("utf8") : "";
      this.buffer = "";
      if (this.options.authFail) {
        this.send("<failure xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><not-authorized/></failure>");
        return;
      }
      this.stage = "stream2";
      this.send("<success xmlns='urn:ietf:params:xml:ns:xmpp-sasl'/>");
      return;
    }
    if (this.stage === "stream2" && this.buffer.includes("<stream:stream")) {
      this.buffer = "";
      this.stage = "bind";
      this.send(FEATURES_2);
      return;
    }
    if (this.stage === "bind" && this.buffer.includes("<bind")) {
      this.buffer = "";
      if (this.options.bindFail) {
        this.send("<iq type='error' id='b1'><error type='cancel'/></iq>");
        return;
      }
      this.stage = "session";
      const bindResult =
        "<iq type='result' id='b1'><bind xmlns='urn:ietf:params:xml:ns:xmpp-bind'><jid>123@localhost/eveclient</jid></bind></iq>";
      this.send(this.options.prependPingBeforeBind ? `<iq type='get' id='p1'/>${bindResult}` : bindResult);
      return;
    }
    if (this.stage === "session" && this.buffer.includes("<session")) {
      this.buffer = "";
      this.stage = "ready";
      this.send("<iq type='result' id='s1'/>");
      return;
    }
    if (this.stage === "ready" && this.buffer.includes("<message")) {
      const message = this.buffer;
      this.buffer = "";
      if (this.options.noSession) {
        const payload = JSON.stringify({
          cmd: "speak",
          charid: 1,
          messageText: "Message unavailable: no active game session matched this chat connection.",
        }).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        this.send(
          `<message from='local@conference.localhost/admin' to='123@localhost/eveclient' type='groupchat' id='e1'><body>${payload}</body></message>`,
        );
        return;
      }
      if (this.options.strayBeforeEcho) {
        this.send(
          "<message from='local@conference.localhost/999' to='123@localhost/eveclient' type='groupchat' id='other'><body>unrelated chatter</body></message>",
        );
      }
      if (this.options.strayOnly) return;
      if (this.options.noEcho) return;
      if (this.options.failAfterMessage) {
        queueMicrotask(() => {
          const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
          this.socket.emit("error", error);
        });
        return;
      }
      if (this.options.closeAfterMessage) {
        queueMicrotask(() => this.socket.emit("close"));
        return;
      }
      const bodyMatch = /<body>([\s\S]*?)<\/body>/i.exec(message);
      const body = bodyMatch ? bodyMatch[1] : "";
      this.send(
        `<message from='local@conference.localhost/123' to='123@localhost/eveclient' type='groupchat' id='ach1'><body>${body}</body></message>`,
      );
    }
  }
}

class MockSocket extends EventEmitter {
  constructor(peerOptions, onWrite) {
    super();
    this.peerOptions = peerOptions;
    this.onWrite = onWrite;
    this.ended = false;
    this.destroyed = false;
    this.writes = [];
    queueMicrotask(() => this.emit("secureConnect"));
  }

  write(data) {
    this.writes.push(String(data));
    this.onWrite(String(data));
    return true;
  }

  end() {
    this.ended = true;
  }

  destroy() {
    this.destroyed = true;
  }
}

function mockConnect(peerOptions = {}) {
  let peer = null;
  const connect = (tlsOptions) => {
    const socket = new MockSocket(peerOptions, (data) => peer.onClientData(data));
    peer = new FakeXmppPeer(socket, peerOptions);
    socket.peer = peer;
    socket.tlsOptions = tlsOptions;
    return socket;
  };
  return connect;
}

test("成功路径：按 7 步发送握手与群聊消息", async () => {
  const connect = mockConnect();
  const result = await broadcast({
    characterId: "123",
    text: "你好 <world> & friends",
    connect,
  });
  assert.equal(result.ok, true);
  assert.equal(result.room, "local@conference.localhost");

  const captured = [];
  const connect2 = (opts) => {
    const socket = connect(opts);
    return new Proxy(socket, {
      get(target, prop) {
        if (prop === "write") {
          return (data) => {
            captured.push(String(data));
            return target.write(data);
          };
        }
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  await broadcast({ characterId: "123", text: "a < b & c", connect: connect2 });

  assert.equal(captured.length, 6);
  assert.match(captured[0], /^<\?xml version='1\.0'\?><stream:stream /);
  assert.match(captured[1], /<auth xmlns='urn:ietf:params:xml:ns:xmpp-sasl' mechanism='PLAIN'>/);
  const token = /<auth[^>]*>([^<]+)<\/auth>/.exec(captured[1])[1];
  assert.equal(Buffer.from(token, "base64").toString("utf8"), "\u0000123\u0000x");
  assert.match(captured[2], /^<\?xml version='1\.0'\?><stream:stream /);
  assert.match(captured[3], /<bind xmlns='urn:ietf:params:xml:ns:xmpp-bind'><resource>eveclient<\/resource><\/bind>/);
  assert.match(captured[4], /<session xmlns='urn:ietf:params:xml:ns:xmpp-session'\/>/);
  assert.equal(
    captured[5],
    "<message to='local@conference.localhost' type='groupchat' id='ach1'><body>a &lt; b &amp; c</body></message>",
  );
});

test("SASL 认证失败：报 AUTH", async () => {
  const connect = mockConnect({ authFail: true });
  await assert.rejects(
    broadcast({ characterId: "123", text: "hi", connect }),
    (error) => error instanceof XmppBroadcastError && error.code === "AUTH" && /not-authorized/.test(error.message),
  );
});

test("bind 失败：报 BIND", async () => {
  const connect = mockConnect({ bindFail: true });
  await assert.rejects(
    broadcast({ characterId: "123", text: "hi", connect }),
    (error) => error instanceof XmppBroadcastError && error.code === "BIND",
  );
});

test("无活跃角色会话：服务端拒收时报 MESSAGE 并带原因", async () => {
  const connect = mockConnect({ noSession: true });
  await assert.rejects(
    broadcast({ characterId: "123", text: "hi", connect }),
    (error) =>
      error instanceof XmppBroadcastError &&
      error.code === "MESSAGE" &&
      /no active game session/.test(error.message),
  );
});

test("分片到达的 features 不会被提前解析，仍按完整报文推进", async () => {
  const connect = mockConnect({ splitChunks: true });
  const result = await broadcast({ characterId: "123", text: "你好 <world> & friends", connect });
  assert.equal(result.ok, true);
});

test("分片到达的 admin 拒收消息仍能识别为 MESSAGE", async () => {
  const connect = mockConnect({ noSession: true, splitChunks: true });
  await assert.rejects(
    broadcast({ characterId: "123", text: "hi", connect }),
    (error) => error instanceof XmppBroadcastError && error.code === "MESSAGE" && /no active game session/.test(error.message),
  );
});

test("发完消息后传输错误不得当成功（保留 CONNECTION）", async () => {
  const connect = mockConnect({ failAfterMessage: true });
  await assert.rejects(
    broadcast({ characterId: "123", text: "hi", connect }),
    (error) => error instanceof XmppBroadcastError && error.code === "CONNECTION" && /EPIPE/.test(error.message),
  );
});

test("发完消息后连接未确认关闭不得当成功", async () => {
  const connect = mockConnect({ closeAfterMessage: true });
  await assert.rejects(
    broadcast({ characterId: "123", text: "hi", connect }),
    (error) => error instanceof XmppBroadcastError && error.code === "CONNECTION",
  );
});

test("他人消息不能冒充回显：忽略无关 message，等到本人回显才成功", async () => {
  const connect = mockConnect({ strayBeforeEcho: true });
  const result = await broadcast({ characterId: "123", text: "hello", connect });
  assert.equal(result.ok, true);
});

test("只有无关 message 没有本人回显时不得当成功（超时）", async () => {
  const connect = mockConnect({ strayOnly: true });
  await assert.rejects(
    broadcast({ characterId: "123", text: "hello", timeoutMs: 80, connect }),
    (error) => error instanceof XmppBroadcastError && error.code === "TIMEOUT" && /wait-message-outcome/.test(error.message),
  );
});

test("同一块里先来无关 iq 再来 bind 结果也能推进（自闭合不吞后续元素）", async () => {
  const connect = mockConnect({ prependPingBeforeBind: true });
  const result = await broadcast({ characterId: "123", text: "hello", connect });
  assert.equal(result.ok, true);
});

test("未收到回显确认不得当成功（超时）", async () => {
  const connect = mockConnect({ noEcho: true });
  await assert.rejects(
    broadcast({ characterId: "123", text: "hi", timeoutMs: 80, connect }),
    (error) => error instanceof XmppBroadcastError && error.code === "TIMEOUT" && /wait-message-outcome/.test(error.message),
  );
});

test("非 loopback 必须校验证书，loopback 才允许默认不校验", async () => {
  const baseConnect = mockConnect();
  const seen = [];
  const connect = (options) => {
    seen.push(options);
    return baseConnect(options);
  };
  await broadcast({ characterId: "123", text: "hi", host: "10.1.2.3", connect });
  assert.equal(seen[0].rejectUnauthorized, true);
  assert.equal(seen[0].ca, undefined);
  assert.equal(seen[0].servername, undefined);
  await broadcast({ characterId: "123", text: "hi", host: "127.0.0.1", connect });
  assert.equal(seen[1].rejectUnauthorized, false);
  assert.equal(seen[1].servername, "localhost");
  await broadcast({ characterId: "123", text: "hi", host: "localhost", connect });
  assert.equal(seen[2].rejectUnauthorized, false);
  await broadcast({ characterId: "123", text: "hi", host: "::1", connect });
  assert.equal(seen[3].rejectUnauthorized, false);
  await broadcast({ characterId: "123", text: "hi", host: "chat.example.com", connect });
  assert.equal(seen[4].rejectUnauthorized, true);
  assert.equal(seen[4].servername, "chat.example.com");
});

test("超时：静默服务端在 timeoutMs 后报 TIMEOUT", async () => {
  const connect = mockConnect({ silent: true });
  const startedAt = Date.now();
  await assert.rejects(
    broadcast({ characterId: "123", text: "hi", timeoutMs: 80, connect }),
    (error) => error instanceof XmppBroadcastError && error.code === "TIMEOUT",
  );
  assert.ok(Date.now() - startedAt < 2000);
});

test("参数校验：正文不能以 / 开头、不能为空、id 必须是数字", () => {
  assert.throws(
    () => validateBroadcastOptions({ characterId: "123", text: " /help" }),
    (error) => error.code === "USAGE" && /开头/.test(error.message),
  );
  assert.throws(
    () => validateBroadcastOptions({ characterId: "123", text: "   " }),
    (error) => error.code === "USAGE",
  );
  assert.throws(
    () => validateBroadcastOptions({ characterId: "abc", text: "hi" }),
    (error) => error.code === "USAGE",
  );
});

test("XML 转义：buildStanzas 正确转义五类字符", () => {
  const stanzas = buildStanzas({ characterId: "42", text: `A & B <x> "q" 's'` });
  assert.match(stanzas.message, /<body>A &amp; B &lt;x&gt; &quot;q&quot; &apos;s&apos;<\/body>/);
  const token = /<auth[^>]*>([^<]+)<\/auth>/.exec(stanzas.auth)[1];
  assert.equal(Buffer.from(token, "base64").toString("utf8"), "\u000042\u0000x");
});

test("CLI：参数缺失退出码 2", () => {
  const result = spawnSync(process.execPath, [SCRIPT, "--text", "hi"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /\[USAGE\]/);
});

test("CLI：--help 打印用法并退出 0", () => {
  const result = spawnSync(process.execPath, [SCRIPT, "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--character-id/);
});

function opensslAvailable() {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function makeTestCerts(dir) {
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
    ],
    { stdio: "ignore" },
  );
  return { key: fs.readFileSync(keyPath, "utf8"), cert: fs.readFileSync(certPath, "utf8"), certPath };
}

async function startTlsMockServer(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xmpp-broadcast-test-"));
  const { key, cert, certPath } = makeTestCerts(dir);
  const peers = [];
  const server = tls.createServer({ key, cert }, (socket) => {
    const peer = new FakeXmppPeer(socket, { ...options, realSocket: true });
    peers.push(peer);
    socket.on("data", (chunk) => peer.onClientData(chunk));
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const close = async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { port, certPath, peers, close };
}

test("真实 TLS：使用 --ca 校验自签证书并完成广播", { skip: !opensslAvailable() }, async () => {
  const server = await startTlsMockServer();
  try {
    const result = await broadcast({
      characterId: "123",
      text: "hello tls",
      host: "127.0.0.1",
      port: server.port,
      caPath: server.certPath,
      timeoutMs: 3000,
    });
    assert.equal(result.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const sent = server.peers[0].received.join("");
    assert.match(sent, /<message to='local@conference\.localhost' type='groupchat'/);
    assert.match(sent, /<body>hello tls<\/body>/);
  } finally {
    await server.close();
  }
});

test("真实 TLS：不传 --ca 时默认拒绝校验", { skip: !opensslAvailable() }, async () => {
  const server = await startTlsMockServer();
  try {
    const result = await broadcast({
      characterId: "123",
      text: "hello no ca",
      host: "127.0.0.1",
      port: server.port,
      timeoutMs: 3000,
    });
    assert.equal(result.ok, true);
  } finally {
    await server.close();
  }
});

test("真实 TLS：CLI 子进程端到端成功输出 {\"ok\":true}", { skip: !opensslAvailable() }, async () => {
  const server = await startTlsMockServer();
  try {
    const result = await runCli([
      "--character-id",
      "123",
      "--text",
      "cli <broadcast>",
      "--host",
      "127.0.0.1",
      "--port",
      String(server.port),
      "--ca",
      server.certPath,
      "--timeout-ms",
      "3000",
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '{"ok":true}');
  } finally {
    await server.close();
  }
});

test("真实 TLS：CLI 子进程遇到无会话拒收退出码 1", { skip: !opensslAvailable() }, async () => {
  const server = await startTlsMockServer({ noSession: true });
  try {
    const result = await runCli([
      "--character-id",
      "123",
      "--text",
      "hi",
      "--port",
      String(server.port),
      "--ca",
      server.certPath,
      "--timeout-ms",
      "3000",
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\[MESSAGE\]/);
    assert.match(result.stderr, /no active game session/);
  } finally {
    await server.close();
  }
});
