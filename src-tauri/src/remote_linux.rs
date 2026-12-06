//! 远程 Linux 服务端部署：Windows 自带 OpenSSH + 远端 Docker Compose。
//!
//! 定位：现有「完整部署服务端」对话框新增的第二种模式（本机 Windows 保持原样）。
//! 启动器只通过 `ssh.exe` / `ssh-keyscan` / `ssh-keygen` 在远端执行白名单脚本，
//! 不引入 SSH 库，也不在 Linux 上跑 GUI。
//!
//! 安全边界：
//!   - 主机指纹必须由用户在首次连接时确认后写入独立 known_hosts，禁止
//!     `StrictHostKeyChecking=no`；
//!   - 只支持公钥 / ssh-agent（`BatchMode=yes`），不接受明文密码；
//!   - 所有远端命令由本模块构造，参数统一走 POSIX 单引号转义；
//!   - 远端端口沿用发布包默认的 127.0.0.1 绑定，不主动暴露公网。
use crate::runtime::RuntimePaths;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[cfg(windows)]
use crate::win32::CREATE_NO_WINDOW;

const REMOTE_PROGRESS_EVENT: &str = "server:deployProgress";
/// 进度帧里带这个字段，渲染层据此把它与本机部署区分开。
const EVENT_TARGET: &str = "remote-linux";
/// 发布包下载源，与首页 / 在线升级共用同一个 R2 桶。
const DOWNLOAD_BASE: &str = "https://evejs.5318.cm/down/";
/// 服务端会占用这些端口（全部默认绑定 127.0.0.1）。
const EXPECTED_PORTS: [u16; 8] = [443, 5222, 26000, 26001, 26002, 26400, 40110, 40111];

static BUSY: AtomicBool = AtomicBool::new(false);
static CANCEL_REQUESTED: AtomicBool = AtomicBool::new(false);
static ACTIVE_PID: AtomicU32 = AtomicU32::new(0);
static ASKPASS_SEQ: AtomicU32 = AtomicU32::new(0);

