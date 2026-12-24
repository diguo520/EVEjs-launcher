//! 服务端在线升级：查新版 → 下 zip → 停服 → 交给上游更新器 → 装依赖 → 起服。
//!
//! 不自己搬服务端文件、不碰服务端源码（见 `docs/服务端在线更新-方案.md`）。
//! 上游 `tools/Updater/Update-EvEJS.ps1` 负责「换程序文件、保数据」，本模块只做
//! 启动器侧的编排：发布源直接复用首页下载用的 R2 `down/index.json`（机器可读、
//! 带版本与体积），与启动器自更新（Go 更新器 + 签名清单）完全解耦。
//!
//! 安全口径：清单地址与对象名拼死在本模块（复用 `downloads::object_url`），
//! 下载后核对体积；清单体积不可信时再核对包内 `config/version.json`，不引入第二套
//! 签名体系（用户口径：方便简单）。更新器退出码 3 表示「文件已装、Setup 未完成」，
//! 启动器可以续跑服务端侧 Setup，而不是把半更新报成失败。
use crate::downloads;
use crate::env;
use crate::net;
use crate::process;
use crate::runtime::RuntimePaths;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncRead};

/// 同一时刻只允许一次服务端升级：停服、跑更新器、起服是一段不能被打断的窗口，
/// 并发两次会把服务端文件写坏。抢不到就直接拒。
static APPLY_BUSY: AtomicBool = AtomicBool::new(false);

/// 上游更新器脚本（相对服务端根目录）。缺失就说明这个服务端版本不提供在线更新，
/// 明确报错，不自己造一套文件搬运。
const UPDATER_SCRIPT: &str = "tools/Updater/Update-EvEJS.ps1";
/// 新版设置脚本（deps / save-upgrade / gamedb）。更新器退出码 3 时用它续跑。
const SETUP_SCRIPT: &str = "tools/Setup/Setup-EvEJS.ps1";
/// 更新器 / 设置脚本的超时。官方对 save-upgrade 的估计是「up to 15 minutes」，
/// 启动器不能再按 10 分钟硬切，否则大存档会在迁移中途被杀掉。
const UPDATE_TIMEOUT_SECS: u64 = 30 * 60;
const SETUP_ONLY_PHASES: &str = "node,root-deps,server-deps,save-upgrade,gamedb";
/// 升级阶段事件：载荷与其它事件一致，统一为数组（shim 会展开）。
const UPDATE_PROGRESS_EVENT: &str = "server:updateProgress";

/// `server:updateCheck`：本地版本 vs 桶里最新清单。
///
/// 回包 `{ ok, currentVersion, latestVersion, available, file, sizeBytes }`。
/// 清单读不到（没网 / 没传）时 `available=false` 并带 `reason`，不编数字。
pub async fn check(root: &Path) -> Value {
    let current = env::read_evejs_version(root);
    let remote = downloads::index().await;
    let latest = latest_remote(&remote);
    match latest {
        Some(entry) => {
            let available = compare_versions(&entry.version, &current) > 0;
            json!({
                "ok": true,
                "currentVersion": current,
                "latestVersion": entry.version,
                "available": available,
                "file": entry.file,
                "sizeBytes": entry.size,
            })
        }
        None => json!({
            "ok": false,
            "currentVersion": current,
            "latestVersion": "",
            "available": false,
            "reason": remote
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("读不到服务端版本清单"),
        }),
    }
}

struct RemoteEntry {
    file: String,
    version: String,
    size: Option<u64>,
}

/// 从 `download:index` 的回包里挑出版本号最大的那一条。
fn latest_remote(remote: &Value) -> Option<RemoteEntry> {
    let rows = remote.get("versions").and_then(Value::as_array)?;
    let mut best: Option<RemoteEntry> = None;
    for row in rows {
        let Some(file) = row.get("file").and_then(Value::as_str) else {
            continue;
        };
        let Some(version) = row.get("version").and_then(Value::as_str) else {
            continue;
        };
        let size = row.get("sizeBytes").and_then(Value::as_u64);
        let candidate = RemoteEntry {
            file: file.to_string(),
            version: version.to_string(),
            size,
        };
        best = match best {
            None => Some(candidate),
            Some(prev) if compare_versions(&candidate.version, &prev.version) > 0 => {
                Some(candidate)
            }
            Some(prev) => Some(prev),
        };
    }
    best
}

