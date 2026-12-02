//! 客户端增强（内置组件，**不走模组体系**）。
//!
//! 首批组件：EveJS DLSS5 + ReShade。用户可以在设置页安装 / 验证 / 更新 /
//! 修复 / 卸载，配置神经渲染开关。安装是**对物理客户端全局**的（helper 把
//! ReShade / DLSS 运行时补进客户端 bin64）；神经渲染偏好写在启动器私有目录里，
//! 启动客户端时用环境变量把它接给 ReShade。
//!
//! 设计要点：
//!   · 只执行固定 URL + 固定 SHA-256 的包，helper 也从解压包里取；
//!   · 绝不改 `E:\Games\EveJSsever` 下的服务端文件（安装前要求 `EvEJSConfig.bat`
//!     已存在，避免 helper 顺手补写服务端配置）；
//!   · 一切可变数据放在 `_launcher/client-enhancements/dlss5/`；
//!   · 包只解压一次、可重试；安装失败保留包，下一次不必重下。
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::config;
use crate::net;
use crate::runtime::RuntimePaths;

mod manifest;
pub use manifest::{COMPONENT_ID, DISPLAY_NAME};

/// 无账号启动（直接点「启动客户端」）时使用的档案 id
const DEFAULT_PROFILE: &str = "default";
/// 运行时清单缓存有效期（6 小时）
const MANIFEST_TTL_SECS: u64 = 6 * 60 * 60;
/// 安装 / 恢复的 PowerShell 超时（含上游 109 MB 运行时下载）
const BUDGET_INSTALL_SECS: u64 = 1800;
/// 移除 / 停用的超时
const BUDGET_REMOVE_SECS: u64 = 600;
/// 验证 / prepare_profile 的超时
const BUDGET_FAST_SECS: u64 = 180;

/* ------------------------------ 路径 ------------------------------ */

fn base_dir(runtime: &RuntimePaths) -> PathBuf {
    runtime.root.join("client-enhancements").join("dlss5")
}

fn packages_dir(runtime: &RuntimePaths) -> PathBuf {
    base_dir(runtime).join("packages")
}

fn package_root(runtime: &RuntimePaths, version: &str) -> PathBuf {
    packages_dir(runtime)
        .join(version)
        .join(manifest::PACKAGE_ROOT_DIR)
}

fn state_path(runtime: &RuntimePaths) -> PathBuf {
    base_dir(runtime).join("state.json")
}

fn profiles_dir(runtime: &RuntimePaths) -> PathBuf {
    base_dir(runtime).join("profiles")
}

fn profile_root(runtime: &RuntimePaths, profile: &str) -> PathBuf {
    profiles_dir(runtime).join(profile)
}

fn profile_mod_data(runtime: &RuntimePaths, profile: &str) -> PathBuf {
    profile_root(runtime, profile).join("mod-data")
}

fn reshade_ini(runtime: &RuntimePaths, profile: &str) -> PathBuf {
    profile_mod_data(runtime, profile).join("ReShade.ini")
}

fn manifest_cache_path(runtime: &RuntimePaths) -> PathBuf {
    runtime
        .cache
        .join("client-enhancements")
        .join("dlss5-manifest.json")
}

/// 账号 key → 稳定的档案目录名（含短哈希，避免 `a b` / `a_b` 这类清洗后撞名）。
fn profile_key(account: &str) -> String {
    let raw = account.trim();
    if raw.is_empty() {
        return DEFAULT_PROFILE.to_string();
    }
    let mut cleaned = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
            cleaned.push(ch);
        } else {
            cleaned.push('_');
        }
    }
    let cleaned = cleaned
        .trim_matches('.')
        .chars()
        .take(40)
        .collect::<String>();
    let hash = raw.bytes().fold(2_166_136_261u32, |acc, byte| {
        (acc ^ byte as u32).wrapping_mul(16_777_619)
    });
    format!("{cleaned}-{hash:08x}")
}

/// 客户端旁的 DLSS5 安装日志（helper 写）：`<tq 上级>/_evejs/dlss5/install/active-install.json`
fn journal_path(client_root: &str) -> Option<PathBuf> {
    let trimmed = client_root.trim();
    if trimmed.is_empty() {
        return None;
    }
    Path::new(trimmed).parent().map(|parent| {
        parent
            .join("_evejs")
            .join("dlss5")
            .join("install")
            .join("active-install.json")
    })
}

/* ------------------------------ 状态读写 ------------------------------ */

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn read_json_file(path: &Path) -> Option<Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
}

fn read_state(runtime: &RuntimePaths) -> Value {
    let value = read_json_file(&state_path(runtime)).unwrap_or_else(|| json!({}));
    if value.is_object() {
        value
    } else {
        json!({})
    }
}

fn write_state(runtime: &RuntimePaths, value: &Value) -> Result<(), String> {
    let path = state_path(runtime);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("创建状态目录失败：{err}"))?;
    }
    let text = serde_json::to_string_pretty(value).map_err(|err| err.to_string())?;
    fs::write(&path, text).map_err(|err| format!("写入状态失败：{err}"))
}

fn read_journal(client_root: &str) -> Option<Value> {
    journal_path(client_root).and_then(|path| read_json_file(&path))
}

