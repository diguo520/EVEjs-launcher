//! 环境自检里的三套官方工具链安装器。
//!
//! 只从官方 HTTPS 地址下载，并且安装前必须校验：
//!   - Node.js：官方 `SHASUMS256.txt`；
//!   - rustup：官方 `.sha256`；
//!   - VS Build Tools：下载后的 Authenticode 签名。
//!
//! Node MSI 与 VS Build Tools 需要管理员权限，通过 PowerShell `Start-Process -Verb RunAs`
//! 触发 UAC；rustup-init 按官方默认参数静默安装。
use crate::net;
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
use crate::win32::CREATE_NO_WINDOW;

const NODE_MSI_URL: &str = "https://nodejs.org/dist/v26.13.1/node-v26.13.1-x64.msi";
const NODE_MSI_FILE: &str = "node-v26.13.1-x64.msi";
const NODE_SHASUMS_URL: &str = "https://nodejs.org/dist/v26.13.1/SHASUMS256.txt";

const RUSTUP_URL: &str =
    "https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe";
const RUSTUP_FILE: &str = "rustup-init.exe";
const RUSTUP_SHA_URL: &str =
    "https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe.sha256";

const VS_BUILDTOOLS_URL: &str = "https://aka.ms/vs/17/release/vs_buildtools.exe";
const VS_BUILDTOOLS_FILE: &str = "vs_buildtools.exe";
const VS_BUILDTOOLS_INSTALL_PATH: &str =
    r"C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verify {
    NodeShasums,
    RustupSha,
    Authenticode,
}

#[derive(Debug, Clone, Copy)]
struct InstallerSpec {
    key: &'static str,
    label: &'static str,
    url: &'static str,
    file: &'static str,
    verify: Verify,
}

fn spec(key: &str) -> Option<InstallerSpec> {
    match key {
        "node" => Some(InstallerSpec {
            key: "node",
            label: "Node.js 26.13.1",
            url: NODE_MSI_URL,
            file: NODE_MSI_FILE,
            verify: Verify::NodeShasums,
        }),
        "rust" => Some(InstallerSpec {
            key: "rust",
            label: "Rust / Cargo",
            url: RUSTUP_URL,
            file: RUSTUP_FILE,
            verify: Verify::RustupSha,
        }),
        "vsBuildTools" => Some(InstallerSpec {
            key: "vsBuildTools",
            label: "Visual Studio Build Tools",
            url: VS_BUILDTOOLS_URL,
            file: VS_BUILDTOOLS_FILE,
            verify: Verify::Authenticode,
        }),
        _ => None,
    }
}

pub fn is_supported(key: &str) -> bool {
    spec(key).is_some()
}

/// 下载并运行官方安装器。`progress` 报 0..100 与当前阶段，`log` 把安装器输出送到系统日志页。
pub fn install<F, G>(key: &str, work_dir: &Path, mut progress: F, mut log: G) -> Result<(), String>
where
    F: FnMut(u32, &str),
    G: FnMut(&str),
{
    let spec = spec(key).ok_or_else(|| format!("未知的官方安装器：{key}"))?;
    std::fs::create_dir_all(work_dir).map_err(|err| format!("创建安装缓存目录失败：{err}"))?;
    log(&format!("[环境安装] 准备安装 {}", spec.label));
    let installer = download_verified(&spec, work_dir, &mut progress, &mut log)?;
    progress(85, "正在运行官方安装器");
    run_installer(&spec, &installer, &mut log)?;
    progress(100, "官方安装器已完成");
    log(&format!("[环境安装] {} 安装流程完成", spec.label));
    Ok(())
}