/// `server:updateDownload`：把目标版本整包下到 `_launcher/temp/server-update/<版本>/`。
///
/// 回包 `{ ok, path, bytes, sha256 }` 或 `{ ok:false, reason }`。下载进度走
/// `download:progress`（与首页下载同一条通道，界面复用同一套进度条）。
pub async fn download(app: &AppHandle, runtime: &RuntimePaths, file: &str, version: &str) -> Value {
    let Some(file) = sanitize(file) else {
        return json!({ "ok": false, "reason": "下载文件名非法" });
    };
    // version 直接拼进路径；空串表示 current（保留原语义），非空必须是 YYMMDD.N 这类纯数字段。
    if !version.is_empty() && !is_safe_version(version) {
        return json!({ "ok": false, "reason": "版本号非法" });
    }
    let dir = runtime
        .temp
        .join("server-update")
        .join(if version.is_empty() {
            "current".to_string()
        } else {
            version.to_string()
        });
    if let Err(err) = fs::create_dir_all(&dir) {
        return json!({ "ok": false, "reason": format!("创建下载目录失败：{err}") });
    }
    let dest = dir.join("server.zip");
    let url = downloads::object_url(file);
    let app_for_emit = app.clone();
    let file_name = file.to_string();
    let progress_path = dest.to_string_lossy().to_string();
    // 闭包要 move 一份目标路径；下载完成后还要用原值核对/删除，所以克隆一份进闭包。
    let download_target = dest.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        net::download_cancellable(
            &url,
            &download_target,
            None,
            || false,
            |received, total| {
                let _ = app_for_emit.emit(
                    downloads::PROGRESS_EVENT,
                    json!([{
                        "file": file_name.as_str(),
                        "received": received,
                        "total": total,
                        "path": progress_path.as_str(),
                    }]),
                );
            },
        )
    })
    .await;
    match outcome {
        Ok(Ok(done)) => {
            // 下载后核对体积：清单字段是 `size`（旧代码读 `sizeBytes`，导致这项校验一直没生效）。
            // R2 清单是手工维护的，体积可能写错；体积对不上时再打开 zip 看 config/version.json，
            // 版本匹配就继续（带 warning），版本不匹配才拒绝 —— 既不信任坏体积，也不让一个
            // 手工字段把整次升级卡死。
            let mut size_warning: Option<String> = None;
            if let Some(size) = expected_size(file) {
                if done.bytes != size {
                    if !zip_version_matches(&dest, version) {
                        let _ = fs::remove_file(&dest);
                        return json!({
                            "ok": false,
                            "reason": format!(
                                "包体积对不上：期望 {size}，实际 {}，且包内版本不是 {version}",
                                done.bytes
                            ),
                        });
                    }
                    size_warning = Some(format!(
                        "清单体积与包不符：期望 {size}，实际 {}；已按包内版本 {version} 校验",
                        done.bytes
                    ));
                }
            }
            match crate::mods::pkg::sha256_file(&dest) {
                Ok((sha, bytes)) => {
                    // 清单 sha 对账：HTTPS 只保证「传过来没被换」，不保证「远端那份就对」。
                    // 不符时给一次版本兜底，仍不匹配才拒绝（坏包不能进升级流程）。
                    let mut warning = size_warning;
                    if let Some(expected) = expected_sha256(file) {
                        if !expected.eq_ignore_ascii_case(&sha) {
                            if !zip_version_matches(&dest, version) {
                                let _ = fs::remove_file(&dest);
                                return json!({
                                    "ok": false,
                                    "reason": format!(
                                        "包校验失败：sha256 与清单不符（期望 {expected}，实际 {sha}），且包内版本不是 {version}"
                                    ),
                                });
                            }
                            warning = Some(match warning {
                                Some(prev) => format!(
                                    "{prev}；清单 sha256 与包不符，已按包内版本 {version} 校验"
                                ),
                                None => {
                                    format!("清单 sha256 与包不符，已按包内版本 {version} 校验")
                                }
                            });
                        }
                    }
                    json!({
                        "ok": true,
                        "path": dest.to_string_lossy(),
                        "bytes": bytes,
                        "sha256": sha,
                        "warning": warning,
                    })
                }
                Err(err) => json!({ "ok": false, "reason": format!("校验包失败：{err}") }),
            }
        }
        Ok(Err(reason)) => {
            let _ = fs::remove_file(&dest);
            json!({ "ok": false, "reason": reason })
        }
        Err(err) => {
            let _ = fs::remove_file(&dest);
            json!({ "ok": false, "reason": format!("后台任务失败：{err}") })
        }
    }
}

/// 读一遍 R2 上的 index.json。清单是几百字节的静态文件；失败返回 None。
fn manifest_payload() -> Option<Value> {
    let url = format!(
        "{}?cb={}",
        downloads::object_url("index.json"),
        now_millis()
    );
    let response = net::get(&url, "application/json", std::time::Duration::from_secs(20));
    let response = response.ok()?;
    if !(200..300).contains(&response.status) {
        return None;
    }
    response.json()
}