fn journal_active(journal: &Option<Value>) -> bool {
    journal
        .as_ref()
        .and_then(|value| value.get("status"))
        .and_then(Value::as_str)
        == Some("installed")
}

/// 当前实际安装的版本：优先 helper 日志，其次启动器状态文件。
fn resolve_version(runtime: &RuntimePaths, client_root: &str) -> Option<String> {
    let journal = read_journal(client_root);
    let status = journal
        .as_ref()
        .and_then(|value| value.get("status"))
        .and_then(Value::as_str);
    let from_journal = || {
        journal
            .as_ref()
            .and_then(|value| value.get("integrationVersion"))
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    let from_state = || {
        read_state(runtime)
            .get("installedVersion")
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    match status {
        // 真正装着：以 helper 日志的版本为准
        Some("installed") => from_journal().or_else(from_state),
        // 已经还原成原始客户端：无论日志里留下什么版本号都不算装着
        Some("restored") | Some("rolledBack") => None,
        // 其它（恢复中 / 读不到）：启动器状态优先，其次日志兜底
        _ => from_state().or_else(from_journal),
    }
}

fn version_tuple(text: &str) -> (u64, u64, u64) {
    let mut parts = text.trim().split('.').map(|part| {
        part.chars()
            .take_while(char::is_ascii_digit)
            .collect::<String>()
            .parse::<u64>()
            .unwrap_or(0)
    });
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

fn version_less(a: &str, b: &str) -> bool {
    version_tuple(a) < version_tuple(b)
}

/* ------------------------------ 组件清单（内置 + R2） ------------------------------ */

fn pick_newer(a: manifest::PackageSpec, b: manifest::PackageSpec) -> manifest::PackageSpec {
    if version_less(&a.version, &b.version) {
        b
    } else {
        a
    }
}

/// 组件包下载地址白名单。
///
/// 运行时清单来自网络，一旦被篡改/投毒就会变成「下载并执行任意 PowerShell」的入口。
/// 这里只放行两类来源：
///   · 我们自己的下载域 `https://evejs.5318.cm/`；
///   · DLSS5 上游 GitHub Release（`https://github.com/V0nCleef/EveJS-DLSS5/`，
///     重定向到 objects.githubusercontent.com 由 GitHub 自己控制）。
fn is_allowed_component_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    if !lower.starts_with("https://") {
        return false;
    }
    if lower.starts_with("https://evejs.5318.cm/") {
        return true;
    }
    lower.starts_with("https://github.com/v0ncleef/evejs-dlss5/")
}

/// SHA-256 必须是 64 位十六进制（长度不足/多余的字符一律拒绝）。
fn is_sha256_hex(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// 解析 R2 清单：`{ latest, packages:[{version,url,sha256,size,supportedClientBuilds}] }`
fn parse_manifest_spec(value: &Value) -> Option<manifest::PackageSpec> {
    let latest = value.get("latest").and_then(Value::as_str)?;
    let packages = value.get("packages").and_then(Value::as_array)?;
    let package = packages
        .iter()
        .find(|item| item.get("version").and_then(Value::as_str) == Some(latest))?;
    let url = package
        .get("url")
        .and_then(Value::as_str)?
        .trim()
        .to_string();
    let sha256 = package
        .get("sha256")
        .and_then(Value::as_str)?
        .trim()
        .to_ascii_lowercase();
    let size = package.get("size").and_then(Value::as_u64).unwrap_or(0);
    // 远程清单必须来自受控来源，且摘要/大小都合法 —— 否则直接丢弃（回退内置/缓存）。
    if !is_allowed_component_url(&url) || !is_sha256_hex(&sha256) || size == 0 {
        return None;
    }
    let supported = package
        .get("supportedClientBuilds")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_u64)
                .map(|value| value as u32)
                .collect::<Vec<u32>>()
        })
        .unwrap_or_default();
    Some(manifest::PackageSpec {
        version: latest.to_string(),
        url,
        sha256,
        size,
        supported_client_builds: supported,
    })
}

/// 读缓存清单（仅当缓存未过期）。返回 None 表示应回退内置清单。
fn read_cached_spec(runtime: &RuntimePaths) -> Option<manifest::PackageSpec> {
    let value = read_json_file(&manifest_cache_path(runtime))?;
    let fetched = value.get("fetchedAt").and_then(Value::as_u64).unwrap_or(0);
    if now_secs().saturating_sub(fetched) > MANIFEST_TTL_SECS {
        return None;
    }
    value.get("manifest").and_then(parse_manifest_spec)
}

/// 拉取 R2 运行时清单并写缓存（阻塞；调用方放 spawn_blocking / blocking）。
fn fetch_remote_spec(runtime: &RuntimePaths) -> Result<manifest::PackageSpec, String> {
    let url = format!("{}?cb={}", manifest::MANIFEST_URL, now_secs());
    let response = net::get(&url, "application/json", std::time::Duration::from_secs(15))?;
    if response.status != 200 {
        return Err(format!("组件清单返回 HTTP {}", response.status));
    }
    let value = response
        .json()
        .ok_or_else(|| "组件清单不是有效 JSON".to_string())?;
    let spec = parse_manifest_spec(&value)
        .ok_or_else(|| "组件清单里没有匹配 latest 的有效包".to_string())?;
    let cache = json!({ "fetchedAt": now_secs(), "manifest": value });
    let path = manifest_cache_path(runtime);
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string_pretty(&cache) {
        let _ = fs::write(&path, text);
    }
    Ok(spec)
}

