//! 联盟徽标管理：列出联盟 + 上传 / 替换 / 删除自定义徽标。
//!
//! 徽标只写到运行时图片目录
//! `_local/gameStore/images/Alliance/<id>_<size>.<ext>`，与账号卡片读取徽标用的目录
//! （见 `accounts::resolve_logotype_data_url`）完全一致，所以上传后立即生效。
//! **不改服务端源码**、不碰 legacy 生成目录；删除自定义文件即回落到服务端默认徽标。
//!
//! 联盟清单来自游戏库的表读取（侧车 `alliance-logo-cli.js list`），本模块只负责文件读写与
//! 预览缩略图，避免在 Rust 里再复制一套 SQLite/KV 解析。
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use crate::secrets;
use crate::sidecar;

const ALLIANCE_LOGO_CLI: &str = "alliance-logo-cli.js";
const ALLIANCE_LOGO_LIST_TIMEOUT: Duration = Duration::from_secs(60);
/// 与 accounts.rs 的 LOGO_SIZES 口径一致：服务端图片目录存的是 `<id>_<size>.<ext>`
const ALLIANCE_LOGO_SIZES: [u32; 6] = [1024, 512, 256, 128, 64, 32];
const ALLIANCE_LOGO_EXTS: [&str; 2] = ["png", "jpg"];
/// 单个尺寸解码后的上限：挡掉误传的超大图，避免把几张几十 MB 的图整批写出
const ALLIANCE_LOGO_MAX_SIDE_BYTES: usize = 8 * 1024 * 1024;
/// 列表缩略图优先取小尺寸，避免把 1024 原图整批塞回渲染层
const ALLIANCE_LOGO_PREVIEW_SIZES: [u32; 3] = [32, 64, 128];

fn alliance_logo_runtime_dir(root: &Path) -> PathBuf {
    root.join("_local")
        .join("gameStore")
        .join("images")
        .join("Alliance")
}

fn alliance_logo_legacy_dir(root: &Path) -> PathBuf {
    root.join("server")
        .join("src")
        .join("_secondary")
        .join("image")
        .join("generated")
        .join("Alliance")
}

/// 联盟 ID 直接参与文件名拼接，只允许纯数字（EVE 联盟 ID 都是正整数）。
fn is_safe_alliance_logo_id(id: &str) -> bool {
    let id = id.trim();
    (1..=20).contains(&id.chars().count()) && id.chars().all(|ch| ch.is_ascii_digit())
}

fn read_image_data_url(file: &Path) -> Option<String> {
    let extension = file
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mime = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        _ => return None,
    };
    let bytes = std::fs::read(file).ok()?;
    Some(format!(
        "data:{mime};base64,{}",
        secrets::base64_encode(&bytes)
    ))
}

/// 按给定尺寸顺序找第一个存在的徽标，运行时目录优先于 legacy 目录。
fn alliance_logo_data_url(root: &Path, id: &str, sizes: &[u32]) -> Option<String> {
    if !is_safe_alliance_logo_id(id) {
        return None;
    }
    let dirs = [
        alliance_logo_runtime_dir(root),
        alliance_logo_legacy_dir(root),
    ];
    for size in sizes {
        for ext in ALLIANCE_LOGO_EXTS {
            for dir in &dirs {
                let file = dir.join(format!("{id}_{size}.{ext}"));
                if !file.is_file() {
                    continue;
                }
                if let Some(url) = read_image_data_url(&file) {
                    return Some(url);
                }
            }
        }
    }
    None
}

/// 运行时目录里属于该联盟的全部自定义徽标文件
fn alliance_logo_custom_files(root: &Path, id: &str) -> Vec<PathBuf> {
    let prefix = format!("{id}_");
    let mut files = Vec::new();
    let Ok(entries) = std::fs::read_dir(alliance_logo_runtime_dir(root)) else {
        return files;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(&prefix) {
            files.push(entry.path());
        }
    }
    files
}

