//! 首页横幅的下载：客户端种子文件 + 服务端各版本，都走「系统另存为 + 启动器内下载」。
//!
//! 用户口径（2026-11-01）：**不要跳浏览器**，就在启动器里另存为。所以这一层 =
//! 「另存为」对话框（`dialog.rs`，与 `mods:saveText` 同一套 Win32 FFI）+
//! `net::download_cancellable`（分段 / 断点续传 / 可取消，与启动器自更新同一套）。
//!
//! 安全口径：渲染层只给**一个对象名**（白名单字符，且不许 ..），域名与 `down/` 前缀
//! 拼死在 Rust 侧 —— 这条通道既开不了任意主机，也写不到用户选定的目标文件之外，
//! 与 `mods::join_within` 同一套「名字不进路径语义」的写法。
use crate::dialog::{self, DialogSpec};
use crate::net;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter};

/// 下载桶：Cloudflare R2 自定义域 + `down/` 前缀。
/// 与 `ui/src/lib/mock.ts` 的 `DOWNLOAD_BASE_URL` 是同一个地址 —— 改一边要改两边。
const BASE_URL: &str = "https://evejs.5318.cm/down";

/// 版本清单对象名：与整包同在 `down/` 前缀下（`down/index.json`）。
/// 渲染层不拼这个地址 —— 与整包同口径，域名和路径都在 Rust 侧。
const INDEX_FILE: &str = "index.json";

/// 客户端种子清单对象名：与整包同在 `down/` 前缀下（`down/client.json`）。
/// 结构与服务端清单一致（`{ "versions": [...] }`），复用同一套下载与解析逻辑。
const CLIENT_INDEX_FILE: &str = "client.json";

/// 清单只有几百字节，但国内到 Cloudflare 偶发慢；给足 20 s 再去回退内置清单。
const INDEX_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

/// 清单最多认这么多行：桶里真放几百个整包，也不该把弹窗撑爆。
const INDEX_MAX_ROWS: usize = 100;

/// 进度事件（数组载荷，与 `mod:downloadProgress` 同形）。服务端升级复用同一条通道。
pub(crate) const PROGRESS_EVENT: &str = "download:progress";

/// 同一时刻只允许一条下载：横幅上就那几个入口，两条流同时写盘没有意义；
/// 上一条没结束就再点一次，直接说「已有下载在进行」比默默排队或并发写同一个文件好解释。
static BUSY: AtomicBool = AtomicBool::new(false);

/// 取消标志：`net::download_cancellable` 每读一块问一次
static CANCEL: AtomicBool = AtomicBool::new(false);

/// 对象名白名单：**只允许一个路径段**。R2 上的名字里有空格、点、短横线与中文，
/// 所以放开的面要够宽，但路径分隔符、上级引用与 Windows 保留字符一个都不放行。
fn safe_file_name(name: &str) -> Option<&str> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 200 {
        return None;
    }
    let allowed = trimmed.chars().all(|ch| {
        ch.is_alphanumeric() || ch == ' ' || matches!(ch, '.' | '-' | '_' | '(' | ')' | '[' | ']')
    });
    if !allowed || trimmed.contains("..") {
        return None;
    }
    Some(trimmed)
}

/// 对象名 → 下载地址。转义口径与渲染层的 `encodeURIComponent` 同向
/// （种子名里有空格；原样发出去有些网关直接回 400），多转义几个符号无害。
pub(crate) fn object_url(file: &str) -> String {
    let mut out = String::with_capacity(BASE_URL.len() + file.len() + 1);
    out.push_str(BASE_URL);
    out.push('/');
    for byte in file.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// `download:index`：读桶里的版本清单，让「传了新包」不必再发一次启动器。
///
/// 回包 `{ ok:true, versions:[{file, version, sizeBytes}] }` 或 `{ ok:false, reason }`。
/// 失败时渲染层退回编译进 exe 的内置清单 —— 这条通道的目的是「有新包能跟上」，
/// 不是「没网就打不开版本列表」。
pub async fn index() -> Value {
    read_index(INDEX_FILE).await
}

/// `download:clientIndex`：读客户端种子清单，结构与服务端清单一致。
pub async fn client_index() -> Value {
    read_index(CLIENT_INDEX_FILE).await
}

/// 读一份清单（服务端 / 客户端共用）：下载 → 解析 → 归一化。
async fn read_index(file: &str) -> Value {
    let url = index_url(file);
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        net::get(&url, "application/json", INDEX_TIMEOUT)
    })
    .await;
    let response = match outcome {
        Ok(Ok(response)) => response,
        Ok(Err(reason)) => return json!({ "ok": false, "reason": reason }),
        Err(err) => return json!({ "ok": false, "reason": format!("后台任务失败：{err}") }),
    };
    if !(200..300).contains(&response.status) {
        return json!({ "ok": false, "reason": format!("清单返回 HTTP {}", response.status) });
    }
    let Some(payload) = response.json() else {
        return json!({ "ok": false, "reason": "清单不是合法 JSON" });
    };
    let versions = parse_index(&payload);
    if versions.is_empty() {
        return json!({ "ok": false, "reason": "清单里没有可用条目" });
    }
    json!({ "ok": true, "versions": versions })
}