/// 安装 / 更新前解析要装的版本（联网优先，失败回退内置；绝不低于内置版本）。
fn spec_for_install(runtime: &RuntimePaths) -> manifest::PackageSpec {
    let embedded = manifest::embedded();
    match fetch_remote_spec(runtime) {
        Ok(remote) => pick_newer(embedded, remote),
        Err(_) => match read_cached_spec(runtime) {
            Some(cached) => pick_newer(embedded, cached),
            None => embedded,
        },
    }
}

/* ------------------------------ 状态汇总 ------------------------------ */

/// 组件状态（UI 用）。只读，不联网、不启动 PowerShell。
pub fn status(repo_root: &Path, runtime: &RuntimePaths) -> Value {
    let client = config::read_client_config(repo_root);
    let latest = pick_newer(
        manifest::embedded(),
        read_cached_spec(runtime).unwrap_or_else(manifest::embedded),
    );
    let latest_version = latest.version.clone();
    let supported_builds = latest.supported_client_builds.clone();
    let latest_size = latest.size;
    let journal = read_journal(&client.client_path);
    let active = journal_active(&journal);
    let installed_version = resolve_version(runtime, &client.client_path);
    let package_ready = installed_version
        .as_deref()
        .map(|version| {
            package_root(runtime, version)
                .join("evejs-launcher.mod.json")
                .is_file()
        })
        .unwrap_or(false);
    let profile_ready = reshade_ini(runtime, DEFAULT_PROFILE).is_file();

    let state = if !active {
        if installed_version.is_some() {
            "repair_required"
        } else {
            "not_installed"
        }
    } else if installed_version
        .as_deref()
        .map(|version| version_less(version, &latest_version))
        .unwrap_or(false)
    {
        "update_available"
    } else {
        "installed"
    };

    json!({
        "ok": true,
        "component": COMPONENT_ID,
        "displayName": DISPLAY_NAME,
        "state": state,
        "installed": active,
        "installedVersion": installed_version,
        "latestVersion": latest_version,
        "packageReady": package_ready,
        "profileReady": profile_ready,
        "clientRoot": client.client_path,
        "supportedClientBuilds": supported_builds,
        "size": latest_size,
    })
}

/// `enhancement:refresh`：强制拉一次 R2 清单再回状态（网络失败不报错，沿用内置/缓存）。
pub fn refresh(repo_root: &Path, runtime: &RuntimePaths) -> Value {
    let _ = fetch_remote_spec(runtime);
    status(repo_root, runtime)
}

/* ------------------------------ 包准备 ------------------------------ */