/// (是否有自定义徽标, 自定义文件总字节数, 最近修改时间 ms)
fn alliance_logo_custom_stats(root: &Path, id: &str) -> (bool, u64, Option<u64>) {
    let files = alliance_logo_custom_files(root, id);
    if files.is_empty() {
        return (false, 0, None);
    }
    let mut total = 0u64;
    let mut newest: Option<u64> = None;
    for file in files {
        let Ok(meta) = std::fs::metadata(&file) else {
            continue;
        };
        total += meta.len();
        if let Ok(modified) = meta.modified() {
            if let Ok(elapsed) = modified.duration_since(UNIX_EPOCH) {
                let ms = elapsed.as_millis() as u64;
                newest = Some(newest.map_or(ms, |current: u64| current.max(ms)));
            }
        }
    }
    (true, total, newest)
}

fn alliance_logo_entry(root: &Path, id: &str, name: &str, short_name: &str) -> Value {
    let (custom, size_bytes, updated_at) = alliance_logo_custom_stats(root, id);
    let preview = alliance_logo_data_url(root, id, &ALLIANCE_LOGO_PREVIEW_SIZES)
        .or_else(|| alliance_logo_data_url(root, id, &ALLIANCE_LOGO_SIZES));
    json!({
        "id": id,
        "name": name,
        "shortName": short_name,
        "custom": custom,
        "preview": preview,
        "sizeBytes": size_bytes,
        "updatedAt": updated_at,
    })
}

fn value_id(value: &Value) -> String {
    match value {
        Value::String(text) => text.trim().to_string(),
        Value::Number(number) => number.to_string(),
        _ => String::new(),
    }
}

fn sniff_image_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else {
        None
    }
}

/// 读取联盟清单并补齐「是否自定义 / 缩略图 / 体积 / 更新时间」。
pub async fn list(root: &Path) -> Value {
    let args = vec![
        "list".to_string(),
        "--root".to_string(),
        root.to_string_lossy().to_string(),
    ];
    let reply = sidecar::call_sidecar(
        root,
        ALLIANCE_LOGO_CLI,
        "联盟徽标",
        args,
        None,
        ALLIANCE_LOGO_LIST_TIMEOUT,
    )
    .await;
    if reply.get("ok").and_then(Value::as_bool) != Some(true) {
        return reply;
    }
    let rows = reply
        .get("alliances")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut alliances = Vec::with_capacity(rows.len());
    for row in rows {
        let id = row.get("id").map(value_id).unwrap_or_default();
        if !is_safe_alliance_logo_id(&id) {
            continue;
        }
        let name = row.get("name").and_then(Value::as_str).unwrap_or("");
        let short_name = row.get("shortName").and_then(Value::as_str).unwrap_or("");
        alliances.push(alliance_logo_entry(root, &id, name, short_name));
    }
    json!({ "ok": true, "supported": true, "alliances": alliances })
}

