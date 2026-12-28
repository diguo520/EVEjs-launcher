"use strict";
/**
 * 春节抽奖游戏内系统播报 host（启动器自带功能，不改服务端任何文件）。
 *
 * 由启动器写进 `<exe 同级>/_launcher/hotreload/lottery-host.js`，通过 NODE_OPTIONS
 * 注入主服务器。只在真正的服务端入口进程里运行：每 8 秒拉一次公共中奖列表，
 * 把新中奖记录通过服务端自己的 chatHub.sendSystemMessage 发给每个在线玩家的 Local 频道。
 *
 * 这样便携 EXE 分发出去后，用户不需要替换任何服务端文件，任意安装路径都能生效。
 * 设 EVEJS_LOTTERY_ANNOUNCER=0 可以整条关闭。
 */
(function bootstrap() {
  try {
    if (String(process.env.EVEJS_LOTTERY_ANNOUNCER || "1").trim() === "0") return;
    const fs = require("node:fs");
    const path = require("node:path");
    try {
      if (!require("node:worker_threads").isMainThread) return;
    } catch (error) {
      return;
    }
    try {
      if (require("node:cluster").isWorker) return;
    } catch (error) {
      /* 老 Node 没有 cluster 也不影响 */
    }

    function entryFile() {
      try {
        if (require.main && require.main.filename) return String(require.main.filename);
      } catch (error) {
        /* preload 阶段 require.main 还没就绪 */
      }
      const argv1 = process.argv && process.argv[1] ? String(process.argv[1]) : "";
      if (!argv1) return "";
      try {
        if (fs.statSync(argv1).isDirectory()) {
          const pkg = JSON.parse(fs.readFileSync(path.join(argv1, "package.json"), "utf8"));
          return path.join(argv1, String(pkg.main || "index.js"));
        }
      } catch (error) {
        /* 不是目录 / 读不到 package.json */
      }
      return argv1;
    }

    const entry = entryFile();
    if (!/(^|[\\/])index\.js$/i.test(entry)) return;
    const serverDir = path.dirname(path.resolve(entry));

    const FEED_URL =
      String(process.env.EVEJS_LOTTERY_FEED_URL || "https://evejs.5318.cm/lottery/feed").trim();
    const POLL_MS = Number(process.env.EVEJS_LOTTERY_POLL_MS || 8000) || 8000;
    if (!FEED_URL) return;

    let lastId = null;
    let polling = false;

    function formatAnnouncement(item) {
      const nickname = String((item && item.nickname) || "匿名舰长").trim();
      const label = String((item && item.label) || "好运").trim();
      return `[EVEJS 春节抽奖] ${nickname} 抽中了「${label}」！`;
    }

    async function pollOnce() {
      if (polling) return;
      polling = true;
      try {
        const controller = new AbortController();
        const abortTimer = setTimeout(() => controller.abort(), 6000);
        let payload;
        try {
          const response = await fetch(`${FEED_URL}?limit=20`, {
            signal: controller.signal,
            headers: { accept: "application/json" },
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          payload = await response.json();
        } finally {
          clearTimeout(abortTimer);
        }
        const items = Array.isArray(payload && payload.items) ? payload.items : [];
        const ids = items.map((item) => Number(item.id)).filter((id) => Number.isFinite(id));
        const maxId = ids.length ? Math.max(...ids) : 0;
        if (lastId === null) {
          lastId = maxId;
          return;
        }
        const fresh = items
          .filter((item) => Number(item.id) > lastId)
          .sort((a, b) => Number(a.id) - Number(b.id));
        if (!fresh.length) return;

        let sessionRegistry;
        let chatHub;
        try {
          sessionRegistry = require(path.join(
            serverDir,
            "src",
            "services",
            "chat",
            "sessionRegistry.js",
          ));
          chatHub = require(path.join(serverDir, "src", "services", "chat", "chatHub.js"));
        } catch (error) {
          return;
        }
        if (
          !sessionRegistry ||
          typeof sessionRegistry.getSessions !== "function" ||
          !chatHub ||
          typeof chatHub.sendSystemMessage !== "function"
        ) {
          return;
        }

        for (const item of fresh) {
          const text = formatAnnouncement(item);
          let sent = 0;
          for (const session of sessionRegistry.getSessions()) {
            const hasResolver = typeof sessionRegistry.resolveSessionCharacterID === "function";
            let charId = 0;
            if (hasResolver) {
              try {
                charId = Number(sessionRegistry.resolveSessionCharacterID(session) || 0);
              } catch (error) {
                charId = 0;
              }
            } else {
              charId = Number((session && (session.characterID || session.charID || session.charid)) || 0);
            }
            if (!charId) continue;
            if (hasResolver) {
              try {
                if (!Number(session.characterID || 0)) session.characterID = charId;
              } catch (error) {
                /* 只读会话对象也不能跳过发送 */
              }
            }
            try {
              chatHub.sendSystemMessage(session, text);
              sent += 1;
            } catch (error) {
              /* 单个会话发失败不拖垮整轮 */
            }
          }
          console.log(`[EVEJS-LOTTERY] 播报 #${item.id} ${text}（触达 ${sent} 个在线会话）`);
        }
        lastId = Math.max(lastId, ...fresh.map((item) => Number(item.id)));
      } catch (error) {
        /* 活动接口偶发超时不影响游戏服务端，静默等下一轮 */
      } finally {
        polling = false;
      }
    }

    const firstPoll = setTimeout(() => {
      void pollOnce();
    }, 5000);
    if (typeof firstPoll.unref === "function") firstPoll.unref();
    const timer = setInterval(() => {
      void pollOnce();
    }, POLL_MS);
    if (typeof timer.unref === "function") timer.unref();
  } catch (error) {
    /* 注入失败绝不能影响服务端启动 */
  }
})();