fn download_verified<F, G>(
    spec: &InstallerSpec,
    work_dir: &Path,
    progress: &mut F,
    log: &mut G,
) -> Result<PathBuf, String>
where
    F: FnMut(u32, &str),
    G: FnMut(&str),
{
    let dest = work_dir.join(spec.file);
    if dest.is_file() && verify_installer(spec, &dest, log).is_ok() {
        progress(80, "已找到校验通过的官方安装器");
        log(&format!("[环境安装] 复用已下载安装器：{}", dest.display()));
        return Ok(dest);
    }
    if dest.is_file() {
        let _ = std::fs::remove_file(&dest);
    }

    progress(5, "正在下载官方安装器");
    log(&format!("[环境安装] 下载 {}", spec.url));
    let outcome = net::download(spec.url, &dest, None, |done, total| {
        let pct = total
            .filter(|value| *value > 0)
            .map(|value| 5 + (done.saturating_mul(75) / value).min(75) as u32)
            .unwrap_or(10);
        progress(pct, "正在下载官方安装器");
    })?;
    log(&format!(
        "[环境安装] 下载完成：{} 字节{}",
        outcome.bytes,
        if outcome.resumed_from > 0 {
            format!("（从 {} 字节续传）", outcome.resumed_from)
        } else {
            String::new()
        }
    ));
    progress(80, "正在校验官方安装器");
    verify_installer(spec, &dest, log)?;
    Ok(dest)
}

fn verify_installer(
    spec: &InstallerSpec,
    path: &Path,
    log: &mut impl FnMut(&str),
) -> Result<(), String> {
    match spec.verify {
        Verify::NodeShasums => {
            let text = fetch_text(NODE_SHASUMS_URL)?;
            let expected = sha256_from_text(&text, Some(spec.file))
                .ok_or_else(|| format!("Node.js 官方校验文件里找不到 {}", spec.file))?;
            verify_sha256(path, &expected)?;
            log(&format!("[环境安装] SHA-256 校验通过：{}", spec.file));
            Ok(())
        }
        Verify::RustupSha => {
            let text = fetch_text(RUSTUP_SHA_URL)?;
            let expected = sha256_from_text(&text, None)
                .ok_or_else(|| "rustup 官方校验文件为空或格式不对".to_string())?;
            verify_sha256(path, &expected)?;
            log(&format!("[环境安装] SHA-256 校验通过：{}", spec.file));
            Ok(())
        }
        Verify::Authenticode => {
            let script = format!(
                "$s=Get-AuthenticodeSignature -LiteralPath {}; if ($s.Status -ne 'Valid') {{ Write-Output ('状态: ' + $s.Status); exit 1 }}; Write-Output ('签名者: ' + $s.SignerCertificate.Subject)",
                ps_quote(path.to_string_lossy().as_ref())
            );
            let output = run_powershell(&script)?;
            log(&format!(
                "[环境安装] Authenticode 校验通过：{}",
                output.trim()
            ));
            Ok(())
        }
    }
}

fn fetch_text(url: &str) -> Result<String, String> {
    let response = net::get(url, "text/plain, */*", Duration::from_secs(30))?;
    if !(200..300).contains(&response.status) {
        return Err(format!("读取官方校验文件失败：HTTP {}", response.status));
    }
    Ok(response.text())
}

fn sha256_from_text(text: &str, wanted_file: Option<&str>) -> Option<String> {
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        if hash.len() != 64 || !hash.chars().all(|ch| ch.is_ascii_hexdigit()) {
            continue;
        }
        let file = parts.next().map(|name| name.trim_start_matches('*'));
        if let Some(wanted) = wanted_file {
            if file != Some(wanted) {
                continue;
            }
        }
        return Some(hash.to_ascii_lowercase());
    }
    None
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let file = File::open(path).map_err(|err| format!("打开安装器失败：{err}"))?;
    let mut reader = BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|err| format!("读取安装器失败：{err}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        write!(&mut hex, "{byte:02x}").map_err(|err| format!("十六进制编码失败：{err}"))?;
    }
    Ok(hex)
}

fn verify_sha256(path: &Path, expected: &str) -> Result<(), String> {
    let actual = sha256_file(path)?;
    if actual.eq_ignore_ascii_case(expected) {
        Ok(())
    } else {
        let _ = std::fs::remove_file(path);
        Err(format!(
            "官方安装器 SHA-256 不匹配（期望 {expected}，实际 {actual}），已删除下载文件"
        ))
    }
}

