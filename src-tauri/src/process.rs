//! 服务启停状态机：对齐现役版 src/main/processManager.ts 的关键语义
//!   - 状态取值 idle / starting / running / stopping / error（渲染层直接映射卡片颜色）
//!   - 主服务器经 PTY 直连 `node`（解析 server/package.json 的 start 脚本，解析不了回退
//!     `cmd.exe /c npm start`），cwd = server/
//!   - 市场服务直接 spawn release 二进制，缺失时给出可操作提示
//!   - 停止统一走 `taskkill /PID <pid> /T /F`（等价现役版 killOwned）
use crate::env;
use crate::health;
use crate::pty::PtySpec;
#[cfg(windows)]
use crate::win32::{CREATE_NEW_PROCESS_GROUP, DETACHED_PROCESS};
use crate::AppState;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};

pub const MAIN_SERVER: &str = "mainServer";
pub const MARKET_SERVER: &str = "marketServer";
pub const CLIENT: &str = "client";

/// 方案 B 预热的互斥标志：同一时刻只允许一个预热在跑。
static WARMUP_BUSY: AtomicBool = AtomicBool::new(false);

/// 预热状态（随 health:check 下发，界面轮询可见）。
#[derive(Debug, Clone, Serialize)]
pub struct WarmupInfo {
    /// idle / running / done / error
    pub state: String,
    pub message: String,
}

impl Default for WarmupInfo {
    fn default() -> Self {
        Self {
            state: "idle".to_string(),
            message: "未预热".to_string(),
        }
    }
}

/// 写预热状态并广播给界面（与 set_state 同一套 try_state + 事件口径）。
pub fn set_warmup(app: &AppHandle, info: WarmupInfo) {
    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(mut guard) = state.warmup.lock() {
            *guard = info;
        }
    }
    emit_services(app);
}

/// 预热状态快照（给 health:check 合并用）。
pub fn warmup_snapshot(app: &AppHandle) -> WarmupInfo {
    app.try_state::<AppState>()
        .and_then(|state| state.warmup.lock().ok().map(|guard| guard.clone()))
        .unwrap_or_default()
}

/// PTY 会话 id（与现役版一致：市场服务用 "market"）
fn session_id(service_id: &str) -> &'static str {
    match service_id {
        MAIN_SERVER => "mainServer",
        MARKET_SERVER => "market",
        _ => "client",
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ServiceInfo {
    pub id: String,
    pub name: String,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// 进程第一次被记录下来的时刻（毫秒时间戳）：运行时长由它算出来。
    /// 「端口已被外部占用、pid 为空」的那种运行中拿不到起点，回 null，界面画 "—"。
    /// 不 skip：让每张卡片的 JSON 形状恒定（省得结构比对时忽有忽无）
    #[serde(rename = "startedAt")]
    pub started_at: Option<u64>,
}

pub struct ServiceTable {
    inner: Mutex<BTreeMap<String, ServiceInfo>>,
}

impl Default for ServiceTable {
    fn default() -> Self {
        Self::new()
    }
}

impl ServiceTable {
    pub fn new() -> Self {
        let mut table = BTreeMap::new();
        for (id, name) in [
            (MAIN_SERVER, "主服务器"),
            (MARKET_SERVER, "市场服务"),
            (CLIENT, "游戏客户端"),
        ] {
            table.insert(
                id.to_string(),
                ServiceInfo {
                    id: id.to_string(),
                    name: name.to_string(),
                    state: "idle".to_string(),
                    pid: None,
                    message: None,
                    started_at: None,
                },
            );
        }
        Self {
            inner: Mutex::new(table),
        }
    }

    pub fn snapshot(&self) -> Vec<ServiceInfo> {
        match self.inner.lock() {
            Ok(guard) => guard.values().cloned().collect(),
            Err(_) => Vec::new(),
        }
    }

    pub fn state_of(&self, id: &str) -> String {
        self.inner
            .lock()
            .ok()
            .and_then(|guard| guard.get(id).map(|info| info.state.clone()))
            .unwrap_or_else(|| "idle".to_string())
    }

    /// 记录中的 PID（客户端是 DETACHED_PROCESS 直连启动，没有 PTY，只能从这里取）
    pub fn pid_of(&self, id: &str) -> Option<u32> {
        self.inner
            .lock()
            .ok()
            .and_then(|guard| guard.get(id).and_then(|info| info.pid))
    }

    pub fn message_of(&self, id: &str) -> Option<String> {
        self.inner
            .lock()
            .ok()
            .and_then(|guard| guard.get(id).and_then(|info| info.message.clone()))
    }

    /// 进程退出后清掉 PID，但保留 state/message（update 会一并覆盖 message，不能拿来复用）
    pub fn clear_pid(&self, id: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(info) = guard.get_mut(id) {
                info.pid = None;
            }
        }
    }

    fn update(&self, id: &str, state: &str, pid: Option<u32>, message: Option<String>) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(info) = guard.get_mut(id) {
                info.state = state.to_string();
                info.message = message;
                match pid {
                    Some(value) => {
                        // 记下「第一次拿到 pid」的那一刻：运行时长从这里起算。
                        // 同一个 pid 反复上报（starting → running）不能把起点往后推。
                        if info.pid != Some(value) {
                            info.started_at = Some(now_ms());
                        }
                        info.pid = Some(value);
                    }
                    None => {
                        if state == "idle" || state == "error" || state == "stopping" {
                            info.pid = None;
                            info.started_at = None;
                        }
                    }
                }
            }
        }
    }
}

/// 服务表 + 逐进程读数（CPU / 内存）。
///
/// `services:list` 与 `services:changed` 共用这一份：两个入口形状必须一致，
/// 否则收到事件的那一帧会把卡片上的读数抖成 "—"。
pub fn list_with_stats(state: &AppState) -> Vec<Value> {
    let snapshot = state.services.snapshot();
    let pids: Vec<u32> = snapshot.iter().filter_map(|info| info.pid).collect();
    let stats = match state.metrics.lock() {
        Ok(mut guard) => guard.process_stats(&pids),
        Err(_) => HashMap::new(),
    };

    snapshot
        .into_iter()
        .map(|info| {
            let mut value = serde_json::to_value(&info).unwrap_or(Value::Null);
            let stat = info.pid.and_then(|pid| stats.get(&pid));
            if let Some(object) = value.as_object_mut() {
                object.insert(
                    "cpuPercent".to_string(),
                    stat.and_then(|stat| stat.cpu_percent)
                        .map_or(Value::Null, |cpu| json!(cpu)),
                );
                object.insert(
                    "memMB".to_string(),
                    stat.map_or(Value::Null, |stat| json!(stat.mem_mb)),
                );
            }
            value
        })
        .collect()
}

fn emit_services(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        let list = list_with_stats(&state);
        let _ = app.emit("services:changed", json!([list]));
    }
}

fn set_state(app: &AppHandle, id: &str, state: &str, pid: Option<u32>, message: Option<String>) {
    if let Some(app_state) = app.try_state::<AppState>() {
        app_state.services.update(id, state, pid, message);
    }
    emit_services(app);
}

fn taskkill_tree(pid: u32) {
    // 输出丢弃而不是继承：taskkill 的提示是 CP936 的（L5 顺带发现），继承到父进程控制台
    // 会以 UTF-8 解读成乱码；而这段文字对用户没有任何价值（成功与否由状态机与 PID 探针判定）。
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags_no_window()
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}
fn taskkill_pid(pid: u32) {
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/F"])
        .creation_flags_no_window()
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}
/// taskkill /T 对 detached fork 派生的进程树杀不净（服务端 worker 用 detached+unref 脱离），
/// 用进程树快照兜底扫杀残留后代。
#[cfg(windows)]
fn sweep_descendants(root_pid: u32) {
    for _ in 0..2 {
        std::thread::sleep(std::time::Duration::from_millis(400));
        let survivors: Vec<u32> = crate::win32::descendants(root_pid)
            .iter()
            .filter(|entry| crate::win32::alive(entry.pid))
            .map(|entry| entry.pid)
            .collect();
        if survivors.is_empty() {
            return;
        }
        for pid in survivors {
            taskkill_pid(pid);
        }
    }
    std::thread::sleep(std::time::Duration::from_millis(300));
}
fn kill_tree_and_sweep(pid: u32) {
    taskkill_tree(pid);
    #[cfg(windows)]
    sweep_descendants(pid);
}

/// 只用于隐藏 taskkill 的控制台窗口（不改变进程创建语义）
trait NoWindow {
    fn creation_flags_no_window(&mut self) -> &mut Self;
}

impl NoWindow for Command {
    fn creation_flags_no_window(&mut self) -> &mut Self {
        #[cfg(windows)]
        {
            use crate::win32::CREATE_NO_WINDOW;
            use std::os::windows::process::CommandExt;
            self.creation_flags(CREATE_NO_WINDOW);
        }
        self
    }
}

pub fn stop_tree(app: &AppHandle, service_id: &str) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let tab = session_id(service_id);
    let mut pids: Vec<u32> = Vec::new();
    if let Some(pid) = state.pty.pid(tab) {
        pids.push(pid);
    }
    if let Some(pid) = state.services.pid_of(service_id) {
        if !pids.contains(&pid) {
            pids.push(pid);
        }
    }
    for pid in pids {
        kill_tree_and_sweep(pid);
    }
    state.pty.remove(tab);
}

/* ------------------------------ 启动 ------------------------------ */

pub async fn start_service(app: &AppHandle, service_id: &str) -> Result<Value, String> {
    match service_id {
        MAIN_SERVER => start_main_server(app).await,
        MARKET_SERVER => start_market_server(app).await,
        CLIENT => start_client(app, None).await,
        other => Err(format!("未知服务: {other}")),
    }
}

/* ------------------------------ 启动预算 ------------------------------ */

/// 主服务器启动的基价。
///
/// 现役 Electron 给的是 60s，但 2026-10-28 的实测是：**空模组**起服中位就要 51.8s，
/// 冷缓存首轮 66.4s —— 直接超出 60s，用户首启看到的是「已超出预算 · 仍在等待端口」，
/// 以为服务卡死了。慢的根因在服务端本体（不在模组），所以基价先给到 90s。
const MAIN_START_BASE_MS: u64 = 90_000;
/// 每个模组 loader 追加的预算：NODE_OPTIONS 里每个 `--require` 都是一次真实读盘 + 编译 + 执行
const MAIN_START_PER_LOADER_MS: u64 = 3_000;
/// 启动预算的硬上限：模组再多也不能无限等
const MAIN_START_MAX_MS: u64 = 180_000;
/// 启动进度的回写间隔（状态文案里的秒数靠它走字）
const START_PROGRESS_STEP_MS: u64 = 5_000;