fn extract_zip(
    zip: &Path,
    dest: &Path,
    mut on_progress: impl FnMut(usize, usize),
) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(|err| format!("创建解压目录失败：{err}"))?;
    let file = fs::File::open(zip).map_err(|err| format!("打开 ZIP 失败：{err}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|err| format!("ZIP 无效：{err}"))?;
    let total = archive.len();
    for index in 0..archive.len() {
        on_progress(index, total);
        let mut entry = archive
            .by_index(index)
            .map_err(|err| format!("读取 ZIP 条目失败：{err}"))?;
        if entry
            .unix_mode()
            .map(|mode| mode & 0xF000 == 0xA000)
            .unwrap_or(false)
        {
            return Err("ZIP 内含符号链接，已拒绝解压".to_string());
        }
        let Some(relative) = entry.enclosed_name() else {
            return Err("ZIP 内含越界路径，已拒绝解压".to_string());
        };
        let output = dest.join(relative);
        if entry.is_dir() {
            fs::create_dir_all(&output).map_err(|err| format!("创建目录失败：{err}"))?;
            continue;
        }
        if let Some(parent) = output.parent() {
            fs::create_dir_all(parent).map_err(|err| format!("创建目录失败：{err}"))?;
        }
        let mut sink = fs::File::create(&output).map_err(|err| format!("写入文件失败：{err}"))?;
        std::io::copy(&mut entry, &mut sink).map_err(|err| format!("解压文件失败：{err}"))?;
    }
    on_progress(total, total);
    Ok(())
}

/// 下载 + 校验 + 解压组件包（阻塞；调用方放 spawn_blocking）。返回包根目录。
fn prepare_package(
    runtime: &RuntimePaths,
    spec: &manifest::PackageSpec,
    mut on_progress: impl FnMut(&str, u8, Option<String>),
) -> Result<PathBuf, String> {
    let root = package_root(runtime, &spec.version);
    if root.join("evejs-launcher.mod.json").is_file() {
        on_progress("done", 100, None);
        return Ok(root);
    }
    let cache_dir = packages_dir(runtime).join(".cache");
    fs::create_dir_all(&cache_dir).map_err(|err| format!("创建下载目录失败：{err}"))?;
    let zip_path = cache_dir.join(format!("EveJS-DLSS5-{}.zip", spec.version));

    let cached_ok = zip_path.is_file()
        && match crate::mods::pkg::sha256_file(&zip_path) {
            Ok((hash, _)) => hash.eq_ignore_ascii_case(&spec.sha256),
            Err(_) => false,
        };
    if !cached_ok {
        if zip_path.exists() {
            let _ = fs::remove_file(&zip_path);
        }
        on_progress("download", 0, None);
        let mut last_percent = 0u8;
        net::download(&spec.url, &zip_path, Some(spec.size), |received, total| {
            let total = total.filter(|size| *size > 0).unwrap_or(spec.size);
            if total == 0 {
                return;
            }
            // 下载占 0–70
            let percent = ((received as f64 / total as f64) * 70.0).round() as u8;
            let percent = percent.min(70);
            if percent != last_percent {
                last_percent = percent;
                on_progress("download", percent, None);
            }
        })?;
    }

    on_progress("verify", 72, None);
    let (hash, size) = crate::mods::pkg::sha256_file(&zip_path)?;
    if !hash.eq_ignore_ascii_case(&spec.sha256) {
        let _ = fs::remove_file(&zip_path);
        return Err(format!(
            "组件包校验失败（SHA-256 不符，得到 {}），已删除下载文件，请重试",
            crate::mods::pkg::short_sha(&hash)
        ));
    }
    if spec.size > 0 && size != spec.size {
        let _ = fs::remove_file(&zip_path);
        return Err(format!(
            "组件包大小不符：期望 {} 字节，实际 {size} 字节",
            spec.size
        ));
    }

    let version_dir = packages_dir(runtime).join(&spec.version);
    if version_dir.exists() {
        fs::remove_dir_all(&version_dir).map_err(|err| format!("清理旧版本失败：{err}"))?;
    }
    on_progress("extract", 75, None);
    let mut last_extract = 0u8;
    extract_zip(&zip_path, &version_dir, |done, total| {
        if total == 0 {
            return;
        }
        // 解压占 75–80
        let percent = 75 + ((done as f64 / total as f64) * 5.0).round() as u8;
        let percent = percent.min(80);
        if percent != last_extract {
            last_extract = percent;
            on_progress("extract", percent, None);
        }
    })?;
    if !root.join("evejs-launcher.mod.json").is_file() {
        return Err("解压后缺少 evejs-launcher.mod.json，组件包不完整".to_string());
    }
    Ok(root)
}

/* ------------------------------ helper 调用 ------------------------------ */

static REQUEST_COUNTER: AtomicU64 = AtomicU64::new(0);

fn next_guid() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let counter = REQUEST_COUNTER.fetch_add(1, Ordering::Relaxed) as u128;
    let mixed = nanos ^ ((std::process::id() as u128) << 96) ^ (counter << 32);
    let hex = format!("{mixed:032x}");
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

fn profile_request(runtime: &RuntimePaths, profile: &str) -> Result<Value, String> {
    let root = profile_root(runtime, profile);
    fs::create_dir_all(profile_mod_data(runtime, profile))
        .map_err(|err| format!("创建配置目录失败：{err}"))?;
    let root = fs::canonicalize(&root).map_err(|err| format!("解析配置目录失败：{err}"))?;
    let mod_data = root.join("mod-data");
    Ok(json!({
        "id": profile,
        "root": root.to_string_lossy(),
        "settingsRoot": root.to_string_lossy(),
        "modDataRoot": mod_data.to_string_lossy(),
    }))
}

fn helper_budget(action: &str) -> u64 {
    match action {
        "install" | "recover" => BUDGET_INSTALL_SECS,
        "prepare_disable" | "prepare_remove" => BUDGET_REMOVE_SECS,
        _ => BUDGET_FAST_SECS,
    }
}

/// 跑上游 helper。成功返回 reply（`success=true`），失败返回带 helper message 的 Err。
// 参数都是调用点直接决定、且每处都要用到的上下文（runtime / 包 / 动作 / 客户端 / 服务端 /
// 版本 / 神经渲染），打包成结构体反而更难读，所以这里显式放行。
#[allow(clippy::too_many_arguments)]
async fn run_helper(
    runtime: &RuntimePaths,
    package_root: &Path,
    action: &str,
    profile: Option<Value>,
    client_root: &str,
    evejs_root: &str,
    version: &str,
    neural: bool,
) -> Result<Value, String> {
    let helper = package_root
        .join("EveJS-Integration")
        .join("Invoke-LauncherMod.ps1");
    if !helper.is_file() {
        return Err("组件包缺少 EveJS-Integration/Invoke-LauncherMod.ps1".to_string());
    }
    let op_dir = runtime
        .temp
        .join("client-enhancements")
        .join(format!("op-{}", next_guid()));
    fs::create_dir_all(&op_dir).map_err(|err| format!("创建操作目录失败：{err}"))?;
    let request_path = op_dir.join("request.json");
    let result_path = op_dir.join("result.json");
    let request = json!({
        "protocol": "evejs_launcher_mod_v1",
        "requestId": next_guid(),
        "action": action,
        "mod": {
            "id": COMPONENT_ID,
            "version": version,
            "identity": format!("{}@{}", COMPONENT_ID, version),
            "root": evejs_root,
            "path": package_root.to_string_lossy(),
        },
        "runtime": {
            "backend": "native",
            "evejsRoot": evejs_root,
            "clientRoot": client_root,
        },
        "profile": profile,
        "settings": {
            "global": {},
            "profile": { "neural_rendering": neural },
        },
    });
    fs::write(
        &request_path,
        serde_json::to_string_pretty(&request).map_err(|err| err.to_string())?,
    )
    .map_err(|err| format!("写入 helper 请求失败：{err}"))?;

    let mut command = tokio::process::Command::new("powershell.exe");
    command
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(&helper)
        .arg("-RequestPath")
        .arg(&request_path)
        .arg("-ResultPath")
        .arg(&result_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use crate::win32::CREATE_NO_WINDOW;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let budget = std::time::Duration::from_secs(helper_budget(action));
    let output = match tokio::time::timeout(budget, command.output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(err)) => return Err(format!("启动 DLSS5 helper 失败：{err}")),
        Err(_) => return Err("DLSS5 操作超时，请稍后在组件卡片点「恢复」或重试".to_string()),
    };

    let reply = read_json_file(&result_path);
    match reply {
        Some(value) if value.get("success") == Some(&Value::Bool(true)) => Ok(value),
        Some(value) => {
            let message = value
                .get("message")
                .and_then(Value::as_str)
                .filter(|text| !text.trim().is_empty())
                .unwrap_or("DLSS5 操作失败");
            Err(message.to_string())
        }
        None => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            let detail = if stderr.trim().is_empty() {
                stdout
            } else {
                stderr
            };
            let detail = crate::sidecar::first_line(&detail);
            Err(if detail.trim().is_empty() {
                "DLSS5 helper 没有返回结果".to_string()
            } else {
                format!("DLSS5 helper 失败：{detail}")
            })
        }
    }
}