/// 清单地址：带缓存破坏参数。Cloudflare 按完整 URL 缓存 `index.json`，
/// 不带参数会被钉在旧清单上（用户更新了 R2 清单，启动器仍读到缓存里的旧版本）。
/// 每次带时间戳，强制回源拿最新清单。
fn index_url(file: &str) -> String {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{}?cb={ts}", object_url(file))
}

/// 清单 JSON → 可下载条目。
///
/// 坏行**跳过而不是整份失败**：这份文件由维护者手工维护，写错一行不该让
/// 本来能用的包一起消失。版本号缺省时退回文件名（去掉 `.zip`），至少还能显示。
fn parse_index(payload: &Value) -> Vec<Value> {
    let Some(list) = payload.get("versions").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    let mut rows = Vec::new();
    for item in list {
        if rows.len() >= INDEX_MAX_ROWS {
            break;
        }
        let Some(raw) = item.get("file").and_then(Value::as_str) else {
            continue;
        };
        let Some(file) = safe_file_name(raw) else {
            continue;
        };
        // 清单自己不是可下载的包；同一个对象名只留第一条
        if file == INDEX_FILE || !seen.insert(file.to_string()) {
            continue;
        }
        let version = item
            .get("version")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| file.strip_suffix(".zip").unwrap_or(file).to_string());
        let size = item
            .get("size")
            .and_then(Value::as_u64)
            .filter(|value| *value > 0);
        rows.push(json!({ "file": file, "version": version, "sizeBytes": size }));
    }
    rows
}

/// `download:cancel`：只置标志，真正的停手在下载循环里
/// （`net::download_cancellable` 每读一块问一次，所以最多浪费一段）。
pub fn cancel() -> Value {
    CANCEL.store(true, Ordering::SeqCst);
    json!({ "ok": true })
}

/// `download:saveAs`：弹「另存为」，用户选好位置后**在启动器里**下。
///
/// 三种回包：`{ok:true, path, bytes}` / `{ok:false, canceled:true}`（选路径时取消、
/// 或下载中点取消 —— 渲染层据此不报错）/ `{ok:false, reason}`（名字非法、已有下载、
/// 网络或写盘失败）。
pub async fn save_as(app: &AppHandle, file: &str, suggested_name: &str) -> Value {
    let Some(file) = safe_file_name(file) else {
        return json!({ "ok": false, "reason": "下载文件名非法" });
    };
    // 抢不到就直接拒：并发两条流写盘只会出坏包，排队又要多一套队列状态
    if BUSY.swap(true, Ordering::SeqCst) {
        return json!({ "ok": false, "reason": "已有下载在进行" });
    }
    let result = save_as_inner(app, file, suggested_name.trim()).await;
    // 出口统一清标志：中途任何 return 都不能把 BUSY 卡住，否则之后再也下不了
    BUSY.store(false, Ordering::SeqCst);
    result
}

