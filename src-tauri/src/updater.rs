//! 启动器自更新：清单检查 → 下载校验 → 交给 Go 更新器替换 exe。
//!
//! 直译现役版 `src/main/updater.ts`，逐条对齐：
//!   - 状态机与返回形状（`UpdateState` / `UpdateCheckResult`）一字不改，渲染层无需改；
//!   - 每次状态变化都广播 `update:changed`（载荷是数组，见 S2-D20）；
//!   - 清单地址优先级：`EVEJS_UPDATE_MANIFEST_URL` → 设置项 `updateManifestUrl` →
//!     `launcher.config.json.updateManifestUrl` → 内置默认（GitHub Releases）；
//!   - 下载边下边回报，先算 SHA256 再进 `ready`，校验失败删包；
//!   - 替换动作**不重写**：继续复用现役版的 Go 更新器（与外壳框架无关），
//!     `--target/--source/--pid/--from/--to/--restart` 参数逐位一致。
//!
//! 与现役版的差异见 `docs/S2-更新器-实施记录.md`。
use crate::config;
use crate::net;
use crate::runtime::RuntimePaths;
use serde_json::{json, Map, Value};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter, Manager};

/// **通道隔离（S7 §2.2 方案 #2）**：新外壳读 `stable` 通道，**故意**不再与现役 Electron 的
/// `releases/latest` 相同。
///
/// 现役 Electron 0.1.28 的默认清单地址与新外壳原本一模一样，而它只核 sha256、**不认 zip**：
/// `releases/latest` 一旦指向 Tauri 的便携 zip 清单，老更新器会把下载到的 zip 当成 exe
/// 替换掉主程序 —— 用户启动器直接报废（S7 §2.1 实测结论）。
///
/// 所以 Tauri 一侧固定走 `.../releases/download/stable/update-manifest.json`：
/// 发布后用 `node scripts/release-channel.mjs publish` 把新清单推到 `stable` release，
/// 而 `releases/latest` 由 `node scripts/release-channel.mjs pin-legacy` 钉在旧 Electron 通道。
pub const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/diguo520/EVEjs-launcher/releases/download/stable/update-manifest.json";

/// GitHub Release 的备用镜像前缀（官方地址永远排第一，按顺序回退）。
///
/// ghfast.top 是第三方公共加速服务，不是自建 CDN，可随时替换成自有 CDN 前缀；
/// 只有 https 前缀会被采用，且不拼接任何 token。镜像下载到的清单和资产仍分别经过
/// 内置公钥验签与 sha256 校验，失败就丢弃换下一个来源。
const DEFAULT_RELEASE_MIRROR_PREFIXES: [&str; 1] = ["https://ghfast.top/"];

/// 清单很小，超时按 API 口径给 30s
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(30);
/// 用户刚点过「取消」或校验失败的那个版本（M8/M9，2026-10-28）。
///
/// 病根：检查更新的排班是「开机 5s、每 30 分钟、窗口聚焦补查」，只要「有新版且没有下载在跑」
/// 就重起一个线程并清掉 CANCEL —— 用户点完取消，过一会儿它自己又下起来了（还是续传，
/// 进度从中间跳出来）；校验失败也会每 30 分钟白重下一整包。
/// 现在把这些版本记下来，自动流程**先别碰它**；手动点「立即更新」不受限（那是明确意愿）。
static HOLD_VERSION: Mutex<Option<String>> = Mutex::new(None);

/// 记下「先别再自动下这个版本」
fn hold_version(version: &str) {
    if version.is_empty() {
        return;
    }
    if let Ok(mut held) = HOLD_VERSION.lock() {
        *held = Some(version.to_string());
    }
}

/// 这个版本现在是不是被「先别自动下」按住
fn is_held(version: &str) -> bool {
    HOLD_VERSION
        .lock()
        .map(|held| held.as_deref() == Some(version))
        .unwrap_or(false)
}

/// 这一轮检查该不该**自动**起下载（N2：抽成纯函数才测得动）。
///
/// 全都要满足才起：有新版本、没有下载在跑、同一个版本还没下好、用户没有按住它。
/// 手动「立即更新」不走这里 —— 那是用户的明确意愿。
fn should_auto_download(
    before_state: &str,
    before_version: Option<&str>,
    latest: &str,
    available: bool,
    held: bool,
) -> bool {
    if !available || held {
        return false;
    }
    if before_state == "downloading" {
        return false;
    }
    !(before_state == "ready" && before_version == Some(latest))
}

/// 手动「立即更新」进来时清掉按住状态
fn clear_held() {
    if let Ok(mut held) = HOLD_VERSION.lock() {
        *held = None;
    }
}

/// 更新下载的互斥锁：**自动下载与手动「立即更新」在这里串行**（不是互相拒绝）。
///
/// 演进史值得留一句，因为它踩过两次：
///   · 0.6.1 之前只有自动路径用一个 swap 挡着，而 `update:download` 直调 `download_update`
///     完全不过问 —— 自动线程还没把状态翻成 downloading 的窗口里点「立即更新」，
///     两个写者会同时按文件长度 append 同一个 exe（体积超预期 → sha 失败 → 删包重下）；
///   · 2026-10-28（H5）改成原子标志 + 拒绝第二个写者：正确，但**太硬** ——
///     2026-10-29 的 L8 升级/回滚演练当场翻车：`update:check` 现在会自己起后台下载（自动更新），
///     紧跟其后的显式 `update:download` 被**拒绝**，三轮两方向全是「已有更新包正在下载」。
///
/// 现在是互斥锁：后来者**等**前面的做完（下载本身有各自的超时，不会无限等），
/// 再走 `download_update` 里的「正式名的包在且 sha 对得上就直接 ready」复用分支 ——
/// 不重复下载、不报错，演练与真实用户点「立即更新」都得到同一个结局。
static DOWNLOAD_LOCK: Mutex<()> = Mutex::new(());

/// 下载分块大小（与 `net::download` 一致）
const CHUNK: usize = 64 * 1024;

/// 内置维护者公钥（base64 raw Ed25519，32 字节）。
///
/// **空串 = 尚未配置 → 一律拒绝更新**（fail closed，A1）。当前已配置
/// `evejs-release-2026-09-28`：私钥 `.keys/update-key.pem`（已 gitignore）由维护者离线保管，
/// 只在发版签 `update-manifest.json` 时使用，**绝不入库、绝不进 CI 日志**。
///
/// 注意：验签用的是**运行中二进制里编译进去的**公钥，改这两个常量只对
/// **重新打包后**的 exe 生效；轮换密钥等于强制所有老版本手动升级一次。
/// 生成/推导/比对：`node scripts/gen-update-key.mjs`（配置步骤见
/// `docs/S3-查重与审核-实施记录.md`、`docs/S7-发布与回滚-实施记录.md` §5.3）。
///
/// 测试与本地演练用 `EVEJS_UPDATE_KEY_ID` / `EVEJS_UPDATE_PUBKEY` 覆盖，不必重编译。
pub const UPDATE_KEY_ID: &str = "evejs-release-2026-09-28";
pub const UPDATE_PUBKEY: &str = "yaeYfbkFF4IdHC8o/GcoEFktr1zy6wpihd2VGeGynVE=";

/// 允许 `file://` / 本地路径清单的开关（只有 smoke 与本地演练该打开它）
const ALLOW_LOCAL_ENV: &str = "EVEJS_UPDATE_ALLOW_LOCAL";

use crate::win32::{CREATE_NEW_PROCESS_GROUP, DETACHED_PROCESS};

/// 更新器进程句柄名（随包放在 exe 同级，见 `updater_helper_path`）
/// 自更新器文件名：单文件版 (`seed.rs`) 释放侧车时也用同一个名字，单一来源由查重门禁守住
pub(crate) const UPDATER_NAME: &str = "evejs-updater.exe";

#[derive(Clone)]
struct UpdateStore {
    state: String,
    latest_version: Option<String>,
    channel: Option<String>,
    size: Option<u64>,
    downloaded: Option<u64>,
    percent: Option<f64>,
    speed: Option<f64>,
    message: Option<String>,
    manifest: Option<Value>,
    asset: Option<Value>,
    downloaded_path: Option<PathBuf>,
}

impl Default for UpdateStore {
    fn default() -> Self {
        Self {
            state: "idle".to_string(),
            latest_version: None,
            channel: None,
            size: None,
            downloaded: None,
            percent: None,
            speed: None,
            message: None,
            manifest: None,
            asset: None,
            downloaded_path: None,
        }
    }
}

/// 进程级更新状态：渲染层首屏就调 `update:state`，所以必须是全局的
static STORE: LazyLock<Mutex<UpdateStore>> = LazyLock::new(|| Mutex::new(UpdateStore::default()));
/// 下载取消标志：`update:cancel` 与下载循环之间唯一的通信手段
static CANCEL: AtomicBool = AtomicBool::new(false);