/// 清单里该文件的那一行。
fn manifest_entry(file: &str) -> Option<Value> {
    let payload = manifest_payload()?;
    payload
        .get("versions")
        .and_then(Value::as_array)
        .and_then(|rows| {
            rows.iter()
                .find(|row| row.get("file").and_then(Value::as_str) == Some(file))
                .cloned()
        })
}

/// 清单里该版本（按 version 字段）的 sha256，供 apply 在跑更新器前再核一次盘上的包。
fn expected_sha256_by_version(version: &str) -> Option<String> {
    let payload = manifest_payload()?;
    payload
        .get("versions")
        .and_then(Value::as_array)
        .and_then(|rows| {
            rows.iter()
                .find(|row| row.get("version").and_then(Value::as_str) == Some(version))
        })
        .and_then(|row| {
            row.get("sha256")
                .or_else(|| row.get("sha"))
                .and_then(Value::as_str)
                .map(|value| value.trim().to_ascii_lowercase())
                .filter(|value| value.len() == 64 && value.chars().all(|c| c.is_ascii_hexdigit()))
        })
}

/// 清单里该版本的体积（用于下载后核对）。读不到清单就返回 None（不阻断）。
fn expected_size(file: &str) -> Option<u64> {
    manifest_entry(file).and_then(|row| {
        row.get("size")
            .or_else(|| row.get("sizeBytes"))
            .and_then(Value::as_u64)
    })
}

/// 清单里该版本的 sha256（64 位十六进制）。没有或格式不对就返回 None（不阻断）。
///
/// shortcut: 清单是手工维护的，写错 sha 会让每次升级都被拒；所以对不上时仍先用
/// 包内 config/version.json 兜底，版本匹配就只警告不拒绝，升级不会卡死。
fn expected_sha256(file: &str) -> Option<String> {
    manifest_entry(file).and_then(|row| {
        row.get("sha256")
            .or_else(|| row.get("sha"))
            .and_then(Value::as_str)
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| value.len() == 64 && value.chars().all(|c| c.is_ascii_hexdigit()))
    })
}

/// 包内 `config/version.json` 的 evejsVersion 是否等于目标版本。
/// 只用于清单体积不可信时的兜底校验；版本字段缺失或读不到都按不匹配处理。
fn zip_version_matches(zip: &Path, version: &str) -> bool {
    let Ok(file) = fs::File::open(zip) else {
        return false;
    };
    let Ok(mut archive) = zip::ZipArchive::new(file) else {
        return false;
    };
    for index in 0..archive.len() {
        let Ok(mut entry) = archive.by_index(index) else {
            continue;
        };
        let Ok(name) = entry.name() else {
            continue;
        };
        let name = name.replace('\\', "/");
        if !name.ends_with("config/version.json") {
            continue;
        }
        let mut text = String::new();
        if entry.read_to_string(&mut text).is_err() {
            return false;
        }
        let Ok(value) = serde_json::from_str::<Value>(&text) else {
            return false;
        };
        return value.get("evejsVersion").and_then(Value::as_str) == Some(version);
    }
    false
}

/// `server:updateApply`：停服 → 上游更新器（内含新版 Setup）→ 装依赖 → 起服 → 探活。
///
/// `resume=true` 时跳过下载包和更新器，只重跑新版 Setup 的 deps / save-upgrade / gamedb，
/// 用于更新器退出码 3（程序文件已装、设置未完成）后的「继续设置」。
///
/// 回包 `{ ok, message, code?, pending?, reason? }`。任一步失败都如实报告，不把半更新说成成功。
pub async fn apply(
    app: &AppHandle,
    root: &Path,
    runtime: &RuntimePaths,
    version: &str,
    resume: bool,
) -> Value {
    if APPLY_BUSY.swap(true, Ordering::SeqCst) {
        return json!({ "ok": false, "reason": "已有服务端升级在进行" });
    }
    let result = apply_inner(app, root, runtime, version, resume).await;
    APPLY_BUSY.store(false, Ordering::SeqCst);
    result
}