/* ------------------------------ INI 读写 ------------------------------ */

#[derive(Default)]
struct Ini {
    global: Vec<(String, String)>,
    sections: Vec<(String, Vec<(String, String)>)>,
}

impl Ini {
    fn parse(text: &str) -> Self {
        let mut ini = Ini::default();
        let mut current: Option<usize> = None;
        for raw in text.lines() {
            let line = raw.trim();
            if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
                continue;
            }
            if line.starts_with('[') && line.ends_with(']') {
                let name = line[1..line.len() - 1].trim().to_string();
                ini.sections.push((name, Vec::new()));
                current = Some(ini.sections.len() - 1);
                continue;
            }
            let Some((key, value)) = line.split_once('=') else {
                continue;
            };
            let key = key.trim().to_string();
            let value = value.trim().to_string();
            match current {
                Some(index) => upsert(&mut ini.sections[index].1, &key, &value),
                None => upsert(&mut ini.global, &key, &value),
            }
        }
        ini
    }

    fn upsert_global(&mut self, key: &str, value: &str) {
        upsert(&mut self.global, key, value);
    }

    fn upsert(&mut self, section: &str, key: &str, value: &str) {
        if let Some(index) = self
            .sections
            .iter()
            .position(|(name, _)| name.eq_ignore_ascii_case(section))
        {
            upsert(&mut self.sections[index].1, key, value);
        } else {
            self.sections.push((
                section.to_string(),
                vec![(key.to_string(), value.to_string())],
            ));
        }
    }

    fn get(&self, section: &str, key: &str) -> Option<String> {
        self.sections
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(section))
            .and_then(|(_, entries)| {
                entries
                    .iter()
                    .find(|(name, _)| name.eq_ignore_ascii_case(key))
                    .map(|(_, value)| value.clone())
            })
    }

    fn render(&self) -> String {
        let mut out = String::new();
        out.push_str("; managed by EveJS Launcher\r\n");
        for (key, value) in &self.global {
            out.push_str(&format!("{key}={value}\r\n"));
        }
        for (name, entries) in &self.sections {
            out.push_str(&format!("\r\n[{name}]\r\n"));
            for (key, value) in entries {
                out.push_str(&format!("{key}={value}\r\n"));
            }
        }
        out
    }
}

fn upsert(entries: &mut Vec<(String, String)>, key: &str, value: &str) {
    if let Some(entry) = entries
        .iter_mut()
        .find(|(name, _)| name.eq_ignore_ascii_case(key))
    {
        entry.1 = value.to_string();
    } else {
        entries.push((key.to_string(), value.to_string()));
    }
}

fn read_ini(path: &Path) -> Ini {
    fs::read_to_string(path)
        .map(|text| Ini::parse(&text))
        .unwrap_or_default()
}

fn write_ini(path: &Path, ini: &Ini) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("创建配置目录失败：{err}"))?;
    }
    let staged = path.with_extension(format!("tmp-{}", std::process::id()));
    fs::write(&staged, ini.render()).map_err(|err| format!("写入 ReShade.ini 失败：{err}"))?;
    fs::rename(&staged, path).map_err(|err| {
        let _ = fs::remove_file(&staged);
        format!("替换 ReShade.ini 失败：{err}")
    })
}

/// 把 helper `prepare_profile` 返回的 contributions 落到私有目录。
fn apply_contributions(mod_data: &Path, contributions: &[Value]) -> Result<(), String> {
    let mut files: BTreeMap<PathBuf, Ini> = BTreeMap::new();
    for item in contributions {
        let Some(path) = item.get("path").and_then(Value::as_str) else {
            continue;
        };
        let full = mod_data.join(path);
        if !files.contains_key(&full) {
            files.insert(full.clone(), read_ini(&full));
        }
        let Some(ini) = files.get_mut(&full) else {
            continue;
        };
        let value = item
            .get("value")
            .map(|raw| {
                raw.as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| raw.to_string())
            })
            .unwrap_or_default();
        let keys = item.get("key").and_then(Value::as_array);
        match keys {
            Some(parts) if parts.len() >= 2 => {
                let section = parts[0].as_str().unwrap_or_default();
                let key = parts[1].as_str().unwrap_or_default();
                ini.upsert(section, key, &value);
            }
            Some(parts) if parts.len() == 1 => {
                ini.upsert_global(parts[0].as_str().unwrap_or_default(), &value);
            }
            _ => {}
        }
    }
    for (path, ini) in files {
        write_ini(&path, &ini)?;
    }
    Ok(())
}