fn store() -> MutexGuard<'static, UpdateStore> {
    STORE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn version_of(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

/// 非空的目录型环境变量（对齐 JS 里 `process.env.X` 的空串为假）
fn env_dir(key: &str) -> Option<PathBuf> {
    std::env::var_os(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
}

/// 打包态判定：release 构建即视为已打包（对齐现役版 `app.isPackaged`）
fn is_packaged() -> bool {
    !cfg!(debug_assertions)
}

/// 现役版 `targetPath()`：最终要被替换掉的那个 exe
fn target_path() -> PathBuf {
    if let Some(path) = env_dir("EVEJS_UPDATE_TARGET_PATH") {
        return path;
    }
    if let Some(path) = env_dir("PORTABLE_EXECUTABLE_FILE") {
        return path;
    }
    std::env::current_exe().unwrap_or_else(|_| PathBuf::from("."))
}

/// 现役版 `configBaseDir()`：便携版读 exe 旁，dev 读当前目录
fn config_base_dir() -> PathBuf {
    if let Some(dir) = env_dir("PORTABLE_EXECUTABLE_DIR") {
        return dir;
    }
    if !is_packaged() {
        return std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    }
    exe_dir().unwrap_or_else(|| PathBuf::from("."))
}

/// 现役版里的 `value.trim() || undefined`：空白串等于没配（三个候选源共用）
fn trimmed(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// 解析出「用哪个 keyId / 公钥」验签（env 覆盖优先，便于本地演练与单测）
fn update_signer_from(env_key_id: Option<&str>, env_pubkey: Option<&str>) -> (String, String) {
    let key_id = env_key_id
        .and_then(trimmed)
        .unwrap_or_else(|| UPDATE_KEY_ID.to_string());
    let pubkey = env_pubkey
        .and_then(trimmed)
        .unwrap_or_else(|| UPDATE_PUBKEY.to_string());
    (key_id, pubkey)
}

fn update_signer() -> (String, String) {
    let env_key_id = std::env::var("EVEJS_UPDATE_KEY_ID").ok();
    let env_pubkey = std::env::var("EVEJS_UPDATE_PUBKEY").ok();
    update_signer_from(env_key_id.as_deref(), env_pubkey.as_deref())
}

/// A1：清单必须由内置维护者公钥签名，否则一律拒绝（fail closed）
fn verify_update_manifest(payload: &Value) -> Result<(), String> {
    let (key_id, pubkey) = update_signer();
    crate::mods::sign::verify_signature_with_key(payload, &key_id, &pubkey)
}

/// 是否允许本地清单（`file://` / 绝对路径）。默认关闭：本地文件是可被改写的输入，
/// 只在 smoke 与本地演练时用 `EVEJS_UPDATE_ALLOW_LOCAL=1` 打开。
fn local_manifest_allowed() -> bool {
    matches!(
        std::env::var(ALLOW_LOCAL_ENV).unwrap_or_default().as_str(),
        "1" | "true" | "yes"
    )
}

/// 现役版 `resolveManifestUrl()` 的纯函数部分（env 单独读，便于单测不碰进程环境）
///
/// `allow_config_file`：A1 要求**打包版忽略 `launcher.config.json`**（它躺在 exe 旁边，
/// 是最容易被第三方改写的输入）；dev 构建仍读它，方便本地调试。
fn manifest_url_from(
    from_env: Option<&str>,
    settings: &Map<String, Value>,
    config_base: &Path,
    allow_config_file: bool,
) -> String {
    if let Some(value) = from_env.and_then(trimmed) {
        return value;
    }
    if let Some(value) = settings
        .get("updateManifestUrl")
        .and_then(Value::as_str)
        .and_then(trimmed)
    {
        return value;
    }
    if allow_config_file {
        let file = config_base.join("launcher.config.json");
        if let Ok(raw) = std::fs::read_to_string(file) {
            if let Ok(value) = serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')) {
                if let Some(value) = value
                    .get("updateManifestUrl")
                    .and_then(Value::as_str)
                    .and_then(trimmed)
                {
                    return value;
                }
            }
        }
    }
    DEFAULT_MANIFEST_URL.to_string()
}

fn is_github_release_download(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    if rest.is_empty()
        || rest
            .chars()
            .any(|ch| matches!(ch, '?' | '#' | '@' | '\\') || ch.is_control() || ch.is_whitespace())
    {
        return false;
    }
    let Some((host, path)) = rest.split_once('/') else {
        return false;
    };
    if !host.eq_ignore_ascii_case("github.com") {
        return false;
    }
    let segments: Vec<&str> = path.split('/').collect();
    segments.len() >= 5
        && segments
            .iter()
            .all(|segment| !segment.is_empty() && *segment != "." && *segment != "..")
        && segments[2] == "releases"
        && segments[3] == "download"
}

/// 多来源候选：原地址（官方/自定义）第一，GitHub Release 地址再按顺序追加镜像。
/// 自定义域名与本地 file:/// 路径不会被第三方前缀改写；空地址没有候选。
pub(crate) fn download_candidates(url: &str) -> Vec<String> {
    if url.is_empty() {
        return Vec::new();
    }
    let mut candidates = vec![url.to_string()];
    if is_github_release_download(url) {
        for prefix in DEFAULT_RELEASE_MIRROR_PREFIXES {
            if !prefix.starts_with("https://") {
                continue;
            }
            let mirrored = format!("{prefix}{url}");
            if !candidates.contains(&mirrored) {
                candidates.push(mirrored);
            }
        }
    }
    candidates
}

/// 没有资产 sha256 时只允许原始/官方地址，绝不让第三方镜像参与（否则任意字节都会被接受）。
fn limit_candidates_for_asset(mut candidates: Vec<String>, expected_sha256: &str) -> Vec<String> {
    if expected_sha256.trim().is_empty() {
        candidates.truncate(1);
    }
    candidates
}

fn select_update_candidates(url: &str, expected_sha256: &str) -> Vec<String> {
    limit_candidates_for_asset(download_candidates(url), expected_sha256)
}

/// 更新包失败/取消退出时是否清掉 `.part`。
///
/// 取消只清已经切过源的残片；普通失败只在多来源且没有摘要兜底时清。
fn should_clear_update_partial(
    candidate_count: usize,
    expected_sha256: &str,
    source_index: usize,
    cancelled: bool,
) -> bool {
    if cancelled {
        source_index > 0 && net::source_switch_clears_partial(source_index, expected_sha256)
    } else {
        net::source_failure_clears_partial(candidate_count, expected_sha256)
    }
}

fn clear_update_partial_if_needed(
    destination: &Path,
    candidate_count: usize,
    expected_sha256: &str,
    source_index: usize,
    cancelled: bool,
) {
    if should_clear_update_partial(candidate_count, expected_sha256, source_index, cancelled) {
        let _ = fs::remove_file(destination);
    }
}

fn resolve_manifest_url(runtime: &RuntimePaths) -> String {
    let from_env = std::env::var("EVEJS_UPDATE_MANIFEST_URL").ok();
    let settings = config::read_settings(&runtime.settings_file());
    manifest_url_from(
        from_env.as_deref(),
        &settings,
        &config_base_dir(),
        // 打包版忽略 exe 旁的 launcher.config.json（A1）
        !is_packaged(),
    )
}

/// 现役版 `parseJson`：先剥 BOM（Windows 记事本存过的清单带 BOM，JSON.parse 会炸）
fn parse_manifest(raw: &str) -> Result<Value, String> {
    serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|err| format!("更新清单解析失败：{err}"))
}

/// `file://` 转本地路径：只认盘符形式（`file:///C:/x.json`）与 %20，
/// 够覆盖「用环境变量指一个本地清单」的开发场景
fn file_url_path(url: &str) -> Option<PathBuf> {
    let rest = url.strip_prefix("file://")?;
    let decoded = rest.replace("%20", " ");
    let bytes = decoded.as_bytes();
    let normalized = if bytes.len() > 2 && bytes[0] == b'/' && bytes[2] == b':' {
        &decoded[1..]
    } else {
        &decoded[..]
    };
    Some(PathBuf::from(normalized))
}

#[cfg(test)]
fn is_loopback_http(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("http://") else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or_default();
    authority == "127.0.0.1"
        || authority.starts_with("127.0.0.1:")
        || authority == "localhost"
        || authority.starts_with("localhost:")
}

#[cfg(test)]
fn manifest_url_allowed(url: &str) -> bool {
    url.starts_with("https://") || is_loopback_http(url)
}

#[cfg(not(test))]
fn manifest_url_allowed(url: &str) -> bool {
    url.starts_with("https://")
}

/// 读清单：默认**只认 HTTPS**；`allow_local` 打开时才允许 `file://` 与绝对路径
/// （A1：本地文件是能被第三方改写的输入，只有 smoke / 本地演练该用它）
fn read_manifest(url: &str, allow_local: bool) -> Result<Value, String> {
    let local = if allow_local {
        file_url_path(url)
            .filter(|path| path.is_file())
            .or_else(|| {
                let path = Path::new(url);
                if path.is_absolute() && path.is_file() {
                    Some(path.to_path_buf())
                } else {
                    None
                }
            })
    } else {
        None
    };
    if let Some(path) = local {
        let raw =
            std::fs::read_to_string(&path).map_err(|err| format!("读取更新清单失败：{err}"))?;
        return parse_manifest(&raw);
    }
    if !manifest_url_allowed(url) {
        return Err(format!(
            "更新清单地址必须是 https 或 file://，当前：{url}（本地清单需设置 {ALLOW_LOCAL_ENV}=1）"
        ));
    }
    let response = net::get(url, "application/json", MANIFEST_TIMEOUT)?;
    if !(200..300).contains(&response.status) {
        return Err(format!("更新服务器返回 HTTP {}", response.status));
    }
    parse_manifest(&response.text())
}

/// 按候选顺序拉清单并逐份验签；失败（网络/HTTP/解析/签名）就换下一个来源。
/// 只有验签通过的清单会被接受，绝不降级放行。
fn read_verified_manifest(candidates: &[String], allow_local: bool) -> Result<Value, String> {
    if candidates.is_empty() {
        return Err("没有可用的更新清单来源".to_string());
    }
    if candidates.len() == 1 {
        let remote = read_manifest(&candidates[0], allow_local)?;
        verify_update_manifest(&remote).map_err(|reason| format!("更新清单校验失败：{reason}"))?;
        return Ok(remote);
    }
    let mut failures: Vec<String> = Vec::new();
    for candidate in candidates {
        match read_manifest(candidate, allow_local) {
            Ok(remote) => match verify_update_manifest(&remote) {
                Ok(()) => return Ok(remote),
                Err(reason) => {
                    failures.push(format!("{candidate} → 更新清单校验失败：{reason}"));
                }
            },
            Err(reason) => failures.push(format!("{candidate} → {reason}")),
        }
    }
    Err(format!("所有更新清单来源都失败：{}", failures.join("；")))
}

/// 现役版 `parseVersion`：去 `v` 前缀、按 `.` 切、每段取前导数字（取不到算 0）
fn parse_version(value: &str) -> Vec<i64> {
    let raw = if value.is_empty() { "0.0.0" } else { value };
    let stripped = raw
        .strip_prefix('v')
        .or_else(|| raw.strip_prefix('V'))
        .unwrap_or(raw);
    stripped
        .split('.')
        .map(|part| {
            let digits: String = part.chars().take_while(char::is_ascii_digit).collect();
            digits.parse::<i64>().unwrap_or(0)
        })
        .collect()
}

/// 现役版 `compareVersion`：逐段比数字，短的一侧补 0
fn compare_version(left: &str, right: &str) -> i64 {
    let a = parse_version(left);
    let b = parse_version(right);
    let length = a.len().max(b.len());
    for index in 0..length {
        let delta = a.get(index).copied().unwrap_or(0) - b.get(index).copied().unwrap_or(0);
        if delta != 0 {
            return delta;
        }
    }
    0
}

/// `${process.platform}-${process.arch}`；Windows 上是 `win32-x64` / `win32-arm64`
fn platform_keys() -> Vec<String> {
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    };
    vec![format!("win32-{arch}"), "win32-x64".to_string()]
}