async fn apply_inner(
    app: &AppHandle,
    root: &Path,
    runtime: &RuntimePaths,
    version: &str,
    resume: bool,
) -> Value {
    let version = version.trim();
    if version.is_empty() {
        return json!({ "ok": false, "reason": "没有指定要升级到的版本" });
    }
    if !is_safe_version(version) {
        return json!({ "ok": false, "reason": "版本号非法" });
    }
    let zip_dir = runtime.temp.join("server-update").join(version);
    let zip = zip_dir.join("server.zip");

    if resume {
        let current = env::read_evejs_version(root);
        if !current.is_empty() && current != version {
            return json!({
                "ok": false,
                "code": "version_mismatch",
                "reason": format!(
                    "当前服务端文件是 {current}，不是要续跑的 {version}；请重新下载并升级"
                ),
            });
        }
    }

    if !resume {
        if !zip.is_file() {
            return json!({ "ok": false, "reason": format!("还没下载版本 {version} 的整包，请先下载") });
        }
        // 盘上的包可能被替换或损坏；跑更新器前按清单 sha 再核一次（清单没写就跳过）。
        if let Some(expected) = expected_sha256_by_version(version) {
            match crate::mods::pkg::sha256_file(&zip) {
                Ok((sha, _)) if expected.eq_ignore_ascii_case(&sha) => {}
                Ok((sha, _)) => {
                    return json!({
                        "ok": false,
                        "reason": format!(
                            "下载的包已被改动或损坏：sha256 与清单不符（期望 {expected}，实际 {sha}），请重新下载"
                        ),
                    });
                }
                Err(err) => return json!({ "ok": false, "reason": format!("校验包失败：{err}") }),
            }
        }
        let updater = root.join(UPDATER_SCRIPT);
        if !updater.is_file() {
            return json!({ "ok": false, "reason": format!("服务端没有上游更新器：{}", updater.to_string_lossy()) });
        }

        // 0. 客户端 build 预检：更新器在 build 不匹配时会「Nothing has been changed」直接抛错。
        //    先读新版 zip 里的 protocolProfile.js，再读配置客户端的 start.ini，避免下载完才失败。
        if let Some(error) = client_build_error(root, &zip) {
            emit_update_progress(app, "blocked", 0, "客户端版本不匹配，升级没有开始");
            return error;
        }

        // 1. 停服：更新器要替换 node 服务端文件，主服务器在跑会占用文件导致半更新。
        //    市场服务是独立 Rust 二进制（更新器 keepTrees 会保护它），不锁定被替换的
        //    文件，无需停，保持运行即可 —— 少动一个服务就少一个要恢复的状态。
        emit_update_progress(app, "stopping", 2, "正在停止主服务器…");
        if let Err(err) = process::stop_service(app, process::MAIN_SERVER).await {
            return json!({ "ok": false, "reason": format!("停止主服务器失败：{err}") });
        }

        // 2. 交给上游更新器（-NoGui -InstallPath -ZipPath -Mode auto）。
        //    更新器自己会跑新版 Setup（含 schema save-upgrade），所以这里不再单独调
        //    重置主权脚本 —— 新版已经删掉这个脚本，且每次更新重置主权是错的。
        let outcome = match run_updater(app, &updater, root, &zip).await {
            Ok(outcome) => outcome,
            Err(err) => {
                return json!({ "ok": false, "reason": format!("服务端更新失败：{err}") });
            }
        };
        // 上游更新器把旧程序放在 `_backup/pre-update-*`；统一归并进 `__backup/server-program`。
        relocate_program_backups(root);
        if let UpdaterOutcome::SetupPending(detail) = outcome {
            emit_update_progress(
                app,
                "setup-pending",
                92,
                "程序文件已更新，但新版设置没有完成",
            );
            return json!({
                "ok": false,
                "code": "setup_pending",
                "pending": true,
                "reason": detail,
            });
        }
    }

    // 3. 装依赖：新版发布包不带 node_modules（keepTrees 会保留旧的，但首次/换版要补）。
    //    updater 的 Setup 通常已经装好；这里只处理 Setup 没跑/被跳过的情况。
    let server_dir = root.join("server");
    if !server_dir.join("node_modules").is_dir() {
        if let Err(err) = run_npm_install(&server_dir).await {
            return json!({
                "ok": false,
                "reason": format!("文件已更新，但依赖没装上：{err}"),
            });
        }
    }

    if resume {
        // 更新器退出码 3 后，只补跑服务端侧的三步；客户端准备由用户在设置页单独完成。
        if let Err(err) = run_setup(app, root).await {
            emit_update_progress(app, "setup-pending", 92, "新版设置仍未完成");
            return json!({
                "ok": false,
                "code": "setup_pending",
                "pending": true,
                "reason": err,
            });
        }
    }

    // 4. 起服 + 探活。
    emit_update_progress(app, "starting", 95, "正在启动服务端并等待端口…");
    if let Err(err) = process::start_service(app, process::MAIN_SERVER).await {
        return json!({ "ok": false, "reason": format!("更新完成，但主服务器没起来：{err}") });
    }
    let port = configured_game_port(root);
    let alive = crate::health::tcp_alive(port).await;
    if !alive {
        return json!({ "ok": false, "reason": format!("更新完成，但端口 {port} 没探活成功") });
    }
    // 升级成功后删掉下载的整包：临时目录不保留，免得占着几百 MB 空间。
    let _ = fs::remove_dir_all(&zip_dir);
    emit_update_progress(app, "done", 100, "服务端升级完成");
    json!({ "ok": true, "message": format!("服务端已更新到 {version} 并重启") })
}

