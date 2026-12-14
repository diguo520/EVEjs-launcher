# EvEJS Launcher · 开发与发布约定

本仓库是 **Tauri 2（Rust + 系统 WebView2）** 外壳 + **React/shadcn 界面** 的新框架启动器。
旧的 Electron 版源码不在 `main` 里，需要时用 tag `v0.1.28` 取。

## 目录

| 路径 | 作用 |
| --- | --- |
| `src-tauri/` | Rust 外壳：服务管理、IPC（172 条请求 + 12 条事件，共 184 个 api）、模组、签名、更新器、旧数据接管 |
| `ui/` | React + shadcn/ui 界面（编译期嵌入 exe）；`ui/web/` 是随包分发的静态资源（`ui/web/manual/` 例外：只做构建期输入，不进包，见 `ui/scripts/build-ui.mjs` 的 `BUILD_ONLY_PREFIXES`） |
| `vendor/` | 随包分发的 Node 侧车 CLI 与 Go 自更新器源码 |
| `contract/` | IPC 契约与固定向量，`scripts/gen-contract.mjs` 生成，禁止手改 |
| `tests/` | parity（跨实现固定向量）、e2e、契约与安全检查 |
| `docs/screenshots/` | README 用图 |

## 版本节奏

- 每累计 **8 个**独立、用户可感知的改动组成一个版本。
- 纯重构、格式化、测试脚本调整和内部依赖清理默认不计入；如果影响用户行为，则计入。
- 计数记录在 `release-notes/pending.json`。达到 8 项后，先发版本，不要继续堆叠。

## 达到 8 项后的流程

1. 提升版本号：根 `package.json`、`ui/package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`，
   然后 `node scripts/sync-version.mjs --check` 必须通过。
2. 创建 `release-notes/vX.Y.Z.json`（`changelog.zh` / `changelog.en` 都要有，见下）。
3. 跑门禁：`npm run check`、`npm --prefix ui test`、`pwsh -File scripts/build.ps1`。
4. 提醒维护者提交与打标签，**不自动提交、不自动打标签**。
5. 提交信息里同时写英文与中文摘要，**英文在前**（GitHub 文件/文件夹列表那一列的「说明」取的就是最近一次提交信息），例如
   `release: v0.2.0 migrate to the Tauri 2 shell / 换用 Tauri 2 框架`。

## 更新日志格式

```text
release-notes/vX.Y.Z.json
```

```json
{
  "version": "0.2.0",
  "changelog": {
    "zh": [{ "type": "new", "text": "中文更新说明" }],
    "en": [{ "type": "new", "text": "English release note" }]
  }
}
```

- `type` 只能是 `new`、`fix`、`opt`。
- Git 提交记录只能作为缺少正式说明时的兜底，不能替代 `release-notes`。
- 打包时 `scripts/make-manifest.mjs` 会把这份 `changelog` 原样写进 `update-manifest.json`；
  启动器自更新弹窗读的就是它（按 `type` 分组渲染成 新增 / 优化 / 修复）。少了这个键，
  用户只看到「有新版本」却不知道改了什么。

## 发布通道隔离（v0.2.6 已落地，**不要退回**）

现役 **Electron 0.1.28** 的自动更新器读的是 `releases/latest/download/update-manifest.json`，
并且**只校验 sha256、不认 zip**：`releases/latest` 一旦指向 Tauri 的 zip 清单，
老用户的主程序就会被 zip 字节替换而报废（`docs/S7-发布与回滚-实施记录.md` §2 有实测表）。

双轨现在是（§2.2 方案 #2「固定 tag」+ 2026-10-01 调整）：

| 通道 | 地址 | 谁在读 |
| --- | --- | --- |
| Tauri（本外壳） | `releases/download/stable/update-manifest.json` | 编译进 `updater.rs` 的 `DEFAULT_MANIFEST_URL` |
| 旧 Electron | `releases/latest/download/update-manifest.json` | 仅 Electron 0.1.x；内容是**旧通道那份未签名清单**（从 `v0.1.28` 原样搬来） |

`releases/latest` 的 **tag 跟着最新版本走**（Release 列表显示新版本号，别再把 Latest 钉回 v0.1.28），
但 `publish` 会把最新版 release 上的 `update-manifest.json` 换成旧通道那份字节 —— 旧 Electron 读到自家
清单照旧「已是最新」，永远不会被塞进一个跑不起来的包。**不能**把最新版自己的清单放到这个地址。

发完版本后（`scripts/package.ps1` 打完包）：