/// 现役版 `platformAsset`：先按本机 key 找，找不到再退 `win32-x64`
fn platform_asset(manifest: &Value) -> Option<Value> {
    let platforms = manifest.get("platforms")?;
    for key in platform_keys() {
        if let Some(asset) = platforms.get(&key) {
            if asset.is_object() {
                return Some(asset.clone());
            }
        }
    }
    None
}
/* ------------------------------ 状态读写与广播 ------------------------------ */

/// `UpdateState` 形状；可选字段缺省即不下发（对齐 JS 里 `undefined` 被 JSON 丢掉的行为）
fn snapshot(app: &AppHandle) -> Value {
    let store = store();
    let mut map = Map::new();
    map.insert("state".to_string(), json!(store.state));
    map.insert("currentVersion".to_string(), json!(version_of(app)));
    if let Some(value) = &store.latest_version {
        map.insert("latestVersion".to_string(), json!(value));
    }
    if let Some(value) = &store.channel {
        map.insert("channel".to_string(), json!(value));
    }
    if let Some(value) = store.size {
        map.insert("size".to_string(), json!(value));
    }
    if let Some(value) = store.downloaded {
        map.insert("downloaded".to_string(), json!(value));
    }
    if let Some(value) = store.percent {
        map.insert("percent".to_string(), json!(value));
    }
    if let Some(value) = store.speed {
        map.insert("speed".to_string(), json!(value));
    }
    if let Some(value) = &store.message {
        map.insert("message".to_string(), json!(value));
    }
    Value::Object(map)
}

/// 改状态 + 广播：现役版是 `state = {...state, ...patch}` 再 `update:changed`
fn patch(app: &AppHandle, mutate: impl FnOnce(&mut UpdateStore)) {
    {
        let mut store = store();
        mutate(&mut store);
    }
    // 载荷是数组：渲染层 shim 的 on() 按位置展开成回调参数（见 S2-D20）
    let _ = app.emit("update:changed", json!([snapshot(app)]));
}

/// 现役版 `currentUpdateState()`：渲染层首屏取的初始形状
pub fn current_state(app: &AppHandle) -> Value {
    snapshot(app)
}

/// 现役版 `cancelUpdateDownload()`：置标志 + 立刻回 idle（下载循环下一块就收手）
pub fn cancel_download(app: &AppHandle) {
    CANCEL.store(true, Ordering::SeqCst);
    // M9：记下这个版本，别让 30 分钟后的自动检查又把它拉起来
    let held = store().latest_version.clone().unwrap_or_default();
    hold_version(&held);
    patch(app, |store| {
        store.state = "idle".to_string();
        store.message = Some("已取消下载".to_string());
    });
}

/* -------------------------------- 检查更新 -------------------------------- */

/// 现役版 `checkForUpdates()`；返回 `UpdateCheckResult`
pub fn check_for_updates(app: &AppHandle, runtime: &RuntimePaths) -> Value {
    let current = version_of(app);
    // N2（复核第二轮，2026-10-29）：这个快照必须在**函数最开头**取 ——
    // 紧跟的第一次 patch 就把 state 写成 checking，之后任何位置取都只会读到 checking，
    // 于是「有没有下载在跑 / 同一版本是不是已经下好」两个判断恒为 false，
    // 5s / 30min / 窗口聚焦每一轮都会再起一个线程、把整包重下一遍。
    let before = {
        let snapshot = store();
        (snapshot.state.clone(), snapshot.latest_version.clone())
    };
    patch(app, |store| {
        store.state = "checking".to_string();
        store.message = Some("正在检查更新…".to_string());
    });

    let manifest_url = resolve_manifest_url(runtime);
    if manifest_url.is_empty() {
        return check_failure(app, &current, "未配置 updateManifestUrl");
    }
    let remote = match read_verified_manifest(
        &download_candidates(&manifest_url),
        local_manifest_allowed(),
    ) {
        Ok(value) => value,
        Err(reason) => return check_failure(app, &current, &reason),
    };
    let Some(asset) = platform_asset(&remote) else {
        return check_failure(app, &current, "更新清单中没有当前平台");
    };
    let minimum = remote
        .get("minimumVersion")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !minimum.is_empty() && compare_version(&current, minimum) < 0 {
        let reason = format!("当前版本过低，最低要求 {minimum}");
        return check_failure(app, &current, &reason);
    }

    let latest = remote
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let available = compare_version(&latest, &current) > 0;
    let channel = remote
        .get("channel")
        .and_then(Value::as_str)
        .map(str::to_string);
    let size = asset.get("size").and_then(Value::as_u64);

    // N2 的第二半（复核建议）：同一版本已经下好待安装时，别把 ready 覆盖回 available ——
    // 界面只认 ready 才画「重启并安装」（update-phase.ts:85），覆盖掉会让用户每轮都看到
    // 「立即更新」，再点一次就是一次全新的整包下载。
    let already_ready = before.0 == "ready" && before.1.as_deref() == Some(latest.as_str());

    patch(app, |store| {
        if already_ready && available {
            store.latest_version = Some(latest.clone());
            store.channel = channel.clone();
            store.size = size;
            store.manifest = Some(remote.clone());
            store.asset = Some(asset.clone());
            return;
        }
        store.state = if available {
            "available".to_string()
        } else {
            "idle".to_string()
        };
        store.latest_version = Some(latest.clone());
        store.channel = channel.clone();
        store.size = size;
        store.message = Some(
            if available {
                "发现新版本"
            } else {
                "已是最新版本"
            }
            .to_string(),
        );
        store.manifest = Some(remote.clone());
        store.asset = Some(asset.clone());
    });

    // 自动更新（用户明确要求：不再手动「立即更新」）：查到就自己在后台下，
    // 进度经 update:changed 推给界面（百分比就在那里显示）。
    // 用 swap 防抖：定时检查每跑一次都会走到这里，只有一个下载能起。
    // H5 改造后这里不再自己占标志（不然会和自己线程里的守卫打架）：
    // 只跳过「已经在下载 / 已经下好待安装」两种状态，避免每 30 分钟白起一个线程。
    // M8/M9：用户取消过、或刚校验失败过的那个版本先别自动重下（手动点「立即更新」不受限）
    let held = is_held(&latest);
    // N2：判定抽成纯函数 —— 这段判断两轮都栽在同一处，而仓里原本零覆盖
    if should_auto_download(&before.0, before.1.as_deref(), &latest, available, held) {
        let app = app.clone();
        let runtime = runtime.clone();
        std::thread::spawn(move || {
            let _ = download_update(&app, &runtime);
        });
    }

    let mut result = Map::new();
    result.insert("ok".to_string(), json!(true));
    result.insert("available".to_string(), json!(available));
    result.insert("currentVersion".to_string(), json!(current));
    result.insert("latestVersion".to_string(), json!(latest));
    if let Some(value) = size {
        result.insert("size".to_string(), json!(value));
    }
    if let Some(value) = remote.get("publishedAt").and_then(Value::as_str) {
        result.insert("date".to_string(), json!(value));
    }
    if let Some(value) = &channel {
        result.insert("channel".to_string(), json!(value));
    }
    result.insert(
        "changelog".to_string(),
        remote
            .get("changelog")
            .cloned()
            .unwrap_or_else(|| json!([])),
    );
    result.insert("manifestUrl".to_string(), json!(manifest_url));
    result.insert(
        "targetPath".to_string(),
        json!(target_path().to_string_lossy()),
    );
    Value::Object(result)
}