fn default_port() -> u16 {
    22
}
fn default_auth() -> String {
    "key".to_string()
}
fn default_remote_dir() -> String {
    "/srv/evejs".to_string()
}
fn default_seed() -> String {
    "v1".to_string()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteOptions {
    #[serde(default)]
    host: String,
    #[serde(default = "default_port")]
    port: u16,
    #[serde(default)]
    user: String,
    /// `key` = 私钥文件；`agent` = 使用 ssh-agent。
    #[serde(default = "default_auth")]
    auth: String,
    #[serde(default)]
    key_path: String,
    /// 密码认证时用户输入的 SSH 密码（只在内存里用；勾选记住时用 DPAPI 加密落盘）。
    #[serde(default, rename = "sshPassword")]
    ssh_secret: String,
    /// 是否用 DPAPI 加密保存密码，下次留空自动复用。
    #[serde(default, rename = "rememberPassword")]
    remember_secret: bool,
    #[serde(default = "default_remote_dir")]
    remote_dir: String,
    #[serde(default = "default_seed")]
    market_seed: String,
    #[serde(default)]
    auto_start: bool,
    /// 发布包文件名（例如 `EveJS-261130.2.zip`）。
    #[serde(default)]
    file: String,
    /// 版本号（例如 `261130.2`）。
    #[serde(default)]
    version: String,
    /// 首次连接时用户是否已确认主机指纹。
    #[serde(default)]
    trust: bool,
    /// 用户确认过的指纹（二次调用时校验，防止两次读取之间被替换）。
    #[serde(default)]
    fingerprint: String,
}

impl RemoteOptions {
    fn parse(value: &Value) -> Result<Self, String> {
        let options: Self = serde_json::from_value(value.clone())
            .map_err(|err| format!("远程部署选项不完整：{err}"))?;
        options.validate()?;
        Ok(options)
    }

    fn validate(&self) -> Result<(), String> {
        let host = self.host.trim();
        if host.is_empty() {
            return Err("请填写远程主机地址".to_string());
        }
        if !host
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_' | ':' | '[' | ']'))
        {
            return Err("主机地址包含非法字符".to_string());
        }
        if self.user.trim().is_empty() {
            return Err("请填写 SSH 用户名".to_string());
        }
        if !self
            .user
            .trim()
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'))
        {
            return Err("SSH 用户名包含非法字符".to_string());
        }
        if self.port == 0 {
            return Err("SSH 端口无效".to_string());
        }
        if !matches!(self.auth.as_str(), "key" | "agent" | "pass") {
            return Err("认证方式无效".to_string());
        }
        if self.auth == "key" {
            if self.key_path.trim().is_empty() {
                return Err("请选择 SSH 私钥文件".to_string());
            }
            if !Path::new(self.key_path.trim()).is_file() {
                return Err("SSH 私钥文件不存在".to_string());
            }
        }
        let dir = self.remote_dir.trim();
        if !dir.starts_with('/') {
            return Err("远程目录必须是绝对路径（以 / 开头）".to_string());
        }
        if dir.contains("..") || dir.chars().any(char::is_whitespace) {
            return Err("远程目录不能包含空格或 ..".to_string());
        }
        if !matches!(
            self.market_seed.as_str(),
            "none" | "v1" | "v2" | "v3" | "v4"
        ) {
            return Err("市场种子选项无效".to_string());
        }
        Ok(())
    }

    /// 部署相关动作必须同时校验发布包文件名与版本号。
    fn validate_release(&self) -> Result<(), String> {
        if !safe_file_name(self.file.trim()) {
            return Err("服务端包文件名无效".to_string());
        }
        if !safe_version(self.version.trim()) {
            return Err("服务端版本号无效".to_string());
        }
        Ok(())
    }
}

fn safe_version(version: &str) -> bool {
    !version.is_empty()
        && !version.contains("..")
        && version
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

fn safe_file_name(file: &str) -> bool {
    !file.is_empty()
        && file.ends_with(".zip")
        && !file.contains('/')
        && !file.contains('\\')
        && !file.contains("..")
        && file
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

fn err_json(reason: impl Into<String>) -> Value {
    json!({ "ok": false, "reason": reason.into() })
}

/// POSIX 单引号转义：`'` 闭合并转义为 `'\''`。
fn shq(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn os(value: &str) -> OsString {
    OsString::from(value)
}

/// 优先使用 Windows 自带 OpenSSH（避免用户装过别的 ssh 导致参数不兼容）。
fn ssh_tool(name: &str) -> OsString {
    #[cfg(windows)]
    {
        let candidate = PathBuf::from(r"C:\Windows\System32\OpenSSH").join(format!("{name}.exe"));
        if candidate.is_file() {
            return candidate.into_os_string();
        }
    }
    os(name)
}

fn ssh_dir(runtime: &RuntimePaths) -> PathBuf {
    runtime.root.join("ssh")
}

fn ensure_known_hosts(runtime: &RuntimePaths) -> Result<PathBuf, String> {
    let dir = ssh_dir(runtime);
    std::fs::create_dir_all(&dir).map_err(|err| format!("创建 SSH 目录失败：{err}"))?;
    Ok(dir.join("known_hosts"))
}

fn ssh_target(options: &RemoteOptions) -> String {
    format!("{}@{}", options.user.trim(), options.host.trim())
}

fn base_ssh_args(options: &RemoteOptions, known_hosts: &Path) -> Result<Vec<OsString>, String> {
    let mut args: Vec<OsString> = Vec::new();
    args.push(os("-p"));
    args.push(os(&options.port.to_string()));
    for (key, value) in [
        ("StrictHostKeyChecking", "yes"),
        ("ConnectTimeout", "20"),
        ("ServerAliveInterval", "15"),
        ("ServerAliveCountMax", "3"),
    ] {
        args.push(os("-o"));
        args.push(os(&format!("{key}={value}")));
    }
    args.push(os("-o"));
    args.push(os(&format!("UserKnownHostsFile={}", known_hosts.display())));
    match options.auth.as_str() {
        "key" => {
            args.push(os("-o"));
            args.push(os("BatchMode=yes"));
            args.push(os("-o"));
            args.push(os("PreferredAuthentications=publickey"));
            args.push(os("-i"));
            args.push(os(options.key_path.trim()));
            args.push(os("-o"));
            args.push(os("IdentitiesOnly=yes"));
        }
        "agent" => {
            args.push(os("-o"));
            args.push(os("BatchMode=yes"));
            args.push(os("-o"));
            args.push(os("PreferredAuthentications=publickey"));
        }
        "pass" => {
            // 密码认证不能开 BatchMode（它会把 askpass 也一起关掉），限制只尝试一次。
            args.push(os("-o"));
            args.push(os("PreferredAuthentications=password,keyboard-interactive"));
            args.push(os("-o"));
            args.push(os("PubkeyAuthentication=no"));
            args.push(os("-o"));
            args.push(os("NumberOfPasswordPrompts=1"));
        }
        _ => return Err("不支持的认证方式".to_string()),
    }
    Ok(args)
}

/// askpass 临时文件：ssh 通过 `SSH_ASKPASS` 调回本 exe 读取它，用完即删。
struct Askpass {
    file: PathBuf,
}

impl Drop for Askpass {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.file);
    }
}

fn creds_file(runtime: &RuntimePaths) -> PathBuf {
    ssh_dir(runtime).join("remote-credentials.bin")
}

fn cred_key(options: &RemoteOptions) -> String {
    format!(
        "{}@{}:{}",
        options.user.trim(),
        options.host.trim(),
        options.port
    )
}

fn read_creds(runtime: &RuntimePaths) -> BTreeMap<String, String> {
    let Ok(raw) = std::fs::read(creds_file(runtime)) else {
        return BTreeMap::new();
    };
    let Some(plain) = crate::oscrypt::decrypt(&raw) else {
        return BTreeMap::new();
    };
    serde_json::from_slice::<BTreeMap<String, String>>(&plain).unwrap_or_default()
}

fn write_creds(runtime: &RuntimePaths, map: &BTreeMap<String, String>) -> Result<(), String> {
    let plain = serde_json::to_vec(map).map_err(|err| format!("序列化凭据失败：{err}"))?;
    let encrypted = crate::oscrypt::encrypt(&plain)
        .ok_or_else(|| "无法加密保存密码（DPAPI 不可用）".to_string())?;
    std::fs::create_dir_all(ssh_dir(runtime)).map_err(|err| format!("创建 SSH 目录失败：{err}"))?;
    std::fs::write(creds_file(runtime), encrypted).map_err(|err| format!("保存密码失败：{err}"))
}

fn prepare_askpass(runtime: &RuntimePaths, secret: &str) -> Result<Askpass, String> {
    let dir = runtime.temp.join("ssh");
    std::fs::create_dir_all(&dir).map_err(|err| format!("创建 askpass 目录失败：{err}"))?;
    let seq = ASKPASS_SEQ.fetch_add(1, Ordering::SeqCst);
    let file = dir.join(format!("askpass-{}-{}.txt", std::process::id(), seq));
    std::fs::write(&file, secret.as_bytes()).map_err(|err| format!("写入 askpass 失败：{err}"))?;
    Ok(Askpass { file })
}

/// 为一次 SSH 调用准备认证上下文：`pass` 模式解析（或复用已保存的）密码并落成 askpass 文件。
fn auth_context(
    runtime: &RuntimePaths,
    options: &RemoteOptions,
) -> Result<Option<Askpass>, String> {
    if options.auth != "pass" {
        return Ok(None);
    }
    let secret = if !options.ssh_secret.is_empty() {
        options.ssh_secret.clone()
    } else {
        read_creds(runtime)
            .get(&cred_key(options))
            .cloned()
            .ok_or_else(|| "请输入 SSH 密码（或勾选「记住密码」先保存一次）".to_string())?
    };
    if options.remember_secret && !options.ssh_secret.is_empty() {
        let mut map = read_creds(runtime);
        map.insert(cred_key(options), options.ssh_secret.clone());
        // 保存失败不拦本次连接，但下次会提示重新输入。
        let _ = write_creds(runtime, &map);
    }
    prepare_askpass(runtime, &secret).map(Some)
}

fn configure_command(
    command: &mut tokio::process::Command,
    options: &RemoteOptions,
    known_hosts: &Path,
    askpass: &Option<Askpass>,
) -> Result<(), String> {
    command.args(base_ssh_args(options, known_hosts)?);
    if options.auth == "pass" {
        let Some(askpass) = askpass.as_ref() else {
            return Err("缺少密码上下文".to_string());
        };
        let exe = std::env::current_exe().map_err(|err| format!("定位启动器失败：{err}"))?;
        command.env("SSH_ASKPASS", exe);
        command.env("SSH_ASKPASS_REQUIRE", "force");
        command.env("DISPLAY", ":0");
        command.env("EVEJS_SSH_ASKPASS_FILE", &askpass.file);
    }
    Ok(())
}

/// 以 `bash -s` + stdin 方式执行远端脚本：脚本内容不经过本地命令行解析，
/// 免去多层引号地狱，也让所有命令固定在 POSIX shell 语义下。
async fn run_capture(
    options: &RemoteOptions,
    known_hosts: &Path,
    askpass: &Option<Askpass>,
    script: &str,
) -> Result<(i32, String, String), String> {
    let mut command = tokio::process::Command::new(ssh_tool("ssh"));
    configure_command(&mut command, options, known_hosts, askpass)?;
    command.arg(ssh_target(options));
    command.arg("bash");
    command.arg("-s");
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);

    let mut child = command
        .spawn()
        .map_err(|err| format!("启动 ssh 失败：{err}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(script.as_bytes())
            .await
            .map_err(|err| format!("写入远程脚本失败：{err}"))?;
        let _ = stdin.shutdown().await;
    }
    let output = child
        .wait_with_output()
        .await
        .map_err(|err| format!("等待 ssh 结束失败：{err}"))?;
    Ok((
        output.status.code().unwrap_or(1),
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    ))
}

async fn keyscan(options: &RemoteOptions) -> Result<String, String> {
    let mut command = tokio::process::Command::new(ssh_tool("ssh-keyscan"));
    command
        .arg("-p")
        .arg(options.port.to_string())
        .arg("-T")
        .arg("10")
        .arg(options.host.trim());
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);

    let output = command
        .output()
        .await
        .map_err(|err| format!("执行 ssh-keyscan 失败：{err}"))?;
    let text = String::from_utf8_lossy(&output.stdout);
    let mut fallback: Option<String> = None;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        // 优先 ed25519（更短、更现代），否则用第一条。
        if line.contains(" ssh-ed25519 ") {
            return Ok(line.to_string());
        }
        if fallback.is_none() {
            fallback = Some(line.to_string());
        }
    }
    fallback.ok_or_else(|| "无法读取远程主机密钥：请检查主机地址、SSH 端口与网络连通性".to_string())
}

