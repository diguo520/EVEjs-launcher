//! 统一备份目录（2026-12-24）：启动器可写的备份全部进 `<服务端根>/__backup/<类别>/`。
//!
//! 类别：`db`（世界库）、`config`、`store`、`world`、`mods`、`identity`、`server-program`。
//! 时间前缀统一 `YYYY-MM-DD_HHMMSS`（UTC，可排序）；保留策略由各调用方传入。
//! 服务端自己写的 `_local/gameStore/backup-*-pre-schema-*` 不在此列（启动器只读）。
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0)
}

/// `YYYY-MM-DD_HHMMSS`（UTC）。文件名安全、可排序。
pub fn stamp() -> String {
    let ms = now_millis();
    let days = (ms / 86_400_000) as i64;
    let rem = ms % 86_400_000;
    let (year, month, day) = crate::process::civil_from_days(days);
    let hour = rem / 3_600_000;
    let minute = (rem / 60_000) % 60;
    let second = (rem / 1000) % 60;
    format!("{year:04}-{month:02}-{day:02}_{hour:02}{minute:02}{second:02}")
}

pub fn root(repo_root: &Path) -> PathBuf {
    repo_root.join("__backup")
}

pub fn category(repo_root: &Path, name: &str) -> PathBuf {
    root(repo_root).join(name)
}

fn modified(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|dur| dur.as_millis() as u64)
        .unwrap_or(0)
}

/// 目录里最新的条目时间（毫秒），用于「距上次备份多久」。
pub fn newest_millis(dir: &Path) -> Option<u64> {
    let entries = fs::read_dir(dir).ok()?;
    entries.flatten().map(|entry| modified(&entry.path())).max()
}

/// 只保留最新的 `keep` 个条目（按修改时间倒序），多出来的删掉。
pub fn prune_keep(dir: &Path, keep: usize) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
    if items.len() <= keep {
        return;
    }
    items.sort_by(|left, right| right.file_name().cmp(&left.file_name()));
    for path in items.into_iter().skip(keep) {
        if path.is_dir() {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
}

/// 只清理名字以 `prefix` 开头的条目（模组按模组名各自保留）。
pub fn prune_prefix_keep(dir: &Path, prefix: &str, keep: usize) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(prefix))
        .map(|entry| entry.path())
        .collect();
    if items.len() <= keep {
        return;
    }
    items.sort_by(|left, right| right.file_name().cmp(&left.file_name()));
    for path in items.into_iter().skip(keep) {
        if path.is_dir() {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
}

/* ------------------------------ 旧版备份迁移 ------------------------------ */
//
// 旧版本的备份散在 `__backup/databackup`、`_local/config-backups`、
// `_local/gameStore/store-backups`、`_launcher/temp/mod-backup`、`_backup` 与
// `_local/gameStore.bak-*`。新版统一到 `__backup/<类别>`，启动时弹框迁移一次。

pub struct LegacyItem {
    pub key: &'static str,
    pub label: &'static str,
    pub path: PathBuf,
    pub entries: usize,
}

fn count_entries(path: &Path) -> usize {
    fs::read_dir(path)
        .map(|items| items.flatten().count())
        .unwrap_or(0)
}

fn stamp_from_millis(ms: u64) -> String {
    let days = (ms / 86_400_000) as i64;
    let rem = ms % 86_400_000;
    let (year, month, day) = crate::process::civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}_{:02}{:02}{:02}",
        rem / 3_600_000,
        (rem / 60_000) % 60,
        (rem / 1000) % 60
    )
}

fn modified_millis(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|dur| dur.as_millis() as u64)
        .unwrap_or(0)
}