/// 检查失败的统一回包：状态进 `error`，形状与现役版 catch 分支一致
fn check_failure(app: &AppHandle, current: &str, reason: &str) -> Value {
    patch(app, |store| {
        store.state = "error".to_string();
        store.message = Some(reason.to_string());
    });
    json!({ "ok": false, "available": false, "currentVersion": current, "reason": reason })
}

/* -------------------------------- 下载更新 -------------------------------- */

/// 现役版 `downloadUpdate()`：没检查过就顺手检查一次
pub fn download_update(app: &AppHandle, runtime: &RuntimePaths) -> Value {
    // H5 + L8：手动与自动两条路都从这里进来，**在这里串行**（后来者等前面做完）。
    // 中毒也照常放行：别的线程 panic 不该把「更新」永久锁死。
    let _serial = match DOWNLOAD_LOCK.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    // N5（2026-10-28 复核发现）：清按住状态必须**拿到锁之后** ——
    // 被拒绝/排不上队的那一次并没有真的下载，不该把「先别自动下」清掉。
    clear_held();
    let (manifest, asset) = {
        let store = store();
        (store.manifest.clone(), store.asset.clone())
    };
    let (manifest, asset) = match (manifest, asset) {
        (Some(manifest), Some(asset)) => (manifest, asset),
        _ => {
            let checked = check_for_updates(app, runtime);
            if checked.get("ok") != Some(&json!(true))
                || checked.get("available") != Some(&json!(true))
            {
                let reason = checked
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("没有可用更新")
                    .to_string();
                return json!({ "ok": false, "reason": reason });
            }
            let store = store();
            (
                store.manifest.clone().unwrap_or(Value::Null),
                store.asset.clone().unwrap_or(Value::Null),
            )
        }
    };

    let version = manifest
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let directory = update_temp_dir(&version);
    if let Err(err) = std::fs::create_dir_all(&directory) {
        let reason = format!("创建更新目录失败：{err}");
        patch(app, |store| {
            store.state = "error".to_string();
            store.message = Some(reason.clone());
        });
        return json!({ "ok": false, "reason": reason });
    }

    // N2 结构性保险（2026-10-29，复核建议）：正式名的包已经在、sha256 也对得上，
    // 就直接进 ready —— **一个字节都不重下**。这样即使将来状态判断又出错，
    // 也不会把用户已经下好的更新包重下一遍（N2 这类只靠状态机的判断已经栽过两次）。
    let final_path = directory.join(format!("launcher-{version}.exe"));
    let expected = asset
        .get("sha256")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if final_path.is_file() && !expected.is_empty() {
        if let Ok((digest, size)) = crate::mods::pkg::sha256_file(&final_path) {
            if digest == expected {
                patch(app, |store| {
                    store.downloaded_path = Some(final_path.clone());
                    store.state = "ready".to_string();
                    store.downloaded = Some(size);
                    store.percent = Some(100.0);
                    store.message = Some("更新已下载完成".to_string());
                });
                return json!({ "ok": true, "path": final_path.to_string_lossy() });
            }
        }
    }

    // L4（2026-10-28）：下载先写 `*.part`，sha256 过了再改成正式名。
    // 这样「启动时清理」能只凭文件名区分「下完待装的包」与「半截包」，
    // 不必像以前那样整目录删掉（那会把用户已经下好、只差点一下安装的包也删了）。
    let destination = directory.join(format!("launcher-{version}.exe.part"));
    let url = asset.get("url").and_then(Value::as_str).unwrap_or("");
    let candidates = select_update_candidates(url, &expected);
    if candidates.is_empty() {
        let reason = "更新清单没有可用的下载地址".to_string();
        patch(app, |store| {
            store.state = "error".to_string();
            store.message = Some(reason.clone());
        });
        return json!({ "ok": false, "reason": reason });
    }
    let expected_size = asset.get("size").and_then(Value::as_u64);
    CANCEL.store(false, Ordering::SeqCst);
    let started = Instant::now();

    let multi_source = candidates.len() > 1;
    let mut failures: Vec<String> = Vec::new();
    let mut matched = false;
    let mut saw_hash_failure = false;
    for (source_index, candidate) in candidates.iter().enumerate() {
        // 有资产 sha256 兜底才允许跨来源保留 .part 续传；否则沿用换源即删。
        if net::source_switch_clears_partial(source_index, &expected) {
            let _ = std::fs::remove_file(&destination);
        }
        let digest = match download_to_file(app, candidate, &destination, expected_size, started) {
            Ok(digest) => digest,
            Err(reason) => {
                let cancelled = CANCEL.load(Ordering::SeqCst) || reason == net::CANCELLED;
                if cancelled || !multi_source {
                    clear_update_partial_if_needed(
                        &destination,
                        candidates.len(),
                        &expected,
                        source_index,
                        cancelled,
                    );
                    // 半截文件留着：net 层下次会从这里断点续传。
                    patch(app, |store| {
                        store.state = if cancelled {
                            "idle".to_string()
                        } else {
                            "error".to_string()
                        };
                        store.message = Some(reason.clone());
                    });
                    return json!({ "ok": false, "reason": reason });
                }
                // 半截 .part 保留，下一来源继续 Range 续传。
                failures.push(format!("{candidate} → {reason}"));
                continue;
            }
        };
        if expected.is_empty() || digest.to_lowercase() == expected {
            matched = true;
            break;
        }
        // 校验不过的包绝不放行：删掉坏字节，下一来源从零重下。
        let _ = std::fs::remove_file(&destination);
        saw_hash_failure = true;
        failures.push(format!("{candidate} → 更新包 SHA256 校验失败"));
    }

    if !matched {
        if net::source_failure_clears_partial(candidates.len(), &expected) {
            let _ = std::fs::remove_file(&destination);
        }
        if saw_hash_failure {
            let _ = std::fs::remove_file(&destination);
            // M8：校验失败多半是链路问题，别让 30 分钟一次的检查白重下一整包
            hold_version(&version);
            let reason = if multi_source {
                format!("更新包 SHA256 校验失败（{}）", failures.join("；"))
            } else {
                "更新包 SHA256 校验失败".to_string()
            };
            patch(app, |store| {
                store.state = "error".to_string();
                store.message = Some(reason.clone());
            });
            return json!({ "ok": false, "reason": reason });
        }
        let reason = format!("所有更新来源都失败了：{}", failures.join("；"));
        patch(app, |store| {
            store.state = "error".to_string();
            store.message = Some(reason.clone());
        });
        return json!({ "ok": false, "reason": reason });
    }

    // 校验过了才落正式名（L4）
    let destination = directory.join(format!("launcher-{version}.exe"));
    if let Err(err) = std::fs::rename(
        directory.join(format!("launcher-{version}.exe.part")),
        &destination,
    ) {
        let reason = format!("更新包改名失败：{err}");
        patch(app, |store| {
            store.state = "error".to_string();
            store.message = Some(reason.clone());
        });
        return json!({ "ok": false, "reason": reason });
    }

    let size = expected_size.unwrap_or_else(|| {
        std::fs::metadata(&destination)
            .map(|meta| meta.len())
            .unwrap_or(0)
    });
    patch(app, |store| {
        store.downloaded_path = Some(destination.clone());
        store.state = "ready".to_string();
        store.downloaded = Some(size);
        store.percent = Some(100.0);
        store.message = Some("更新已下载完成".to_string());
    });
    json!({ "ok": true, "path": destination.to_string_lossy() })
}

/// 启动时清掉上一次更新留下的残骸：更新包本体、更新器副本、旧版本目录。
///
/// 为什么放在**启动**而不是「替换完立刻删」：替换那一刻包还在被 Go 更新器读，删不得；
/// 新版本跑起来之后才安全 —— 这也正好对上「更新完不留包」的要求。
pub fn cleanup_update_temp(runtime: &RuntimePaths) {
    // 两处都清：下载落在 OS 临时目录（对齐现役版），更新器副本落在 _launcher/temp
    for root in [
        std::env::temp_dir().join("EveJS-Launcher-Updater"),
        runtime.temp.join("EveJS-Launcher-Updater"),
    ] {
        cleanup_one_root(&root);
    }
}