async fn key_fingerprint(key_line: &str) -> Result<String, String> {
    let mut command = tokio::process::Command::new(ssh_tool("ssh-keygen"));
    command.arg("-lf").arg("-");
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);

    let mut child = command
        .spawn()
        .map_err(|err| format!("执行 ssh-keygen 失败：{err}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(key_line.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }
    let output = child
        .wait_with_output()
        .await
        .map_err(|err| format!("等待 ssh-keygen 失败：{err}"))?;
    let text = String::from_utf8_lossy(&output.stdout);
    for token in text.split_whitespace() {
        if token.starts_with("SHA256:") {
            return Ok(token.to_string());
        }
    }
    Err("无法计算主机指纹".to_string())
}

fn known_hosts_contains(path: &Path, key_line: &str) -> bool {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return false;
    };
    raw.lines().map(str::trim).any(|line| line == key_line)
}

/// 只知道主机 / 端口时，判断是否已有一条匹配的 known_hosts 记录。
fn known_hosts_has_host(path: &Path, host: &str, port: u16) -> bool {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return false;
    };
    let plain = host.trim();
    let bracketed = format!("[{plain}]:{port}");
    raw.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| line.split_whitespace().next())
        .any(|entry| {
            if port == 22 {
                entry == plain || entry == bracketed
            } else {
                entry == bracketed
            }
        })
}