/// 主服务器启动预算：60s 基价 + 每个模组 loader 3s，封顶 180s。
///
/// 为什么按 loader 数放大：20 个模组的 NODE_OPTIONS 就是 20 条 `--require`，
/// node 启动时要逐个读盘、编译、执行；写死 30s（现役版是 60s）在慢盘上会把
/// 「还在加载」误判成「启动超时」，然后把已经起来的服务杀掉。
fn main_start_budget_ms(loader_count: usize) -> u64 {
    MAIN_START_BASE_MS
        .saturating_add(MAIN_START_PER_LOADER_MS.saturating_mul(loader_count as u64))
        .min(MAIN_START_MAX_MS)
}

/// 启动中的状态文案，如 `启动中 45s / 120s · 正在加载 20 个模组…`。
///
/// 超预算之后换成「已超出预算 · 仍在等待端口」：进程还活着，只是慢，
/// 文案不能带失败口吻（此刻界面仍然是「启动中」）。
fn start_progress_message(
    elapsed_ms: u64,
    budget_ms: u64,
    loader_count: usize,
    over_budget: bool,
) -> String {
    let seconds = elapsed_ms / 1000;
    let budget = budget_ms / 1000;
    let loading = if loader_count > 0 {
        format!("正在加载 {loader_count} 个模组")
    } else {
        "正在启动服务端".to_string()
    };
    if over_budget {
        format!("启动中 {seconds}s · {loading} · 已超出 {budget}s 预算，仍在等待端口…")
    } else {
        format!("启动中 {seconds}s / {budget}s · {loading}…")
    }
}

/// 这次启动是否还归我们管：用户点了停止、或别的路径已经判过失败时，别再覆盖状态
fn is_starting(app: &AppHandle, service_id: &str) -> bool {
    app.try_state::<AppState>()
        .map(|state| state.services.state_of(service_id) == "starting")
        .unwrap_or(false)
}

/// 这次启动的结局是否还该由我们写。
///
/// 与 [`is_starting`] 的区别：`error` 也算「归我们」—— 进程退出时 `on_pty_exit`
/// （pty 退出线程）几乎总会抢先写下「异常退出（exit N）」，我们要用它更完整的
/// 退出码 + 日志末尾覆盖它；只有用户点停止（stopping / idle）才不该再插嘴。
fn start_outcome_owned(app: &AppHandle, service_id: &str) -> bool {
    match app.try_state::<AppState>() {
        Some(state) => matches!(
            state.services.state_of(service_id).as_str(),
            "starting" | "error"
        ),
        None => false,
    }
}

/// 「进程已退出」的出错前缀：带上 PTY 侧记到的退出码（拿不到就只报 PID）
fn exited_head(app: &AppHandle, service_id: &str, name: &str, pid: u32) -> String {
    let code = app
        .try_state::<AppState>()
        .and_then(|state| state.pty.last_exit_code(session_id(service_id)));
    match code {
        Some(code) => format!("{name}进程已退出（exit {code}）"),
        None => format!("{name}进程已退出（PID {pid}）"),
    }
}

/// 主服务器的失败原因：退出码 + 服务端日志末几行（node 的报错通常只留在这一份日志里）
fn main_server_exit_reason(app: &AppHandle, pid: u32, root: &Path) -> String {
    let head = exited_head(app, MAIN_SERVER, "主服务器", pid);
    let tail = server_log_tail(root, 3);
    if tail.is_empty() {
        head
    } else {
        format!("{head}，日志末尾：{}", tail.join(" | "))
    }
}

/// 服务端日志的末几行（复用 log:read 的候选路径解析；读不到就返回空，不编内容）
fn server_log_tail(root: &Path, count: usize) -> Vec<String> {
    let value = crate::log::read_server_log(root);
    let lines: Vec<String> = value
        .get("lines")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(shorten_line)
                .collect()
        })
        .unwrap_or_default();
    let start = lines.len().saturating_sub(count);
    lines[start..].to_vec()
}

/// 单行日志压到能塞进错误文案的长度（toast 装不下整段堆栈）
fn shorten_line(line: &str) -> String {
    const MAX_CHARS: usize = 160;
    if line.chars().count() <= MAX_CHARS {
        line.to_string()
    } else {
        line.chars().take(MAX_CHARS).collect::<String>() + "…"
    }
}

/// 主服务器崩溃时的「点名」：哪个模组、哪个文件把服务端打死的。
///
/// 为什么值得单独做：模组的代码跑在服务端进程里，**一个没接住的异常就足以让整个服务端退出**
/// （2026-11-02：某模组在定时器里读不到自己的 `data/ops.json`，一天打死两次，用户只看到
/// 「异常退出（exit 1）」，得自己去翻控制台才知道凶手是谁）。取不到证据就回 `None`，不编原因。
///
/// `not_before_ms` 是本轮服务的启动时刻：只认这一轮之后写下的报告，免得上一次的崩溃被重新翻出来
/// 顶在卡片上。
fn main_server_crash_cause(state: &AppState, not_before_ms: u64) -> Option<String> {
    let root = state.repo_root();
    crash_cause_from_report(&root, not_before_ms)
        .or_else(|| crash_cause_from_console(&state.runtime))
}

/// 取证一：node 自己的崩溃报告（`<root>/_local/logs/node-reports/`）。
///
/// 文件名固定是 `uncaught-exception-<dump 时刻 ms>-<pid>.json`，时刻就在名字里 —— 判新鲜度不用拆日期。
fn crash_cause_from_report(root: &Path, not_before_ms: u64) -> Option<String> {
    let dir = root.join("_local").join("logs").join("node-reports");
    let mut newest: Option<(u64, PathBuf)> = None;
    for entry in std::fs::read_dir(&dir).ok()?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(stamp) = name
            .strip_prefix("uncaught-exception-")
            .and_then(|rest| rest.split('-').next())
            .and_then(|value| value.parse::<u64>().ok())
        else {
            continue;
        };
        if not_before_ms > 0 && stamp < not_before_ms {
            continue;
        }
        if newest.as_ref().map(|(at, _)| stamp > *at).unwrap_or(true) {
            newest = Some((stamp, entry.path()));
        }
    }
    let (_, path) = newest?;
    let raw = std::fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()?;
    let stack = value.get("javascriptStack")?;
    let message = stack
        .get("errorProperties")
        .and_then(|props| props.get("message"))
        .and_then(Value::as_str)
        .or_else(|| stack.get("message").and_then(Value::as_str))?;
    let frames: Vec<&str> = stack
        .get("stack")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    Some(describe_crash(message, &frames))
}

/// 取证二：启动器自己的控制台存档（报告没写成时，堆栈也留在这一份里）。
///
/// 只看每个文件最后 200 行：崩溃永远落在尾部，整份读进来没必要。
fn crash_cause_from_console(runtime: &crate::runtime::RuntimePaths) -> Option<String> {
    let dir = crate::logarchive::group_dir(runtime, crate::logarchive::SERVER);
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in std::fs::read_dir(&dir).ok()?.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if newest
            .as_ref()
            .map(|(at, _)| modified > *at)
            .unwrap_or(true)
        {
            newest = Some((modified, entry.path()));
        }
    }
    let (_, path) = newest?;
    let text = std::fs::read_to_string(path).ok()?;
    let lines: Vec<&str> = text.lines().collect();
    let tail = &lines[lines.len().saturating_sub(200)..];
    let index = tail
        .iter()
        .rposition(|line| line.contains("uncaughtException"))?;
    let detail = tail[index]
        .split("detail=")
        .nth(1)
        .unwrap_or("")
        .to_string();
    let frames: Vec<&str> = tail[index + 1..]
        .iter()
        .take_while(|line| line.trim_start().starts_with("at "))
        .copied()
        .collect();
    let message = if detail.trim().is_empty() {
        frames.first().copied().unwrap_or("未捕获异常").to_string()
    } else {
        detail
    };
    Some(describe_crash(&message, &frames))
}

/// 从一帧堆栈里挖出「模组目录名 + 模组内文件:行:列」。
///
/// 帧形如 `at loadOpsConfig (E:\…\mods\<folder>\lib\…\x.js:86:32)`；
/// 括号里没有 `mods\` 的（`node:fs` 这类内置帧）一律跳过，不猜。
fn frame_place(frame: &str) -> Option<(String, String)> {
    let open = frame.find('(')?;
    let close = open + frame[open..].find(')')?;
    let inside = &frame[open + 1..close];
    let marker = inside.find("mods\\").or_else(|| inside.find("mods/"))?;
    let rest = inside[marker + 5..].replace('\\', "/");
    let mut parts = rest.splitn(2, '/');
    let folder = parts.next()?.to_string();
    if folder.is_empty() {
        return None;
    }
    Some((folder, parts.next().unwrap_or("").to_string()))
}

/// 把「错误信息 + 堆栈帧」压成一句能塞进卡片的话：优先点名模组与它在模组里的文件。
fn describe_crash(message: &str, frames: &[&str]) -> String {
    let short = shorten_line(message.trim());
    for frame in frames {
        if let Some((folder, file)) = frame_place(frame) {
            return if file.is_empty() {
                format!("被模组 {folder} 打死：{short}")
            } else {
                format!("被模组 {folder} 打死（{file}）：{short}")
            };
        }
    }
    short
}

/// 等主服务器端口就绪，每 [`START_PROGRESS_STEP_MS`] 回写一次进度。
///
/// 预算用尽但进程还活着 → 转成无限等（`over_budget`）：**到点不杀**。
/// 慢不是坏，服务真起来了就该让它跑完；只有进程退出才立刻失败。
async fn await_main_server_ready(
    app: &AppHandle,
    pid: u32,
    budget_ms: u64,
    loader_count: usize,
) -> health::PortWait {
    let started = std::time::Instant::now();
    let mut over_budget = false;
    loop {
        let elapsed = started.elapsed().as_millis() as u64;
        if is_starting(app, MAIN_SERVER) {
            set_state(
                app,
                MAIN_SERVER,
                "starting",
                Some(pid),
                Some(start_progress_message(
                    elapsed,
                    budget_ms,
                    loader_count,
                    over_budget,
                )),
            );
        }
        let slice = if over_budget {
            START_PROGRESS_STEP_MS
        } else {
            budget_ms
                .saturating_sub(elapsed)
                .clamp(1, START_PROGRESS_STEP_MS)
        };
        let outcome = health::wait_port_until(crate::config::DEFAULT_GAME_PORT, slice, 500, || {
            crate::win32::alive(pid)
        })
        .await;
        match outcome {
            health::PortWait::Ready | health::PortWait::Exited => return outcome,
            health::PortWait::Timeout if !over_budget && elapsed + slice >= budget_ms => {
                over_budget = true;
            }
            health::PortWait::Timeout => {}
        }
    }
}