/// 清一个根目录（L4）：**半截包（`*.part`）一律删**；已下好待安装的包只留最新那一个。
///
/// 以前是整目录 `remove_dir_all` —— 把用户「已经下好、只差点一下安装」的包也一起删了，
/// 重启一次就得重下 11 MB。改成 `*.part` + 校验后改名之后，判别只看文件名就够了。
fn cleanup_one_root(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut complete: Vec<(PathBuf, SystemTime)> = Vec::new();
    let mut dirs: Vec<PathBuf> = Vec::new();
    for dir in entries.flatten() {
        let path = dir.path();
        if !path.is_dir() {
            continue;
        }
        dirs.push(path.clone());
        let Ok(files) = fs::read_dir(&path) else {
            continue;
        };
        for file in files.flatten() {
            let file_path = file.path();
            let name = file.file_name().to_string_lossy().to_string();
            if name.ends_with(".part") {
                let _ = fs::remove_file(&file_path);
                continue;
            }
            if name.starts_with("launcher-") && name.ends_with(".exe") {
                let stamp = file
                    .metadata()
                    .and_then(|meta| meta.modified())
                    .unwrap_or(SystemTime::UNIX_EPOCH);
                complete.push((file_path, stamp));
            }
        }
    }
    complete.sort_by_key(|(_, stamp)| *stamp);
    let keep_dir = complete
        .pop()
        .and_then(|(path, _)| path.parent().map(PathBuf::from));
    for (path, _) in complete {
        let _ = fs::remove_file(path);
    }
    for dir in dirs {
        if Some(&dir) != keep_dir.as_ref() {
            let _ = fs::remove_dir_all(&dir);
        }
    }
}

/// 现役版 `tempUpdateDir`：OS 临时目录（不是 `_launcher/temp`，两处就不同，照搬）
fn update_temp_dir(version: &str) -> PathBuf {
    std::env::temp_dir()
        .join("EveJS-Launcher-Updater")
        .join(version)
}

/// 现役版 `downloadToFile`：本地路径 / `file://` 直接搬，其余走 HTTPS；
/// 都支持取消与进度回调，返回落盘后的 SHA256（小写 hex）
fn download_to_file(
    app: &AppHandle,
    url: &str,
    destination: &Path,
    expected_size: Option<u64>,
    started: Instant,
) -> Result<String, String> {
    let local = file_url_path(url)
        .filter(|path| path.is_file())
        .or_else(|| {
            let path = Path::new(url);
            if path.is_absolute() && path.is_file() {
                Some(path.to_path_buf())
            } else {
                None
            }
        });
    match local {
        Some(source) => copy_local(app, &source, destination, expected_size, started)?,
        None => {
            // 传输预算按「更新包有多大」算，不再用 600s 的死数；断点续传由 net 层负责
            // （半截文件不再随手删，失败重试从这里接着下）
            net::download_cancellable(
                url,
                destination,
                expected_size,
                || CANCEL.load(Ordering::SeqCst),
                |downloaded, total| emit_progress(app, downloaded, total, started),
            )?;
        }
    }
    let (digest, _) = crate::mods::pkg::sha256_file(destination)?;
    Ok(digest)
}

/// 本地更新包分块搬运（现役版走 `fs.createReadStream`，同样按块回报进度）
fn copy_local(
    app: &AppHandle,
    source: &Path,
    destination: &Path,
    expected_size: Option<u64>,
    started: Instant,
) -> Result<(), String> {
    let mut input =
        std::fs::File::open(source).map_err(|err| format!("打不开本地更新包：{err}"))?;
    let mut output =
        std::fs::File::create(destination).map_err(|err| format!("写不进目标文件：{err}"))?;
    let mut buffer = vec![0u8; CHUNK];
    let mut downloaded: u64 = 0;
    loop {
        if CANCEL.load(Ordering::SeqCst) {
            return Err(net::CANCELLED.to_string());
        }
        let read = input
            .read(&mut buffer)
            .map_err(|err| format!("读取本地更新包失败：{err}"))?;
        if read == 0 {
            break;
        }
        output
            .write_all(&buffer[..read])
            .map_err(|err| format!("写盘失败：{err}"))?;
        downloaded += read as u64;
        emit_progress(app, downloaded, expected_size, started);
    }
    let _ = output.flush();
    Ok(())
}

/// 进度广播：percent 以「预期大小」为分母（取不到就按已下载量算 100%），speed 是平均速度
fn emit_progress(app: &AppHandle, downloaded: u64, expected_size: Option<u64>, started: Instant) {
    let elapsed = started.elapsed().as_secs_f64().max(0.1);
    let total = expected_size.unwrap_or(downloaded);
    let percent = if total > 0 {
        (downloaded as f64 / total as f64 * 100.0).min(100.0)
    } else {
        0.0
    };
    let speed = downloaded as f64 / elapsed;
    patch(app, |store| {
        store.state = "downloading".to_string();
        store.downloaded = Some(downloaded);
        store.size = expected_size;
        store.percent = Some(percent);
        store.speed = Some(speed);
        store.message = Some("正在下载更新…".to_string());
    });
}
/* -------------------------------- 安装更新 -------------------------------- */

/// 现役版 `applyUpdate()`：把下载好的包交给 Go 更新器，然后自己退出。
///
/// 更新器是独立进程，与外壳框架无关，**Go 侧一行都不用改**；本函数只负责
/// 「参数与现役版逐位一致 + 用 DETACHED 让它活过本进程」。
pub fn apply_update(app: &AppHandle, runtime: &RuntimePaths) -> Value {
    let downloaded = store().downloaded_path.clone();
    let Some(downloaded) = downloaded.filter(|path| path.is_file()) else {
        return json!({ "ok": false, "reason": "尚未下载更新包" });
    };
    if !is_packaged() && env_dir("EVEJS_UPDATE_TARGET_PATH").is_none() {
        return json!({
            "ok": false,
            "reason": "开发模式不支持自动替换，请使用打包后的便携版测试更新"
        });
    }
    let active: Vec<String> = app
        .state::<crate::AppState>()
        .services
        .snapshot()
        .into_iter()
        .filter(|info| info.state != "idle" && info.state != "error")
        .map(|info| info.name)
        .collect();
    if !active.is_empty() {
        return json!({ "ok": false, "reason": "请先停止主服务器和市场服务" });
    }
    let Some(helper) = updater_helper_path() else {
        return json!({ "ok": false, "reason": "更新器不存在" });
    };

    let version = store()
        .manifest
        .as_ref()
        .and_then(|manifest| manifest.get("version"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let temp_root = runtime.temp.clone();
    let temp_dir = temp_root
        .join("EveJS-Launcher-Updater")
        .join(if version.is_empty() {
            "current".to_string()
        } else {
            version.clone()
        });
    if let Err(err) = std::fs::create_dir_all(&temp_dir) {
        return apply_failure(app, &format!("创建临时目录失败：{err}"));
    }
    // 先拷一份再用拷贝启动：更新器替换 exe 时不会把自己锁在半路
    let helper_copy = temp_dir.join(UPDATER_NAME);
    if let Err(err) = std::fs::copy(&helper, &helper_copy) {
        return apply_failure(app, &format!("复制更新器失败：{err}"));
    }

    let mut command = std::process::Command::new(&helper_copy);
    command
        .arg("--target")
        .arg(target_path())
        .arg("--source")
        .arg(&downloaded)
        .arg("--pid")
        .arg(std::process::id().to_string())
        // Tauri 便携版没有 Electron 的 portable 包装进程，父 PID 传 0（Go 侧 <=0 即跳过）
        .arg("--parent-pid")
        .arg("0")
        .arg("--from")
        .arg(version_of(app))
        .arg("--to")
        .arg(&version)
        .arg("--restart")
        .env("TMPDIR", &temp_root)
        .env("TMP", &temp_root)
        .env("TEMP", &temp_root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    if let Err(err) = command.spawn() {
        return apply_failure(app, &format!("拉起更新器失败：{err}"));
    }

    patch(app, |store| {
        store.state = "applying".to_string();
        store.message = Some("正在安装更新…".to_string());
    });
    // 现役版 setTimeout(() => app.quit(), 500)：留一点时间把 applying 事件送出去
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500));
        app.exit(0);
    });
    json!({ "ok": true })
}

fn apply_failure(app: &AppHandle, reason: &str) -> Value {
    patch(app, |store| {
        store.state = "error".to_string();
        store.message = Some(reason.to_string());
    });
    json!({ "ok": false, "reason": reason })
}