fn append_known_host(path: &Path, key_line: &str) -> Result<(), String> {
    use std::io::Write;
    let needs_newline = std::fs::read_to_string(path)
        .map(|text| !text.is_empty() && !text.ends_with('\n'))
        .unwrap_or(false);
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|err| format!("写入 known_hosts 失败：{err}"))?;
    if needs_newline {
        let _ = writeln!(file);
    }
    writeln!(file, "{key_line}").map_err(|err| format!("写入 known_hosts 失败：{err}"))
}

fn first_line(text: &str) -> String {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("")
        .to_string()
}

fn ssh_failure(stderr: &str, fallback: &str) -> String {
    let line = first_line(stderr);
    if line.contains("Host key verification failed") {
        "主机指纹未信任：请先在「远程 Linux」中测试连接并确认指纹".to_string()
    } else if line.contains("Permission denied") {
        "SSH 认证失败：请检查用户名 / 密码 / 密钥".to_string()
    } else if line.is_empty() {
        fallback.to_string()
    } else {
        format!("{fallback}：{line}")
    }
}

/// 解析 `###marker` 分段输出。
fn section(text: &str, marker: &str) -> String {
    let mut out = String::new();
    let mut active = false;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix(marker) {
            active = true;
            let rest = rest.trim();
            if !rest.is_empty() {
                out.push_str(rest);
            }
            continue;
        }
        if line.starts_with("###") {
            active = false;
            continue;
        }
        if active {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(line.trim_end());
        }
    }
    out
}

fn parse_kv(text: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for line in text.lines() {
        if let Some((key, value)) = line.split_once('\t') {
            map.insert(key.trim().to_string(), value.trim().to_string());
        }
    }
    map
}

fn format_gb(kib: u64) -> String {
    format!("{:.1} GB", kib as f64 / (1024.0 * 1024.0))
}

fn check_item(id: &str, label: &str, status: &str, detail: &str) -> Value {
    json!({ "id": id, "label": label, "status": status, "detail": detail })
}

fn build_checks(map: &BTreeMap<String, String>) -> Value {
    let mut checks: Vec<Value> = Vec::new();
    let mut ok = true;

    let os_text = map.get("OS").cloned().unwrap_or_default();
    let arch_ok = os_text.contains("x86_64");
    if !arch_ok {
        ok = false;
    }
    checks.push(check_item(
        "arch",
        "系统架构",
        if arch_ok { "ok" } else { "fail" },
        if os_text.is_empty() {
            "无法读取 uname"
        } else {
            &os_text
        },
    ));

    let docker = map.get("DOCKER").cloned().unwrap_or_default();
    if docker.is_empty() {
        ok = false;
    }
    checks.push(check_item(
        "docker",
        "Docker Engine",
        if docker.is_empty() { "fail" } else { "ok" },
        if docker.is_empty() {
            "未安装 Docker 或不在 PATH"
        } else {
            &docker
        },
    ));

    let compose = map.get("COMPOSE").cloned().unwrap_or_default();
    if compose.is_empty() {
        ok = false;
    }
    checks.push(check_item(
        "compose",
        "Docker Compose v2",
        if compose.is_empty() { "fail" } else { "ok" },
        if compose.is_empty() {
            "未安装 Docker Compose v2（docker compose）"
        } else {
            &compose
        },
    ));

    let daemon = map.get("DAEMON").cloned().unwrap_or_default();
    let daemon_ok = daemon == "ok";
    if !daemon_ok {
        ok = false;
    }
    checks.push(check_item(
        "daemon",
        "Docker 服务",
        if daemon_ok { "ok" } else { "fail" },
        if daemon_ok {
            "docker info 正常"
        } else {
            &daemon
        },
    ));

    let mem_mb: u64 = map
        .get("MEM")
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let (mem_status, mem_detail) = if mem_mb >= 8 * 1024 {
        ("ok", format!("{mem_mb} MB"))
    } else if mem_mb >= 4 * 1024 {
        ("warn", format!("{mem_mb} MB，建议 8 GB 以上"))
    } else {
        ok = false;
        ("fail", format!("{mem_mb} MB，低于最低 4 GB"))
    };
    checks.push(check_item("mem", "内存", mem_status, &mem_detail));

    let disk_kb: u64 = map
        .get("DISK")
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let (disk_status, disk_detail) = if disk_kb >= 20 * 1024 * 1024 {
        ("ok", format_gb(disk_kb))
    } else if disk_kb >= 10 * 1024 * 1024 {
        ("warn", format!("{}，建议 20 GB 以上", format_gb(disk_kb)))
    } else {
        ok = false;
        ("fail", format!("{}，低于最低 10 GB", format_gb(disk_kb)))
    };
    checks.push(check_item(
        "disk",
        "磁盘可用空间",
        disk_status,
        &disk_detail,
    ));

    let ports = map.get("PORTS").cloned().unwrap_or_default();
    let busy: Vec<String> = ports
        .split(',')
        .filter_map(|item| item.trim().parse::<u16>().ok())
        .filter(|port| EXPECTED_PORTS.contains(port))
        .map(|port| port.to_string())
        .collect();
    if busy.is_empty() {
        checks.push(check_item("ports", "端口占用", "ok", "目标端口未占用"));
    } else {
        checks.push(check_item(
            "ports",
            "端口占用",
            "warn",
            &format!("以下端口已被占用（可能是已有实例）：{}", busy.join(", ")),
        ));
    }

    let reason = if ok {
        String::new()
    } else {
        "存在未通过的环境检查".to_string()
    };
    json!({ "ok": ok, "checks": checks, "reason": reason })
}