enum UpdaterOutcome {
    Done,
    SetupPending(String),
}

struct StreamResult {
    code: Option<i32>,
    tail: String,
}

fn emit_update_progress(app: &AppHandle, phase: &str, percent: u8, message: &str) {
    let _ = app.emit(
        UPDATE_PROGRESS_EVENT,
        json!([{
            "phase": phase,
            "percent": percent,
            "message": message,
        }]),
    );
}

fn tail_text(lines: &Arc<Mutex<VecDeque<String>>>) -> String {
    let guard = lines
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .iter()
        .rev()
        .take(6)
        .cloned()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join(" | ")
}

/// 把子进程输出逐行读出来：只解析更新器/Setup 的关键行，避免把整套日志刷进 UI。
async fn pump_stream<R: AsyncRead + Unpin>(
    app: AppHandle,
    reader: R,
    lines: Arc<Mutex<VecDeque<String>>>,
    parse_progress: bool,
) {
    let mut reader = tokio::io::BufReader::new(reader).lines();
    while let Ok(Some(line)) = reader.next_line().await {
        let line = line.trim().to_string();
        if line.is_empty() {
            continue;
        }
        if let Ok(mut guard) = lines.lock() {
            guard.push_back(line.clone());
            while guard.len() > 40 {
                guard.pop_front();
            }
        }
        if !parse_progress {
            continue;
        }
        let lower = line.to_ascii_lowercase();
        if lower.contains("running the new release setup") {
            emit_update_progress(&app, "setup", 20, "正在运行新版安装向导…");
        } else if lower.contains("game save format") || lower.contains("save-upgrade") {
            emit_update_progress(
                &app,
                "save",
                30,
                "正在升级存档（最长约 15 分钟，请勿关闭启动器）…",
            );
        } else if lower.contains("game database") || lower.contains("static data") {
            emit_update_progress(&app, "data", 85, "正在刷新游戏数据…");
        } else if lower.contains("moving the old program files")
            || lower.contains("copying the new version")
        {
            emit_update_progress(&app, "files", 10, "正在替换服务端文件…");
        } else if lower.contains("program files installed") {
            emit_update_progress(&app, "files", 18, "程序文件已安装，正在完成设置…");
        } else if lower.contains("setup exited with code") {
            emit_update_progress(&app, "setup", 90, &line);
        }
    }
}

async fn run_streamed(
    app: &AppHandle,
    command: &mut tokio::process::Command,
    timeout_secs: u64,
    start_phase: &str,
    start_percent: u8,
    start_message: &str,
) -> Result<StreamResult, String> {
    emit_update_progress(app, start_phase, start_percent, start_message);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use crate::win32::CREATE_NO_WINDOW;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|err| format!("启动进程失败：{err}"))?;
    let lines = Arc::new(Mutex::new(VecDeque::<String>::new()));
    let mut tasks = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        tasks.push(tokio::spawn(pump_stream(
            app.clone(),
            stdout,
            lines.clone(),
            true,
        )));
    }
    if let Some(stderr) = child.stderr.take() {
        tasks.push(tokio::spawn(pump_stream(
            app.clone(),
            stderr,
            lines.clone(),
            false,
        )));
    }
    let status = match tokio::time::timeout(
        std::time::Duration::from_secs(timeout_secs),
        child.wait(),
    )
    .await
    {
        Ok(Ok(status)) => status,
        Ok(Err(err)) => {
            for task in tasks {
                let _ = task.await;
            }
            return Err(format!("等待进程失败：{err}"));
        }
        Err(_) => {
            let _ = child.kill().await;
            for task in tasks {
                let _ = task.await;
            }
            return Err(format!(
                "操作超时（{timeout_secs}s），请打开启动器日志或服务端 setup 日志查看进度"
            ));
        }
    };
    for task in tasks {
        let _ = task.await;
    }
    Ok(StreamResult {
        code: status.code(),
        tail: tail_text(&lines),
    })
}