/// 待迁移的旧备份（只列出有内容的目录）。
pub fn legacy_items(repo_root: &Path) -> Vec<LegacyItem> {
    let fixed: [(&'static str, &'static str, &str); 6] = [
        ("db", "世界数据库", "__backup/databackup"),
        ("config", "服务端配置", "_local/config-backups"),
        ("store", "商城快照", "_local/gameStore/store-backups"),
        ("mods", "模组备份", "_launcher/temp/mod-backup"),
        ("server-program", "服务端程序备份", "_backup"),
        ("launcher", "启动器内误建的备份", "_launcher/__backup"),
    ];
    let mut items = Vec::new();
    for (key, label, relative) in fixed {
        let path = repo_root.join(relative);
        if !path.is_dir() {
            continue;
        }
        let entries = count_entries(&path);
        if entries > 0 {
            items.push(LegacyItem {
                key,
                label,
                path,
                entries,
            });
        }
    }
    if let Ok(entries) = fs::read_dir(repo_root.join("_local")) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("gameStore.bak-") {
                let path = entry.path();
                items.push(LegacyItem {
                    key: "world",
                    label: "世界存档快照",
                    entries: count_entries(&path),
                    path,
                });
            }
        }
    }
    items
}

fn unique_destination(dir: &Path, name: &str) -> io::Result<PathBuf> {
    fs::create_dir_all(dir)?;
    let mut dest = dir.join(name);
    let mut index = 2;
    while dest.exists() {
        dest = dir.join(format!("{name}-{index}"));
        index += 1;
    }
    Ok(dest)
}

fn move_into(dir: &Path, source: &Path, name: &str) -> io::Result<()> {
    let dest = unique_destination(dir, name)?;
    fs::rename(source, dest)
}

/// 旧库名 `gamestore-20261224-093000.sqlite.bak` → `2026-12-24_093000_gamestore.sqlite.bak`
fn standard_db_name(name: &str) -> String {
    if let Some(stem) = name.strip_suffix(".sqlite.bak") {
        if let Some((head, time)) = stem.rsplit_once('-') {
            if let Some((prefix, date)) = head.rsplit_once('-') {
                if date.len() == 8
                    && time.len() == 6
                    && date.chars().all(|c| c.is_ascii_digit())
                    && time.chars().all(|c| c.is_ascii_digit())
                {
                    return format!(
                        "{}-{}-{}_{}_{}.sqlite.bak",
                        &date[0..4],
                        &date[4..6],
                        &date[6..8],
                        time,
                        prefix
                    );
                }
            }
        }
    }
    name.to_string()
}

/// `gameconfig-2026-12-24T09-30-00-123Z` → `2026-12-24_093000_gameconfig`
fn standard_config_name(name: &str) -> String {
    if let Some((label, rest)) = name.split_once('-') {
        if rest.len() >= 19 && rest.as_bytes().get(10) == Some(&b'T') {
            let date = &rest[..10];
            let time = rest[11..19].replace('-', "");
            return format!("{date}_{time}_{label}");
        }
    }
    name.to_string()
}

/// `evejs-faction-sim-0.5.1-1793627024229-4` → `evejs-faction-sim_0.5.1_<时间>`
fn standard_mod_name(name: &str) -> String {
    let mut parts = name.rsplitn(4, '-');
    let _seq = parts.next();
    let millis = parts.next().unwrap_or("");
    let version = parts.next().unwrap_or("");
    let folder = parts.next().unwrap_or("");
    if !folder.is_empty()
        && version.contains('.')
        && !millis.is_empty()
        && millis.chars().all(|c| c.is_ascii_digit())
    {
        if let Ok(ms) = millis.parse::<u64>() {
            return format!("{folder}_{version}_{}", stamp_from_millis(ms));
        }
    }
    name.to_string()
}