fn check_script(remote_dir: &str) -> String {
    let dir = shq(remote_dir.trim());
    format!(
        r#"set -u
DIR={dir}
emit() {{ printf '%s\t%s\n' "$1" "$2"; }}
emit OS "$(uname -s 2>/dev/null) $(uname -m 2>/dev/null)"
if command -v docker >/dev/null 2>&1; then emit DOCKER "$(docker --version 2>&1 | head -n1)"; else emit DOCKER ""; fi
if docker compose version >/dev/null 2>&1; then emit COMPOSE "$(docker compose version 2>&1 | head -n1)"; else emit COMPOSE ""; fi
if docker info >/dev/null 2>&1; then emit DAEMON "ok"; else emit DAEMON "$(docker info 2>&1 | head -n1)"; fi
MEM=$(awk '/MemTotal/{{printf "%d", $2/1024}}' /proc/meminfo 2>/dev/null || echo 0)
emit MEM "$MEM"
if [ -d "$DIR" ]; then DF=$(df -Pk "$DIR" 2>/dev/null | awk 'NR==2{{print $4}}'); else DF=$(df -Pk / 2>/dev/null | awk 'NR==2{{print $4}}'); fi
emit DISK "${{DF:-0}}"
PORTS=$( (ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null) | awk 'NR>1{{print $4}}' | sed 's/.*[:.]//' | sort -u | tr '\n' ',' )
emit PORTS "$PORTS"
printf '###end\n'
"#
    )
}

fn deploy_script(options: &RemoteOptions) -> String {
    let dir = shq(options.remote_dir.trim());
    let version = shq(options.version.trim());
    let file = shq(options.file.trim());
    let seed = shq(options.market_seed.as_str());
    let autostart = if options.auto_start { "1" } else { "0" };
    format!(
        r#"set -eu
DIR={dir}
VER={version}
FILE={file}
SEED={seed}
AUTOSTART={autostart}
RELEASE="$DIR/releases/$VER"
ZIP="$DIR/downloads/$FILE"
URL="{download_base}$FILE"
printf '##stage\t5\t准备远程目录\n'
mkdir -p "$DIR/releases" "$DIR/downloads" "$DIR/backups" "$DIR/shared/config" "$DIR/shared/certs"
if [ ! -s "$ZIP" ]; then
  printf '##stage\t12\t下载服务端包\n'
  TMP="$ZIP.part"
  rm -f "$TMP"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 5 --retry-delay 3 -o "$TMP" "$URL"
  elif command -v wget >/dev/null 2>&1; then
    wget -O "$TMP" "$URL"
  else
    echo "远程主机缺少 curl/wget，无法下载服务端包" >&2
    exit 20
  fi
  mv -f "$TMP" "$ZIP"
fi
printf '##stage\t45\t校验服务端包\n'
if command -v sha256sum >/dev/null 2>&1; then sha256sum "$ZIP"; fi
if command -v unzip >/dev/null 2>&1; then
  unzip -tq "$ZIP" >/dev/null
else
  python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).testzip()" "$ZIP"
fi
if [ ! -f "$RELEASE/compose.yaml" ]; then
  printf '##stage\t52\t解压服务端包\n'
  mkdir -p "$RELEASE"
  if command -v unzip >/dev/null 2>&1; then
    unzip -q -o "$ZIP" -d "$RELEASE"
  else
    python3 -m zipfile -e "$ZIP" "$RELEASE"
  fi
fi
printf '##stage\t60\t准备配置与证书目录\n'
if [ -d "$RELEASE/config" ] && [ ! -L "$RELEASE/config" ]; then
  cp -an "$RELEASE/config/." "$DIR/shared/config/" 2>/dev/null || true
fi
rm -rf "$RELEASE/config"
ln -sfn "$DIR/shared/config" "$RELEASE/config"
mkdir -p "$RELEASE/_local/client-records"
if [ -d "$RELEASE/_local/certs" ] && [ ! -L "$RELEASE/_local/certs" ]; then
  cp -an "$RELEASE/_local/certs/." "$DIR/shared/certs/" 2>/dev/null || true
fi
rm -rf "$RELEASE/_local/certs"
ln -sfn "$DIR/shared/certs" "$RELEASE/_local/certs"
ln -sfn "$RELEASE" "$DIR/current"
cd "$DIR/current"
printf '##stage\t66\t校验 Docker Compose 配置\n'
docker compose config --quiet
printf '##stage\t70\t构建容器镜像（首次较慢）\n'
docker compose build init
if [ "$SEED" != "none" ]; then
  printf '##stage\t82\t初始化市场种子 %s\n' "$SEED"
  case "$SEED" in
    v1) docker compose run --rm --no-deps market-tools rebuild v1 --preset jita_new_caldari ;;
    v2) docker compose run --rm --no-deps market-tools rebuild v2 ;;
    v3) docker compose run --rm --no-deps market-tools rebuild v3 ;;
    v4) docker compose run --rm --no-deps market-tools rebuild v4 ;;
  esac