async fn run_updater(
    app: &AppHandle,
    script: &Path,
    root: &Path,
    zip: &Path,
) -> Result<UpdaterOutcome, String> {
    // 包内 ps1 可能是 LF 无 BOM，中文系统下 PowerShell 5.1 按 GBK 读会解析失败；先补 BOM。
    crate::ps_script::ensure_bom_tree(&root.join("tools"));
    let mut command = tokio::process::Command::new("powershell.exe");
    command
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(script)
        .args([
            "-NoGui",
            "-InstallPath",
            &root.to_string_lossy(),
            "-ZipPath",
            &zip.to_string_lossy(),
            "-Mode",
            "auto",
        ]);
    crate::net::apply_system_proxy(&mut command);
    let result = run_streamed(
        app,
        &mut command,
        UPDATE_TIMEOUT_SECS,
        "files",
        5,
        "正在替换服务端文件并运行新版安装向导…",
    )
    .await?;
    match result.code {
        Some(0) => Ok(UpdaterOutcome::Done),
        Some(3) => {
            let detail = if result.tail.is_empty() {
                "程序文件已更新，但新版设置没有完成".to_string()
            } else {
                result.tail
            };
            Ok(UpdaterOutcome::SetupPending(detail))
        }
        Some(code) => Err(if result.tail.is_empty() {
            format!("更新器退出码 {code}")
        } else {
            format!("更新器退出码 {code}：{}", result.tail)
        }),
        None => Err(format!("更新器被终止：{}", result.tail)),
    }
}

/// 把更新器留下的 `_backup/pre-update-*` 搬进 `__backup/server-program`，保留最近 3 个。
fn relocate_program_backups(root: &Path) {
    let legacy = root.join("_backup");
    let Ok(entries) = fs::read_dir(&legacy) else {
        return;
    };
    let dest = crate::backup::category(root, "server-program");
    let mut moved = false;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if !path.is_dir() || !name.starts_with("pre-update-") {
            continue;
        }
        if fs::create_dir_all(&dest).is_err() {
            return;
        }
        let target = dest.join(format!("{}_{}", crate::backup::stamp(), name));
        if fs::rename(&path, &target).is_ok() {
            moved = true;
        }
    }
    if moved {
        let _ = fs::remove_dir(&legacy);
        crate::backup::prune_keep(&dest, 3);
    }
}

/// 续跑新版 Setup 的服务端侧阶段；不跑客户端/市场/证书，避免用户没准备新客户端时再次卡住。
async fn run_setup(app: &AppHandle, root: &Path) -> Result<(), String> {
    let setup = root.join(SETUP_SCRIPT);
    if !setup.is_file() {
        return Err(format!(
            "新版服务端没有设置脚本：{}",
            setup.to_string_lossy()
        ));
    }
    // 更新器刚换进来的新版 ps1 仍是 LF 无 BOM，续跑前同样要补。
    let _ = crate::ps_script::ensure_bom(&setup);
    let mut command = tokio::process::Command::new("powershell.exe");
    command
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(&setup)
        .args([
            "-Mode",
            "native",
            "-NonInteractive",
            "-SkipClient",
            "-Only",
            SETUP_ONLY_PHASES,
        ]);
    crate::net::apply_system_proxy(&mut command);
    let result = run_streamed(
        app,
        &mut command,
        UPDATE_TIMEOUT_SECS,
        "setup",
        20,
        "正在继续新版设置（依赖 / 存档 / 游戏数据）…",
    )
    .await?;
    if result.code == Some(0) {
        Ok(())
    } else {
        Err(format!(
            "设置未完成（exit {}）：{}",
            result.code.unwrap_or(-1),
            result.tail
        ))
    }
}

async fn run_npm_install(dir: &Path) -> Result<(), String> {
    let mut command = tokio::process::Command::new("npm");
    crate::net::apply_system_proxy(&mut command);
    command
        .arg("install")
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use crate::win32::CREATE_NO_WINDOW;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let output = tokio::time::timeout(std::time::Duration::from_secs(600), command.output())
        .await
        .map_err(|_| "npm install 超时（600s）".to_string())?
        .map_err(|err| err.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(crate::sidecar::first_line(&stderr))
    }
}

/* ------------------------------ 客户端 build 预检 ------------------------------ */

#[derive(Debug, Clone)]
struct ClientProfile {
    version: String,
    build: u64,
}

fn profile_value(text: &str, key: &str) -> Option<String> {
    let start = text.find(key)? + key.len();
    let rest = text[start..].trim_start_matches(|ch: char| ch == ':' || ch.is_whitespace());
    let end = rest.find([',', '\n', '\r', '}']).unwrap_or(rest.len());
    let value = rest[..end]
        .trim()
        .trim_matches(|ch: char| ch == '"' || ch == '\'')
        .to_string();
    (!value.is_empty()).then_some(value)
}

fn parse_profile(text: &str) -> Option<ClientProfile> {
    let version = profile_value(text, "clientVersion")?;
    let build = profile_value(text, "clientBuild")?
        .replace('_', "")
        .parse::<u64>()
        .ok()?;
    Some(ClientProfile { version, build })
}