fn ps_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// 跑一个安装器并限时：超时就 kill，避免 UAC 卡住或安装器挂起把整个自检永远卡在 busy。
/// 输出用独立线程读走，防止子进程写满管道后阻塞（那样会被误判成超时）。
/// shortcut: 提权安装器（msiexec / vs_buildtools）是 PowerShell 的子进程，kill PowerShell
/// 不一定能收掉已提升的安装程序；这里只保证启动器自身的等待不会无限挂住。
fn run_command_timeout(
    command: &mut Command,
    timeout: Duration,
) -> Result<(std::process::ExitStatus, Vec<u8>, Vec<u8>), String> {
    let mut child = command
        .spawn()
        .map_err(|err| format!("启动进程失败：{err}"))?;
    let out = drain_pipe(child.stdout.take());
    let err = drain_pipe(child.stderr.take());
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(error) => {
                kill_tree(&mut child);
                let _ = out.join();
                let _ = err.join();
                return Err(format!("等待进程失败：{error}"));
            }
        }
        if started.elapsed() >= timeout {
            kill_tree(&mut child);
            // 关掉管道后必须收线程，否则每次超时都漏两个读线程。
            let _ = out.join();
            let _ = err.join();
            return Err(format!(
                "安装器执行超时（{} 分钟），已终止",
                timeout.as_secs() / 60
            ));
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    Ok((
        status,
        out.join().unwrap_or_default(),
        err.join().unwrap_or_default(),
    ))
}

/// 收掉整棵进程树：安装器常把真正干活的进程挂在 PowerShell 下面，
/// 只 kill 父进程会留下后台安装继续写盘。taskkill /T 连子孙一起收；
/// 提权出来的子进程不受普通权限 taskkill 控制（见上面的 shortcut）。
fn kill_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        let pid = child.id().to_string();
        let _ = Command::new("taskkill")
            .args(["/PID", pid.as_str(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn drain_pipe<R: Read + Send + 'static>(pipe: Option<R>) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buffer = Vec::new();
        if let Some(mut reader) = pipe {
            let _ = reader.read_to_end(&mut buffer);
        }
        buffer
    })
}

fn run_powershell(script: &str) -> Result<String, String> {
    let (code, output) = run_powershell_code(script, Duration::from_secs(300))?;
    if code == 0 {
        Ok(output)
    } else {
        Err(if output.trim().is_empty() {
            format!("PowerShell 退出码 {code}")
        } else {
            output.trim().to_string()
        })
    }
}

fn run_powershell_code(script: &str, timeout: Duration) -> Result<(i32, String), String> {
    let mut command = Command::new("powershell.exe");
    command
        .args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    let (status, stdout, stderr_bytes) = run_command_timeout(&mut command, timeout)?;
    let mut text = String::from_utf8_lossy(&stdout).to_string();
    let stderr = String::from_utf8_lossy(&stderr_bytes);
    if !stderr.trim().is_empty() {
        if !text.trim().is_empty() {
            text.push('\n');
        }
        text.push_str(&stderr);
    }
    Ok((status.code().unwrap_or(-1), text))
}