/// 预算用完还在等（进程活着）时的兜底：留一个后台任务继续探端口。
///
/// 仪表盘本来就 2s 轮询 health:check，但那只决定卡片颜色；这里负责把状态从
/// starting 推到 running / error —— 进程真起来了就收尾，真死了才把原因写清楚。
fn spawn_main_server_watch(
    app: &AppHandle,
    pid: u32,
    root: PathBuf,
    budget_ms: u64,
    loader_count: usize,
) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let started = std::time::Instant::now();
        loop {
            if !is_starting(&app, MAIN_SERVER) {
                return;
            }
            let elapsed = budget_ms + started.elapsed().as_millis() as u64;
            set_state(
                &app,
                MAIN_SERVER,
                "starting",
                Some(pid),
                Some(start_progress_message(
                    elapsed,
                    budget_ms,
                    loader_count,
                    true,
                )),
            );
            match health::wait_port_until(
                crate::config::DEFAULT_GAME_PORT,
                START_PROGRESS_STEP_MS,
                500,
                || crate::win32::alive(pid),
            )
            .await
            {
                health::PortWait::Ready => {
                    if is_starting(&app, MAIN_SERVER) {
                        set_state(
                            &app,
                            MAIN_SERVER,
                            "running",
                            Some(pid),
                            Some(format!("运行中（PID {pid}）")),
                        );
                    }
                    return;
                }
                health::PortWait::Exited => {
                    if start_outcome_owned(&app, MAIN_SERVER) {
                        let reason = main_server_exit_reason(&app, pid, &root);
                        set_state(&app, MAIN_SERVER, "error", None, Some(reason));
                    }
                    return;
                }
                health::PortWait::Timeout => {}
            }
        }
    });
}

/// 方案 A：解析 `server/package.json` 的 `scripts.start`。若是 `node <入口> [参数]`
/// 就返回入口+参数（跳过 cmd + npm 两个外壳层直接 spawn node）；解析不出来返回 None，
/// 走 `cmd.exe /c npm start` 回退（非 node 入口、跨平台 env 包装、缺 package.json 等）。
fn resolve_server_start_invocation(server_dir: &Path) -> Option<Vec<String>> {
    let raw = std::fs::read_to_string(server_dir.join("package.json")).ok()?;
    let payload: Value = serde_json::from_str(&raw).ok()?;
    let script = payload.pointer("/scripts/start")?.as_str()?;
    let mut args = split_start_script(script);
    if args.len() < 2 {
        return None;
    }
    let first = args[0].to_ascii_lowercase();
    if first != "node" && first != "node.exe" {
        return None;
    }
    args.remove(0);
    Some(args)
}

/// 按空格切 start 脚本，双引号内的空格不切（对齐 npm 的引号解析习惯）。
fn split_start_script(script: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    for ch in script.chars() {
        match ch {
            '"' => quoted = !quoted,
            ' ' if !quoted => {
                if !current.is_empty() {
                    args.push(std::mem::take(&mut current));
                }
            }
            _ => current.push(ch),
        }
    }
    if !current.is_empty() {
        args.push(current);
    }
    args
}

async fn start_main_server(app: &AppHandle) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let root = state.repo_root();
    let server_dir = root.join("server");

    // 端口取 config 里的单一声明（现役版这几处都是字面量 26000）
    let port = crate::config::DEFAULT_GAME_PORT;
    if health::tcp_alive(port).await {
        crate::logarchive::mark_external(&state.runtime, crate::logarchive::SERVER, port);
        set_state(
            app,
            MAIN_SERVER,
            "running",
            None,
            Some(format!("端口 {port} 已监听（外部已启动）")),
        );
        return Ok(json!({ "ok": true, "reason": "already-running" }));
    }
    if !server_dir.join("autostart.js").exists() && !server_dir.join("package.json").exists() {
        let message = format!("服务端目录不完整：{}", server_dir.to_string_lossy());
        set_state(app, MAIN_SERVER, "error", None, Some(message.clone()));
        return Err(message);
    }

    let db_root = root.join("_local").join("gameStore");
    let mut env_vars = vec![
        (
            "EVEJS_LOCAL_DATABASE_ROOT".to_string(),
            db_root.to_string_lossy().to_string(),
        ),
        (
            "EVEJS_GAMESTORE_DATA_DIR".to_string(),
            db_root.join("data").to_string_lossy().to_string(),
        ),
        ("EVEJS_PROXY_LOCAL_INTERCEPT".to_string(), "1".to_string()),
    ];
    // R2：Node 的编译缓存（NODE_COMPILE_CACHE）。
    //
    // 服务端会 fork 出 10 个 worker，`NODE_OPTIONS` 被逐层继承 —— 没有这个缓存时，
    // **每个进程**都要把服务端 + 全部模组的模块重新编译一遍（同一份代码编译 11 次）。
    // 有了它，编译产物落到磁盘，第二次进程（以及下次启动）直接复用。
    // Node ≥ 22.1 支持；更低版本会静默忽略这个环境变量，无害。
    let compile_cache = state.runtime.cache.join("node-compile");
    let _ = std::fs::create_dir_all(&compile_cache);
    env_vars.push((
        "NODE_COMPILE_CACHE".to_string(),
        compile_cache.to_string_lossy().to_string(),
    ));
    // 模组 loader：通过 NODE_OPTIONS=--require 注入，服务端文件零改动。
    // 注意 NODE_OPTIONS 的解析规则：反斜杠会被当转义符吃掉，且按空格分词，
    // 所以路径必须转成正斜杠并加双引号（已实测验证；plan_loaders 保证斜杠方向）。
    // 注入个数同时决定启动预算：每个 loader 都要读盘 + 编译 + 执行。
    let loader = mods_loader_injection(&root, &state.runtime);
    if let Some(options) = &loader.node_options {
        env_vars.push(("NODE_OPTIONS".to_string(), options.clone()));
    }
    // 静态数据热重载 host：请求目录交给注入进去的 host.js（它自己从 boot.json 认本轮启动）
    if loader.hotreload {
        env_vars.push((
            "EVEJS_HOTRELOAD_DIR".to_string(),
            crate::hotreload::env_dir(&state.runtime),
        ));
    }
    // 方案 D：清单与报告都走文件；`EVEJS_MODS_ROOT` 让总线把相对 target 解析到仓库根
    if let Some(plan_file) = &loader.plan_file {
        let _ = std::fs::create_dir_all(&state.runtime.logs);
        env_vars.push((
            "EVEJS_MODS_PLAN".to_string(),
            plan_file.to_string_lossy().to_string(),
        ));
        env_vars.push((
            "EVEJS_MODS_ROOT".to_string(),
            root.to_string_lossy().to_string(),
        ));
        env_vars.push((
            "EVEJS_MODS_REPORT".to_string(),
            state
                .runtime
                .logs
                .join(MOD_REPORT_FILE)
                .to_string_lossy()
                .to_string(),
        ));
    }
    // 启动器许可（grant）：向模组证明「本进程是由官方启动器拉起的」。
    //
    // 三条约束，细节见 `crate::launcher_grant` 的模块注释：
    //   - **只读本地缓存、不联网**：它就在起服务端的路径上，绝不能把游戏启动卡在许可上；
    //   - **拿不到就什么都不发**：让模组按自己的姿态降级，而不是让启动器去猜或去拦；
    //   - **降级阀门的值必须是签名令牌**：裸字符串等于给竞品开门（实测可复现）。
    env_vars.push((
        "EVEJS_LAUNCHER_ID".to_string(),
        crate::launcher_grant::LAUNCHER_ID.to_string(),
    ));
    if let Some(grant) = crate::launcher_grant::grant_env(&state.runtime) {
        env_vars.push(("EVEJS_LAUNCHER_GRANT".to_string(), grant));
    }

    let direct = resolve_server_start_invocation(&server_dir);
    set_state(
        app,
        MAIN_SERVER,
        "starting",
        None,
        Some(match &direct {
            Some(_) => "启动 node（server/，跳过 cmd/npm）…".to_string(),
            None => "启动 npm start（server/）…".to_string(),
        }),
    );
    let budget_ms = main_start_budget_ms(loader.count);
    let mut attempt = 0u8;
    loop {
        attempt += 1;
        // 进程本身拉不起来是确定性问题（缺 node 等），直接报错；启动中途退出才值得重试。
        let pid =
            spawn_main_server_process(state.inner(), app, &server_dir, &direct, env_vars.clone())?;
        let outcome = await_main_server_ready(app, pid, budget_ms, loader.count).await;
        match outcome {
            health::PortWait::Ready if is_starting(app, MAIN_SERVER) => {
                set_state(
                    app,
                    MAIN_SERVER,
                    "running",
                    Some(pid),
                    Some(format!("运行中（PID {pid}）")),
                );
                return Ok(json!({ "ok": true, "reason": "ok", "pid": pid }));
            }
            health::PortWait::Exited if start_outcome_owned(app, MAIN_SERVER) && attempt < 2 => {
                // 端口就绪前进程退出：多为模组加载期把服务端内部调度预算（如 10s）耗穿的
                // 瞬时失败。首轮已把编译缓存与文件缓存写热，自动重试一次通常能过。
                set_state(
                    app,
                    MAIN_SERVER,
                    "starting",
                    None,
                    Some("启动失败，正在自动重试一次…".to_string()),
                );
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                continue;
            }
            health::PortWait::Exited if start_outcome_owned(app, MAIN_SERVER) => {
                let reason = main_server_exit_reason(app, pid, &root);
                set_state(app, MAIN_SERVER, "error", None, Some(reason.clone()));
                return Err(reason);
            }
            health::PortWait::Timeout => {
                // 慢 ≠ 坏：预算用尽但进程还活着，不杀也不报错，交后台继续等端口
                set_state(
                    app,
                    MAIN_SERVER,
                    "starting",
                    Some(pid),
                    Some(start_progress_message(
                        budget_ms,
                        budget_ms,
                        loader.count,
                        true,
                    )),
                );
                spawn_main_server_watch(app, pid, root.clone(), budget_ms, loader.count);
                return Ok(json!({ "ok": true, "reason": "still-starting", "pid": pid }));
            }
            // Ready / Exited 但状态已被别的路径（用户点停止）改掉：不覆盖，也不算失败
            _ => return Ok(json!({ "ok": true, "reason": "state-changed", "pid": pid })),
        }
    }
}

/// 拉起主服务器进程：能直连 node 就直连，直连连进程都起不来（如 PATH 缺 node）再回退 npm。
fn spawn_main_server_process(
    state: &AppState,
    app: &AppHandle,
    server_dir: &Path,
    direct: &Option<Vec<String>>,
    env_vars: Vec<(String, String)>,
) -> Result<u32, String> {
    match state.pty.spawn(
        app,
        session_id(MAIN_SERVER),
        match direct {
            Some(args) => PtySpec::new("node", server_dir).args(args.clone()),
            None => PtySpec::new("cmd.exe", server_dir)
                .args(vec!["/c".to_string(), "npm start".to_string()]),
        }
        .env(env_vars.clone())
        .log(archive_log_path(state, crate::logarchive::SERVER)),
    ) {
        Ok(pid) => Ok(pid),
        Err(_err) if direct.is_some() => state.pty.spawn(
            app,
            session_id(MAIN_SERVER),
            PtySpec::new("cmd.exe", server_dir)
                .args(vec!["/c".to_string(), "npm start".to_string()])
                .env(env_vars)
                .log(archive_log_path(state, crate::logarchive::SERVER)),
        ),
        Err(err) => Err(err),
    }
}