/// 更新器查找顺序（对齐 `sidecar::script_path` 的思路：覆盖 → 随包 → 开发态）：
///   1. `EVEJS_UPDATER_DIR`                      —— 测试/部署覆盖
///   2. `<exeDir>/evejs-updater.exe`             —— Electron 便携版布局（resourcesPath 就是 exe 目录）
///   3. `<exeDir>/_launcher/updater/…`           —— 新便携版布局（build.ps1 从 vendor/updater 拷贝）
///   4. `<exeDir>/resources/…`                   —— 打包版 extraResources 布局
///   5. `../vendor/updater/bin/…`                —— 开发态，`cargo run` 无需先拷贝
fn updater_helper_path() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = env_dir("EVEJS_UPDATER_DIR") {
        candidates.push(dir.join(UPDATER_NAME));
    }
    if let Some(dir) = exe_dir() {
        candidates.push(dir.join(UPDATER_NAME));
        candidates.push(dir.join("_launcher").join("updater").join(UPDATER_NAME));
        candidates.push(dir.join("resources").join(UPDATER_NAME));
    }
    candidates.push(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("vendor")
            .join("updater")
            .join("bin")
            .join(UPDATER_NAME),
    );
    candidates.into_iter().find(|path| path.is_file())
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::net::test_http::{Reply, TestServer};

    fn temp_dir(tag: &str) -> PathBuf {
        // B1（2026-10-29）：唯一的实现收在 crate::testdir
        crate::testdir::temp_dir("updater", tag)
    }

    /// N2 回归：同一版本已经下好待安装 → 不要再下；换成更新的版本 → 照常下。
    ///
    /// 这条门两轮复核都栽过（快照取晚了 → 判断恒 false → 每轮整包重下），此前零覆盖。
    #[test]
    fn auto_download_skips_the_version_that_is_already_ready() {
        assert!(!should_auto_download(
            "ready",
            Some("0.6.3"),
            "0.6.3",
            true,
            false
        ));
        assert!(should_auto_download(
            "ready",
            Some("0.6.2"),
            "0.6.3",
            true,
            false
        ));
        assert!(should_auto_download(
            "available",
            Some("0.6.3"),
            "0.6.3",
            true,
            false
        ));
    }

    /// 有下载在跑、被用户按住、或本来就没有新版本，都不该起线程
    #[test]
    fn auto_download_waits_while_one_is_running_or_held() {
        assert!(!should_auto_download(
            "downloading",
            None,
            "0.6.3",
            true,
            false
        ));
        assert!(!should_auto_download("idle", None, "0.6.3", true, true));
        assert!(!should_auto_download("idle", None, "0.6.3", false, false));
    }

    /// H5 + L8 回归：更新下载的互斥锁必须排他、且能正常释放。
    ///
    /// 注意语义已经改过：以前是「后来者当场被拒」，L8 演练证明那会把手动「立即更新」
    /// 变成错误提示；现在后来者**等**（`lock()`），所以这条测试钉的是 try_lock 的排他性。
    #[test]
    fn download_lock_is_exclusive_and_releases() {
        let first = DOWNLOAD_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert!(
            DOWNLOAD_LOCK.try_lock().is_err(),
            "占用期间后来者应当拿不到（否则又是两个写者）"
        );
        drop(first);
        assert!(DOWNLOAD_LOCK.try_lock().is_ok(), "放锁之后应当能再拿");
    }

    #[test]
    fn manifest_url_points_at_the_stable_channel_not_latest() {
        assert!(DEFAULT_MANIFEST_URL.ends_with("update-manifest.json"));
        assert!(DEFAULT_MANIFEST_URL.starts_with("https://"));
        // 通道隔离（S7 §2.2 方案 #2）：新外壳绝不能读 releases/latest —— 现役 Electron 0.1.28
        // 读的是同一个地址，且它只核 sha256、不认 zip，相遇就会把老用户的主程序换成 zip 字节。
        assert!(
            DEFAULT_MANIFEST_URL.contains("/releases/download/stable/"),
            "内置清单地址必须指向 stable 通道：{DEFAULT_MANIFEST_URL}"
        );
        assert!(
            !DEFAULT_MANIFEST_URL.contains("/releases/latest/"),
            "内置清单地址绝不能指向 releases/latest：{DEFAULT_MANIFEST_URL}"
        );
    }

    #[test]
    fn download_candidates_put_official_first_then_https_mirrors() {
        assert!(DEFAULT_RELEASE_MIRROR_PREFIXES
            .iter()
            .all(|prefix| prefix.starts_with("https://")));

        let manifest = download_candidates(DEFAULT_MANIFEST_URL);
        assert_eq!(manifest[0], DEFAULT_MANIFEST_URL);
        assert!(manifest.len() >= 2, "默认应有官方 + 镜像双源");
        assert_eq!(
            manifest[1],
            format!(
                "{}{}",
                DEFAULT_RELEASE_MIRROR_PREFIXES[0], DEFAULT_MANIFEST_URL
            )
        );
        assert!(manifest.iter().all(|url| url.starts_with("https://")));
        assert!(manifest
            .iter()
            .all(|url| !url.contains("/releases/latest/")));

        let asset =
            "https://github.com/example/EVEjs-launcher/releases/download/v0.9.2/EvEJSLauncher.exe";
        let asset_candidates = download_candidates(asset);
        assert_eq!(asset_candidates[0], asset);
        assert_eq!(
            asset_candidates[1],
            format!("{}{}", DEFAULT_RELEASE_MIRROR_PREFIXES[0], asset)
        );

        // 自定义域名与本地演练文件不改写
        let custom = "https://cdn.example/update-manifest.json";
        assert_eq!(download_candidates(custom), vec![custom.to_string()]);
        let local = "file:///C:/tmp/update-manifest.json";
        assert_eq!(download_candidates(local), vec![local.to_string()]);
        assert!(download_candidates("").is_empty());
    }

    #[test]
    fn download_candidates_without_asset_sha_stay_on_official_source_only() {
        let asset =
            "https://github.com/example/EVEjs-launcher/releases/download/v0.9.2/EvEJSLauncher.exe";
        let all = download_candidates(asset);
        assert!(all.len() >= 2);

        assert_eq!(
            limit_candidates_for_asset(all.clone(), ""),
            vec![asset.to_string()]
        );
        assert_eq!(
            limit_candidates_for_asset(all.clone(), " \t "),
            vec![asset.to_string()]
        );

        let hashed = limit_candidates_for_asset(all, "a4b4");
        assert_eq!(hashed[0], asset);
        assert!(hashed.len() >= 2, "有 sha 时仍应启用备用镜像");
        assert_eq!(
            hashed[1],
            format!("{}{}", DEFAULT_RELEASE_MIRROR_PREFIXES[0], asset)
        );

        let custom = "https://cdn.example/app.exe";
        assert_eq!(
            limit_candidates_for_asset(download_candidates(custom), "a4b4"),
            vec![custom.to_string()]
        );
    }

    /// 失败/取消时 .part 的去留：无 sha 单官方候选必须保留，取消未切源也必须保留；
    /// 切源后失败或取消才清，有摘要时始终保留续传。
    #[test]
    fn update_partial_cleanup_uses_trimmed_candidates_and_source_switch_state() {
        let asset =
            "https://github.com/example/EVEjs-launcher/releases/download/v0.9.2/EvEJSLauncher.exe";
        let no_sha = select_update_candidates(asset, "");
        assert_eq!(no_sha, vec![asset.to_string()]);
        let hashed = select_update_candidates(asset, "a4b4");
        assert!(hashed.len() >= 2, "有 sha 时才允许镜像候选");

        let dir = temp_dir("partial-policy");
        let part = dir.join("launcher-9.9.9.exe.part");
        std::fs::write(&part, b"half").unwrap();

        clear_update_partial_if_needed(&part, no_sha.len(), "", 0, false);
        assert!(part.exists(), "无 sha 单官方候选失败必须保留 .part");

        clear_update_partial_if_needed(&part, 2, "", 0, true);
        assert!(part.exists(), "取消尚未切换来源时必须保留 .part");

        clear_update_partial_if_needed(&part, 2, "", 1, false);
        assert!(!part.exists(), "切换来源后失败必须清掉无摘要残片");

        std::fs::write(&part, b"half").unwrap();
        clear_update_partial_if_needed(&part, 2, "", 1, true);
        assert!(!part.exists(), "切换来源后取消也要清掉无摘要残片");

        std::fs::write(&part, b"half").unwrap();
        clear_update_partial_if_needed(&part, 2, "a4b4", 1, false);
        assert!(part.exists(), "有摘要时残片必须保留用于续传");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn github_release_urls_require_exact_host_and_download_path() {
        assert!(is_github_release_download(DEFAULT_MANIFEST_URL));
        assert!(is_github_release_download(
            "https://github.com/example/EVEjs-launcher/releases/download/v0.9.2/EvEJSLauncher.exe"
        ));
        assert!(is_github_release_download(
            "https://GITHUB.COM/example/EVEjs-launcher/releases/download/stable/update-manifest.json"
        ));

        let rejected = [
            "http://github.com/example/EVEjs-launcher/releases/download/v1/a.exe",
            "https://github.com.evil.example/example/EVEjs-launcher/releases/download/v1/a.exe",
            "https://github.com:443/example/EVEjs-launcher/releases/download/v1/a.exe",
            "https://github.com@evil.example/example/EVEjs-launcher/releases/download/v1/a.exe",
            "https://github.com/example/EVEjs-launcher/releases/download/v1/a.exe?token=x",
            "https://github.com/example/EVEjs-launcher/releases/download/v1/a.exe#frag",
            "https://github.com/example/EVEjs-launcher/releases/latest/download/a.exe",
            "https://github.com/example/EVEjs-launcher/releases/download/",
            "https://github.com//EVEjs-launcher/releases/download/v1/a.exe",
            "https://github.com/example/../releases/download/v1/a.exe",
            "https://github.com/example/EVEjs-launcher/releases/download/v1/../a.exe",
        ];
        for url in rejected {
            assert!(
                !is_github_release_download(url),
                "不应识别为可镜像地址：{url}"
            );
            assert_eq!(
                download_candidates(url),
                vec![url.to_string()],
                "非法地址不能被改写为镜像：{url}"
            );
        }
    }

    #[test]
    fn read_verified_manifest_switches_candidates_on_network_and_signature_failure() {
        struct EnvGuard {
            key: &'static str,
            old: Option<String>,
        }
        impl EnvGuard {
            fn set(key: &'static str, value: &str) -> Self {
                let old = std::env::var(key).ok();
                std::env::set_var(key, value);
                Self { key, old }
            }
        }
        impl Drop for EnvGuard {
            fn drop(&mut self) {
                match &self.old {
                    Some(value) => std::env::set_var(self.key, value),
                    None => std::env::remove_var(self.key),
                }
            }
        }

        const FIXTURE_KEY_ID: &str = "evejs-parity-fixture";
        const FIXTURE_PUBKEY: &str = "fDkGYSbWJoAYFSHj/TRjZm3NXx+7Rr4scyJLPN/5mdc=";
        let _key_guard = EnvGuard::set("EVEJS_UPDATE_KEY_ID", FIXTURE_KEY_ID);
        let _pubkey_guard = EnvGuard::set("EVEJS_UPDATE_PUBKEY", FIXTURE_PUBKEY);

        let valid_body = include_str!("../../tests/parity/fixtures/manifest/valid.json")
            .as_bytes()
            .to_vec();
        let tampered_body = include_str!("../../tests/parity/fixtures/manifest/tampered.json")
            .as_bytes()
            .to_vec();
        let valid_manifest: Value = serde_json::from_slice(&valid_body).unwrap();

        // 1) 第一候选网络失败（不回包直接断开），第二候选有效并验签通过
        let good_body = valid_body.clone();
        let server = TestServer::start(move |index| {
            if index == 0 {
                Reply::Close
            } else {
                Reply::Raw {
                    status: 200,
                    body: good_body.clone(),
                }
            }
        });
        let candidates = vec![server.url("/down.json"), server.url("/valid.json")];
        let manifest =
            read_verified_manifest(&candidates, false).expect("网络失败后应切到备用候选");
        assert_eq!(manifest["version"], valid_manifest["version"]);
        assert_eq!(server.ranges().len(), 2);

        // 2) 第一候选返回被篡改清单（验签失败），第二候选有效
        let tampered = tampered_body.clone();
        let good_body = valid_body.clone();
        let server = TestServer::start(move |index| Reply::Raw {
            status: 200,
            body: if index == 0 {
                tampered.clone()
            } else {
                good_body.clone()
            },
        });
        let candidates = vec![server.url("/bad.json"), server.url("/valid.json")];
        let manifest =
            read_verified_manifest(&candidates, false).expect("验签失败后应切到备用候选");
        assert_eq!(manifest["version"], valid_manifest["version"]);
        assert_eq!(server.ranges().len(), 2);

        // 3) 全部失败：错误保留每个候选并合并上报
        let tampered = tampered_body.clone();
        let server = TestServer::start(move |index| {
            if index == 0 {
                Reply::Raw {
                    status: 503,
                    body: Vec::new(),
                }
            } else {
                Reply::Raw {
                    status: 200,
                    body: tampered.clone(),
                }
            }
        });
        let candidates = vec![server.url("/down.json"), server.url("/tampered.json")];
        let err = read_verified_manifest(&candidates, false).expect_err("全失败必须报错");
        assert!(err.contains("所有更新清单来源都失败"), "{err}");
        assert!(err.contains(&candidates[0]), "{err}");
        assert!(err.contains(&candidates[1]), "{err}");
        assert!(err.contains("更新清单校验失败"), "{err}");
    }

    /// 通道隔离的安全前提（S7 §2.1）：现役 Electron 0.1.28 发的清单**没有 signature 字段**，
    /// 而 Tauri 侧 fail closed —— 缺签名一律拒绝。正因为有这条性质，才敢把 `releases/latest`
    /// 钉回旧 Electron 通道：即便还在读 `latest` 的 0.2.x 外壳拿到旧清单，也只会
    /// 「检查更新失败」，**绝不会**把 Electron 的 exe 装到自己身上。
    #[test]
    fn legacy_unsigned_manifest_is_rejected_by_the_tauri_updater() {
        // 形状取自 releases/tags/v0.1.28 的 update-manifest.json（真实抓取，略去长文案）
        let legacy: Value = serde_json::json!({
            "schemaVersion": 1,
            "channel": "stable",
            "version": "0.1.28",
            "minimumVersion": "0.1.0",
            "publishedAt": "2026-09-23T20:02:37Z",
            "platforms": {
                "win32-x64": {
                    "type": "portable-exe",
                    "url": "https://github.com/diguo520/EVEjs-launcher/releases/download/v0.1.28/EvEJS-Launcher-Portable-0.1.28.exe",
                    "sha256": "a4b456ba2190cbc1cb3ebfa6fedd89b0555f0c135915692f7dbb789adcb2faee",
                    "size": 76587267
                }
            }
        });
        assert!(
            verify_update_manifest(&legacy).is_err(),
            "旧 Electron 通道的清单没有 signature 字段，Tauri 更新器必须拒绝"
        );
        assert!(
            crate::mods::sign::verify_signature_with_key(&legacy, UPDATE_KEY_ID, UPDATE_PUBKEY)
                .is_err(),
            "无签名清单必须被拒绝（fail closed）"
        );
    }

    #[test]
    fn version_comparison_matches_electron() {
        assert_eq!(compare_version("1.2.3", "1.2.3"), 0);
        assert_eq!(compare_version("1.2.4", "1.2.3"), 1);
        assert_eq!(compare_version("1.2.3", "1.2.4"), -1);
        // 短的一侧补 0
        assert_eq!(compare_version("1.2", "1.2.0"), 0);
        // 逐段取前导数字：预发布标签等价于 0（与现役版一致，非 semver）
        assert_eq!(compare_version("1.0.0-beta", "1.0.0"), 0);
        assert_eq!(compare_version("V1.0.0", "1.0.0"), 0);
        assert_eq!(compare_version("abc", "0.0.0"), 0);
        assert_eq!(parse_version(""), vec![0, 0, 0]);
        assert_eq!(parse_version("v0.12.8"), vec![0, 12, 8]);
    }

    #[test]
    fn platform_asset_prefers_native_then_win32_x64() {
        let manifest = json!({
            "platforms": {
                "win32-arm64": { "url": "https://example.com/arm64.exe" },
                "win32-x64": { "url": "https://example.com/x64.exe" }
            }
        });
        let expected = if platform_keys()[0] == "win32-arm64" {
            "https://example.com/arm64.exe"
        } else {
            "https://example.com/x64.exe"
        };
        assert_eq!(platform_asset(&manifest).unwrap()["url"], json!(expected));
        // 本机 key 缺失时退 win32-x64
        let only_x64 = json!({ "platforms": { "win32-x64": { "url": "u" } } });
        assert_eq!(platform_asset(&only_x64).unwrap()["url"], json!("u"));
        assert!(platform_asset(&json!({ "platforms": {} })).is_none());
        assert!(platform_asset(&json!({})).is_none());
    }

    #[test]
    fn manifest_url_priority_follows_electron() {
        let base = temp_dir("urlcfg");
        let settings = |value: Option<&str>| {
            let mut map = Map::new();
            if let Some(text) = value {
                map.insert("updateManifestUrl".to_string(), json!(text));
            }
            map
        };
        // 1) 环境变量最优先，且首尾空白会被 trim
        assert_eq!(
            manifest_url_from(
                Some("  https://env/m.json  "),
                &settings(Some("https://settings/m.json")),
                &base,
                true
            ),
            "https://env/m.json"
        );
        // 2) 环境变量只有空白 → 当作没配，退设置项
        assert_eq!(
            manifest_url_from(
                Some("   "),
                &settings(Some("https://settings/m.json")),
                &base,
                true
            ),
            "https://settings/m.json"
        );
        // 3) 设置项也没有 → 读 launcher.config.json
        std::fs::write(
            base.join("launcher.config.json"),
            "{\"updateManifestUrl\":\"https://config/m.json\"}",
        )
        .unwrap();
        assert_eq!(
            manifest_url_from(None, &settings(None), &base, true),
            "https://config/m.json"
        );
        // 3b) 打包版（allow_config_file=false）忽略 exe 旁的配置，直接落到内置默认
        assert_eq!(
            manifest_url_from(None, &settings(None), &base, false),
            DEFAULT_MANIFEST_URL
        );
        // 4) 都没有 → 内置默认
        std::fs::write(base.join("launcher.config.json"), "{}").unwrap();
        assert_eq!(
            manifest_url_from(None, &settings(None), &base, true),
            DEFAULT_MANIFEST_URL
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn manifest_reader_accepts_local_files() {
        let base = temp_dir("manifest");
        let manifest = json!({
            "schemaVersion": 1,
            "channel": "stable",
            "version": "9.9.9",
            "minimumVersion": "0.1.0",
            "publishedAt": "2026-01-01",
            "changelog": [{ "type": "new", "text": "x" }],
            "platforms": {
                "win32-x64": {
                    "url": "https://example.com/a.exe",
                    "sha256": "AB",
                    "size": 12
                }
            }
        });
        let text = serde_json::to_string_pretty(&manifest).unwrap();
        let path = base.join("update-manifest.json");
        // 记事本存过的清单带 BOM，必须能读（现役版 parseJson 就是干这个的）
        std::fs::write(&path, format!("\u{feff}{text}")).unwrap();

        // 默认只认 https：本地路径必须显式开开关（A1）
        assert!(read_manifest(&path.to_string_lossy(), false)
            .unwrap_err()
            .contains("必须是 https"));
        assert!(read_manifest("http://example.com/m.json", true)
            .unwrap_err()
            .contains("必须是 https"));
        let direct = read_manifest(&path.to_string_lossy(), true).unwrap();
        assert_eq!(direct["version"], json!("9.9.9"));
        assert_eq!(platform_asset(&direct).unwrap()["sha256"], json!("AB"));

        let url = format!("file:///{}", path.to_string_lossy().replace('\\', "/"));
        assert_eq!(
            read_manifest(&url, true).unwrap()["channel"],
            json!("stable")
        );

        // 非法 JSON：给明确文案，而不是 panic
        std::fs::write(&path, "<html>502</html>").unwrap();
        assert!(read_manifest(&path.to_string_lossy(), true)
            .unwrap_err()
            .contains("解析失败"));
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A1 夹具：维护者公钥验签 —— 未签名 / 篡改版本号 / 换 asset URL / 换签名 / keyId 张冠李戴
    /// 必须全部拒绝，正版签名必须通过
    #[test]
    fn update_manifest_must_be_signed_by_builtin_key() {
        let sign = crate::mods::sign::generate_signing_key().expect("生成测试密钥");
        let public_key = crate::mods::sign::public_key_base64(&sign);
        let key_id = crate::mods::sign::key_id_of(&sign);
        let verify = |payload: &Value| {
            crate::mods::sign::verify_signature_with_key(payload, &key_id, &public_key)
        };

        let base = json!({
            "schemaVersion": 2,
            "channel": "stable",
            "version": "0.2.1",
            "publishedAt": "2026-01-01",
            "platforms": {
                "win32-x64": { "url": "https://example.com/a.exe", "sha256": "AA", "size": 1 }
            }
        });
        // 没签名 → 拒；公钥没配 → 拒（fail closed）
        assert!(verify(&base).unwrap_err().contains("缺少 signature"));
        assert!(crate::mods::sign::verify_signature_with_key(&base, "", "")
            .unwrap_err()
            .contains("尚未配置维护者公钥"));

        let mut signed = base.clone();
        signed["signature"] = json!({
            "alg": "ed25519",
            "keyId": key_id,
            "sig": crate::mods::sign::sign_manifest(&base, &sign)
        });
        verify(&signed).unwrap();

        // 篡改版本号
        let mut tampered = signed.clone();
        tampered["version"] = json!("9.9.9");
        assert!(verify(&tampered).unwrap_err().contains("已被修改"));

        // 换 asset URL（诱导下载别的 exe）
        let mut swapped = signed.clone();
        swapped["platforms"]["win32-x64"]["url"] = json!("https://evil.example/a.exe");
        assert!(verify(&swapped).is_err());

        // 换签名：用别人的密钥签同一份清单
        let other = crate::mods::sign::generate_signing_key().expect("生成第二把测试密钥");
        let mut foreign = signed.clone();
        foreign["signature"] = json!({
            "alg": "ed25519",
            "keyId": key_id,
            "sig": crate::mods::sign::sign_manifest(&base, &other)
        });
        assert!(verify(&foreign).is_err());

        // keyId 张冠李戴（公钥与 keyId 不是一对）
        let mut wrong_key_id = signed.clone();
        wrong_key_id["signature"] = json!({
            "alg": "ed25519",
            "keyId": "deadbeefdead",
            "sig": crate::mods::sign::sign_manifest(&base, &sign)
        });
        assert!(verify(&wrong_key_id).unwrap_err().contains("不受信任"));
    }

    #[test]
    fn update_signer_prefers_env_over_builtin() {
        assert_eq!(
            update_signer_from(None, None),
            (UPDATE_KEY_ID.to_string(), UPDATE_PUBKEY.to_string())
        );
        // 只有空白 → 当作没配
        assert_eq!(
            update_signer_from(Some("  "), Some("  ")),
            update_signer_from(None, None)
        );
        // env 覆盖生效（本地演练不必重编译）
        assert_eq!(
            update_signer_from(Some(" k1 "), Some(" pk ")),
            ("k1".to_string(), "pk".to_string())
        );
        // 没配公钥时任何清单都过不了
        assert!(verify_update_manifest(&json!({ "schemaVersion": 2 })).is_err());
    }

    #[test]
    fn temp_dirs_and_file_urls_match_electron() {
        let dir = update_temp_dir("1.2.3");
        assert!(dir.starts_with(std::env::temp_dir()));
        assert!(dir.ends_with(Path::new("EveJS-Launcher-Updater").join("1.2.3")));
        assert_eq!(file_url_path("https://example.com/a.json"), None);
        assert_eq!(
            file_url_path("file:///C:/a%20b/m.json"),
            Some(PathBuf::from("C:/a b/m.json"))
        );
    }

    /// §5.2「交叉验证」：JS（scripts/gen-update-key.mjs）签出的清单，Rust 必须能验过。
    ///
    /// 这条用例真正锁住的是**规范化规则**：JS 侧 `canonicalManifestJson`（递归 key 升序、紧凑、去掉 signature）
    /// 必须与 Rust `canonical_manifest_json` 逐字节一致。规则一漂，这里立刻红。
    #[test]
    fn js_signed_manifest_verifies_in_rust() {
        // 固定向量：种子私钥 = sha256("evejs-s3-parity-fixture")，见 tests/parity/gen-manifest-fixtures.mjs
        const FIXTURE_KEY_ID: &str = "evejs-parity-fixture";
        const FIXTURE_PUBKEY: &str = "fDkGYSbWJoAYFSHj/TRjZm3NXx+7Rr4scyJLPN/5mdc=";
        // 三个 fixture 与 JS 侧（tests/parity/run.mjs）读的是**同一份文件**，规范化规则一漂就红
        let valid: Value = serde_json::from_str(include_str!(
            "../../tests/parity/fixtures/manifest/valid.json"
        ))
        .expect("valid.json 必须是合法 JSON");
        let tampered: Value = serde_json::from_str(include_str!(
            "../../tests/parity/fixtures/manifest/tampered.json"
        ))
        .expect("tampered.json 必须是合法 JSON");
        let bad: Value = serde_json::from_str(include_str!(
            "../../tests/parity/fixtures/manifest/bad-signature.json"
        ))
        .expect("bad-signature.json 必须是合法 JSON");

        crate::mods::sign::verify_signature_with_key(&valid, FIXTURE_KEY_ID, FIXTURE_PUBKEY)
            .expect("Rust 必须能验过 JS 签出的清单");
        assert!(
            crate::mods::sign::verify_signature_with_key(&tampered, FIXTURE_KEY_ID, FIXTURE_PUBKEY)
                .is_err(),
            "篡改版本号后必须拒绝"
        );
        assert!(
            crate::mods::sign::verify_signature_with_key(&bad, FIXTURE_KEY_ID, FIXTURE_PUBKEY)
                .is_err(),
            "签名被改动后必须拒绝"
        );
        // 换个 keyId 冒充 → 必须拒绝（内置公钥只认自己那把）
        assert!(crate::mods::sign::verify_signature_with_key(
            &valid,
            "someone-else",
            FIXTURE_PUBKEY
        )
        .is_err());

        // 规范化负载必须与 JS 侧一致（改动这里要同步改 gen-update-key.mjs / gen-manifest-fixtures.mjs）
        let canonical = crate::mods::sign::canonical_manifest_json(&valid);
        assert!(
            canonical.starts_with(r#"{"notes":{"zh-CN":"新版本"},"#),
            "{canonical}"
        );
    }

    #[test]
    fn helper_lookup_finds_vendored_updater() {
        let expected = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("vendor")
            .join("updater")
            .join("bin")
            .join(UPDATER_NAME);
        // 没预编译更新器时跳过（build.ps1 的第 6 步负责补上）
        if !expected.is_file() {
            return;
        }
        assert!(updater_helper_path().is_some());
    }
}