fn run_installer(
    spec: &InstallerSpec,
    installer: &Path,
    log: &mut impl FnMut(&str),
) -> Result<(), String> {
    match spec.key {
        "node" => {
            log("[环境安装] Windows 会弹出 UAC，请允许 Node.js 安装程序运行");
            let args = format!(
                "/i \"{}\" /qn /norestart REBOOT=ReallySuppress",
                installer.display()
            );
            run_elevated("msiexec.exe", &args, Duration::from_secs(1_800), log)
        }
        "rust" => {
            let mut command = Command::new(installer);
            command
                .args([
                    "-y",
                    "--default-toolchain",
                    "stable",
                    "--profile",
                    "default",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(windows)]
            command.creation_flags(CREATE_NO_WINDOW);
            run_process(command, Duration::from_secs(1_800), log)
        }
        "vsBuildTools" => {
            log("[环境安装] Windows 会弹出 UAC；VS Build Tools 下载与安装体积较大，请耐心等待");
            let args = format!(
                "--quiet --wait --norestart --nocache --installPath \"{VS_BUILDTOOLS_INSTALL_PATH}\" \
                 --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
            );
            run_elevated(
                &installer.to_string_lossy(),
                &args,
                Duration::from_secs(3_600),
                log,
            )
        }
        _ => Err(format!("未知安装器：{}", spec.key)),
    }
}

fn run_elevated(
    program: &str,
    args: &str,
    timeout: Duration,
    log: &mut impl FnMut(&str),
) -> Result<(), String> {
    let script = format!(
        "try {{ $p = Start-Process -FilePath {} -ArgumentList {} -Verb RunAs -Wait -PassThru -ErrorAction Stop; exit $p.ExitCode }} catch {{ Write-Output $_.Exception.Message; exit 1 }}",
        ps_quote(program),
        ps_quote(args)
    );
    let (code, output) = run_powershell_code(&script, timeout)?;
    log_process_output(&output, log);
    installer_result(code, &output)
}

fn run_process(
    mut command: Command,
    timeout: Duration,
    log: &mut impl FnMut(&str),
) -> Result<(), String> {
    let (status, stdout, stderr_bytes) = run_command_timeout(&mut command, timeout)
        .map_err(|err| format!("启动官方安装器失败：{err}"))?;
    let mut text = String::from_utf8_lossy(&stdout).to_string();
    let stderr = String::from_utf8_lossy(&stderr_bytes);
    if !stderr.trim().is_empty() {
        if !text.trim().is_empty() {
            text.push('\n');
        }
        text.push_str(&stderr);
    }
    log_process_output(&text, log);
    installer_result(status.code().unwrap_or(-1), &text)
}

fn log_process_output(output: &str, log: &mut impl FnMut(&str)) {
    for line in output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .take(40)
    {
        log(&format!("[安装器] {line}"));
    }
}

fn installer_result(code: i32, output: &str) -> Result<(), String> {
    if matches!(code, 0 | 1641 | 3010) {
        return Ok(());
    }
    Err(if output.trim().is_empty() {
        format!("官方安装器退出码 {code}")
    } else {
        format!("官方安装器退出码 {code}：{}", output.trim())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn official_installers_are_pinned_to_official_hosts_and_files() {
        let node = spec("node").expect("node installer");
        assert!(node.url.starts_with("https://nodejs.org/dist/"));
        assert_eq!(node.file, NODE_MSI_FILE);
        assert_eq!(node.verify, Verify::NodeShasums);

        let rust = spec("rust").expect("rust installer");
        assert!(rust.url.starts_with("https://static.rust-lang.org/rustup/"));
        assert_eq!(rust.file, RUSTUP_FILE);
        assert_eq!(rust.verify, Verify::RustupSha);

        let vs = spec("vsBuildTools").expect("vs installer");
        assert_eq!(vs.url, "https://aka.ms/vs/17/release/vs_buildtools.exe");
        assert_eq!(vs.verify, Verify::Authenticode);
        assert!(is_supported("node"));
        assert!(!is_supported("nope"));
    }

    #[test]
    fn sha256_manifest_parser_matches_the_requested_asset() {
        let manifest = "\
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  node-v26.13.1-x64.msi\n\
bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb  node-v26.13.1-x86.msi\n";
        assert_eq!(
            sha256_from_text(manifest, Some("node-v26.13.1-x64.msi")).as_deref(),
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        );
        assert_eq!(
            sha256_from_text(
                "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\n",
                None
            )
            .as_deref(),
            Some("cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc")
        );
        assert_eq!(sha256_from_text("not-a-hash", None), None);
    }

    #[test]
    fn powershell_quotes_paths_with_single_quotes() {
        assert_eq!(
            ps_quote(r"C:\Program Files\Node"),
            r"'C:\Program Files\Node'"
        );
        assert_eq!(ps_quote(r"C:\O'Brien"), r"'C:\O''Brien'");
    }
}