```bash
node scripts/release-channel.mjs publish --version X.Y.Z   # 推 stable 清单 + 把 Latest 挪到 vX.Y.Z
node scripts/release-channel.mjs verify  --version X.Y.Z   # 核对 stable 清单与 latest 隔离
node scripts/release-channel.mjs pin-legacy --tag v0.1.28  # 回滚：把 Latest 标签还给旧通道
```

硬护栏，改坏了 CI 直接红：

- `scripts/audit-security.mjs`：内置清单地址必须是 `/releases/download/stable/`，出现 `/releases/latest/` 即失败。
- `src-tauri/src/updater.rs` 的 `manifest_url_points_at_the_stable_channel_not_latest` 单测。
- `release-channel.mjs` 的 `assertLatestIsNotOurs`：`releases/latest/download/update-manifest.json`
  下发的那份清单**不能**是我们签的（`publish` / `verify` / `status` 都会当场核）。
- 打包脚本尾部还会打印一次人工提醒。

其余发布检查单、灰度与回滚演练同样在该文档 §5 / §4。

## 代码约定

- 修改 IPC 通道后必须重新生成契约：`node scripts/extract-contract.mjs && node scripts/gen-contract.mjs`，
  然后 `npm run verify`。
- 渲染层产物 `ui/dist`、`ui/app-dist` 不进仓；打 exe 前必须先构建界面，否则 `--ui=react` 会白屏。
- 不要提交 `launcher.config.json`、`.keys/`、`artifacts/`、`.parity-out/`、`docs/*.md`、`assets/`（已在 .gitignore 中）。
- 维护者私钥只进 CI Secret，不进仓。

## 发版效率（省时间 / 省 token，硬性要求）

一次发版**只跑这些**，多一步都不做：

1. 提版本号（4 个文件）+ `release-notes/vX.Y.Z.json` + `pending.json` 归零。
2. `pwsh -File scripts/build.ps1` —— **同一个 commit 只跑一次**，跑过就别重跑。
   ⚠️ `build.ps1` **不跑 rustfmt / clippy**，而 `ci.yml` 的第 1 步是
   `cargo fmt --check` + `clippy --all-targets -- -D warnings`。所以**动手写/改过 Rust 之后，
   先单独跑这两条再做门禁**，否则会「本地 12 分钟全绿、CI 一上来就红」——
   2026-10-11 发 v0.4.5 时就是这么白跑了一轮。
3. `pwsh -File scripts/package.ps1 -SkipBuild -SignKey .keys/update-key.pem -KeyId evejs-release-2026-09-28`
   ⚠️ parity 的通道基线 `tests/parity/fixtures/channels/tauri-baseline.json` 里记着
   `app:info.version` / `update:state.currentVersion`，而那份 dump 是**跑已构建的 exe** 得出的。
   所以提完版本号必然要经历「构建一次 → `node tests/parity/diff.mjs --update` → 再构建一次」：
   第一次构建加 `-SkipParity` 就不会白做一遍重活。若这次还新增了 IPC 通道，
   同样在这一次里刷新（差异应只有版本号那两条；多出来的要人工确认）。
4. commit + `git tag -a` + push（提交信息**英文在前**）。
5. `node --use-system-ca scripts/make-release.mjs --version X.Y.Z --watch-ci`
   —— 建 release、传资产、转正式、推通道、等 CI 全在这一条命令里，只打一个摘要。
   该脚本会调 `release-channel.mjs publish`，**publish 结尾已自带**隔离断言 + 清单验签。

明确**不做**的事：

- **不重复跑** `release-channel.mjs verify` / `status`：`publish` 结尾已经跑过同一套断言，
  再跑一遍只是把同样的字重新烧一次 token。
- **不重复拉** release 资产列表、**不倾倒**清单正文来「再确认一遍」——`publish` 的末尾摘要就是凭据。
- **不用固定 `Start-Sleep` 轮询 CI**：用 `make-release.mjs --watch-ci`（20 秒一次、只在有结论时打印一次）。
- **全仓搜索必须排除大文件**：`ui/src/data/*.json`、`ui/package-lock.json`、`infra/package-lock.json`、
  `artifacts/**`、`.parity-out/**`、`src-tauri/target/**`。这些一旦进入输出就是几十万 token
  （`ui/src/data/items.json` 单文件就有 25 万+ token）。用 `git grep` 时加 pathspec 排除，
   用 `Select-String` 时先限定 `-Path` 到具体目录或文件。
- 门禁的实测耗时数字，只在当次发版总结里说一次，不反复复述。
- 发版收尾**不写临时脚本**：上传/建 release/通道一律走 `scripts/make-release.mjs`。

## `github.com` 被墙时的推送兜底（API 推送）