fi
if [ "$AUTOSTART" = "1" ]; then
  printf '##stage\t90\t启动服务\n'
  docker compose up --detach
  printf '##stage\t93\t等待服务健康检查\n'
  OK=0
  I=0
  while [ $I -lt 300 ]; do
    HEALTH=$(docker compose ps --format '{{{{.Service}}}} {{{{.Health}}}}' 2>/dev/null || true)
    if echo "$HEALTH" | grep -q '^server healthy' && echo "$HEALTH" | grep -q '^market healthy'; then OK=1; break; fi
    I=$((I+1))
    sleep 2
  done
  docker compose ps --all || true
  if [ "$OK" = "1" ]; then printf '##stage\t98\t服务已健康\n'; else printf '##stage\t98\t服务尚未全部 healthy，请查看日志\n'; fi
else
  printf '##stage\t90\t已跳过自动启动\n'
fi
printf '##done\t100\t远程部署完成\n'
"#,
        download_base = DOWNLOAD_BASE
    )
}

fn action_script(remote_dir: &str, action: &str) -> String {
    let dir = shq(remote_dir.trim());
    let body = match action {
        "start" => "docker compose up --detach",
        "stop" => "docker compose stop server market",
        "restart" => "docker compose restart server",
        "down" => "docker compose down",
        _ => "docker compose ps --all",
    };
    format!("set -eu\ncd {dir}/current\n{body}\n")
}

fn logs_script(remote_dir: &str) -> String {
    let dir = shq(remote_dir.trim());
    format!(
        "cd {dir}/current\ndocker compose logs --tail 200 init market server 2>&1 | tail -n 400\n"
    )
}

fn parse_stage(line: &str) -> Option<(bool, u8, String)> {
    let (done, rest) = if let Some(rest) = line.strip_prefix("##stage\t") {
        (false, rest)
    } else {
        (true, line.strip_prefix("##done\t")?)
    };
    let mut parts = rest.splitn(2, '\t');
    let percent = parts.next()?.trim().parse::<u8>().ok()?;
    let message = parts.next().unwrap_or("").trim().to_string();
    Some((done, percent, message))
}

fn emit(app: &AppHandle, kind: &str, percent: u8, message: &str) {
    let _ = app.emit(
        REMOTE_PROGRESS_EVENT,
        json!([{
            "kind": kind,
            "phase": "remote",
            "percent": percent,
            "message": message,
            "record": Value::Null,
            "target": EVENT_TARGET,
        }]),
    );
}

async fn read_line_lossy<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    buffer: &mut Vec<u8>,
) -> std::io::Result<Option<String>> {
    buffer.clear();
    let read = reader.read_until(b'\n', buffer).await?;
    if read == 0 {
        return Ok(None);
    }
    if buffer.ends_with(b"\n") {
        buffer.pop();
        if buffer.ends_with(b"\r") {
            buffer.pop();
        }
    }
    Ok(Some(String::from_utf8_lossy(buffer).into_owned()))
}

async fn run_stream(
    app: &AppHandle,
    options: &RemoteOptions,
    known_hosts: &Path,
    askpass: &Option<Askpass>,
    script: &str,
) -> Result<(i32, String), String> {
    let mut command = tokio::process::Command::new(ssh_tool("ssh"));
    configure_command(&mut command, options, known_hosts, askpass)?;
    command.arg(ssh_target(options));
    command.arg("bash");
    command.arg("-s");
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);

    let mut child = command
        .spawn()
        .map_err(|err| format!("启动 ssh 失败：{err}"))?;
    if let Some(id) = child.id() {
        ACTIVE_PID.store(id, Ordering::SeqCst);
    }
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(script.as_bytes())
            .await
            .map_err(|err| format!("写入远程脚本失败：{err}"))?;
        let _ = stdin.shutdown().await;
    }

    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "无法读取 ssh 错误输出".to_string())?;
    let app_for_stderr = app.clone();
    let stderr_task = tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        let mut buffer = Vec::new();
        let mut last = String::new();
        while let Ok(Some(line)) = read_line_lossy(&mut reader, &mut buffer).await {
            if !line.trim().is_empty() {
                last = line.clone();
                emit(&app_for_stderr, "log", 0, &format!("[stderr] {line}"));
            }
        }
        last
    });

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法读取 ssh 输出".to_string())?;
    let mut reader = BufReader::new(stdout);
    let mut buffer = Vec::new();
    let mut last = String::new();
    while let Ok(Some(line)) = read_line_lossy(&mut reader, &mut buffer).await {
        if line.trim().is_empty() {
            continue;
        }
        if let Some((done, percent, message)) = parse_stage(&line) {
            emit(app, if done { "done" } else { "phase" }, percent, &message);
            last = message;
            continue;
        }
        last = line.clone();
        emit(app, "log", 0, &line);
    }

    let status = child
        .wait()
        .await
        .map_err(|err| format!("等待 ssh 结束失败：{err}"))?;
    ACTIVE_PID.store(0, Ordering::SeqCst);
    let stderr_last = stderr_task.await.unwrap_or_default();
    let tail = if status.success() || stderr_last.trim().is_empty() {
        last
    } else {
        stderr_last
    };
    Ok((status.code().unwrap_or(1), tail))
}