/// PTY 会话退出 → 崩溃 / 退出处理（对齐现役版 `pty.onExit(...)` 注册的回调）。
///
/// 只在「本以为它在运行」时判崩溃：手动停止会先把状态置成 `stopping`，
/// 启动失败另有自己的错误路径，都不该被这里覆盖成「异常退出」。
pub fn on_pty_exit(app: &AppHandle, tab_id: &str, code: i64) {
    let (service_id, base) = match tab_id {
        "mainServer" => (MAIN_SERVER, format!("主服务器异常退出（exit {code}）")),
        "market" => (MARKET_SERVER, format!("市场服务异常退出（exit {code}）")),
        "client" => (CLIENT, format!("客户端已退出（exit {code}）")),
        _ => return,
    };
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let current = state.services.state_of(service_id);
    if current == "running" || current == "starting" {
        // 主服务器崩溃时点名凶手：模组代码跑在服务端进程里，一个没接住的异常就能整死服务端。
        // 只认本轮启动之后写下的证据 —— 上一次的崩溃不能被重新翻出来顶在卡片上。
        let message = if service_id == MAIN_SERVER {
            let started = state
                .services
                .snapshot()
                .into_iter()
                .find(|info| info.id == MAIN_SERVER)
                .and_then(|info| info.started_at)
                .unwrap_or(0);
            match main_server_crash_cause(&state, started) {
                Some(cause) => format!("{base}：{cause}"),
                None => base,
            }
        } else {
            base
        };
        // pid 传 None：update 会在 error 状态下清掉它（等价现役版 `r.ownedPid = undefined`）
        set_state(app, service_id, "error", None, Some(message));
    }
}
/// 模组 loader 的注入结果。
///
/// 为什么要连着个数一起给：启动预算按 loader 数放大（见 [`main_start_budget_ms`]），
/// 而 `plan_loaders` 已经算过一遍了，再读一次盘纯属浪费。
struct LoaderInjection {
    /// 要注入的 `NODE_OPTIONS`（没有模组时为 None）
    node_options: Option<String>,
    /// 实际注入的 loader 个数
    count: usize,
    /// 模组清单文件（`EVEJS_MODS_PLAN`）。
    /// 只有走方案 D 的总线注入时才有；退回「每个 loader 一条 --require」时是 None。
    plan_file: Option<PathBuf>,
    /// 这一轮有没有把静态数据热重载 host 注进去（决定要不要给 EVEJS_HOTRELOAD_DIR）
    hotreload: bool,
}

/// 启动器自带的注入总线（方案 D）：独占唯一的 `Module.prototype._compile` 钩子，
/// 模组改成向 `globalThis.__evejsMods` 声明「改哪个文件、加什么」，不再各自挂钩子。
/// 源文件在编译期嵌进二进制，随包分发，不落在模组目录里。
pub(crate) const MOD_HOST_JS: &str = include_str!("mods/mod_host.js");
/// 总线与清单落在 `_launcher/mods/` 下的文件名
const MOD_HOST_FILE: &str = "mod-host.js";
const MOD_PLAN_FILE: &str = "mod-plan.json";
/// 总线写出的加载报告（落在 `_launcher/logs/`）
pub const MOD_REPORT_FILE: &str = "mod-load-report.json";

/// 把「注入总线」与「模组清单」写进 `_launcher/mods/`，返回 `(host, 清单)`。
///
/// 清单走文件而不是 `NODE_OPTIONS`：那边的分词/转义规则连中文目录名都过不去
/// （模组目录叫「自动挖矿」时 `--require` 直接失效），70 个模组还会变成 70 条 `--require`。
fn write_mod_bus(
    root: &Path,
    runtime: &crate::runtime::RuntimePaths,
    paths: &[String],
) -> std::io::Result<(PathBuf, PathBuf)> {
    let dir = runtime.root.join("mods");
    std::fs::create_dir_all(&dir)?;
    let host = dir.join(MOD_HOST_FILE);
    std::fs::write(&host, MOD_HOST_JS)?;
    let plan = dir.join(MOD_PLAN_FILE);
    let payload = json!({
        "schemaVersion": 1,
        "api": 1,
        "root": root.to_string_lossy().replace('\\', "/"),
        "loaders": paths,
        "generatedAt": crate::mods::pkg::epoch_ms() as u64,
    });
    let text = serde_json::to_string_pretty(&payload).unwrap_or_default();
    std::fs::write(&plan, format!("{text}\n"))?;
    Ok((host, plan))
}

/// `--require "<路径>"`：NODE_OPTIONS 按空格分词、且把反斜杠当转义符吃掉，
/// 所以路径必须转成正斜杠并加双引号（已实测）。
fn require_arg(path: &Path) -> String {
    format!(
        "--require \"{}\"",
        path.to_string_lossy().replace('\\', "/")
    )
}

/// 计算要注入主服务器的 `NODE_OPTIONS`，一共两条：
///   1. 模组注入总线（方案 D）：有模组时写 `_launcher/mods/mod-host.js`，清单交给 `EVEJS_MODS_PLAN`；
///      写盘失败退回「每个 loader 一条 `--require`」的老写法 —— 注入不能因为临时目录
///      写不进去就整个失效。
///   2. 静态数据热重载 host（[`crate::hotreload`]）：与模组无关，零模组时也要注入，
///      否则「改 JSON 不重启」这个功能在干净服务端上直接不可用。顺序必须在总线之后：
///      总线要独占 `Module.prototype._compile` 钩子。
///
/// 两条都装不上时 `node_options` 是 None（老行为：不设 NODE_OPTIONS）。
///
/// 现役版还会把「注入了几个 loader / 跳过了哪个模组」写进启动器日志，
/// Rust 侧暂时只做注入（没有启动器日志写入通道），跳过理由仍可从 `mods:plan` 读到。
fn mods_loader_injection(root: &Path, runtime: &crate::runtime::RuntimePaths) -> LoaderInjection {
    let plan = crate::mods::plan::plan_loaders(root, runtime);
    let paths: Vec<String> = plan
        .get("paths")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let inherited = std::env::var("NODE_OPTIONS").unwrap_or_default();
    let join = |args: &str| {
        [inherited.as_str(), args]
            .into_iter()
            .filter(|part| !part.trim().is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    };
    let mut args: Vec<String> = Vec::new();
    let mut plan_file = None;
    if !paths.is_empty() {
        match write_mod_bus(root, runtime, &paths) {
            Ok((host, written_plan)) => {
                args.push(require_arg(&host));
                plan_file = Some(written_plan);
            }
            Err(_) => {
                for path in &paths {
                    args.push(format!("--require \"{path}\""));
                }
            }
        }
    }
    let hotreload_arg = crate::hotreload::prepare(runtime, root);
    let hotreload = hotreload_arg.is_some();
    if let Some(arg) = hotreload_arg {
        args.push(arg);
    }
    if let Some(arg) = crate::hotreload::prepare_lottery(runtime, root) {
        args.push(arg);
    }
    let node_options = if args.is_empty() {
        None
    } else {
        Some(join(&args.join(" ")))
    };
    LoaderInjection {
        node_options,
        count: paths.len(),
        plan_file,
        hotreload,
    }
}

async fn start_market_server(app: &AppHandle) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let root = state.repo_root();

    let port = crate::config::DEFAULT_MARKET_PORT;
    if health::tcp_alive(port).await {
        // 外部已经起着了：抓不到它的输出，但这一轮也要在存档列表里留个说明
        crate::logarchive::mark_external(&state.runtime, crate::logarchive::MARKET, port);
        set_state(
            app,
            MARKET_SERVER,
            "running",
            None,
            Some(format!("端口 {port} 已监听（外部已启动）")),
        );
        return Ok(json!({ "ok": true, "reason": "already-running" }));
    }

    let exe = env::market_binary(&root);
    if !exe.is_file() {
        let message = "release 二进制缺失，请先构建（cargo build --release）".to_string();
        set_state(app, MARKET_SERVER, "error", None, Some(message.clone()));
        return Err(message);
    }

    set_state(
        app,
        MARKET_SERVER,
        "starting",
        None,
        Some("启动 market-server.exe …".to_string()),
    );
    let market_dir = env::market_working_dir(&root);
    let pid = state.pty.spawn(
        app,
        session_id(MARKET_SERVER),
        PtySpec::new(&exe.to_string_lossy(), &market_dir)
            .log(archive_log_path(state.inner(), crate::logarchive::MARKET)),
    )?;
    set_state(
        app,
        MARKET_SERVER,
        "starting",
        Some(pid),
        Some(format!("已启动（PID {pid}），等待 {port} 端口…")),
    );

    // 市场服务是独立 exe，30s 够它监听（现役版也是 30s）；这里多的是「早死早报」：
    // 进程退出就立刻失败，不再空等满 30s 才说一句笼统的「启动超时」。
    let outcome = health::wait_port_until(port, 30_000, 500, || crate::win32::alive(pid)).await;
    if outcome == health::PortWait::Ready {
        set_state(
            app,
            MARKET_SERVER,
            "running",
            Some(pid),
            Some(format!("运行中（PID {pid}）")),
        );
        Ok(json!({ "ok": true, "reason": "ok", "pid": pid }))
    } else {
        // 先取退出码再收树：stop_tree 会顺手清掉 PTY 里记的那一份
        let message = if outcome == health::PortWait::Exited {
            exited_head(app, MARKET_SERVER, "市场服务", pid)
        } else {
            format!("启动超时：{port} 未在 30s 内监听")
        };
        stop_tree(app, MARKET_SERVER);
        set_state(app, MARKET_SERVER, "error", None, Some(message.clone()));
        Err(message)
    }
}

/// 停止服务：对齐现役版 stopService —— 先向 PTY 发 Ctrl+C 优雅退出，
/// 等 3s 仍存活则 `taskkill /T /F` 收尾；外部启动的进程不接管。
pub async fn stop_service(app: &AppHandle, service_id: &str) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let id = match service_id {
        MAIN_SERVER | MARKET_SERVER | CLIENT => service_id,
        other => return Err(format!("未知服务: {other}")),
    };
    let name = match id {
        MAIN_SERVER => "主服务器",
        MARKET_SERVER => "市场服务",
        _ => "游戏客户端",
    };

    let current = state.services.state_of(id);
    if current == "idle" {
        return Ok(json!({ "ok": true, "reason": format!("{name} 未运行") }));
    }
    if current == "stopping" {
        return Ok(json!({ "ok": true, "reason": format!("{name} 正在停止") }));
    }

    // 外部启动的进程（没有 PID 记录）：只改状态，不越权杀
    let owned = state.pty.pid(session_id(id)).is_some() || state.services.pid_of(id).is_some();
    if !owned && (current == "running" || current == "starting") {
        set_state(
            app,
            id,
            "idle",
            None,
            Some("外部进程，未接管停止".to_string()),
        );
        return Ok(json!({ "ok": true, "reason": "external, not owned" }));
    }

    set_state(app, id, "stopping", None, Some("正在停止…".to_string()));
    if id != CLIENT {
        let _ = state
            .pty
            .write(session_id(id), crate::pty::TerminalInput::new("\u{3}"));
        tokio::time::sleep(std::time::Duration::from_millis(3_000)).await;
    }
    stop_tree(app, id);
    set_state(app, id, "idle", None, Some("已停止".to_string()));
    // 方案 B：所有服务都停下后，趁空闲把编译缓存写热，下次启动更快。
    if !is_any_running(app) {
        schedule_warmup(app);
    }
    Ok(json!({ "ok": true, "reason": "已停止" }))
}