async fn save_as_inner(app: &AppHandle, file: &str, suggested_name: &str) -> Value {
    let default_name = if suggested_name.is_empty() {
        file
    } else {
        suggested_name
    };
    let ext = Path::new(file)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let spec = DialogSpec::save("Save as", default_name, ext)
        .filter("EveJS downloads", &["zip", "torrent"]);
    let target = match dialog::pick(app, spec).await {
        Ok(Some(path)) => path,
        Ok(None) => return json!({ "ok": false, "canceled": true }),
        Err(reason) => return json!({ "ok": false, "reason": reason }),
    };

    // 下到 target.part，完整成功后才 rename 覆盖目标。直接写 target 的话，任何失败/取消
    // 都会先把用户原有的同名文件毁掉；而 `net::download_cancellable` 会把已存在的文件
    // 当半截包续传，旧文件前缀拼进来的包一定是坏的。启动器自更新保留续传，是另一套语义。
    let mut part_os = target.as_os_str().to_os_string();
    part_os.push(".part");
    let part = PathBuf::from(part_os);
    // 残留 .part 可能来自别的来源，先清掉，避免拼出坏包
    let _ = std::fs::remove_file(&part);

    CANCEL.store(false, Ordering::SeqCst);
    let url = object_url(file);
    let file_name = file.to_string();
    let progress_path = target.to_string_lossy().to_string();
    let download_path: PathBuf = part.clone();
    let app_for_emit = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        net::download_cancellable(
            &url,
            &download_path,
            None,
            || CANCEL.load(Ordering::SeqCst),
            |received, total| {
                let _ = app_for_emit.emit(
                    PROGRESS_EVENT,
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

    let path_text = target.to_string_lossy().to_string();
    match outcome {
        Ok(Ok(done)) => match std::fs::rename(&part, &target) {
            Ok(()) => json!({ "ok": true, "path": path_text, "bytes": done.bytes }),
            Err(err) => {
                let _ = std::fs::remove_file(&part);
                json!({ "ok": false, "reason": format!("保存失败：{err}") })
            }
        },
        Ok(Err(reason)) => {
            // 半截包一律不留（取消也一样）：用户要的是「这个文件」，
            // 留个残缺的同名包在盘上只会被当成下好了 —— 下次解压才发现是坏的。
            // 只删 .part：target 是用户原有的文件，失败时绝不能动。
            let _ = std::fs::remove_file(&part);
            if reason == net::CANCELLED {
                json!({ "ok": false, "canceled": true })
            } else {
                json!({ "ok": false, "reason": reason })
            }
        }
        Err(err) => {
            let _ = std::fs::remove_file(&part);
            json!({ "ok": false, "reason": format!("后台任务失败：{err}") })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names_are_a_single_path_segment() {
        assert_eq!(
            safe_file_name("EveJS-261028.1.zip"),
            Some("EveJS-261028.1.zip")
        );
        assert_eq!(
            safe_file_name("EVE Online - 3396210.zip.torrent"),
            Some("EVE Online - 3396210.zip.torrent")
        );
        assert_eq!(safe_file_name("  EveJS.zip  "), Some("EveJS.zip"));
        for bad in [
            "",
            "   ",
            "../secret.zip",
            "..",
            "a/b.zip",
            "a\\b.zip",
            "C:\\Windows\\evil.zip",
            "a:b.zip",
            "a|b.zip",
            "a*b.zip",
            "a?b.zip",
            "a<b.zip",
            "a>b.zip",
        ] {
            assert_eq!(safe_file_name(bad), None, "{bad} 应被拒绝");
        }
        assert_eq!(safe_file_name(&"a".repeat(201)), None, "过长名字应被拒绝");
    }

    #[test]
    fn url_is_built_from_the_fixed_bucket() {
        assert_eq!(
            object_url("EveJS-261028.1.zip"),
            "https://evejs.5318.cm/down/EveJS-261028.1.zip"
        );
        // 种子名里的空格必须转义（%20），与渲染层的 encodeURIComponent 同口径
        assert_eq!(
            object_url("EVE Online - 3396210.zip.torrent"),
            "https://evejs.5318.cm/down/EVE%20Online%20-%203396210.zip.torrent"
        );
    }

    #[test]
    fn index_url_busts_the_cdn_cache() {
        let url = index_url(INDEX_FILE);
        assert!(url.starts_with("https://evejs.5318.cm/down/index.json?cb="));
        // 与不带参数的清单地址不同：带缓存破坏参数，强制 Cloudflare 回源
        assert_ne!(url, object_url(INDEX_FILE));
        let ts = url.split("?cb=").nth(1).unwrap_or("");
        assert!(!ts.is_empty() && ts.chars().all(|c| c.is_ascii_digit()));
        // 客户端清单走同一套地址构建，只是对象名不同
        let client = index_url(CLIENT_INDEX_FILE);
        assert!(client.starts_with("https://evejs.5318.cm/down/client.json?cb="));
    }

    #[test]
    fn index_skips_bad_rows_and_dedupes() {
        let payload = json!({ "versions": [
            { "file": "EveJS-261110.1.zip", "version": "261110.1", "size": 49_373_650u64 },
            // 同一对象名重复：只留第一条
            { "file": "EveJS-261110.1.zip", "version": "261110.1", "size": 1u64 },
            // 路径穿越 / 清单自身：跳过
            { "file": "../evil.zip", "version": "9" },
            { "file": "index.json", "version": "1" },
            // 版本缺省：退回文件名，size=0 不编一个体积
            { "file": "EveJS-261018.1.zip", "size": 0u64 },
            // 没有 file：跳过
            { "version": "1.0" },
        ]});
        let rows = parse_index(&payload);
        assert_eq!(rows.len(), 2, "只应留下两条可用行");
        assert_eq!(rows[0]["file"], "EveJS-261110.1.zip");
        assert_eq!(rows[0]["version"], "261110.1");
        assert_eq!(rows[0]["sizeBytes"], 49_373_650u64);
        assert_eq!(rows[1]["file"], "EveJS-261018.1.zip");
        assert_eq!(rows[1]["version"], "EveJS-261018.1");
        assert_eq!(rows[1]["sizeBytes"], Value::Null, "0 体积当没有，不编数字");
    }

    #[test]
    fn index_rejects_shapes_it_does_not_understand() {
        assert!(parse_index(&json!({})).is_empty());
        assert!(parse_index(&json!({ "versions": "nope" })).is_empty());
        assert!(parse_index(&json!({ "versions": [] })).is_empty());
    }
}