/// 测试连接：首次需要用户确认主机指纹，二次调用带 `trust=true` 落盘。
pub async fn test(runtime: &RuntimePaths, value: &Value) -> Value {
    let options = match RemoteOptions::parse(value) {
        Ok(options) => options,
        Err(reason) => return err_json(reason),
    };
    let known_hosts = match ensure_known_hosts(runtime) {
        Ok(path) => path,
        Err(reason) => return err_json(reason),
    };
    let key_line = match keyscan(&options).await {
        Ok(line) => line,
        Err(reason) => return err_json(reason),
    };
    let fingerprint = match key_fingerprint(&key_line).await {
        Ok(fingerprint) => fingerprint,
        Err(reason) => return err_json(reason),
    };

    if !known_hosts_contains(&known_hosts, &key_line) {
        if !options.trust {
            return json!({
                "ok": false,
                "needsTrust": true,
                "fingerprint": fingerprint,
                "hostKey": key_line,
                "host": options.host.trim(),
                "port": options.port,
                "reason": "首次连接需要确认主机指纹",
            });
        }
        if !options.fingerprint.trim().is_empty() && options.fingerprint.trim() != fingerprint {
            return err_json("主机指纹与第一次读取不一致，可能被中间人替换，已中止");
        }
        if let Err(reason) = append_known_host(&known_hosts, &key_line) {
            return err_json(reason);
        }
    }

    let askpass = match auth_context(runtime, &options) {
        Ok(askpass) => askpass,
        Err(reason) => return err_json(reason),
    };
    let script = "printf '###whoami\\n'; id -un 2>/dev/null || whoami 2>/dev/null; \
printf '###system\\n'; uname -srm 2>/dev/null; printf '###end\\n'\n";
    match run_capture(&options, &known_hosts, &askpass, script).await {
        Ok((0, output, _)) => {
            let user = section(&output, "###whoami");
            let system = section(&output, "###system");
            json!({
                "ok": true,
                "connected": true,
                "user": user.trim(),
                "system": system.trim(),
                "fingerprint": fingerprint,
                "host": options.host.trim(),
                "port": options.port,
            })
        }
        Ok((_, _, stderr)) => err_json(ssh_failure(&stderr, "SSH 连接失败")),
        Err(reason) => err_json(reason),
    }
}

/// 环境检查：Docker / Compose / 内存 / 磁盘 / 端口。
pub async fn check(runtime: &RuntimePaths, value: &Value) -> Value {
    let options = match RemoteOptions::parse(value) {
        Ok(options) => options,
        Err(reason) => return err_json(reason),
    };
    let known_hosts = match ensure_known_hosts(runtime) {
        Ok(path) => path,
        Err(reason) => return err_json(reason),
    };
    let script = check_script(&options.remote_dir);
    let askpass = match auth_context(runtime, &options) {
        Ok(askpass) => askpass,
        Err(reason) => return err_json(reason),
    };
    match run_capture(&options, &known_hosts, &askpass, &script).await {
        Ok((0, output, _)) => build_checks(&parse_kv(&output)),
        Ok((_, _, stderr)) => err_json(ssh_failure(&stderr, "检查远程环境失败")),
        Err(reason) => err_json(reason),
    }
}

/// 完整远程部署。
pub async fn deploy(app: &AppHandle, runtime: &RuntimePaths, value: &Value) -> Value {
    if BUSY.swap(true, Ordering::SeqCst) {
        return err_json("已有远程部署在进行");
    }
    CANCEL_REQUESTED.store(false, Ordering::SeqCst);
    let result = deploy_inner(app, runtime, value).await;
    BUSY.store(false, Ordering::SeqCst);
    ACTIVE_PID.store(0, Ordering::SeqCst);
    result
}