pub async fn restart_service(app: &AppHandle, service_id: &str) -> Result<Value, String> {
    stop_service(app, service_id).await?;
    // stop_tree 是异步收尾，端口不一定立刻释放；不等就 start，会把自己还没退干净的进程
    // 当成「外部已启动」(already-running)，用户看到的就是重启没反应。
    let port = match service_id {
        MAIN_SERVER => crate::config::DEFAULT_GAME_PORT,
        MARKET_SERVER => crate::config::DEFAULT_MARKET_PORT,
        _ => 0,
    };
    if port != 0 {
        let mut released = !crate::health::tcp_alive(port).await;
        for _ in 0..30 {
            if released {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            released = !crate::health::tcp_alive(port).await;
        }
        // 等不到端口释放就别 start：start 会把旧进程当成「外部已启动」，
        // 结果是重启没反应、还丢掉 pid 管理。明确报错让用户知道。
        if !released {
            let reason = format!("端口 {port} 在 6 秒内仍被占用，已取消重启");
            set_state(app, service_id, "error", None, Some(reason.clone()));
            return Err(reason);
        }
    }
    start_service(app, service_id).await
}

/// 一键启动：主服务器失败即中止；市场服务受设置项 startMarket 控制（对齐现役版 engageStart）
pub async fn engage_start(app: &AppHandle) -> Value {
    let settings = read_setting_bool(app, "startMarket", true);
    // 方案 C：主服务与市场服务并发拉起（市场是原生 exe，秒级就绪，串行只是白等）。
    let market_fut = async move {
        if settings {
            start_service(app, MARKET_SERVER).await
        } else {
            set_state(
                app,
                MARKET_SERVER,
                "idle",
                None,
                Some("已跳过（启动选项关闭）".to_string()),
            );
            Ok(json!({ "ok": true, "reason": "skipped" }))
        }
    };
    let (main, market) = tokio::join!(start_service(app, MAIN_SERVER), market_fut);
    let main = action_of(main);
    if main["ok"] != json!(true) {
        // 主服务失败即中止：把刚并发拉起的市场服务收掉（外部已运行 / 已跳过的不碰）。
        if let Ok(market) = market {
            if market["reason"] == json!("ok") {
                let _ = stop_service(app, MARKET_SERVER).await;
            }
        }
        return main;
    }
    set_state(
        app,
        CLIENT,
        "idle",
        None,
        Some("客户端由登录入口单独启动".to_string()),
    );
    json!({ "ok": true, "reason": "启动序列完成" })
}

pub async fn engage_stop(app: &AppHandle) -> Value {
    let results = tokio::join!(
        stop_service(app, MAIN_SERVER),
        stop_service(app, MARKET_SERVER),
        stop_service(app, CLIENT)
    );
    for result in [results.0, results.1, results.2] {
        if let Err(reason) = result {
            return json!({ "ok": false, "reason": reason });
        }
    }
    json!({ "ok": true, "reason": "已全部停止" })
}

/// 现役版失败时返回 ServiceActionResult 而不是抛异常
fn action_of(result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => value,
        Err(reason) => json!({ "ok": false, "reason": reason }),
    }
}

/// 读取启动器设置里的布尔项（settings:set 写入 launcher-settings.json）
fn read_setting_bool(app: &AppHandle, key: &str, fallback: bool) -> bool {
    let Some(state) = app.try_state::<AppState>() else {
        return fallback;
    };
    crate::config::read_settings(&state.runtime.settings_file())
        .get(key)
        .and_then(|value| value.as_bool())
        .unwrap_or(fallback)
}

/* ------------------------------ 客户端直连启动 ------------------------------ */

/// 客户端自动登录参数（对齐现役版 `ClientLoginOpts`）
#[derive(Debug, Clone, Default)]
pub struct ClientLogin {
    pub user: String,
    pub password: String,
    /// 目标角色 ID（客户端 `/autoSelectCharacter:` 参数，直达该角色）
    pub character_id: Option<String>,
}

/// 客户端早期崩溃观察窗口（现役版同款 6000ms）
const CLIENT_WATCH_MS: u64 = 6_000;
/// 客户端输出日志目录名（现役版 launcherRuntimeRoot()/logs/client）
const CLIENT_LOG_SUBDIR: &str = "client";
fn is_switch_on(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

/// tq 同级的 ResFiles 资源缓存目录（等价 Play.bat 的 :ResolveClientResourceCache）
fn resolve_client_res_files(client_path: &str) -> Option<String> {
    let parent = Path::new(client_path).parent()?;
    let res_files = parent.join("ResFiles");
    res_files
        .exists()
        .then(|| res_files.to_string_lossy().to_string())
}

/// 复刻 Play.bat 的 :ApplyClientNetworkPolicy（代理 / Darkly 屏蔽 / Sentry 关闭 / 本地 CA）
fn apply_client_network_policy(env: &mut BTreeMap<String, String>, proxy_url: &str, ca_pem: &str) {
    let trimmed = proxy_url.trim();
    let proxy = if trimmed.is_empty() {
        // D1（2026-10-28）：端口不再写字面量，跟 config.rs 的单一声明走
        format!("http://127.0.0.1:{}/", crate::config::DEFAULT_GATEWAY_PORT)
    } else {
        trimmed.to_string()
    };
    const DARKLY: [&str; 12] = [
        "launchdarkly.com",
        ".launchdarkly.com",
        "clientstream.launchdarkly.com",
        "events.launchdarkly.com",
        "mobile.launchdarkly.com",
        "app.launchdarkly.com",
        "sdk.launchdarkly.com",
        "stream.launchdarkly.com",
        "launchdarkly.us",
        ".launchdarkly.us",
        "launchdarkly.eu",
        ".launchdarkly.eu",
    ];
    const BLOCKED_PREFIX: &str =
        "api.ipify.org,sentry.io,.sentry.io,google-analytics.com,.google-analytics.com,";

    let mut blocked = String::from(BLOCKED_PREFIX);
    blocked.push_str(&DARKLY.join(","));

    env.insert("EVEJS_PROXY_URL".to_string(), proxy.clone());
    env.insert("EVEJS_PROXY_LOCAL_INTERCEPT".to_string(), "1".to_string());
    env.insert(
        "EVEJS_PROXY_UNHANDLED_HOST_POLICY".to_string(),
        "block".to_string(),
    );
    env.insert("EVEJS_PROXY_BLOCKED_HOSTS".to_string(), blocked);
    for key in [
        "http_proxy",
        "https_proxy",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "all_proxy",
        "ALL_PROXY",
    ] {
        env.insert(key.to_string(), proxy.clone());
    }
    let no_proxy = "127.0.0.1,localhost,::1";
    env.insert("EVEJS_NO_PROXY".to_string(), no_proxy.to_string());
    env.insert("no_proxy".to_string(), no_proxy.to_string());
    env.insert("NO_PROXY".to_string(), no_proxy.to_string());
    env.insert("EVE_CLIENT_SENTRY_DSN".to_string(), String::new());
    env.insert("SSL_CERT_DIR".to_string(), String::new());
    env.insert("LD_OFFLINE".to_string(), "true".to_string());
    env.insert("LAUNCHDARKLY_OFFLINE".to_string(), "true".to_string());
    env.insert("LAUNCHDARKLY_SEND_EVENTS".to_string(), "false".to_string());
    env.insert("LD_SEND_EVENTS".to_string(), "false".to_string());
    if !ca_pem.trim().is_empty() && Path::new(ca_pem).is_file() {
        env.insert("SSL_CERT_FILE".to_string(), ca_pem.to_string());
        env.insert("REQUESTS_CA_BUNDLE".to_string(), ca_pem.to_string());
        env.insert("CURL_CA_BUNDLE".to_string(), ca_pem.to_string());
    }
}

/// 跑 ClientSETUP 的 PowerShell 脚本（隐藏窗口、120s 超时、失败只取首行）
///
/// `pub(crate)`：`clientcert::ensure` 也用这个跑证书脚本（那是启动器唯一一处调它的地方）。
pub(crate) async fn run_client_setup_script(
    script: &Path,
    args: Vec<String>,
    extra_env: Vec<(String, String)>,
) -> Result<String, String> {
    // 发布包里的 ps1 可能 LF 无 BOM，中文系统下 PowerShell 5.1 按 GBK 读会解析失败。
    let _ = crate::ps_script::ensure_bom(script);
    let mut command = tokio::process::Command::new("powershell.exe");
    command
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(script)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in extra_env {
        command.env(key, value);
    }
    #[cfg(windows)]
    {
        use crate::win32::CREATE_NO_WINDOW;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    match tokio::time::timeout(std::time::Duration::from_secs(120), command.output()).await {
        Ok(Ok(output)) if output.status.success() => {
            Ok(String::from_utf8_lossy(&output.stdout).to_string())
        }
        Ok(Ok(output)) => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            let text = if stderr.trim().is_empty() {
                stdout
            } else {
                stderr
            };
            Err(crate::sidecar::first_line(&text))
        }
        Ok(Err(err)) => Err(crate::sidecar::first_line(&err.to_string())),
        Err(_) => Err("脚本执行超时（120s）".to_string()),
    }
}

/// Play.bat 每次启动都会跑 Install-EvEJSCerts.ps1；直连客户端时自己补上。
///
/// 2026-11-01：不再「失败不阻塞、连结果都不看」—— 改走 `clientcert::ensure`：
/// 先自愈脚本前置（安装根缺 node-forge 就补一次 npm ci），再跑脚本，最后读盘复检；
/// 结论返回给调用方（启动前那条路仍不阻塞启动，但拿到的是真实结果）。
async fn prepare_client_certificate_trust(root: &Path, client_path: &str) -> serde_json::Value {
    // 启动路径不自动改客户端 start.ini；显式「装证书」按钮才做前置（见 ipc/mod.rs 的 cert:ensure）
    crate::clientcert::ensure(root, client_path, false).await
}

/// 启动前按配置决定是否重置显示设置（开关默认 off，此时完全不启动 PowerShell）
async fn prepare_client_display_safety(root: &Path, client: &crate::config::ClientConfig) {
    let safe_windowed = if client.safe_windowed.is_empty() {
        "off".to_string()
    } else {
        client.safe_windowed.clone()
    };
    let safe_graphics = if client.safe_graphics.is_empty() {
        "off".to_string()
    } else {
        client.safe_graphics.clone()
    };
    let script = root
        .join("tools")
        .join("ClientSETUP")
        .join("scripts")
        .join("PrepareClientSettings.ps1");
    for (mode, switch) in [("Display", &safe_windowed), ("Graphics", &safe_graphics)] {
        if !is_switch_on(switch) {
            continue;
        }
        let _ = run_client_setup_script(
            &script,
            vec!["-Mode".to_string(), mode.to_string()],
            vec![
                ("EVEJS_CLIENT_PATH".to_string(), client.client_path.clone()),
                (
                    "EVEJS_CLIENT_SAFE_WINDOWED".to_string(),
                    safe_windowed.clone(),
                ),
                (
                    "EVEJS_CLIENT_SAFE_GRAPHICS".to_string(),
                    safe_graphics.clone(),
                ),
            ],
        )
        .await;
    }
}

/// 客户端 stdout/stderr 由 `/stdout=` `/stderr=` 落盘，再增量喂给终端页签
/// （现役版 startClientLogTail：350ms 轮询，按整行推送，单块上限 64 KB）
fn start_client_log_tail(app: &AppHandle, file: PathBuf, tab: &str, stop: Arc<AtomicBool>) {
    let app = app.clone();
    let tab = tab.to_string();
    std::thread::spawn(move || {
        let mut offset: u64 = 0;
        let mut pending: Vec<u8> = Vec::new();
        loop {
            let stopping = stop.load(Ordering::Relaxed);
            pump_client_log(&app, &file, &tab, &mut offset, &mut pending);
            if stopping {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(350));
        }
    });
}

fn pump_client_log(
    app: &AppHandle,
    file: &Path,
    tab: &str,
    offset: &mut u64,
    pending: &mut Vec<u8>,
) {
    let Ok(meta) = std::fs::metadata(file) else {
        return;
    };
    let size = meta.len();
    if size <= *offset {
        return;
    }
    let Ok(mut handle) = std::fs::File::open(file) else {
        return;
    };
    if handle.seek(SeekFrom::Start(*offset)).is_err() {
        return;
    }
    // 每轮最多读 256 KB：客户端日志能涨到 GB 级，按剩余大小一次 read_to_end 会把内存顶爆
    const MAX_READ: u64 = 256 * 1024;
    let mut chunk = Vec::new();
    let want = (size - *offset).min(MAX_READ);
    if handle.take(want).read_to_end(&mut chunk).is_err() {
        return;
    }
    *offset += chunk.len() as u64;
    pending.extend_from_slice(&chunk);
    if let Some(text) = take_terminal_chunk(pending) {
        let _ = app.emit("terminal:data", json!([tab, text]));
    }
}

/// 从待推缓冲切出下一块（单块上限 64 KB，原注释承诺的就是这个数）。
/// 不设上限时，客户端一口气刷几 GB 且没有换行，会整块塞进内存再序列化成一条 IPC 事件。
fn take_terminal_chunk(pending: &mut Vec<u8>) -> Option<String> {
    const MAX_CHUNK: usize = 64 * 1024;
    let (end, flush) = match pending.iter().rposition(|byte| *byte == b'\n') {
        Some(index) if index < MAX_CHUNK => (index + 1, true),
        Some(_) => (MAX_CHUNK, true),
        None if pending.len() >= MAX_CHUNK => (MAX_CHUNK, true),
        None => (0, false),
    };
    if !flush {
        return None;
    }
    let text = String::from_utf8_lossy(&pending[..end]).to_string();
    pending.drain(..end);
    Some(text)
}

/// 当前时间（毫秒时间戳）：服务运行时长的起点用
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// ISO8601 UTC 时间戳（毫秒精度，对齐现役版 `new Date().toISOString()`）
pub(crate) fn iso_timestamp() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs();
    let (year, month, day) = civil_from_days((secs / 86_400) as i64);
    let rem = secs % 86_400;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60,
        now.subsec_millis()
    )
}