### 症状与判断

`git push` 报 `Failed to connect to github.com:443 after 21000 ms: Could not connect to server`
（或 `the remote end hung up unexpectedly`），但**别的 GitHub 域名都通**：

```powershell
foreach ($h in @('github.com','api.github.com','codeload.github.com','objects.githubusercontent.com')) {
  "$h : " + (Test-NetConnection $h -Port 443 -InformationLevel Quiet -WarningAction SilentlyContinue)
}
```

只有 `github.com:443` 是 `False` 就是这种情况（ISP / DNS 层面单独挡了它）。
它是**间歇性**的：2026-10-14 通、10-15 又不通，别认定「一直连不上」。

### 顺序

1. **本机有代理**：`git -c http.proxy=socks5h://127.0.0.1:10808 push origin main`
   （端口按实际监听改；`Get-NetTCPConnection -State Listen` 找）。**不要**改全局 git 配置。
2. **没有代理**：走 Git Data API —— 全程只用 `api.github.com`，不需要 `github.com`。

### API 推送：blob → tree → commit → ref

`POST /git/blobs`（逐个文件，base64）→ `POST /git/trees`（带 `base_tree` = 父提交的 tree，
只列改动的路径，GitHub 自动复用其余条目）→ `POST /git/commits` →
`PATCH /git/refs/heads/main`（`force:false`，必须是 fast-forward）。

**每一步都要自证，不对就中止 —— 中止时远端什么都没变：**

| 校验 | 依据 |
| --- | --- |
| 每个 blob 上传后回的 `sha` == 本地 `git ls-tree -r HEAD` 里那个 blob sha | 字节一致 |
| 建出的 tree `sha` == 本地 `git rev-parse HEAD^{tree}` | **整棵内容逐字节一致** |
| 建出的 commit `sha` == 本地 `git rev-parse HEAD` | 元数据也一致；不等就中止、别动 ref |

tree 相等就已经证明「内容没差」，commit 不等只说明元数据没复现出来 —— 看到 tree 相符可以先放心，
但**本地/远端会成为「同内容不同 SHA」的兄弟提交**，下次 `git push` 会 non-fast-forward，必须处理
（见下面「对齐本地」）。

### 两个必踩的坑

- **`git log --format=%B` 会自己多追加一个换行**。commit 对象里真正的消息是它去掉末尾那一个 `\n`。
  多送这一个换行 → commit SHA 与本地不同（2026-10-14 发 v0.4.7 就是这么错开的，排查了很久）。
  发消息前先 `message.replace(/\n$/, "")`。
- **日期送 ISO**（`git log -1 --format=%aI`，形如 `2026-10-15T20:17:31+08:00`）。GitHub 会**保留**原时区。
  不要送 `unix +offset`（`"1791934367 +0800"`），API 直接 422 `is not a valid date-time`。
  ⚠️ 但 API **读回来**的日期是 UTC（`...Z`）—— 别拿它当序列化依据，否则会推出 `+0000` 的错对象。

### 对齐本地（万一 SHA 还是不同）

远端对象在本地是不存在的，`git update-ref` 会报 `nonexistent object`。用 API 取回远端对象字段，
在本地把对象**原样重建**出来 —— `git hash-object -t commit --stdin` 枚举几个变体
（offset `+0800` / `+0000` × 消息几种结尾），命中后再加 `-w` 落盘，然后 `git update-ref refs/heads/main <sha>`：

```js
// unix = Math.floor(Date.parse(远端日期) / 1000)；offset 两种都试（+0800 更常见）
const who = `${name} <${email}> ${unix} +0800`;
const body =
  `tree ${tree}\n` +
  parents.map((p) => `parent ${p}\n`).join("") +
  `author ${who}\n` +
  `committer ${who}\n` +
  `\n${message}`;
const sha = execFileSync("git", ["hash-object", "-t", "commit", "--stdin"], { input: body }).trim();
// sha 命中目标才继续：用 -w 落盘 → git update-ref refs/heads/main <sha>
```

注释 tag 同理：`POST /git/tags` + `POST /git/refs`（`refs/tags/vX.Y.Z`），tagger 日期同一套规则。
本地 tag 对象与远端不一致时，`git push --tags` 会冲突 —— 用同样办法把远端 tag 对象重建到本地，
或干脆删掉本地 tag 只留远端。

### 收尾核对

`GET /repos/<repo>/branches/main`、`GET /repos/<repo>/releases/tags/vX.Y.Z` 对一遍
commit sha 与资产清单，再跑 `make-release.mjs --watch-ci`（它读的是本地 tag，指向对的 commit 就行）。