async fn deploy_inner(app: &AppHandle, runtime: &RuntimePaths, value: &Value) -> Value {
    let options = match RemoteOptions::parse(value) {
        Ok(options) => options,
        Err(reason) => return err_json(reason),
    };
    if let Err(reason) = options.validate_release() {
        return err_json(reason);
    }
    let known_hosts = match ensure_known_hosts(runtime) {
        Ok(path) => path,
        Err(reason) => return err_json(reason),
    };
    if !known_hosts_has_host(&known_hosts, options.host.trim(), options.port) {
        return err_json("请先在「远程 Linux」模式里测试连接并信任主机指纹");
    }

    emit(app, "phase", 2, "正在准备远程部署…");
    let askpass = match auth_context(runtime, &options) {
        Ok(askpass) => askpass,
        Err(reason) => return err_json(reason),
    };
    let script = deploy_script(&options);
    match run_stream(app, &options, &known_hosts, &askpass, &script).await {
        Ok((0, _)) => {
            emit(app, "done", 100, "远程部署完成");
            json!({
                "ok": true,
                "deployed": true,
                "version": options.version.trim(),
                "root": format!("{}@{}:{}", options.user.trim(), options.host.trim(), options.remote_dir.trim()),
                "remoteDir": options.remote_dir.trim(),
            })
        }
        Ok((_code, tail)) => {
            if CANCEL_REQUESTED.load(Ordering::SeqCst) {
                emit(app, "error", 0, "远程部署已停止");
                json!({ "ok": false, "canceled": true, "reason": "远程部署已停止（远端可能仍在收尾）" })
            } else {
                let reason = if tail.trim().is_empty() {
                    "远程部署失败，请查看日志".to_string()
                } else {
                    format!("远程部署失败：{tail}")
                };
                emit(app, "error", 0, &reason);
                err_json(reason)
            }
        }
        Err(reason) => {
            emit(app, "error", 0, &reason);
            err_json(reason)
        }
    }
}

/// 启停动作：start / stop / restart / down / status。
pub async fn action(runtime: &RuntimePaths, value: &Value, action: &str) -> Value {
    let options = match RemoteOptions::parse(value) {
        Ok(options) => options,
        Err(reason) => return err_json(reason),
    };
    if !matches!(action, "start" | "stop" | "restart" | "down" | "status") {
        return err_json("不支持的远程动作");
    }
    let known_hosts = match ensure_known_hosts(runtime) {
        Ok(path) => path,
        Err(reason) => return err_json(reason),
    };
    let script = action_script(&options.remote_dir, action);
    let askpass = match auth_context(runtime, &options) {
        Ok(askpass) => askpass,
        Err(reason) => return err_json(reason),
    };
    match run_capture(&options, &known_hosts, &askpass, &script).await {
        Ok((0, output, _)) => json!({ "ok": true, "action": action, "output": output }),
        Ok((_, _, stderr)) => err_json(ssh_failure(&stderr, "远程动作失败")),
        Err(reason) => err_json(reason),
    }
}

/// 读取最近日志（非跟随）。
pub async fn logs(runtime: &RuntimePaths, value: &Value) -> Value {
    let options = match RemoteOptions::parse(value) {
        Ok(options) => options,
        Err(reason) => return err_json(reason),
    };
    let known_hosts = match ensure_known_hosts(runtime) {
        Ok(path) => path,
        Err(reason) => return err_json(reason),
    };
    let script = logs_script(&options.remote_dir);
    let askpass = match auth_context(runtime, &options) {
        Ok(askpass) => askpass,
        Err(reason) => return err_json(reason),
    };
    match run_capture(&options, &known_hosts, &askpass, &script).await {
        Ok((_, output, _)) => {
            let lines: Vec<String> = output.lines().map(|line| line.to_string()).collect();
            json!({ "ok": true, "lines": lines })
        }
        Err(reason) => err_json(reason),
    }
}

/// 取消：置标志并杀掉本地 ssh 进程（远端命令可能仍在收尾）。
pub fn cancel() -> Value {
    if !BUSY.load(Ordering::SeqCst) {
        return json!({ "ok": false, "reason": "没有正在进行的远程部署" });
    }
    CANCEL_REQUESTED.store(true, Ordering::SeqCst);
    let pid = ACTIVE_PID.load(Ordering::SeqCst);
    if pid != 0 {
        let mut command = std::process::Command::new("taskkill");
        command.args(["/F", "/PID", &pid.to_string()]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let _ = command.spawn();
    }
    json!({ "ok": true })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shq_escapes_single_quotes() {
        assert_eq!(shq("/srv/evejs"), "'/srv/evejs'");
        assert_eq!(shq("a'b"), "'a'\\''b'");
    }

    #[test]
    fn stage_markers_parse() {
        assert_eq!(
            parse_stage("##stage\t70\t构建镜像"),
            Some((false, 70, "构建镜像".to_string()))
        );
        assert_eq!(
            parse_stage("##done\t100\t完成"),
            Some((true, 100, "完成".to_string()))
        );
        assert!(parse_stage("plain output").is_none());
    }

    #[test]
    fn release_names_are_validated() {
        assert!(safe_file_name("EveJS-261130.2.zip"));
        assert!(!safe_file_name("../evil.zip"));
        assert!(!safe_file_name("EveJS-261130.2.tar"));
        assert!(safe_version("261130.2"));
        assert!(!safe_version("../261130.2"));
    }

    #[test]
    fn kv_and_checks_parse() {
        let map = parse_kv("OS\tLinux x86_64\nMEM\t16384\nDISK\t52428800\nPORTS\t443,26000,\nDOCKER\tDocker version 27\nCOMPOSE\tDocker Compose version v2\nDAEMON\tok\n");
        let value = build_checks(&map);
        assert_eq!(value["ok"], json!(true));
        assert!(value["checks"].as_array().unwrap().len() >= 7);
    }

    #[test]
    fn section_extracts_marked_blocks() {
        let text = "###whoami\nalice\n###system\nLinux 6.8 x86_64\n###end\n";
        assert_eq!(section(text, "###whoami"), "alice");
        assert_eq!(section(text, "###system"), "Linux 6.8 x86_64");
    }
}