/// 文件名安全版 ISO 时间戳（把 `:` 和 `.` 换成 `-`）
pub(crate) fn iso_log_stamp() -> String {
    iso_timestamp().replace([':', '.'], "-")
}

/// 这一轮服务输出的存档路径：`logs/archive/<group>/<时间戳>-<pid>.log`。
///
/// 启动前先按组裁到最新 N 份（`logarchive::KEEP_PER_GROUP`）：存档是为了排查问题，
/// 不是为了把磁盘写满 —— 一个每天早上跑一次的人，一年也就攒二三十份。
fn archive_log_path(state: &AppState, group: &str) -> PathBuf {
    crate::logarchive::prune(&state.runtime, group);
    crate::logarchive::group_dir(&state.runtime, group).join(format!(
        "{}-{}.log",
        iso_log_stamp(),
        std::process::id()
    ))
}

/// 天数 → (年, 月, 日)（Howard Hinnant 的 civil_from_days，避免为一行时间戳引入 chrono）
pub(crate) fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let shifted = days + 719_468;
    let era = if shifted >= 0 {
        shifted
    } else {
        shifted - 146_096
    } / 146_097;
    let doe = (shifted - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

/// 客户端直连启动（对齐现役版 startClient）：/noconsole + /login: + /autoSelectCharacter: + /port:
pub async fn start_client(app: &AppHandle, login: Option<ClientLogin>) -> Result<Value, String> {
    let Some((root, logs_dir, runtime_paths)) = app.try_state::<AppState>().map(|state| {
        (
            state.repo_root(),
            state.runtime.logs.clone(),
            state.runtime.clone(),
        )
    }) else {
        return Err("应用状态不可用".to_string());
    };

    let client = crate::config::read_client_config(&root);
    // 客户端每启动一次就多两份 .out/.err：先按组裁到最新 N 份再开新的
    crate::logarchive::prune_in(&logs_dir.join(CLIENT));
    if client.client_path.trim().is_empty() || !Path::new(&client.client_path).exists() {
        let message = "客户端路径无效，请先在配置面板设置".to_string();
        set_state(app, CLIENT, "error", None, Some(message));
        return Err("客户端路径无效".to_string());
    }

    let client_dir = Path::new(&client.client_path);
    let bin64 = client_dir.join("bin64").join("exefile.exe");
    let bin = client_dir.join("bin").join("exefile.exe");
    let exe = if !client.client_exe.trim().is_empty() && Path::new(&client.client_exe).is_file() {
        PathBuf::from(client.client_exe.trim())
    } else if bin64.is_file() {
        bin64
    } else {
        bin
    };
    if !exe.is_file() {
        let shown = exe.to_string_lossy().to_string();
        set_state(
            app,
            CLIENT,
            "error",
            None,
            Some(format!("客户端程序不存在：{shown}")),
        );
        return Err(format!("exefile 不存在：{shown}"));
    }

    /* ---- 自动登录参数（V1 同款三件套） ---- */
    let login = login.unwrap_or_default();
    let account = login.user.trim().to_string();
    let password = login.password;
    let character_id = login.character_id.unwrap_or_default().trim().to_string();
    let mut args: Vec<String> = vec!["/noconsole".to_string()];
    if password.contains(':') {
        set_state(
            app,
            CLIENT,
            "error",
            None,
            Some("自动登录失败：密码不能包含冒号（客户端 /login: 参数限制）".to_string()),
        );
        return Err("密码不能包含冒号".to_string());
    }
    if !account.is_empty() && !password.is_empty() {
        // shortcut: 客户端只认命令行 /login: 参数，密码必然出现在子进程命令行里（同机同用户可读）；
        // 无法改成 stdin，改由启动器自身不落盘、不进日志来限定暴露面。等客户端支持其它登录方式再换。
        args.push(format!("/login:{account}:{password}"));
    }
    let character_ok = !character_id.is_empty()
        && character_id.chars().all(|ch| ch.is_ascii_digit())
        && character_id.parse::<u64>().unwrap_or(0) > 0;
    if character_ok {
        args.push(format!(
            "/autoSelectCharacter:{}",
            character_id.parse::<u64>().unwrap_or(0)
        ));
    }

    /* ---- 游戏端口 ---- */
    let configured_port = crate::config::read_server_config(&root).ports.game;
    let game_port = if configured_port > 0 {
        configured_port
    } else {
        // D1：回退值也走单一来源（此前这里是与 ipc/mod.rs、metrics.rs 同款的字面量）
        crate::config::DEFAULT_GAME_PORT
    };
    args.push(format!("/port:{game_port}"));

    /* ---- 客户端输出落盘到 _launcher/logs/client（目录与文件名全部 ASCII） ---- */
    let client_log_dir = logs_dir.join(CLIENT_LOG_SUBDIR);
    let _ = std::fs::create_dir_all(&client_log_dir);
    let stamp = iso_log_stamp();
    let pid_hint = std::process::id();
    let stdout_log = client_log_dir.join(format!("client-{stamp}-{pid_hint}.out.log"));
    let stderr_log = client_log_dir.join(format!("client-{stamp}-{pid_hint}.err.log"));
    args.push(format!("/stdout={}", stdout_log.to_string_lossy()));
    args.push(format!("/stderr={}", stderr_log.to_string_lossy()));

    /* ---- 环境（等价 Play.bat 的 ApplyClientNetworkPolicy + ResFiles） ---- */
    let mut env: BTreeMap<String, String> = BTreeMap::new();
    apply_client_network_policy(&mut env, &client.proxy_url, &client.ca_pem);
    if let Some(res_files) = resolve_client_res_files(&client.client_path) {
        env.insert("EO_REMOTEFILECACHEFOLDER".to_string(), res_files);
    }
    // 客户端增强（内置组件）：已安装 DLSS5 时强制 DX12，并接上私有 ReShade 配置
    crate::client_enhancements::launch_env(&mut env, &runtime_paths, &account);

    await_client_prepare(&root, &client).await;

    let mut command = tokio::process::Command::new(&exe);
    command
        .args(&args)
        .current_dir(client_dir)
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // 客户端 creationFlags：不分配控制台 + 独立进程组。绝不能叠加 windowsHide ——
    // Windows 会把 SW_HIDE 应用到 GUI 子系统的 exefile.exe 首次显示窗口上（B8 历史故障点）。
    #[cfg(windows)]
    command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            let reason = err.to_string();
            set_state(
                app,
                CLIENT,
                "error",
                None,
                Some(format!("客户端启动失败：{reason}")),
            );
            return Err(reason);
        }
    };
    let pid = child.id().unwrap_or(0);
    set_state(
        app,
        CLIENT,
        "starting",
        Some(pid),
        Some(format!("客户端启动中（PID {pid}）")),
    );

    let stop_flag = Arc::new(AtomicBool::new(false));
    start_client_log_tail(app, stdout_log, "client", stop_flag.clone());
    start_client_log_tail(app, stderr_log, "client", stop_flag.clone());

    let app_exit = app.clone();
    let stop_exit = stop_flag.clone();
    tauri::async_runtime::spawn(async move {
        let code = match child.wait().await {
            Ok(status) => status.code().map(i64::from).unwrap_or(-1),
            Err(_) => -1,
        };
        stop_exit.store(true, Ordering::Relaxed);
        let current = app_exit.state::<AppState>().services.state_of(CLIENT);
        if current == "running" || current == "starting" {
            set_state(
                &app_exit,
                CLIENT,
                "error",
                None,
                Some(format!("客户端已退出（exit {code}）")),
            );
        } else {
            app_exit.state::<AppState>().services.clear_pid(CLIENT);
            emit_services(&app_exit);
        }
    });

    /* 直连启动后短暂观察：早期崩溃（配置 / 证书 / 资源错误）立刻反馈给 UI */
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(CLIENT_WATCH_MS);
    while std::time::Instant::now() < deadline {
        let services = &app.state::<AppState>().services;
        if services.state_of(CLIENT) != "starting" {
            stop_flag.store(true, Ordering::Relaxed);
            let reason = services
                .message_of(CLIENT)
                .unwrap_or_else(|| "客户端已退出（exit ?）".to_string());
            return Err(reason);
        }
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    }

    set_state(
        app,
        CLIENT,
        "running",
        Some(pid),
        Some(format!("客户端已启动（PID {pid}）")),
    );
    Ok(json!({ "ok": true, "reason": "ok", "pid": pid }))
}

