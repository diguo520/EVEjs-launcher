# 「完整部署服务端」动画教程 · 前端接入包

`renders/EVLA-7/export/` 是可直接嵌入的静态资源包（纯静态，无构建依赖，无外部网络请求）。

## 1. 包内文件

| 文件 | 用途 | 备注 |
| --- | --- | --- |
| `tutorial.html` | **可直接 iframe 嵌入的教程页**（内联全部 SVG，含步骤切换 / 暂停 / 重播 / 连播 / 无动效） | 约 1.5 MB，自包含；同目录的 SVG 文件也会被拷贝一份供直接引用 |
| `cover.svg` | 封面 / 总览（9.0s，循环） | 960×640 |
| `step-1-open.svg` | 步骤 1 · 打开对话框（7.0s） | 960×640 |
| `step-2-mode.svg` | 步骤 2 · 选择部署方式（9.6s） | 960×640 |
| `step-3-options.svg` | 步骤 3 · 填写部署选项（10.0s） | 960×640 |
| `step-4-check.svg` | 步骤 4 · 检查环境（9.6s） | 960×640 |
| `step-5-deploy.svg` | 步骤 5 · 开始完整部署（10.0s） | 960×640 |
| `step-6-done.svg` | 步骤 6 · 部署完成（8.0s） | 960×640 |
| `manifest.json` | 各段 `index / step / key / title / dur / rest / file` + 总时长 | 机器可读 |
| `README.md` | 本文件 | |

## 2. 画幅与时长

- 画幅 **960 × 640**（`viewBox="0 0 960 640"`，宽高比 3:2），深色底 `#0B1120`；CSS 里按宽度等比缩放（`aspect-ratio: 960 / 640`），建议嵌入宽度 ≥ 640px、推荐 960px。
- 各段时长（秒）：封面 9.0 ｜ 1: 7.0 ｜ 2: 9.6 ｜ 3: 10.0 ｜ 4: 9.6 ｜ 5: 10.0 ｜ 6: 8.0。
- **6 步合计 54.2 秒**；含封面共 **63.2 秒**。每段 ≤ 10 秒，均 `infinite` 循环（首尾 0.22s / 0.30s 整体淡入淡出），可随时切入/切出。
- 指针为单指针（v2.1 已去掉侧面层的重影），镜头推近 1.42–1.85× 后拉回。

## 3. 接入方式 A：iframe 嵌入 `tutorial.html`（推荐）

```html
<iframe
  src="/static/deploy-tutorial/tutorial.html?step=1"
  style="width:100%;max-width:960px;aspect-ratio:960/640;border:0;border-radius:12px"
  title="完整部署服务端 · 动画教程"
  loading="lazy"
  allow="fullscreen"></iframe>
```

> iframe 内需要执行脚本才能切步骤：**不要**加 `sandbox`，或至少 `sandbox="allow-scripts allow-same-origin"`。
> 体积约 1.5 MB，首屏外建议 `loading="lazy"`。

### URL 参数 / hash

| 写法 | 效果 |
| --- | --- |
| `tutorial.html` / `tutorial.html?step=cover` / `tutorial.html#cover` | 打开封面（默认） |
| `tutorial.html?step=4` 或 `#step-4` | 直接打开第 4 步「检查环境」，从 0 秒开始循环 |
| `tutorial.html?step=step-4-check` / `#step-4-check` | 用 key 指定（也支持前缀 `step-4`） |
| `tutorial.html?step=all` 或 `?chain=1` | 自动连播：一段播完自动进入下一段（6 → 1 循环） |
| `tutorial.html?controls=0` / `?bare=1` | 隐藏顶部控制条与底部进度条，只留画面（适合卡片封面/自动轮播） |
| `tutorial.html?motion=off` | 强制无动效静帧（等同系统 prefers-reduced-motion: reduce） |
| `tutorial.html?motion=on` | 强制开启动效（忽略系统 reduce 设置） |

运行中改 `location.hash = '#step-4'`（或 `#step-2`、`#cover`）即可切换步骤；页面会 `history.replaceState` 同步 hash，不污染后退栈。

### 页内控件（默认显示）

- 顶部：步骤 tab（封面 / 1…6）、`‹` 上一步、`暂停/播放`、`重播`、`›` 下一步、`连播：开/关`、无动效徽标（reduce 时出现）。
- 底部：当前段名称、时间轴（可拖动 0 → dur）、`当前秒 / 总秒`。
- 无动效模式下「暂停/播放」禁用，切步骤只显示该段的示意静帧（各自 `rest` 秒）。

## 4. 接入方式 B：父页面用 postMessage 控制 iframe

`tutorial.html` 加载完成后向 `parent` 发送 `{ type: 'deploy-tutorial:ready', steps: 7 }`，之后每次状态变化发送：

```js
{ type: 'deploy-tutorial:state', step, key, t, dur, playing, reduce, chain, bare, reason? }
```

父页面发消息（`iframe.contentWindow.postMessage(msg, origin)`）：

