// Windows 发布版不弹控制台窗口；调试版保留以便看日志。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// OpenSSH 的 `SSH_ASKPASS` 帮手：当启动器用密码模式连远端时，ssh 会把本进程当作
/// askpass 程序再拉一次，并附带一个提示字符串参数。这里只负责把密码（由父进程写到
/// `EVEJS_SSH_ASKPASS_FILE` 指向的临时文件）回显到 stdout 后退出，绝不进 Tauri 初始化。
///
/// 用 `write_all` 而不是 `println!`：B4 门禁禁止生产代码出现日志宏。
fn serve_askpass() -> bool {
    let Ok(path) = std::env::var("EVEJS_SSH_ASKPASS_FILE") else {
        return false;
    };
    if path.is_empty() {
        return false;
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return false;
    };
    let text = String::from_utf8_lossy(&bytes);
    let line = text.lines().next().unwrap_or("");
    use std::io::Write;
    let mut stdout = std::io::stdout();
    let _ = stdout.write_all(line.as_bytes());
    let _ = stdout.write_all(b"\n");
    let _ = stdout.flush();
    true
}

fn main() {
    if serve_askpass() {
        std::process::exit(0);
    }
    evejs_launcher_lib::run();
}