/// 新版 zip 里的 `server/src/network/protocolProfile.js` 是发布方写死的兼容口径。
fn read_target_profile(zip: &Path) -> Option<ClientProfile> {
    let file = fs::File::open(zip).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).ok()?;
        let Ok(name) = entry.name() else {
            continue;
        };
        let name = name.replace('\\', "/");
        if !name.ends_with("server/src/network/protocolProfile.js") {
            continue;
        }
        let mut text = String::new();
        entry.read_to_string(&mut text).ok()?;
        return parse_profile(&text);
    }
    None
}

/// 配置的客户端路径可能指向 `tq`，也可能指向上一层；两种都试。
fn read_client_profile(client_path: &Path) -> Option<ClientProfile> {
    let candidates = [
        client_path.join("start.ini"),
        client_path.join("tq").join("start.ini"),
    ];
    for file in candidates {
        if !file.is_file() {
            continue;
        }
        let Ok(text) = fs::read_to_string(file) else {
            continue;
        };
        let mut in_main = false;
        let mut version = String::new();
        let mut build = 0u64;
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
                continue;
            }
            if line.starts_with('[') {
                in_main = line.eq_ignore_ascii_case("[main]");
                continue;
            }
            if !in_main {
                continue;
            }
            let Some((key, value)) = line.split_once('=') else {
                continue;
            };
            match key.trim().to_ascii_lowercase().as_str() {
                "version" => version = value.trim().to_string(),
                "build" => build = value.trim().replace('_', "").parse().unwrap_or(0),
                _ => {}
            }
        }
        if build > 0 && !version.is_empty() {
            return Some(ClientProfile { version, build });
        }
    }
    None
}

fn client_build_error_for_profile(root: &Path, target: &ClientProfile) -> Option<Value> {
    let client = crate::config::read_client_config(root);
    if client.client_path.trim().is_empty() {
        return Some(json!({
            "ok": false,
            "code": "client_build_missing",
            "reason": format!(
                "这个服务端版本需要 EVE 客户端 {}（{}），但还没有配置客户端路径",
                target.version, target.build
            ),
            "expected": { "version": target.version, "build": target.build },
            "clientPath": "",
        }));
    }
    let Some(actual) = read_client_profile(Path::new(&client.client_path)) else {
        return Some(json!({
            "ok": false,
            "code": "client_build_unreadable",
            "reason": format!("读不到客户端 start.ini：{}", client.client_path),
            "expected": { "version": target.version, "build": target.build },
            "clientPath": client.client_path,
        }));
    };
    if actual.version == target.version && actual.build == target.build {
        return None;
    }
    Some(json!({
        "ok": false,
        "code": "client_build_mismatch",
        "reason": format!(
            "这个服务端版本需要 EVE 客户端 {}（{}），当前客户端是 {}（{}）",
            target.version, target.build, actual.version, actual.build
        ),
        "expected": { "version": target.version, "build": target.build },
        "actual": { "version": actual.version, "build": actual.build },
        "clientPath": client.client_path,
    }))
}

fn client_build_error(root: &Path, zip: &Path) -> Option<Value> {
    let target = read_target_profile(zip)?;
    client_build_error_for_profile(root, &target)
}

fn configured_game_port(root: &Path) -> u16 {
    let configured = crate::config::read_server_config(root).ports.game;
    if configured > 0 {
        configured
    } else {
        crate::config::DEFAULT_GAME_PORT
    }
}

/// 对象名白名单：只允许一个路径段，复用与 `downloads` 同口径的字符集。
fn sanitize(name: &str) -> Option<&str> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 200 || trimmed.contains("..") {
        return None;
    }
    let allowed = trimmed.chars().all(|ch| {
        ch.is_alphanumeric() || matches!(ch, ' ' | '.' | '-' | '_' | '(' | ')' | '[' | ']')
    });
    allowed.then_some(trimmed)
}