/// 执行迁移：把旧目录内容搬进 `__backup/<类别>`，成功后删除原目录。
pub fn migrate_legacy(repo_root: &Path) -> (Vec<String>, Vec<String>) {
    let mut moved = Vec::new();
    let mut failed = Vec::new();

    let db_legacy = root(repo_root).join("databackup");
    if db_legacy.is_dir() {
        for entry in fs::read_dir(&db_legacy).into_iter().flatten().flatten() {
            let source = entry.path();
            let name = standard_db_name(&entry.file_name().to_string_lossy());
            match move_into(&category(repo_root, "db"), &source, &name) {
                Ok(()) => moved.push(format!("db/{name}")),
                Err(err) => failed.push(format!("db/{name}: {err}")),
            }
        }
        let _ = fs::remove_dir(&db_legacy);
    }

    let config_legacy = repo_root.join("_local").join("config-backups");
    if config_legacy.is_dir() {
        for entry in fs::read_dir(&config_legacy).into_iter().flatten().flatten() {
            let source = entry.path();
            let name = standard_config_name(&entry.file_name().to_string_lossy());
            match move_into(&category(repo_root, "config"), &source, &name) {
                Ok(()) => moved.push(format!("config/{name}")),
                Err(err) => failed.push(format!("config/{name}: {err}")),
            }
        }
        let _ = fs::remove_dir(&config_legacy);
    }

    let store_legacy = repo_root
        .join("_local")
        .join("gameStore")
        .join("store-backups");
    if store_legacy.is_dir() {
        for entry in fs::read_dir(&store_legacy).into_iter().flatten().flatten() {
            let source = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            match move_into(&category(repo_root, "store"), &source, &name) {
                Ok(()) => moved.push(format!("store/{name}")),
                Err(err) => failed.push(format!("store/{name}: {err}")),
            }
        }
        let _ = fs::remove_dir(&store_legacy);
    }

    let mods_legacy = repo_root.join("_launcher").join("temp").join("mod-backup");
    if mods_legacy.is_dir() {
        for entry in fs::read_dir(&mods_legacy).into_iter().flatten().flatten() {
            let source = entry.path();
            let name = standard_mod_name(&entry.file_name().to_string_lossy());
            match move_into(&category(repo_root, "mods"), &source, &name) {
                Ok(()) => moved.push(format!("mods/{name}")),
                Err(err) => failed.push(format!("mods/{name}: {err}")),
            }
        }
        let _ = fs::remove_dir(&mods_legacy);
    }

    // 0.9.8 早期把备份错写到 <exe>/_launcher/__backup（runtime.root 是 _launcher），一并并回。
    let launcher_legacy = repo_root.join("_launcher").join("__backup");
    if launcher_legacy.is_dir() {
        const CATEGORIES: [&str; 7] = [
            "db",
            "config",
            "store",
            "world",
            "mods",
            "server-program",
            "identity",
        ];
        let mut clean = true;
        for entry in fs::read_dir(&launcher_legacy)
            .into_iter()
            .flatten()
            .flatten()
        {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if !path.is_dir() || !CATEGORIES.contains(&name.as_str()) {
                continue;
            }
            let mut moved_all = true;
            for child in fs::read_dir(&path).into_iter().flatten().flatten() {
                let child_name = child.file_name().to_string_lossy().to_string();
                match move_into(&category(repo_root, &name), &child.path(), &child_name) {
                    Ok(()) => moved.push(format!("{name}/{child_name}")),
                    Err(err) => {
                        moved_all = false;
                        failed.push(format!("{name}/{child_name}: {err}"));
                    }
                }
            }
            if moved_all {
                let _ = fs::remove_dir(&path);
            } else {
                clean = false;
            }
        }
        // 只剩日志一类散文件时整目录删掉；有未搬成功的就留着不动。
        if clean {
            let _ = fs::remove_dir_all(&launcher_legacy);
        }
    }

    let program_legacy = repo_root.join("_backup");
    if program_legacy.is_dir() {
        for entry in fs::read_dir(&program_legacy)
            .into_iter()
            .flatten()
            .flatten()
        {
            let source = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if !source.is_dir() || !name.starts_with("pre-update-") {
                continue;
            }
            let target = format!("{}_{name}", stamp_from_millis(modified_millis(&source)));
            match move_into(&category(repo_root, "server-program"), &source, &target) {
                Ok(()) => moved.push(format!("server-program/{target}")),
                Err(err) => failed.push(format!("server-program/{target}: {err}")),
            }
        }
        let _ = fs::remove_dir(&program_legacy);
    }

    if let Ok(entries) = fs::read_dir(repo_root.join("_local")) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with("gameStore.bak-") {
                continue;
            }
            let source = entry.path();
            let target = format!("{}_gameStore", name.trim_start_matches("gameStore.bak-"));
            match move_into(&category(repo_root, "world"), &source, &target) {
                Ok(()) => moved.push(format!("world/{target}")),
                Err(err) => failed.push(format!("world/{target}: {err}")),
            }
        }
    }

    let marker = root(repo_root).join(".migrated-v1");
    let _ = fs::create_dir_all(root(repo_root));
    let _ = fs::write(
        marker,
        format!("migrated={} failed={}\n", moved.len(), failed.len()),
    );
    let log = root(repo_root).join(format!("migration-{}.log", stamp()));
    let _ = fs::write(
        &log,
        format!(
            "moved:\n{}\nfailed:\n{}\n",
            moved.join("\n"),
            failed.join("\n")
        ),
    );
    prune_keep(&category(repo_root, "server-program"), 3);
    (moved, failed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stamp_matches_filename_shape() {
        let value = stamp();
        assert_eq!(value.len(), 17, "{value}");
        assert_eq!(&value[4..5], "-");
        assert_eq!(&value[7..8], "-");
        assert_eq!(&value[10..11], "_");
        assert!(!value.contains(':'));
    }

    #[test]
    fn prune_keeps_newest_and_prefix_scoped() {
        let dir = crate::testdir::temp_dir("backup", "prune");
        for name in ["modA_1", "modA_2", "modA_3", "modB_1"] {
            fs::write(dir.join(name), b"x").unwrap();
        }
        prune_prefix_keep(&dir, "modA_", 2);
        assert!(!dir.join("modA_1").exists());
        assert!(dir.join("modA_2").exists());
        assert!(dir.join("modA_3").exists());
        assert!(dir.join("modB_1").exists());
    }

    #[test]
    fn migrate_moves_legacy_and_removes_originals() {
        let root = crate::testdir::temp_dir("backup", "migrate");
        let old_db = root.join("__backup").join("databackup");
        fs::create_dir_all(&old_db).unwrap();
        fs::write(old_db.join("gamestore-20261224-093000.sqlite.bak"), b"db").unwrap();
        let old_mod = root
            .join("_launcher")
            .join("temp")
            .join("mod-backup")
            .join("evejs-demo-1.2.3-1793627024229-1");
        fs::create_dir_all(&old_mod).unwrap();
        fs::write(old_mod.join("mod.json"), b"{}").unwrap();
        let old_world = root
            .join("_local")
            .join("gameStore.bak-2026-12-24T09-45-00");
        fs::create_dir_all(&old_world).unwrap();
        fs::write(old_world.join("gamestore.sqlite"), b"x").unwrap();
        let wrong_mod = root
            .join("_launcher")
            .join("__backup")
            .join("mods")
            .join("demo_9.9.9_2026-12-24_000000");
        fs::create_dir_all(&wrong_mod).unwrap();
        fs::write(wrong_mod.join("mod.json"), b"{}").unwrap();

        assert_eq!(legacy_items(&root).len(), 4);
        let (moved, failed) = migrate_legacy(&root);
        assert!(failed.is_empty(), "{failed:?}");
        assert_eq!(moved.len(), 4);
        assert!(root
            .join("__backup")
            .join("db")
            .join("2026-12-24_093000_gamestore.sqlite.bak")
            .is_file());
        assert!(!old_db.exists());
        let mods = category(&root, "mods");
        let mod_names: Vec<String> = fs::read_dir(&mods)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        assert!(
            mod_names
                .iter()
                .any(|name| name.starts_with("evejs-demo_1.2.3_")),
            "{mod_names:?}"
        );
        assert!(!old_mod.exists());
        assert!(!old_world.exists());
        assert!(category(&root, "mods")
            .join("demo_9.9.9_2026-12-24_000000")
            .is_dir());
        assert!(!root.join("_launcher").join("__backup").exists());
        assert!(legacy_items(&root).is_empty());
    }
}