/// 上传（替换）一个联盟的徽标。
///
/// 载荷：`{ id: string, images: { "<size>": "<base64>" } }`。渲染层用 canvas 一次性导出
/// 1024/512/256/128/64/32 六个尺寸，这里逐个校验并按账号卡片读取的同一命名规则落盘。
pub fn upload(root: &Path, payload: &Value) -> Value {
    let id = payload.get("id").map(value_id).unwrap_or_default();
    if !is_safe_alliance_logo_id(&id) {
        return json!({ "ok": false, "supported": true, "reason": "联盟 ID 必须是纯数字" });
    }
    let Some(images) = payload.get("images").and_then(Value::as_object) else {
        return json!({ "ok": false, "supported": true, "reason": "缺少图片数据" });
    };

    let dir = alliance_logo_runtime_dir(root);
    if let Err(error) = std::fs::create_dir_all(&dir) {
        return json!({ "ok": false, "supported": true, "reason": format!("创建徽标目录失败：{error}") });
    }
    // 先清掉旧的自定义文件，避免换成 jpg 后 png/jpg 并存、渲染层挑到旧图
    for file in alliance_logo_custom_files(root, &id) {
        let _ = std::fs::remove_file(file);
    }

    let mut written = 0usize;
    for (size_key, value) in images {
        let Ok(size) = size_key.parse::<u32>() else {
            continue;
        };
        if !ALLIANCE_LOGO_SIZES.contains(&size) {
            continue;
        }
        let Some(encoded) = value.as_str() else {
            continue;
        };
        let Some(bytes) = secrets::base64_decode(encoded) else {
            continue;
        };
        if bytes.is_empty() || bytes.len() > ALLIANCE_LOGO_MAX_SIDE_BYTES {
            continue;
        }
        let Some(ext) = sniff_image_ext(&bytes) else {
            continue;
        };
        let file = dir.join(format!("{id}_{size}.{ext}"));
        if std::fs::write(&file, &bytes).is_ok() {
            written += 1;
        }
    }
    if written == 0 {
        return json!({ "ok": false, "supported": true, "reason": "没有可写入的有效图片" });
    }
    json!({ "ok": true, "supported": true, "alliance": alliance_logo_entry(root, &id, "", "") })
}

/// 删除自定义徽标，恢复服务端默认（legacy 目录或占位）。
pub fn delete(root: &Path, id: &str) -> Value {
    if !is_safe_alliance_logo_id(id) {
        return json!({ "ok": false, "supported": true, "reason": "联盟 ID 必须是纯数字" });
    }
    let mut removed = 0usize;
    for file in alliance_logo_custom_files(root, id) {
        if std::fs::remove_file(&file).is_ok() {
            removed += 1;
        }
    }
    json!({
        "ok": true,
        "supported": true,
        "removed": removed,
        "alliance": alliance_logo_entry(root, id, "", ""),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("evejs-alliance-logo-{tag}"));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("应能建临时根目录");
        root
    }

    #[test]
    fn rejects_ids_that_are_not_pure_digits() {
        assert!(is_safe_alliance_logo_id("99000000"));
        assert!(!is_safe_alliance_logo_id(""));
        assert!(!is_safe_alliance_logo_id("9900abc"));
        assert!(!is_safe_alliance_logo_id("../../../evil"));
        assert!(!is_safe_alliance_logo_id("99 00"));
    }

    #[test]
    fn upload_writes_every_requested_size_and_delete_restores_default() {
        let root = temp_root("roundtrip");
        // 一张最小 PNG 头 + 占位字节（sniff 只看魔数；内容不需要是真能解码的图）
        let png = [0x89u8, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
        let encoded = secrets::base64_encode(&png);
        let payload = json!({
            "id": "99000000",
            "images": { "1024": encoded, "64": encoded },
        });
        let result = upload(&root, &payload);
        assert_eq!(result["ok"], json!(true));
        assert_eq!(result["alliance"]["custom"], json!(true));

        let dir = alliance_logo_runtime_dir(&root);
        assert!(dir.join("99000000_1024.png").is_file());
        assert!(dir.join("99000000_64.png").is_file());
        // 预览优先取小尺寸，说明列表不会把 1024 原图塞回去
        assert!(alliance_logo_data_url(&root, "99000000", &ALLIANCE_LOGO_PREVIEW_SIZES).is_some());

        let removed = delete(&root, "99000000");
        assert_eq!(removed["ok"], json!(true));
        assert_eq!(removed["alliance"]["custom"], json!(false));
        assert!(!dir.join("99000000_1024.png").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn upload_rejects_non_image_payloads() {
        let root = temp_root("bad");
        let payload = json!({
            "id": "99000001",
            "images": { "64": secrets::base64_encode(b"not-an-image") },
        });
        let result = upload(&root, &payload);
        assert_eq!(result["ok"], json!(false));
        let _ = std::fs::remove_dir_all(&root);
    }
}
