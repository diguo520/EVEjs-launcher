//! 游戏数据自动备份：按用户设定天数，把世界存档（SQLite）备份到 `__backup/db`。
//!
//! 开关与间隔存在启动器设置文件里（`autoBackup` / `autoBackupDays`），由设置页写入。
//! 只在启动器运行时生效：每 10 分钟看一次，距上一份备份超过 N 天就补一份。
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;

static RUNNING: AtomicBool = AtomicBool::new(false);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0)
}

/// 启动后台线程：延迟 1 分钟首检，之后每 10 分钟一次。
pub fn spawn(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(60));
        loop {
            tick(&app);
            std::thread::sleep(Duration::from_secs(600));
        }
    });
}

fn tick(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<crate::AppState>() else {
        return;
    };
    let root = state.runtime.root.clone();
    let settings = crate::config::read_settings(&state.runtime.settings_file());
    let enabled = settings
        .get("autoBackup")
        .and_then(|value| value.as_bool())
        .unwrap_or(true);
    if !enabled {
        return;
    }
    let days = settings
        .get("autoBackupDays")
        .and_then(|value| value.as_u64())
        .unwrap_or(7)
        .clamp(1, 365);
    let dir = crate::backup::category(&root, "db");
    let due = crate::backup::newest_millis(&dir)
        .map(|last| now_ms().saturating_sub(last) >= days * 86_400_000)
        .unwrap_or(true);
    if !due || RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    let outcome = tauri::async_runtime::block_on(crate::db::backup_named(&root, "auto"));
    RUNNING.store(false, Ordering::SeqCst);
    if outcome.get("ok").and_then(|value| value.as_bool()) != Some(true) {
        let reason = outcome
            .get("reason")
            .and_then(|value| value.as_str())
            .unwrap_or("unknown");
        append_log(&root, &format!("auto backup failed: {reason}"));
    }
}

fn append_log(root: &std::path::Path, line: &str) {
    let dir = crate::backup::root(root);
    let _ = fs::create_dir_all(&dir);
    let path = dir.join("auto-backup.log");
    let stamp = crate::backup::stamp();
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        use std::io::Write;
        let _ = writeln!(file, "{stamp} {line}");
    }
}