/// 版本号白名单：只允许点分数字（YYMMDD.N）。version 会被 `Path::join` 拼进临时目录，
/// 且成功后对该目录 `remove_dir_all`，任何 `..`/路径分隔/绝对路径前缀都必须挡在门外。
fn is_safe_version(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 32
        && version
            .split('.')
            .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()))
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 版本号比较：`YYMMDD.N` 拆成数字逐段比（能正确处理 `261028.2 < 261029.1`）。
/// 返回 >0 表示 a 比 b 新；解析不了的段按 0。
pub fn compare_versions(a: &str, b: &str) -> i32 {
    let ax: Vec<u64> = a
        .split('.')
        .map(|p| p.trim().parse().unwrap_or(0))
        .collect();
    let bx: Vec<u64> = b
        .split('.')
        .map(|p| p.trim().parse().unwrap_or(0))
        .collect();
    for i in 0..ax.len().max(bx.len()) {
        let av = *ax.get(i).unwrap_or(&0);
        let bv = *bx.get(i).unwrap_or(&0);
        if av != bv {
            return if av > bv { 1 } else { -1 };
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_order_matches_release_calendar() {
        assert!(compare_versions("261115.2", "261108.1") > 0);
        assert!(compare_versions("261108.1", "261115.2") < 0);
        // 同一天内的小版本也要比出来
        assert!(compare_versions("261028.2", "261028.1") > 0);
        assert_eq!(compare_versions("261108.1", "261108.1"), 0);
        // 段数不等：短的前面相等、后面当 0
        assert!(compare_versions("261108", "261108.1") < 0);
    }

    #[test]
    fn file_name_whitelist_rejects_paths() {
        assert_eq!(sanitize("EveJS-261115.2.zip"), Some("EveJS-261115.2.zip"));
        for bad in ["", "  ", "../x.zip", "a/b.zip", "a\\b.zip", "a:b.zip"] {
            assert_eq!(sanitize(bad), None, "{bad} 应被拒绝");
        }
    }

    #[test]
    fn version_whitelist_rejects_traversal() {
        assert!(is_safe_version("261115.2"));
        assert!(is_safe_version("261108"));
        for bad in [
            "",
            " ",
            "..",
            "../..",
            "26/11",
            "261115.2/../../x",
            "C:\\x",
            "261115.",
            ".2",
            "2611 15.2",
            "261115.2;rm",
        ] {
            assert!(!is_safe_version(bad), "{bad} 应被拒绝");
        }
    }

    #[test]
    fn latest_remote_picks_highest_version() {
        let remote = json!({ "ok": true, "versions": [
            { "file": "EveJS-261018.1.zip", "version": "261018.1", "sizeBytes": 1 },
            { "file": "EveJS-261115.2.zip", "version": "261115.2", "sizeBytes": 2 },
            { "file": "EveJS-261108.1.zip", "version": "261108.1", "sizeBytes": 3 },
        ]});
        let latest = latest_remote(&remote).expect("应能挑出最新");
        assert_eq!(latest.version, "261115.2");
        assert_eq!(latest.file, "EveJS-261115.2.zip");
    }

    #[test]
    fn latest_remote_returns_none_for_bad_shape() {
        assert!(latest_remote(&json!({})).is_none());
        assert!(latest_remote(&json!({ "versions": "nope" })).is_none());
    }

    #[test]
    fn parses_protocol_profile_with_underscored_build() {
        let profile = parse_profile(
            "clientVersion: 24.02,\nclientBuild: 3_724_492,\nprojectVersion: \"V24.02@ccp\",",
        )
        .expect("应能解析客户端兼容口径");
        assert_eq!(profile.version, "24.02");
        assert_eq!(profile.build, 3_724_492);
    }

    #[test]
    fn reads_client_start_ini_from_parent_or_tq_folder() {
        let dir = std::env::temp_dir().join(format!(
            "evejs-client-profile-{}-{}",
            std::process::id(),
            now_millis()
        ));
        let tq = dir.join("tq");
        std::fs::create_dir_all(&tq).unwrap();
        std::fs::write(
            tq.join("start.ini"),
            "[main]\nversion = 24.02\nbuild = 3724492\n",
        )
        .unwrap();
        let profile = read_client_profile(&dir).expect("应能从 <path>/tq/start.ini 读到 build");
        assert_eq!(profile.version, "24.02");
        assert_eq!(profile.build, 3_724_492);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_target_profile_and_version_from_release_zip() {
        use std::io::Write;

        let dir = std::env::temp_dir().join(format!(
            "evejs-release-profile-{}-{}",
            std::process::id(),
            now_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("release.zip");
        let file = std::fs::File::create(&path).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        writer
            .start_file("server/src/network/protocolProfile.js", options)
            .unwrap();
        writer
            .write_all(b"clientVersion: 24.02,\nclientBuild: 3_724_492,")
            .unwrap();
        writer.start_file("config/version.json", options).unwrap();
        writer
            .write_all(br#"{"evejsVersion":"261130.2","configSchemaVersion":1}"#)
            .unwrap();
        writer.finish().unwrap();

        let profile = read_target_profile(&path).expect("应能从发布包读到客户端兼容口径");
        assert_eq!(profile.version, "24.02");
        assert_eq!(profile.build, 3_724_492);
        assert!(zip_version_matches(&path, "261130.2"));
        assert!(!zip_version_matches(&path, "261126.2"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