/* ------------------------------ 配置档案 ------------------------------ */

/// 准备某个账号的档案：调用 helper `prepare_profile`，把私有 ReShade.ini 生成出来。
async fn ensure_profile(
    runtime: &RuntimePaths,
    package_root: &Path,
    client_root: &str,
    evejs_root: &str,
    version: &str,
    account: &str,
    neural: bool,
) -> Result<(), String> {
    let key = profile_key(account);
    let profile = profile_request(runtime, &key)?;
    let reply = run_helper(
        runtime,
        package_root,
        "prepare_profile",
        Some(profile),
        client_root,
        evejs_root,
        version,
        neural,
    )
    .await?;
    let contributions = reply
        .get("contributions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    apply_contributions(&profile_mod_data(runtime, &key), &contributions)?;
    let ini_path = reshade_ini(runtime, &key);
    let mut ini = read_ini(&ini_path);
    ini.upsert(
        "RenoDX.DLSS5",
        "NeuralUplift",
        if neural { "1" } else { "0" },
    );
    write_ini(&ini_path, &ini)?;
    Ok(())
}

/// `enhancement:settingsGet`：读某个账号档案的神经渲染开关。
pub fn settings_get(runtime: &RuntimePaths, account: &str) -> Value {
    let ini_path = reshade_ini(runtime, &profile_key(account));
    let prepared = ini_path.is_file();
    let neural = if prepared {
        read_ini(&ini_path)
            .get("RenoDX.DLSS5", "NeuralUplift")
            .map(|value| value.trim() != "0")
            .unwrap_or(true)
    } else {
        true
    };
    json!({ "ok": true, "prepared": prepared, "neural": neural, "account": account })
}

/// `enhancement:settingsSave`：写某个账号档案的神经渲染开关。
pub async fn settings_save(
    repo_root: &Path,
    runtime: &RuntimePaths,
    account: &str,
    neural: bool,
) -> Value {
    let client = config::read_client_config(repo_root);
    let Some(version) = resolve_version(runtime, &client.client_path) else {
        return json!({ "ok": false, "reason": "DLSS5 尚未安装，无法保存神经渲染设置" });
    };
    let pkg = package_root(runtime, &version);
    if !pkg.join("evejs-launcher.mod.json").is_file() {
        return json!({ "ok": false, "reason": "组件包缺失，请先在组件卡片点「安装」或「修复」" });
    }
    let ini_path = reshade_ini(runtime, &profile_key(account));
    if !ini_path.is_file() {
        let evejs = repo_root.to_string_lossy().to_string();
        let actual = manifest_version(&pkg);
        if let Err(reason) = ensure_profile(
            runtime,
            &pkg,
            &client.client_path,
            &evejs,
            &actual,
            account,
            neural,
        )
        .await
        {
            return json!({ "ok": false, "reason": reason });
        }
    } else {
        let mut ini = read_ini(&ini_path);
        ini.upsert(
            "RenoDX.DLSS5",
            "NeuralUplift",
            if neural { "1" } else { "0" },
        );
        if let Err(reason) = write_ini(&ini_path, &ini) {
            return json!({ "ok": false, "reason": reason });
        }
    }
    json!({ "ok": true, "prepared": true, "neural": neural })
}

/// helper 的 mod.version 必须与包内的 `AdapterVersion` 完全一致；以包内清单为准。
fn manifest_version(pkg: &Path) -> String {
    let manifest_value = read_json_file(&pkg.join("evejs-launcher.mod.json"));
    let version = manifest_value
        .as_ref()
        .and_then(|value| value.get("version"))
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
        .map(str::to_string);
    version.unwrap_or_else(|| manifest::embedded().version)
}

/* ------------------------------ 动作 ------------------------------ */

fn fail(reason: impl Into<String>) -> Value {
    json!({ "ok": false, "reason": reason.into() })
}

fn preflight(repo_root: &Path) -> Result<config::ClientConfig, String> {
    let client = config::read_client_config(repo_root);
    if client.client_path.trim().is_empty() || !Path::new(&client.client_path).is_dir() {
        return Err("客户端路径无效，请先在「设置」里配置客户端目录".to_string());
    }
    // 上游 helper 的 install 会读 `tools/ClientSETUP/scripts/EvEJSConfig.bat`，
    // 缺失时会**自己补写**一份。为避免动服务端文件，这里强制要求它已存在
    // （用户在设置里保存过客户端路径就会生成）。
    let config_bat = repo_root
        .join("tools")
        .join("ClientSETUP")
        .join("scripts")
        .join("EvEJSConfig.bat");
    if !config_bat.is_file() {
        return Err(
            "未找到 tools/ClientSETUP/scripts/EvEJSConfig.bat，请先在「设置」里保存一次客户端路径"
                .to_string(),
        );
    }
    Ok(client)
}

/// 安装（或更新）到内置最新版。
pub async fn install(
    repo_root: &Path,
    runtime: &RuntimePaths,
    on_progress: impl FnMut(&str, u8, Option<String>) + Send + 'static,
) -> Value {
    let client = match preflight(repo_root) {
        Ok(client) => client,
        Err(reason) => return fail(reason),
    };
    let rt = runtime.clone();
    // spawn_blocking 里的下载 / 解压也要回报，但回调本身要留给后面的安装阶段用：
    // 用 Arc<Mutex<Option<...>>> 共享同一个 FnMut；每段取锁后立刻放掉，
    // 这样跨 await 时不会持有 MutexGuard（Future 才满足 Send）。
    let progress = std::sync::Arc::new(std::sync::Mutex::new(Some(on_progress)));
    let progress_for_download = std::sync::Arc::clone(&progress);
    let package = match tokio::task::spawn_blocking(move || {
        let spec = spec_for_install(&rt);
        prepare_package(&rt, &spec, |phase, percent, message| {
            if let Ok(mut slot) = progress_for_download.lock() {
                if let Some(cb) = slot.as_mut() {
                    cb(phase, percent, message);
                }
            }
        })
    })
    .await
    {
        Ok(Ok(path)) => path,
        Ok(Err(reason)) => return fail(reason),
        Err(err) => return fail(format!("下载任务失败：{err}")),
    };
    let evejs = repo_root.to_string_lossy().to_string();
    let actual = manifest_version(&package);
    emit_progress(&progress, "install", 82);
    if let Err(reason) = run_helper(
        runtime,
        &package,
        "install",
        None,
        &client.client_path,
        &evejs,
        &actual,
        true,
    )
    .await
    {
        return fail(reason);
    }
    let active = journal_active(&read_journal(&client.client_path));
    if !active {
        return fail("DLSS5 helper 报告成功，但未找到有效的安装日志，请点「恢复」后重试");
    }
    emit_progress(&progress, "profile", 95);
    if let Err(err) = write_state(
        runtime,
        &json!({
            "installedVersion": actual,
            "packageDir": package.to_string_lossy(),
            "clientRoot": client.client_path,
            "evejsRoot": evejs,
            "installedAt": now_secs(),
        }),
    ) {
        return fail(err);
    }
    // 安装成功后尽力准备默认档案（失败不拦安装，视觉仍由客户端共享 ReShade.ini 生效）
    let _ = ensure_profile(
        runtime,
        &package,
        &client.client_path,
        &evejs,
        &actual,
        DEFAULT_PROFILE,
        true,
    )
    .await;
    emit_progress(&progress, "done", 100);
    status(repo_root, runtime)
}

/// 取一次进度回调并立即释放锁（不跨 await 持有 MutexGuard）。
fn emit_progress(
    progress: &std::sync::Arc<std::sync::Mutex<Option<impl FnMut(&str, u8, Option<String>)>>>,
    phase: &str,
    percent: u8,
) {
    let callback = match progress.lock() {
        Ok(mut slot) => slot.take(),
        Err(poisoned) => poisoned.into_inner().take(),
    };
    if let Some(mut callback) = callback {
        callback(phase, percent, None);
        if let Ok(mut slot) = progress.lock() {
            *slot = Some(callback);
        }
    }
}

fn package_for_action(
    repo_root: &Path,
    runtime: &RuntimePaths,
) -> Result<(config::ClientConfig, String, PathBuf), String> {
    let client = preflight(repo_root)?;
    let Some(version) = resolve_version(runtime, &client.client_path) else {
        return Err("DLSS5 尚未安装".to_string());
    };
    let pkg = package_root(runtime, &version);
    if !pkg.join("evejs-launcher.mod.json").is_file() {
        return Err("组件包缺失，请重新点「安装」".to_string());
    }
    Ok((client, version, pkg))
}

pub async fn verify(repo_root: &Path, runtime: &RuntimePaths) -> Value {
    let (client, _version, pkg) = match package_for_action(repo_root, runtime) {
        Ok(item) => item,
        Err(reason) => return fail(reason),
    };
    let evejs = repo_root.to_string_lossy().to_string();
    let actual = manifest_version(&pkg);
    match run_helper(
        runtime,
        &pkg,
        "verify",
        None,
        &client.client_path,
        &evejs,
        &actual,
        true,
    )
    .await
    {
        Ok(_) => status(repo_root, runtime),
        Err(reason) => fail(reason),
    }
}

pub async fn recover(repo_root: &Path, runtime: &RuntimePaths) -> Value {
    let (client, version, pkg) = match package_for_action(repo_root, runtime) {
        Ok(item) => item,
        Err(reason) => return fail(reason),
    };
    let evejs = repo_root.to_string_lossy().to_string();
    let actual = manifest_version(&pkg);
    if let Err(reason) = run_helper(
        runtime,
        &pkg,
        "recover",
        None,
        &client.client_path,
        &evejs,
        &actual,
        true,
    )
    .await
    {
        return fail(reason);
    }
    let active = journal_active(&read_journal(&client.client_path));
    let _ = write_state(
        runtime,
        &json!({
            "installedVersion": if active { Some(version) } else { None },
            "packageDir": pkg.to_string_lossy(),
            "clientRoot": client.client_path,
            "evejsRoot": evejs,
            "installedAt": now_secs(),
        }),
    );
    status(repo_root, runtime)
}

pub async fn remove(repo_root: &Path, runtime: &RuntimePaths) -> Value {
    let (client, version, pkg) = match package_for_action(repo_root, runtime) {
        Ok(item) => item,
        Err(reason) => return fail(reason),
    };
    let evejs = repo_root.to_string_lossy().to_string();
    let actual = manifest_version(&pkg);
    if let Err(reason) = run_helper(
        runtime,
        &pkg,
        "prepare_remove",
        None,
        &client.client_path,
        &evejs,
        &actual,
        false,
    )
    .await
    {
        return fail(reason);
    }
    let _ = fs::remove_dir_all(packages_dir(runtime).join(&version));
    let _ = write_state(
        runtime,
        &json!({
            "installedVersion": null,
            "clientRoot": client.client_path,
            "evejsRoot": evejs,
            "removedAt": now_secs(),
        }),
    );
    status(repo_root, runtime)
}

/* ------------------------------ 客户端启动注入 ------------------------------ */

/// 客户端启动时把增强环境接进去（纯内存，不启动任何进程）。
///
/// · 只要状态显示已安装，就强制 `TRINITYPLATFORM=dx12`（神经渲染走 DX12）；
/// · 优先用该账号自己的私有 ReShade.ini；没有就回退默认档案，
///   都没有则只强制 DX12（共享 ReShade.ini 仍然生效）。
pub fn launch_env(env: &mut BTreeMap<String, String>, runtime: &RuntimePaths, account: &str) {
    let state = read_state(runtime);
    let installed = state
        .get("installedVersion")
        .and_then(Value::as_str)
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false);
    if !installed {
        return;
    }
    env.insert("TRINITYPLATFORM".to_string(), "dx12".to_string());
    let mut mod_data = profile_mod_data(runtime, &profile_key(account));
    if !mod_data.join("ReShade.ini").is_file() {
        let fallback = profile_mod_data(runtime, DEFAULT_PROFILE);
        if fallback.join("ReShade.ini").is_file() {
            mod_data = fallback;
        } else {
            return;
        }
    }
    if mod_data.join("ReShade.ini").is_file() {
        env.insert(
            "RESHADE_BASE_PATH_OVERRIDE".to_string(),
            mod_data.to_string_lossy().to_string(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(version: &str, url: &str, sha: &str, size: u64) -> Value {
        json!({
            "latest": version,
            "packages": [{
                "version": version,
                "url": url,
                "sha256": sha,
                "size": size,
                "supportedClientBuilds": [3_396_210, 3_724_492]
            }]
        })
    }

    const GOOD_SHA: &str = "634e4356890cb23f5409f556ab655d467c9a0ae40c97d54d2cecd231c35b3026";

    #[test]
    fn allows_own_domain_and_upstream_release() {
        assert!(is_allowed_component_url(
            "https://evejs.5318.cm/down/EveJS-DLSS5-0.5.17.zip"
        ));
        assert!(is_allowed_component_url(
            "https://github.com/V0nCleef/EveJS-DLSS5/releases/download/v0.5.17/x.zip"
        ));
    }

    #[test]
    fn rejects_foreign_hosts_and_non_https() {
        assert!(!is_allowed_component_url(
            "https://evil.example.com/EveJS-DLSS5.zip"
        ));
        assert!(!is_allowed_component_url(
            "https://github.com/attacker/repo/releases/download/v1/x.zip"
        ));
        assert!(!is_allowed_component_url("http://evejs.5318.cm/down/x.zip"));
        assert!(!is_allowed_component_url("file:///C:/x.zip"));
    }

    #[test]
    fn sha_must_be_64_hex() {
        assert!(is_sha256_hex(GOOD_SHA));
        assert!(is_sha256_hex(&GOOD_SHA.to_ascii_uppercase()));
        assert!(!is_sha256_hex("abc"));
        assert!(!is_sha256_hex(&("z".repeat(64))));
    }

    #[test]
    fn parses_valid_manifest() {
        let value = spec(
            "0.5.17",
            "https://evejs.5318.cm/down/EveJS-DLSS5-0.5.17.zip",
            GOOD_SHA,
            2_583_523,
        );
        let parsed = parse_manifest_spec(&value).expect("valid manifest should parse");
        assert_eq!(parsed.version, "0.5.17");
        assert_eq!(parsed.size, 2_583_523);
        assert_eq!(parsed.supported_client_builds, vec![3_396_210, 3_724_492]);
    }

    #[test]
    fn rejects_untrusted_or_malformed_manifest() {
        // 外部主机
        assert!(parse_manifest_spec(&spec(
            "0.5.17",
            "https://evil.example.com/x.zip",
            GOOD_SHA,
            100
        ))
        .is_none());
        // 坏摘要
        assert!(parse_manifest_spec(&spec(
            "0.5.17",
            "https://evejs.5318.cm/down/x.zip",
            "deadbeef",
            100
        ))
        .is_none());
        // 未给 size
        assert!(parse_manifest_spec(&spec(
            "0.5.17",
            "https://evejs.5318.cm/down/x.zip",
            GOOD_SHA,
            0
        ))
        .is_none());
    }
}