```js
// 切到第 4 步
iframe.contentWindow.postMessage({ type: 'deploy-tutorial', action: 'step', step: 4 }, '*');
// 切到某段 key
iframe.contentWindow.postMessage({ type: 'deploy-tutorial', action: 'step', step: 'step-5-deploy' }, '*');
// 控制
iframe.contentWindow.postMessage({ type: 'deploy-tutorial', action: 'play' }, '*');
iframe.contentWindow.postMessage({ type: 'deploy-tutorial', action: 'pause' }, '*');
iframe.contentWindow.postMessage({ type: 'deploy-tutorial', action: 'toggle' }, '*');
iframe.contentWindow.postMessage({ type: 'deploy-tutorial', action: 'replay' }, '*');
iframe.contentWindow.postMessage({ type: 'deploy-tutorial', action: 'next' }, '*');
iframe.contentWindow.postMessage({ type: 'deploy-tutorial', action: 'prev' }, '*');
iframe.contentWindow.postMessage({ type: 'deploy-tutorial', action: 'chain', value: true }, '*');
iframe.contentWindow.postMessage({ type: 'deploy-tutorial', action: 'motion', value: 'off' }, '*'); // 'on' 恢复
```

同源调用可直接用页面内的 JS API（`iframe.contentWindow.DeployTutorial`）：

```js
const T = iframe.contentWindow.DeployTutorial;
T.setStep(4); T.pause(); T.play(); T.replay(); T.next(); T.prev();
T.setChain(true); T.setMotion('off');
T.state();    // { step, key, t, dur, playing, reduce, chain }
T.segments;   // [{ key, label, title, dur, rest }, ...]
```

> `postMessage` 的目标 origin 建议按你的域名收紧（源码里是 `'*'`，方便跨域预览）；如需收紧可改 `tutorial.html` 里 `post()` 的第二参。

## 5. 接入方式 C：直接引用 SVG 文件

不想用 iframe 的话，每段 SVG 都是自包含的单文件（CSS 动画 + 内嵌渐变/滤镜，无外链）：

```html
<img src="/static/deploy-tutorial/step-4-check.svg" alt="步骤 4：检查环境" width="960" height="640" style="width:100%;height:auto;border-radius:12px">
```

- 在 `<img>` / `<object>` 中会自动循环播放（CSS 动画在 SVG 图像内运行），但**无法从外部暂停/定位**；需要可控播放请用 iframe（方式 A/B）或直接内联 SVG 后用 `svg.getAnimations({subtree:true})` 设 `currentTime`（参考 `tutorial.html` 的 `animsOf / render`）。
- 各段 SVG 的动画时长即 `manifest.json` 里的 `dur`，`rest` 是建议的静帧时刻（无动效版用）。
- 每段 SVG 内部各含一个 `@media (prefers-reduced-motion: reduce)` 规则：系统开启减少动态时，自动冻结在 `rest` 秒的示意帧。

## 6. 无动效版（prefers-reduced-motion）

- 每段 SVG 内嵌媒体查询：`@media (prefers-reduced-motion: reduce){svg *{animation-delay:-<rest>s !important;animation-play-state:paused !important}}` → 直接 `<img>` 引用也会自动静帧。
- `tutorial.html` 启动时读取 `matchMedia('(prefers-reduced-motion: reduce)')`：命中则默认静帧（显示「无动效 · 静帧」徽标，暂停按钮禁用），仍可用 tab / `?step=` 切换步骤；系统偏好变化时实时响应。
- 可用 `?motion=off` 或 `postMessage({action:'motion', value:'off'})` 强制静帧；`?motion=on` 强制动效。

## 7. 路径与相对引用约定

- 包内所有引用都是**同目录相对引用**：`tutorial.html` 自身内联了 7 段 SVG（避免 file:// 或 sandbox 下的跨文件问题），同目录的 `*.svg` 供 `<img>` 直达或 CDN 单独缓存。
- 部署到任意子路径（如 `/static/deploy-tutorial/`）均可，无需改任何路径；`manifest.json` 里的 `file` 字段也是同目录文件名。
- 若只想要画面不带控制条：在 iframe 地址后加 `?controls=0`（或 `?bare=1`），然后用 `postMessage` 驱动步骤。
- 文件命名稳定：`cover.svg`、`step-1-open.svg`、`step-2-mode.svg`、`step-3-options.svg`、`step-4-check.svg`、`step-5-deploy.svg`、`step-6-done.svg`、`tutorial.html`、`manifest.json`、`README.md`。

## 8. 兼容性

- 依赖 `Element.getAnimations()`（Chrome/Edge 84+、Safari 13.1+、Firefox 75+）与 CSS `aspect-ratio`、inline SVG 内的 CSS 动画。
- 字体优先 `Segoe UI` / `Microsoft YaHei UI`（Windows 自带）；macOS / Linux 会回退到 `PingFang SC` / 系统无衬线，排版宽度可能略变但不影响画幅。
- 生成脚本：`~/.capy/work/deploy-tutorial/`（`film.mjs` 指针/镜头、`scenes.mjs` 场景文案、`make.mjs` 生成 SVG、`export.mjs` 生成本目录）。版本 v2.1（单指针修正已包含）。