/// 启动前的证书信任 + 显示安全检查（都失败不阻塞启动）。
///
/// 证书那一步会把结论返回出来 —— 失败不挡启动，但环境自检会如实显示「客户端缺少 CA」，
/// 界面上也有「重新为客户端安装证书」可手动重试。
async fn await_client_prepare(root: &Path, client: &crate::config::ClientConfig) {
    let _cert = prepare_client_certificate_trust(root, &client.client_path).await;
    prepare_client_display_safety(root, client).await;
}

pub fn is_any_running(app: &AppHandle) -> bool {
    app.state::<AppState>()
        .services
        .snapshot()
        .iter()
        .any(|info| info.state == "running" || info.state == "starting")
}

/// 方案 B：排一次后台预热（把模组编译缓存写热，让下一次真启动更快）。
///
/// 无服务在起/在跑、且当前没有预热在跑时才排；真正开跑前再查一次状态，
/// 避免「刚停完就点启动」时预热与真启动两个 node 抢同一个编译缓存。
pub fn schedule_warmup(app: &AppHandle) {
    if WARMUP_BUSY.swap(true, Ordering::SeqCst) {
        return;
    }
    let Some(state) = app.try_state::<AppState>() else {
        WARMUP_BUSY.store(false, Ordering::SeqCst);
        return;
    };
    let app_handle = app.clone();
    let root = state.repo_root();
    let runtime = state.runtime.clone();
    // 必须走 Tauri 的异步运行时：调度方可能来自 std::thread（启动钩子），那里没有 Tokio 上下文，
    // 直接 tokio::spawn 会以「no reactor running」崩溃。
    tauri::async_runtime::spawn(async move {
        let busy = app_handle
            .try_state::<AppState>()
            .map(|state| {
                state
                    .services
                    .snapshot()
                    .iter()
                    .any(|info| info.state == "running" || info.state == "starting")
            })
            .unwrap_or(true);
        if !busy {
            set_warmup(
                &app_handle,
                WarmupInfo {
                    state: "running".to_string(),
                    message: "模组预热中…".to_string(),
                },
            );
            let started = std::time::Instant::now();
            let result = crate::mods::preflight::warmup_loaders(&root, &runtime).await;
            let ok = result.get("ok").and_then(Value::as_bool).unwrap_or(false);
            let elapsed = started.elapsed().as_millis() as u64;
            set_warmup(
                &app_handle,
                WarmupInfo {
                    state: if ok { "done" } else { "error" }.to_string(),
                    message: format!(
                        "模组预热{}（{elapsed} ms）",
                        if ok { "完成" } else { "失败" }
                    ),
                },
            );
        } else {
            set_warmup(
                &app_handle,
                WarmupInfo {
                    state: "idle".to_string(),
                    message: "服务运行中，预热已跳过".to_string(),
                },
            );
        }
        WARMUP_BUSY.store(false, Ordering::SeqCst);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// L6 进程树：停服必须把整棵树（含孙进程）一起收走，不能留孤儿。
    ///
    /// 为什么必须真起两级进程：现役版 killOwned 与本模块的 `taskkill /PID <pid> /T /F`
    /// 都是「按 PID 树」收，只有真拉起 `node → node` 才证明得了 `/T` 生效
    /// （只杀根 PID 的话孙进程会活下来，端口也就一直占着）。
    ///
    /// 默认 `#[ignore]`：真起两个 node 进程。跑法：
    ///   cargo test --lib -- --ignored --nocapture l6_process_tree
    ///   pwsh -File scripts/check-process-residue.ps1   （外加系统级残留断言与产物）
    #[test]
    #[ignore = "L6 进程树验收：真起 node 父子进程，需显式 --ignored 运行"]
    fn l6_stop_kills_whole_process_tree() {
        use crate::pty::{PtyManager, PtySpec};
        use crate::win32;
        use std::time::{Duration, Instant};

        let dir = std::env::temp_dir().join(format!("evejs-l6-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建临时目录失败");
        let pid_file = dir.join("child.pid");
        let _ = std::fs::remove_file(&pid_file);

        // 父进程：拉一个孙进程（每秒空转）→ 把孙进程 PID 写盘 → 自己也不退出
        let script = format!(
            "const fs=require('fs');const {{spawn}}=require('child_process');\
             const child=spawn(process.execPath,['-e','setInterval(()=>{{}},1000)'],{{stdio:'ignore',detached:true}});\
             child.unref();\
             fs.writeFileSync({path},String(child.pid));\
             setInterval(()=>{{}},1000);",
            path = serde_json::to_string(&pid_file.to_string_lossy().to_string()).unwrap_or_default()
        );

        let pty = PtyManager::new();
        let root = pty
            .spawn_streaming(
                "l6-tree",
                PtySpec::new("node", &dir).args(vec!["-e".to_string(), script]),
                |_tab, _text| {},
                |_tab, _code| {},
            )
            .expect("启动 L6 父进程失败");

        let deadline = Instant::now() + Duration::from_secs(20);
        let mut child_pid = 0u32;
        while Instant::now() < deadline && child_pid == 0 {
            if let Ok(text) = std::fs::read_to_string(&pid_file) {
                child_pid = text.trim().parse::<u32>().unwrap_or(0);
            }
            if child_pid == 0 {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        assert!(child_pid > 0, "20 s 内没等到孙进程 PID");
        assert!(win32::alive(root), "父进程应当活着");
        assert!(win32::alive(child_pid), "孙进程应当活着");
        let tree = win32::descendants(root);
        assert!(
            tree.iter().any(|entry| entry.pid == child_pid),
            "孙进程不在进程树里（快照口径可疑）：{tree:?}"
        );

        kill_tree_and_sweep(root);

        let deadline = Instant::now() + Duration::from_secs(20);
        let mut leftover: Vec<win32::ProcessEntry> = win32::descendants(root)
            .into_iter()
            .filter(|entry| win32::alive(entry.pid))
            .collect();
        while !leftover.is_empty() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(200));
            leftover = win32::descendants(root)
                .into_iter()
                .filter(|entry| win32::alive(entry.pid))
                .collect();
        }
        println!(
            "[L6] 根 PID {root} · 孙进程 {child_pid} · 停后残留 {} 个（{}）",
            leftover.len(),
            leftover
                .iter()
                .map(|entry| format!("{}:{}", entry.name, entry.pid))
                .collect::<Vec<_>>()
                .join(", ")
        );
        assert!(leftover.is_empty(), "停服后仍有残留：{leftover:?}");
        assert!(!win32::alive(root), "根进程仍活着");
        assert!(!win32::alive(child_pid), "孙进程仍活着（/T 没生效）");
        pty.remove("l6-tree");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn civil_from_days_matches_known_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_000), (2024, 10, 4));
        assert_eq!(civil_from_days(19_723), (2024, 1, 1));
    }

    #[test]
    fn log_stamp_is_filename_safe_iso8601() {
        let stamp = iso_log_stamp();
        assert!(stamp.ends_with('Z'), "时间戳应以 Z 结尾: {stamp}");
        assert!(
            !stamp.contains(':') && !stamp.contains('.'),
            "时间戳不能含 : 或 .（文件名非法字符）: {stamp}"
        );
        assert_eq!(stamp.len(), "2026-09-25T13-04-05-678Z".len(), "{stamp}");
    }

    #[test]
    fn switch_parser_matches_bat_convention() {
        for on in ["on", "ON", " 1 ", "true", "Yes"] {
            assert!(is_switch_on(on), "{on} 应视为开启");
        }
        for off in ["", "off", "0", "no", "disabled"] {
            assert!(!is_switch_on(off), "{off} 应视为关闭");
        }
    }

    /// 模组 loader 注入：路径必须是正斜杠 + 双引号（NODE_OPTIONS 会把反斜杠当转义吃掉）
    #[test]
    fn loader_injection_uses_forward_slashes_and_quotes_and_counts_loaders() {
        let root = std::env::temp_dir().join(format!("evejs-loader-env-{}", iso_log_stamp()));
        let repo = root.join("repo");
        let mods = repo.join("mods");
        let runtime = crate::runtime::RuntimePaths::from_root(root.join("_launcher"), false);
        std::fs::create_dir_all(&runtime.root).unwrap();
        std::fs::create_dir_all(&runtime.temp).unwrap();
        std::fs::create_dir_all(&runtime.cache).unwrap();

        std::fs::create_dir_all(&mods).unwrap();
        let empty = mods_loader_injection(&repo, &runtime);
        assert_eq!(empty.node_options, None, "没有模组时不应注入");
        assert_eq!(empty.count, 0, "没有模组时 loader 数为 0");

        let dir = mods.join("demo");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("loader.js"), "require('./x.js')\n").unwrap();
        std::fs::write(
            dir.join("evejs-launcher.mod.json"),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 3,
                "id": "demo",
                "displayName": "示例",
                "version": "1.0.0",
                "kind": "loader",
                "restart": "game_server",
                "activation": { "strategy": "loader_rename" },
                // 硬开之后（2026-10-23）没声明 binding 的模组不会被注入，夹具要带上
                "binding": {
                    "launcher": crate::launcher_grant::LAUNCHER_ID,
                    "launcherKeyId": crate::launcher_grant::primary_key_id(),
                    "enforce": "observe"
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let single = mods_loader_injection(&repo, &runtime);
        assert_eq!(single.count, 1, "注入个数要跟着 paths 走：预算靠它放大");
        let options = single.node_options.expect("应注入一个 loader");
        // 方案 D：NODE_OPTIONS 里只有启动器自带的总线一条，模组清单走文件
        assert!(options.contains("--require \""), "{options}");
        assert!(options.contains("/mods/mod-host.js\""), "{options}");
        assert!(
            !options.contains('\\'),
            "NODE_OPTIONS 里不能出现反斜杠：{options}"
        );
        assert!(
            !options.contains("loader.js\""),
            "loader 不该再进 NODE_OPTIONS：{options}"
        );

        let plan_file = single.plan_file.expect("应写出模组清单");
        let plan: Value =
            serde_json::from_str(&std::fs::read_to_string(&plan_file).unwrap()).unwrap();
        assert_eq!(plan["api"], 1);
        let listed = plan["loaders"][0].as_str().unwrap();
        assert!(listed.ends_with("/mods/demo/loader.js"), "{listed}");
        assert!(!listed.contains('\\'), "清单里的路径也要是正斜杠：{listed}");

        let _ = std::fs::remove_dir_all(&root);
    }

    /// 静态数据热重载 host：**零模组也必须注入**（否则「改 JSON 不重启」在干净服务端上直接不可用），
    /// 并且要紧跟在模组总线后面（总线独占 `_compile` 钩子）。
    #[test]
    fn hotreload_host_is_injected_even_without_mods() {
        let root = std::env::temp_dir().join(format!("evejs-hotreload-env-{}", iso_log_stamp()));
        let repo = root.join("repo");
        let store = repo.join("server").join("src").join("gameStore");
        let runtime = crate::runtime::RuntimePaths::from_root(root.join("_launcher"), false);
        std::fs::create_dir_all(&store).unwrap();
        std::fs::create_dir_all(&runtime.root).unwrap();
        std::fs::write(
            store.join("index.js"),
            "const SQLITE_TABLES = new Set([\"a\"]);\n",
        )
        .unwrap();

        let injected = mods_loader_injection(&repo, &runtime);
        assert!(injected.hotreload, "有服务端就必须注入热重载 host");
        assert_eq!(injected.count, 0, "零模组时 loader 数仍是 0");
        let options = injected.node_options.expect("零模组也要有 NODE_OPTIONS");
        assert!(options.contains("/hotreload/host.js\""), "{options}");
        assert!(
            !options.contains("mod-host.js"),
            "没有模组就不该注入总线：{options}"
        );
        assert!(
            !options.contains('\\'),
            "NODE_OPTIONS 里不能出现反斜杠：{options}"
        );
        assert!(runtime.root.join("hotreload").join("host.js").is_file());
        assert!(runtime.root.join("hotreload").join("boot.json").is_file());

        // 目录不是服务端时不注入：别在多出来的启动器上乱挂 --require
        let bare = root.join("bare");
        std::fs::create_dir_all(&bare).unwrap();
        assert!(!mods_loader_injection(&bare, &runtime).hotreload);
        let _ = std::fs::remove_dir_all(&root);
    }
    #[test]
    fn network_policy_blocks_darkly_and_sets_proxy() {
        let mut env: BTreeMap<String, String> = BTreeMap::new();
        apply_client_network_policy(&mut env, "", "");
        assert_eq!(env["EVEJS_PROXY_URL"], "http://127.0.0.1:26002/");
        assert_eq!(env["EVEJS_PROXY_UNHANDLED_HOST_POLICY"], "block");
        assert!(env["EVEJS_PROXY_BLOCKED_HOSTS"].contains("launchdarkly.com"));
        assert!(env["EVEJS_PROXY_BLOCKED_HOSTS"].contains("sentry.io"));
        assert_eq!(env["HTTP_PROXY"], env["http_proxy"]);
        assert_eq!(env["LD_OFFLINE"], "true");
        // 未配置 CA 时不得设置证书变量，避免把不存在的路径塞给客户端
        assert!(!env.contains_key("SSL_CERT_FILE"));
        assert_eq!(env["EVEJS_NO_PROXY"], "127.0.0.1,localhost,::1");
    }

    /// 启动预算：90s 基价（M10：实测空模组起服就要 51.8s、冷缓存首轮 66.4s）+ 每 loader 3s，
    /// 封顶 180s（30 个模组 = 180s）。
    #[test]
    fn main_start_budget_grows_with_mods_and_is_capped() {
        assert_eq!(main_start_budget_ms(0), 90_000);
        assert_eq!(main_start_budget_ms(1), 93_000);
        assert_eq!(main_start_budget_ms(20), 150_000);
        assert_eq!(main_start_budget_ms(30), 180_000);
        assert_eq!(main_start_budget_ms(500), 180_000);
    }

    /// 启动进度文案：要带秒数、预算与模组个数；超预算的口吻是「还在等」，不是「失败」
    #[test]
    fn start_progress_message_reports_mods_and_overrun() {
        let text = start_progress_message(45_000, 120_000, 20, false);
        assert!(text.contains("45s"), "{text}");
        assert!(text.contains("120s"), "{text}");
        assert!(text.contains("20 个模组"), "{text}");

        let over = start_progress_message(130_000, 120_000, 20, true);
        assert!(over.contains("已超出 120s 预算"), "{over}");
        assert!(!over.contains("失败"), "还在等就不能写成失败：{over}");

        let plain = start_progress_message(3_000, 60_000, 0, false);
        assert!(plain.contains("正在启动服务端"), "{plain}");
        assert!(!plain.contains("模组"), "没模组就别提模组：{plain}");
    }

    /// 日志行压长：toast 放不下整段堆栈，但也不能把短行改了
    #[test]
    fn shorten_line_keeps_short_lines_and_cuts_long_ones() {
        assert_eq!(shorten_line("short"), "short");
        let long = "字".repeat(300);
        let cut = shorten_line(&long);
        assert_eq!(cut.chars().count(), 161);
        assert!(cut.ends_with('…'));
    }

    /// 崩溃点名：帧里第一条落在 `mods\<folder>\…` 的就拿它当凶手（模组名 + 模组内文件）。
    #[test]
    fn describe_crash_names_the_mod_and_its_file() {
        let frames = [
            "at Object.readFileSync (node:fs:539:20)",
            "at loadOpsConfig (E:\\Games\\EveJS-261028.1\\mods\\evejs-demo-mod\\lib\\bridge\\ops\\arbiter.js:86:32)",
            "at Timeout.poll [as _onTimeout] (E:\\Games\\EveJS-261028.1\\mods\\evejs-demo-mod\\lib\\bridge\\travel.js:595:14)",
        ];
        let cause = describe_crash(
            "ENOENT: no such file or directory, open 'E:\\Games\\EveJS-261028.1\\mods\\evejs-demo-mod\\data\\ops.json'",
            &frames,
        );
        assert!(cause.contains("evejs-demo-mod"), "{cause}");
        assert!(cause.contains("lib/bridge/ops/arbiter.js:86"), "{cause}");
        assert!(cause.contains("ENOENT"), "{cause}");
    }

    /// 没有模组帧时不许硬编一个模组出来：照实给回错误信息本身。
    #[test]
    fn describe_crash_without_a_mod_frame_keeps_the_message() {
        let frames = ["at Object.<anonymous> (E:\\somewhere\\server\\index.js:1:1)"];
        assert_eq!(describe_crash("boom", &frames), "boom");
    }

    /// 崩溃报告按名字里的 dump 时刻取「本轮之后最近的一份」：旧报告不能顶上来。
    #[test]
    fn crash_cause_skips_reports_older_than_this_run() {
        let root = std::env::temp_dir().join(format!("evejs-crash-cause-{}", std::process::id()));
        let dir = root.join("_local").join("logs").join("node-reports");
        std::fs::create_dir_all(&dir).unwrap();
        let write = |stamp: u64, message: &str| {
            let body = serde_json::json!({
                "javascriptStack": {
                    "errorProperties": { "message": message },
                    "stack": [
                        "at loadOpsConfig (E:\\Games\\mods\\evejs-demo-mod\\lib\\bridge\\ops\\arbiter.js:86:32)"
                    ]
                }
            });
            std::fs::write(
                dir.join(format!("uncaught-exception-{stamp}-123.json")),
                body.to_string(),
            )
            .unwrap();
        };
        write(1000, "旧的一次");
        write(5000, "新的一次");
        let latest = crash_cause_from_report(&root, 0).unwrap();
        assert!(latest.contains("新的一次"), "{latest}");
        assert!(
            crash_cause_from_report(&root, 6000).is_none(),
            "比这一轮还旧的报告不许被点名"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_server_start_invocation_prefers_direct_node() {
        let root = std::env::temp_dir().join(format!("evejs-start-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("package.json"),
            r#"{"scripts":{"start":"node index.js --flag"}}"#,
        )
        .unwrap();
        let args = resolve_server_start_invocation(&root).unwrap();
        assert_eq!(args, vec!["index.js", "--flag"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_server_start_invocation_keeps_quoted_entry() {
        let root = std::env::temp_dir().join(format!("evejs-start-{}", std::process::id() + 1));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("package.json"),
            r#"{"scripts":{"start":"node \"my entry.js\" --flag"}}"#,
        )
        .unwrap();
        let args = resolve_server_start_invocation(&root).unwrap();
        assert_eq!(args, vec!["my entry.js", "--flag"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_server_start_invocation_falls_back_when_not_node() {
        let root = std::env::temp_dir().join(format!("evejs-start-{}", std::process::id() + 2));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("package.json"),
            r#"{"scripts":{"start":"cross-env NODE_ENV=dev node index.js"}}"#,
        )
        .unwrap();
        assert!(resolve_server_start_invocation(&root).is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_server_start_invocation_none_without_package() {
        let root = std::env::temp_dir().join(format!("evejs-start-{}", std::process::id() + 3));
        std::fs::create_dir_all(&root).unwrap();
        assert!(resolve_server_start_invocation(&root).is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 客户端日志单块上限：一条超长且没有换行的日志，第一次只推 64 KB，余量留到下一轮。
    #[test]
    fn terminal_chunk_caps_one_emit_at_64kb() {
        let mut pending = vec![b'x'; 100 * 1024];
        let first = take_terminal_chunk(&mut pending).expect("应有数据可推");
        assert_eq!(first.len(), 64 * 1024);
        assert_eq!(pending.len(), 36 * 1024);
        assert!(take_terminal_chunk(&mut pending).is_none());

        // 换行在 10 字节处：只推到换行为止，后面那 200 KB 不动
        let mut pending = vec![b'a'; 10];
        pending.push(b'\n');
        pending.extend_from_slice(&[b'b'; 200_000]);
        assert_eq!(take_terminal_chunk(&mut pending).unwrap(), "aaaaaaaaaa\n");

        // 换行远在 64 KB 之后：也只推 64 KB
        assert_eq!(take_terminal_chunk(&mut pending).unwrap().len(), 64 * 1024);
    }
}
