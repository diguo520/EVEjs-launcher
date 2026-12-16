//! 模组市场：拉索引 → 验签 → 缓存 → 比对更新 → 下载安装。对齐现役版 `src/main/modRegistry.ts`。
//!
//! 免服务器模型：
//!   - 索引是**静态 JSON**，托管在 GitHub Pages（+ jsDelivr 镜像），本地还有缓存兜底；
//!   - ZIP 由**作者自己的仓库**托管（GitHub / Gitee Releases），启动器按 `downloadUrls`
//!     的 priority 逐个回退；
//!   - 索引本身由维护者私钥签名，客户端**先验签再信任**里面的 sha256 与下载地址。
//!
//! 「我创建的」(`list_my_mods`) 也在这个模块：它要合并「本地扫描 / 索引缓存 / 提交台账」
//! 三个来源，其中索引那一路必须走**只读缓存**（见 `read_index_cache` 的注释）。
use crate::author;
use crate::config;
use crate::mods::{claim, mods_root, pkg, ratings, scan, sign};
use crate::net;
use crate::runtime::RuntimePaths;
use crate::shell;
use crate::snapshot::{FETCH_TIMEOUT, TOTAL_BUDGET};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::copy;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Instant;

/// 默认索引地址（GitHub Pages 主站 + jsDelivr 镜像）。
///
/// ⚠️ 两条地址的路径形状**不一样**：Pages 是从仓库的 `docs/` 目录发布的，所以 Pages
/// 地址不带 `docs/`；jsDelivr 直接读仓库文件，路径必须带 `docs/`。少这段前缀就是 404
/// —— 2026-09-28 实测那条镜像一直 404（备用源等于不存在，Pages 不通时只能吃旧缓存，
/// 表现出来就是「模组市场不同步」）。
pub const DEFAULT_INDEX_URLS: [&str; 2] = [
    "https://diguo520.github.io/EVEjs-mods/mod-index.json",
    "https://cdn.jsdelivr.net/gh/diguo520/EVEjs-mods@main/docs/mod-index.json",
];

const CACHE_FILE: &str = "mod-index.json";
/// 自动路径的缓存有效期：2 分钟。
///
/// 原先是 30 分钟：审核台在后台下架/上架之后市场最长半小时不动，而界面上那个「刷新」
/// 当时又不传 force，用户点了也只是再读一遍这份缓存（2026-09-28 报障的根因）。
/// 缩短到 2 分钟让自动路径也跟得上；要「立刻同步」就走市场页签与刷新按钮的 force。
const TTL_MS: u128 = 2 * 60 * 1000;
/// 分片下载：进度回报里附带「第几片 / 共几片」，渲染层直接显示；
/// 单包（不分片）时这两个字段为 null。
const PART_INDEX_BASE: usize = 1;
/// 下载安装时写进模组目录的「来源」标记文件（不影响清单校验与签名）
use super::MOD_SOURCE_FILE;

fn now_ms() -> u128 {
    crate::mods::pkg::epoch_ms()
}

pub fn cache_path(runtime: &RuntimePaths) -> PathBuf {
    runtime.cache.join(CACHE_FILE)
}

/// 索引地址：优先设置里的 `modIndexUrls`（只认 http/https），否则用默认两条。
/// 对齐现役版 `indexUrls()`。
pub fn index_urls(runtime: &RuntimePaths) -> Vec<String> {
    let settings = config::read_settings(&runtime.settings_file());
    if let Some(items) = settings.get("modIndexUrls").and_then(Value::as_array) {
        let urls: Vec<String> = items
            .iter()
            .filter_map(Value::as_str)
            .filter(|url| is_http_url(url))
            .map(str::to_string)
            .collect();
        if !urls.is_empty() {
            return urls;
        }
    }
    DEFAULT_INDEX_URLS
        .iter()
        .map(|url| url.to_string())
        .collect()
}

fn is_http_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

fn is_secure_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("https://") {
        return true;
    }
    // 单测允许本机回环 HTTP 以便跑真实下载链；生产构建仍然只认 https。
    #[cfg(test)]
    if let Some(rest) = lower.strip_prefix("http://") {
        let authority = rest.split('/').next().unwrap_or_default();
        return authority == "127.0.0.1"
            || authority.starts_with("127.0.0.1:")
            || authority == "localhost"
            || authority.starts_with("localhost:");
    }
    false
}

/* ------------------------------ 缓存与验签 ------------------------------ */

/// 读缓存。**缓存也要验签**：验不过就当场删掉、当作没有缓存。
///
/// 这一层不是「顺手补个校验」，是补一个真的洞：`trust_authors_from_index` 会把索引里
/// 登记的作者公钥**注入信任表**，之后模组包的签名就认这些公钥。若拿一份没验签的缓存去注入，
/// 本地被人塞一个 keyId 就等于「这个作者的所有模组都可信」。TTL 内直接用、全挂了回退，
/// 两条路都走这里，所以尺子只此一把。
fn read_cache(runtime: &RuntimePaths) -> Option<(Value, u128)> {
    let raw = std::fs::read_to_string(cache_path(runtime)).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let index = parsed.get("index")?.clone();
    if !index.is_object() {
        return None;
    }
    if sign::verify_index_signature(&index).is_err() {
        let _ = std::fs::remove_file(cache_path(runtime));
        return None;
    }
    let fetched_at = parsed.get("fetchedAt").and_then(Value::as_u64).unwrap_or(0) as u128;
    Some((index, fetched_at))
}

fn write_cache(runtime: &RuntimePaths, index: &Value) -> u128 {
    let fetched_at = now_ms();
    if let Some(dir) = cache_path(runtime).parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let payload = json!({ "fetchedAt": fetched_at, "index": index });
    if let Ok(text) = serde_json::to_string_pretty(&payload) {
        let _ = std::fs::write(cache_path(runtime), format!("{text}\n"));
    }
    fetched_at
}

/// 验签通过后，把索引里登记的作者公钥注入信任表（模组的签名校验就能认他们）
fn trust_authors_from_index(index: &Value) {
    let Some(entries) = index.get("mods").and_then(Value::as_array) else {
        return;
    };
    for entry in entries {
        let Some(author) = entry.get("author") else {
            continue;
        };
        let key_id = author
            .get("keyId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let public_key = author
            .get("publicKey")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if !key_id.is_empty() && !public_key.is_empty() {
            sign::trust_public_key(key_id, public_key);
        }
    }
}

/// 只读本地缓存的索引（**绝不联网**）。
///
/// 「我创建的」这类要立刻出结果的调用必须用它 —— 否则索引地址不可达时会白等 8~12 秒，
/// 用户会以为点了没反应。真正的联网刷新交给「模组市场」页签的 `fetch_mod_index`。
pub fn read_index_cache(runtime: &RuntimePaths) -> Option<Value> {
    // 验签在 `read_cache` 里（缓存被改过就当没有，连文件都删掉），这里只管注入作者公钥
    let (index, _) = read_cache(runtime)?;
    trust_authors_from_index(&index);
    Some(index)
}

/// 拉一个镜像：加时间戳防缓存 → 验签 → 注入作者公钥
fn fetch_one(url: &str) -> Result<Value, String> {
    let separator = if url.contains('?') { '&' } else { '?' };
    let target = format!("{url}{separator}t={}", now_ms());
    let response = net::get(&target, "application/json", FETCH_TIMEOUT)?;
    if !(200..300).contains(&response.status) {
        return Err(format!("HTTP {}", response.status));
    }
    let Some(index) = response.json() else {
        return Err("不是合法的 JSON 对象".to_string());
    };
    if !index.is_object() {
        return Err("不是合法的 JSON 对象".to_string());
    }
    if let Err(reason) = sign::verify_index_signature(&index) {
        return Err(format!("索引签名校验失败：{reason}"));
    }
    trust_authors_from_index(&index);
    Ok(index)
}

/// 拉索引：TTL 内直接用缓存；超过 TTL（或 `force`）才联网。
/// 全部镜像失败时回退到最后一份缓存（并标注 `cached`）。
pub fn fetch_mod_index(runtime: &RuntimePaths, force: bool) -> Value {
    let cached = read_cache(runtime);
    if !force {
        if let Some((index, fetched_at)) = cached.as_ref() {
            if now_ms().saturating_sub(*fetched_at) < TTL_MS {
                trust_authors_from_index(index);
                return json!({
                    "ok": true,
                    "index": index,
                    "source": "cache",
                    "fetchedAt": fetched_at,
                    "cached": true,
                });
            }
        }
    }

    let started = Instant::now();
    let mut failures: Vec<String> = Vec::new();
    for url in index_urls(runtime) {
        // 现役版用 AbortController 卡 12s 总预算；阻塞式实现按「已耗时」等价处理
        if started.elapsed() >= TOTAL_BUDGET {
            failures.push(format!(
                "{url} → 跳过（超出总预算 {}s）",
                TOTAL_BUDGET.as_secs()
            ));
            continue;
        }
        match fetch_one(&url) {
            Ok(index) => {
                let fetched_at = write_cache(runtime, &index);
                return json!({
                    "ok": true,
                    "index": index,
                    "source": url,
                    "fetchedAt": fetched_at,
                    "cached": false,
                });
            }
            Err(reason) => failures.push(format!("{url} → {reason}")),
        }
    }

    let detail = failures.join("；");
    if let Some((index, fetched_at)) = cached {
        trust_authors_from_index(&index);
        return json!({
            "ok": true,
            "index": index,
            "source": "cache",
            "fetchedAt": fetched_at,
            "cached": true,
            "reason": format!("网络不可用，已回退到本地缓存（{detail}）"),
        });
    }
    let reason = if detail.is_empty() {
        "没有配置索引地址".to_string()
    } else {
        detail
    };
    json!({ "ok": false, "reason": reason })
}

/* ------------------------------ 版本比较 ------------------------------ */

/// 极简 semver 比较：数字段逐个比，预发布视为小于正式版（对齐 `compareVersion`）
pub fn compare_version(a: &str, b: &str) -> i32 {
    fn parse(value: &str) -> (Vec<i64>, String) {
        let trimmed = value.trim();
        let without_v = trimmed
            .strip_prefix('v')
            .or_else(|| trimmed.strip_prefix('V'))
            .unwrap_or(trimmed);
        let mut parts = without_v.splitn(2, '-');
        let core = parts.next().unwrap_or_default();
        let pre = parts.next().unwrap_or_default().to_string();
        let nums = core
            .split('.')
            .map(|item| {
                // 对齐 JS `Number.parseInt(x, 10) || 0`：非数字（含 "12abc"）取前缀数字
                let digits: String = item.chars().take_while(|ch| ch.is_ascii_digit()).collect();
                digits.parse::<i64>().unwrap_or(0)
            })
            .collect();
        (nums, pre)
    }
    let (left_nums, left_pre) = parse(a);
    let (right_nums, right_pre) = parse(b);
    let width = left_nums.len().max(right_nums.len());
    for index in 0..width {
        let left = left_nums.get(index).copied().unwrap_or(0);
        let right = right_nums.get(index).copied().unwrap_or(0);
        if left != right {
            return if left < right { -1 } else { 1 };
        }
    }
    if left_pre == right_pre {
        return 0;
    }
    if left_pre.is_empty() {
        return 1;
    }
    if right_pre.is_empty() {
        return -1;
    }
    if left_pre < right_pre {
        -1
    } else {
        1
    }
}

/// 当前 EveJS 版本是否满足条目的 `evejsVersions` 声明（支持 `0.12.x` 这种通配）
pub fn satisfies_evejs(entry: &Value, evejs_version: &str) -> bool {
    let list = entry.get("evejsVersions").and_then(Value::as_array);
    let list = match list {
        Some(list) if !list.is_empty() => list,
        _ => return true,
    };
    let current = evejs_version.trim();
    if current.is_empty() {
        return true;
    }
    let current_lower = current.to_ascii_lowercase();
    list.iter().any(|want| {
        let want = want.as_str().unwrap_or_default().trim();
        if want.is_empty() {
            return false;
        }
        if want.to_ascii_lowercase() == current_lower {
            return true;
        }
        if let Some(prefix) = want.strip_suffix(".x") {
            return current_lower.starts_with(&prefix.to_ascii_lowercase());
        }
        // 日期版本号（`261018.1` = 2026-10-18 的第 1 次构建）：同一天的构建算同一代。
        // 声明 `261018.1` 的模组装到 `261018.2` 上不该被判定为不兼容 —— 它们面对的是同一份服务端。
        if let (Some((want_major, _, _)), Some((major, _, _))) =
            (version_triple(want), version_triple(current))
        {
            if want_major == major && major >= 10_000 {
                return true;
            }
        }
        // 同 major.minor 的补丁向上兼容：声明 0.12.8、本机 0.12.9 → 放行。
        // 索引里的模组普遍只声明发布时的那个补丁号，卡死会让 0.12.9 的服务端看到空市场。
        matches!(
            (version_triple(want), version_triple(current)),
            (Some((want_major, want_minor, want_patch)), Some((major, minor, patch)))
                if want_major == major && want_minor == minor && patch >= want_patch
        )
    })
}

/// `[v]major[.minor[.patch]]` → (major, minor, patch)；带预发布标记或解析不了时返回 None。
///
/// 只服务于「补丁向上兼容」这一条：解析不出来就退回严格相等，不做猜测。
fn version_triple(value: &str) -> Option<(u64, u64, u64)> {
    let trimmed = value.trim();
    let without_v = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    if without_v.is_empty() || without_v.contains('-') {
        return None;
    }
    let mut numbers = [0u64; 3];
    let mut seen = 0usize;
    let mut parts = without_v.split('.');
    for slot in numbers.iter_mut() {
        let Some(text) = parts.next() else { break };
        let digits: String = text.chars().take_while(|ch| ch.is_ascii_digit()).collect();
        if digits.is_empty() {
            return None;
        }
        *slot = digits.parse().ok()?;
        seen += 1;
    }
    if seen == 0 || parts.next().is_some() {
        return None;
    }
    Some((numbers[0], numbers[1], numbers[2]))
}

/// 本地已装模组 vs 索引：挑出「索引版本更高」的（跳过已下架条目）
pub fn find_updates(local_mods: &[scan::ModRecord], index: &Value) -> Vec<Value> {
    let empty: Vec<Value> = Vec::new();
    let entries = index
        .get("mods")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let mut out = Vec::new();
    for local in local_mods {
        let Some(entry) = entries
            .iter()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(local.id.as_str()))
        else {
            continue;
        };
        let version = entry
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if version.is_empty() {
            continue;
        }
        if entry
            .get("delisted")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            continue;
        }
        if compare_version(version, &local.version) > 0 {
            out.push(json!({
                "id": local.id,
                "displayName": if local.display_name.is_empty() { local.id.clone() } else { local.display_name.clone() },
                "localVersion": local.version,
                "remoteVersion": version,
                "entry": entry,
            }));
        }
    }
    out
}
/* ------------------------------ 下载与安装 ------------------------------ */

/// 被取消掉的下载（H3，2026-10-28）。
///
/// 以前界面上的「取消下载」只是把任务从列表里删掉，**后端照下不误** —— 用户以为取消了，
/// 模组其实已经装上、还可能覆盖了旧版本。现在按钮会先来这里登记一条，
/// 下载循环每读一块问一次（`net::download_cancellable`），停手后回一个「已取消下载」。
static CANCELLED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

/// 取消某个条目的下载（IPC `mods:marketCancel`）
pub fn cancel_download(id: &str) -> Value {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return json!({ "ok": false, "reason": "缺少模组 id" });
    }
    match CANCELLED.lock() {
        Ok(mut set) => {
            set.insert(trimmed.to_string());
            json!({ "ok": true })
        }
        Err(_) => json!({ "ok": false, "reason": "取消标志此刻不可用" }),
    }
}

/// 新一轮下载开始前清掉旧标志：上一次的取消不该拦住这一次
fn clear_cancel(id: &str) {
    if let Ok(mut set) = CANCELLED.lock() {
        set.remove(id);
    }
}

/// 这一次下载是不是已经被用户取消
fn is_download_cancelled(id: &str) -> bool {
    CANCELLED
        .lock()
        .map(|set| set.contains(id))
        .unwrap_or(false)
}

/// 包文件名的净化（L2）：只留字母数字与 `.-_`，其余换成下划线；空/被剔光就给兜底名。
fn safe_package_name(id: &str, version: &str) -> String {
    fn clean(raw: &str, fallback: &str) -> String {
        let mapped: String = raw
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '_' {
                    ch
                } else {
                    '_'
                }
            })
            .collect();
        let trimmed = mapped.trim_matches('.').to_string();
        if trimmed.is_empty() {
            fallback.to_string()
        } else {
            trimmed
        }
    }
    format!("{}-{}", clean(id, "mod"), clean(version, "0"))
}

/// 下载条目 ZIP：按 priority 试每个镜像 → 校验 sha256 → 返回本地路径。
/// 进度回调收到的是**数组载荷**要用的那个对象（`mod:downloadProgress`）。
pub fn download_entry(
    entry: &Value,
    runtime: &RuntimePaths,
    mut on_progress: impl FnMut(Value),
) -> Value {
    let id = entry.get("id").and_then(Value::as_str).unwrap_or_default();
    let version = entry.get("version").and_then(Value::as_str).unwrap_or("0");
    let dest_dir = runtime.temp.join("market");
    let _ = std::fs::create_dir_all(&dest_dir);
    // L2（2026-10-28）：id / version 是索引里作者可控的字符串，拼进路径前必须净化 ——
    // 同一个仓早就在文件夹名上走了 `sanitize_folder_name`，这里却一直是裸拼。
    let dest = dest_dir.join(format!("{}.zip", safe_package_name(id, version)));

    // F1（2026-10-28 复核发现）：清取消标志必须排在**分片分支之前** ——
    // 分片包会在这个 early-return 里进 `download_parts`，而 `CANCELLED` 是进程级 static，
    // 取消过一次的 id 若不清，之后每次安装的第一片都会秒失败（只有重启启动器能恢复）。
    clear_cancel(id);

    // 分片包优先，而且必须排在「有没有 downloadUrls」的检查**之前**：
    // 切片上传的包可能一个 downloadUrls 都没有（整包资产根本没传上去），
    // 它的下载地址全在 downloadParts 里 —— 先查 urls 会把这种包直接判成「没有下载地址」。
    if let Some(parts) = parts_of(entry) {
        return download_parts(entry, &parts, &dest, id, &mut on_progress);
    }
    let mut urls: Vec<Value> = entry
        .get("downloadUrls")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| is_secure_url(&url_of(item)))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    if urls.is_empty() {
        // M4（2026-10-28，N3 复核后定稿）：索引里**声明了**分片、却没一片过得了 https 尺子，
        // 而整包镜像也没有可用的 —— 这才该报「分片地址都不安全」，把真正的原因说出来。
        // （原来这条早返回排在整包判断之前，会把「分片不安全但整包镜像可用」这种以前能装的情形
        //   变成硬失败 —— 大包里确实出现过这种混搭索引。）
        if declared_parts(entry) > 0 {
            return json!({
                "ok": false,
                "reason": "分片清单里的地址都不安全（只接受 https），也没有可用的整包地址"
            });
        }
        return json!({ "ok": false, "reason": "这个条目没有可用的下载地址（作者未提供）" });
    }
    // priority 缺省按 99 参与排序（对齐 `Number(a.priority) || 99`）
    urls.sort_by_key(|item| item.get("priority").and_then(Value::as_i64).unwrap_or(99));

    // 没有分片清单就按索引登记的体积给传输预算（断点续传由 net 层负责）
    let size_hint = entry
        .get("sizeBytes")
        .and_then(Value::as_u64)
        .filter(|size| *size > 0);

    let want = entry
        .get("sha256")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_lowercase();

    add_mirror_candidates(&mut urls, &want);

    // 无摘要的多来源残片无法确认来自哪个镜像；进程被杀后留下它，下一轮
    // 不能把它当成本地前缀交给源 0 续传。
    if net::source_failure_clears_partial(urls.len(), &want) {
        let _ = std::fs::remove_file(&dest);
    }

    let mut failures: Vec<String> = Vec::new();
    for (index, item) in urls.iter().enumerate() {
        // H2（2026-10-28）：**只有换到下一个来源时**才考虑丢半截文件。
        // 有整包 sha256 兜底时保留，下一来源直接续传；没有哈希则沿用旧口径换源即删，
        // 不能把两个来源的字节拼在一起。
        if net::source_switch_clears_partial(index, &want) {
            let _ = std::fs::remove_file(&dest);
        }
        let url = url_of(item);
        let mirror = item
            .get("mirror")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let total_holder = std::cell::Cell::new(None::<u64>);
        let id_owned = id.to_string();
        let mirror_owned = mirror.clone();
        let outcome = net::download_cancellable(
            &url,
            &dest,
            size_hint,
            || is_download_cancelled(id),
            |downloaded, total| {
                total_holder.set(total);
                // A3：载荷构造收在 progress_payload
                on_progress(progress_payload(
                    &id_owned,
                    downloaded,
                    total,
                    &mirror_owned,
                    None,
                ));
            },
        );
        match outcome {
            Ok(download) => {
                if download.bytes == 0 {
                    // 空文件必须清掉：留着它下次会被「长度够」的判定当成已下好（H1 毒缓存）
                    let _ = std::fs::remove_file(&dest);
                    failures.push(format!("{mirror} → 空文件"));
                    continue;
                }
                if !want.is_empty() {
                    match pkg::sha256_file(&dest) {
                        Ok((got, _)) if got == want => {}
                        Ok((got, _)) => {
                            // 校验不过的包一律清掉：不清就会变成 H1 的毒缓存 ——
                            // 「本地够长 → 不发请求 → 直接回 Ok」叠上「校验不过 → 不删」，自锁。
                            let _ = std::fs::remove_file(&dest);
                            // 只展示前 12 位，和现役版提示保持一致
                            failures.push(format!(
                                "{mirror} → sha256 不匹配（期望 {}… 实际 {}…）",
                                pkg::short_sha(&want),
                                pkg::short_sha(&got)
                            ));
                            continue;
                        }
                        Err(reason) => {
                            let _ = std::fs::remove_file(&dest);
                            failures.push(format!("{mirror} → {reason}"));
                            continue;
                        }
                    }
                }
                return json!({
                    "ok": true,
                    "zipPath": dest.to_string_lossy(),
                    "mirror": mirror,
                });
            }
            Err(reason) => {
                // 用户点了「取消下载」（H3）：立刻收手，不再试下一个镜像
                if reason == net::CANCELLED {
                    if net::source_failure_clears_partial(urls.len(), &want) {
                        let _ = std::fs::remove_file(&dest);
                    }
                    return json!({ "ok": false, "reason": "已取消下载" });
                }
                // **保留半截文件**：下一次重试会从这里接着下（H2）。
                // 真正要丢的时刻只有一个 —— 换到下一个来源（见循环开头 index > 0）。
                failures.push(format!("{mirror} → {reason}"));
            }
        }
    }
    if net::source_failure_clears_partial(urls.len(), &want) {
        let _ = std::fs::remove_file(&dest);
    }

    // 全部镜像都 404 = 作者删除/改名了仓库或 Release 资源（索引里还留着旧地址）
    let all404 = !failures.is_empty() && failures.iter().all(|item| item.contains("HTTP 404"));
    if all404 {
        return json!({
            "ok": false,
            "reason": format!(
                "下载地址已失效（HTTP 404）：作者可能删除了仓库或 Release 资源。请点「检查更新」刷新索引后重试；\
                 如果这个模组还在列表里，说明索引尚未更新（可联系维护者下架）。 详细信息：{}",
                failures.join("；")
            ),
        });
    }
    json!({ "ok": false, "reason": format!("所有镜像都失败了：{}", failures.join("；")) })
}

/// 分片候选来源：优先新 schema 的 `urls[]`（元素同 `downloadUrls`，只认 https），
/// 缺省或没有可用地址时回退旧 schema 的 `part.url`；按 priority 升序，缺省 99。
fn part_sources(part: &Value) -> Vec<Value> {
    let mut sources: Vec<Value> = part
        .get("urls")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| is_secure_url(&url_of(item)))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    if sources.is_empty() && is_secure_url(&url_of(part)) {
        sources.push(part.clone());
    }
    sources.sort_by_key(|item| item.get("priority").and_then(Value::as_i64).unwrap_or(99));
    sources
}

/// 分片清单：`downloadParts.parts[]`（新 schema 每片可带 `urls[]`，旧 schema 只有一个 `url`）。
/// 可用地址必须过 `is_secure_url`（**只认 https**，与整包下载同一条尺子）；一片都不剩就当作没有分片清单。
fn parts_of(entry: &Value) -> Option<Vec<Value>> {
    let items = entry.get("downloadParts")?.get("parts")?.as_array()?;
    let parts: Vec<Value> = items
        .iter()
        .filter(|item| !part_sources(item).is_empty())
        .cloned()
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts)
    }
}

/// 下载进度的载荷（A3，2026-10-29）。
///
/// 单包与分片两条路原本各构造一份（13 + 15 行，percent 公式逐字相同），**因为都低于 jscpd 的
/// min-tokens 阈值，查重门禁看不见** —— 复核点出来的。收成一处，键的插入顺序与原实现一致。
///
/// `part` 给 None 就是单包路径的载荷（不带 `part` / `parts` 两个键）。
fn progress_payload(
    id: &str,
    downloaded: u64,
    total: Option<u64>,
    mirror: &str,
    part: Option<(usize, usize)>,
) -> Value {
    let percent = total
        .filter(|value| *value > 0)
        .map(|value| (downloaded as f64 / value as f64 * 100.0).round() as u64);
    let mut payload = Map::new();
    payload.insert("id".into(), json!(id));
    payload.insert("downloaded".into(), json!(downloaded));
    payload.insert(
        "total".into(),
        total.map(|value| json!(value)).unwrap_or(Value::Null),
    );
    payload.insert(
        "percent".into(),
        percent.map(|value| json!(value)).unwrap_or(Value::Null),
    );
    payload.insert("mirror".into(), json!(mirror));
    if let Some((index, parts)) = part {
        payload.insert("part".into(), json!(index));
        payload.insert("parts".into(), json!(parts));
    }
    Value::Object(payload)
}

/// 索引里声明的分片数（不管地址安不安全）：用来把「一片都没通过校验」说清楚（M4）。
fn declared_parts(entry: &Value) -> usize {
    entry
        .get("downloadParts")
        .and_then(|value| value.get("parts"))
        .and_then(Value::as_array)
        .map(|items| items.len())
        .unwrap_or(0)
}

/// 分片下载：逐片下载（可断点续传）→ 逐片校验 → 按顺序拼成整包 → 整包校验 → 删掉分片。
///
/// 进度口径：`downloaded` / `total` / `percent` 都是**整包**的，另带 `part` / `parts`
/// 说明正在下第几片 —— 只看 percent 的话，多片会 0→100% 来回跳，用户以为出错。
fn download_parts(
    entry: &Value,
    parts: &[Value],
    dest: &Path,
    id: &str,
    on_progress: &mut dyn FnMut(Value),
) -> Value {
    let want = entry
        .get("sha256")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let file_name = dest
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "package.zip".to_string());
    let part_total: u64 = parts
        .iter()
        .filter_map(|part| part.get("sizeBytes").and_then(Value::as_u64))
        .sum();
    let declared_total = entry.get("sizeBytes").and_then(Value::as_u64).unwrap_or(0);
    // L5（2026-10-28）：分母优先用**分片自己的体积之和**。索引声明的整包 sizeBytes 是作者
    // 打包时的数，与实际上传的分片总和对不上时，进度会永远停在 100% 之前。
    let total = if part_total > 0 {
        Some(part_total)
    } else if declared_total > 0 {
        Some(declared_total)
    } else {
        None
    };

    let mut part_paths: Vec<PathBuf> = Vec::with_capacity(parts.len());
    let mut done: u64 = 0;
    for (index, part) in parts.iter().enumerate() {
        let label = format!("第 {}/{} 片", index + PART_INDEX_BASE, parts.len());
        let part_path =
            dest.with_file_name(format!("{file_name}.part{:03}", index + PART_INDEX_BASE));
        let hint = part.get("sizeBytes").and_then(Value::as_u64);
        let expect = part
            .get("sha256")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_lowercase();
        let mut sources = part_sources(part);
        add_mirror_candidates(
            &mut sources,
            if expect.is_empty() { &want } else { &expect },
        );
        if sources.is_empty() {
            return json!({ "ok": false, "reason": format!("{label}没有可用的下载地址") });
        }
        let multi_source = sources.len() > 1;
        // 同上：无摘要的多来源分片残片在开始前清掉；有摘要时保留续传。
        if want.is_empty() && expect.is_empty() && multi_source {
            let _ = std::fs::remove_file(&part_path);
        }
        let mut failures: Vec<String> = Vec::new();
        let mut saw_network_failure = false;
        let mut completed: Option<u64> = None;

        for (source_index, source) in sources.iter().enumerate() {
            if net::source_switch_clears_partial(source_index, &expect) {
                let _ = std::fs::remove_file(&part_path);
            }
            let url = url_of(source);
            let mirror = source
                .get("mirror")
                .and_then(Value::as_str)
                .unwrap_or("分片")
                .to_string();
            let outcome = match net::download_cancellable(
                &url,
                &part_path,
                hint,
                || is_download_cancelled(id),
                |downloaded, _| {
                    let overall = done + downloaded;
                    on_progress(progress_payload(
                        id,
                        overall,
                        total,
                        &mirror,
                        Some((index + PART_INDEX_BASE, parts.len())),
                    ));
                },
            ) {
                Ok(outcome) => outcome,
                Err(reason) => {
                    if reason == net::CANCELLED {
                        let _ = std::fs::remove_file(&part_path);
                        // 取消：已下完的分片也一起清掉，别留 GB 级碎片（H3 + 残片清理）
                        discard_parts(&part_paths, None);
                        return json!({ "ok": false, "reason": "已取消下载" });
                    }
                    if expect.is_empty() {
                        let _ = std::fs::remove_file(&part_path);
                    }
                    saw_network_failure = true;
                    failures.push(if multi_source {
                        format!("{mirror} → {reason}")
                    } else {
                        format!("下载失败：{reason}")
                    });
                    continue;
                }
            };
            if !expect.is_empty() {
                match pkg::sha256_file(&part_path) {
                    Ok((got, _)) if got == expect => {}
                    Ok((got, _)) => {
                        let _ = std::fs::remove_file(&part_path);
                        failures.push(if multi_source {
                            format!(
                                "{mirror} → 校验失败（期望 {}… 实际 {}…）",
                                pkg::short_sha(&expect),
                                pkg::short_sha(&got)
                            )
                        } else {
                            format!(
                                "校验失败（期望 {}… 实际 {}…）",
                                pkg::short_sha(&expect),
                                pkg::short_sha(&got)
                            )
                        });
                        continue;
                    }
                    Err(reason) => {
                        let _ = std::fs::remove_file(&part_path);
                        failures.push(if multi_source {
                            format!("{mirror} → 校验失败：{reason}")
                        } else {
                            format!("校验失败：{reason}")
                        });
                        continue;
                    }
                }
            }
            completed = Some(outcome.bytes);
            break;
        }

        let Some(bytes) = completed else {
            if net::source_failure_clears_partial(sources.len(), &expect) {
                let _ = std::fs::remove_file(&part_path);
                if want.is_empty() {
                    // 无整包/当前分片摘要时，前序分片也可能来自其它镜像，
                    // 下一轮从源 0 开始不能复用它们。
                    discard_parts(&part_paths, None);
                }
            }
            let detail = failures.join("；");
            let reason = if multi_source {
                if saw_network_failure {
                    format!("{label}下载失败：{detail}")
                } else {
                    format!("{label}校验失败：{detail}")
                }
            } else {
                format!("{label}{detail}")
            };
            return json!({ "ok": false, "reason": reason });
        };
        done += bytes;
        part_paths.push(part_path);
    }

    // 拼接 + 整包校验：失败就清场（分片与那条半成品整包都不留）
    if let Err(reason) = join_parts(&part_paths, dest, &want) {
        discard_parts(&part_paths, Some(dest));
        return json!({ "ok": false, "reason": reason });
    }
    // 分片用完即删：要留下的是拼好的整包，不是几个 1.9 GB 的碎片
    discard_parts(&part_paths, None);
    json!({
        "ok": true,
        "zipPath": dest.to_string_lossy(),
        "mirror": "分片",
        "parts": parts.len(),
    })
}

/// 按顺序把分片拼成整包，再校验整包 sha256。
///
/// 单独抽出来是为了**能测**：夹在下载循环里就只能靠真网跑，这里给几个本地文件即可。
fn join_parts(part_paths: &[PathBuf], dest: &Path, want: &str) -> Result<(), String> {
    let mut merged = File::create(dest).map_err(|err| format!("拼接目标写不进：{err}"))?;
    for path in part_paths {
        let mut input =
            File::open(path).map_err(|err| format!("读不到分片 {}：{err}", path.display()))?;
        copy(&mut input, &mut merged).map_err(|err| format!("拼接失败：{err}"))?;
    }
    let _ = merged.sync_all();
    drop(merged);

    if !want.is_empty() {
        match pkg::sha256_file(dest) {
            Ok((got, _)) if got == want => {}
            Ok((got, _)) => {
                return Err(format!(
                    "拼接后整包 sha256 不匹配（期望 {}… 实际 {}…）",
                    pkg::short_sha(want),
                    pkg::short_sha(&got)
                ));
            }
            Err(reason) => return Err(format!("整包校验失败：{reason}")),
        }
    }
    Ok(())
}

/// 清场：分片一律删；`dest` 给了就一并删（失败时那条半成品整包）
fn discard_parts(part_paths: &[PathBuf], dest: Option<&Path>) {
    for path in part_paths {
        let _ = std::fs::remove_file(path);
    }
    if let Some(dest) = dest {
        let _ = std::fs::remove_file(dest);
    }
}

/// 装完就把包删掉：`temp/market` 不该长期留着几百 MB 的 ZIP。
/// 失败时**保留** —— 下一次重试能从断点接着下，不用重来一遍。
fn discard_package(zip_path: &str) {
    if zip_path.is_empty() {
        return;
    }
    let path = Path::new(zip_path);
    let _ = std::fs::remove_file(path);
    // 分片包中断时可能留下 .partNNN，同一个前缀的一并扫掉
    if let (Some(dir), Some(name)) = (path.parent(), path.file_name()) {
        let prefix = format!("{}.part", name.to_string_lossy());
        if let Ok(items) = std::fs::read_dir(dir) {
            for item in items.flatten() {
                let file_name = item.file_name().to_string_lossy().to_string();
                if file_name.starts_with(&prefix) {
                    let _ = std::fs::remove_file(item.path());
                }
            }
        }
    }
}

fn url_of(item: &Value) -> String {
    item.get("url")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

/// 索引里很多 GitHub 条目只登记一个 `github` 源，多节点等于没有备用线路。
/// 与启动器更新同一套镜像：给 GitHub Release 地址补加速候选，只在有 sha256 时补，
/// 换了来源也能校验出坏包。
fn add_mirror_candidates(sources: &mut Vec<Value>, expected_sha256: &str) {
    if expected_sha256.trim().is_empty() {
        return;
    }
    let mut seen: HashSet<String> = sources.iter().map(url_of).collect();
    let mut extra = Vec::new();
    for item in sources.iter() {
        let url = url_of(item);
        let priority = item.get("priority").and_then(Value::as_i64).unwrap_or(99);
        for candidate in crate::updater::download_candidates(&url)
            .into_iter()
            .skip(1)
        {
            if !seen.insert(candidate.clone()) {
                continue;
            }
            let host = candidate.split('/').nth(2).unwrap_or("镜像").to_string();
            extra.push(json!({ "mirror": host, "url": candidate, "priority": priority }));
        }
    }
    sources.extend(extra);
}

/// 记下「这个目录是从模组市场下载安装的」，供已安装详情里的「来源」字段使用。
/// 写在模组目录里的隐藏文件，不影响清单校验与签名。
fn record_market_source(repo_root: &Path, folder: &str, entry: &Value) {
    if folder.is_empty() {
        return;
    }
    // B1：folder 来自（远端）市场索引，拼路径前必须做组件级包含判定
    let Some(dir) = crate::mods::join_within(&mods_root(repo_root), folder) else {
        return;
    };
    if !dir.is_dir() {
        return;
    }
    let payload = json!({
        "source": "market",
        "repo": entry.get("repo").and_then(Value::as_str).unwrap_or_default(),
        "version": entry.get("version").and_then(Value::as_str).unwrap_or_default(),
        "id": entry.get("id").and_then(Value::as_str).unwrap_or_default(),
        "at": pkg::iso_from_ms(pkg::epoch_ms() as u64),
    });
    if let Ok(text) = serde_json::to_string_pretty(&payload) {
        let _ = std::fs::write(dir.join(MOD_SOURCE_FILE), format!("{text}\n"));
    }
}

/// 下载并安装/更新：已装则走 `update_mod`（保留启用状态与用户数据），否则走 `import_mod_zip`
pub fn install_entry(
    repo_root: &Path,
    runtime: &RuntimePaths,
    entry: &Value,
    on_progress: impl FnMut(Value),
) -> Value {
    let downloaded = download_entry(entry, runtime, on_progress);
    let zip_path = downloaded
        .get("zipPath")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if !downloaded
        .get("ok")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || zip_path.is_empty()
    {
        let reason = downloaded
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("下载失败");
        return json!({ "ok": false, "reason": reason });
    }

    let entry_id = entry.get("id").and_then(Value::as_str).unwrap_or_default();
    let entry_version = entry
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let local = scan::scan_mods(repo_root, runtime)
        .mods
        .into_iter()
        .find(|item| item.id == entry_id);

    if let Some(local) = local {
        let updated = pkg::update_mod(repo_root, &zip_path, runtime);
        let ok = updated.get("ok").and_then(Value::as_bool).unwrap_or(false);
        let folder = {
            let value = updated
                .get("folder")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if value.is_empty() {
                entry_id
            } else {
                value
            }
        };
        if ok {
            record_market_source(repo_root, folder, entry);
            // 装完即删包：本地不留 ZIP（用户明确要求）；失败时保留，下次从断点续传
            discard_package(&zip_path);
        }
        return json!({
            "ok": ok,
            "mode": "update",
            "id": updated.get("id").and_then(Value::as_str).unwrap_or(entry_id),
            "folder": updated.get("folder").cloned().unwrap_or(Value::Null),
            "version": updated.get("newVersion").and_then(Value::as_str).unwrap_or(entry_version),
            "previousVersion": updated.get("previousVersion").and_then(Value::as_str).unwrap_or(&local.version),
            "reason": updated.get("reason").cloned().unwrap_or(Value::Null),
        });
    }

    let imported = pkg::import_mod_zip(repo_root, &zip_path, runtime);
    let ok = imported.get("ok").and_then(Value::as_bool).unwrap_or(false);
    if ok {
        let folder = {
            let value = imported
                .get("folder")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if value.is_empty() {
                entry_id
            } else {
                value
            }
        };
        record_market_source(repo_root, folder, entry);
        // 装完即删包（同上）：失败时保留，供下一次续传
        discard_package(&zip_path);
    }
    json!({
        "ok": ok,
        "mode": "install",
        "id": entry_id,
        "folder": imported.get("folder").cloned().unwrap_or(Value::Null),
        "version": entry_version,
        "reason": imported.get("reason").cloned().unwrap_or(Value::Null),
    })
}

/* --------------------------- IPC 通道实现 --------------------------- */

/// `mods:marketList`：索引 + 兼容性分组 + 可更新列表。
/// 兼容性用**本机 EveJS 版本**判定，被下架的条目从市场隐藏（但「我创建的」里仍可见原因）。
pub fn market_list(repo_root: &Path, runtime: &RuntimePaths, force: bool) -> Value {
    let market = fetch_mod_index(runtime, force);
    let evejs_version = crate::env::read_evejs_version(repo_root);
    let index = if market.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        market.get("index").cloned()
    } else {
        None
    };
    let entries = index
        .as_ref()
        .and_then(|value| value.get("mods"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut listed: Vec<Value> = Vec::new();
    let mut delisted: Vec<Value> = Vec::new();
    for entry in entries {
        if entry
            .get("delisted")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            let id = entry.get("id").and_then(Value::as_str).unwrap_or_default();
            let display_name = entry
                .get("displayName")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or(id);
            delisted.push(json!({
                "id": id,
                "displayName": display_name,
                "reason": moderation_reason(entry.get("delistReason")),
                "by": entry.get("moderatedBy").and_then(Value::as_str).unwrap_or_default(),
                "at": entry.get("moderatedAt").and_then(Value::as_str).unwrap_or_default(),
            }));
            continue;
        }
        listed.push(entry);
    }

    let mut listed_all: Vec<Value> = Vec::new();
    let mut blocked: Vec<Value> = Vec::new();
    for mut entry in listed {
        let ok = satisfies_evejs(&entry, &evejs_version);
        /*
         * 不兼容的条目**照样进列表**，只带一个 `evejsCompatible: false`。
         *
         * 以前这里直接把它扔进 `blocked` 就不返回了：服务端从 0.12.x 换成日期版本号
         * （261018.1）之后，整张市场会突然变空，用户完全不知道是版本不匹配。
         * 现在卡片自己打「不支持当前服务端」，比静默消失有用得多。
         */
        if let Some(map) = entry.as_object_mut() {
            map.insert("evejsCompatible".to_string(), json!(ok));
        }
        if !ok {
            blocked.push(json!({
                "id": entry.get("id").and_then(Value::as_str).unwrap_or_default(),
                "evejsVersions": entry.get("evejsVersions").cloned().unwrap_or_else(|| json!([])),
            }));
        }
        listed_all.push(entry);
    }

    let updates = match index.as_ref() {
        Some(index) => json!(find_updates(
            &scan::scan_mods(repo_root, runtime).mods,
            index
        )),
        None => json!([]),
    };
    let moderation = index
        .as_ref()
        .and_then(|value| value.get("moderation"))
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));

    let mut payload = match market.as_object().cloned() {
        Some(map) => map,
        None => Map::new(),
    };
    // 评分是**附加信息**：评价服务不通、验签失败、没配公钥，市场列表都照常出，只是没有评分。
    // 所以这里不看 ok，取到 payload 就用，取不到就一律 0（见 ratings::apply_ratings）。
    let ratings_reply = ratings::fetch_ratings(runtime, force);
    let ratings_payload = if ratings_reply
        .get("ok")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        ratings_reply.get("payload").cloned()
    } else {
        None
    };
    ratings::apply_ratings(&mut listed_all, ratings_payload.as_ref());
    payload.insert("mods".into(), json!(listed_all));
    payload.insert(
        "ratings".into(),
        json!({
            "available": ratings_payload.is_some(),
            "source": ratings_reply.get("source").cloned().unwrap_or(Value::Null),
            "reason": ratings_reply.get("reason").cloned().unwrap_or(Value::Null),
            "cached": ratings_reply.get("cached").cloned().unwrap_or(json!(false)),
        }),
    );
    payload.insert("blocked".into(), json!(blocked));
    payload.insert("delisted".into(), json!(delisted));
    payload.insert("moderation".into(), moderation);
    payload.insert("updates".into(), updates);
    payload.insert("evejsVersion".into(), json!(evejs_version));
    payload.insert("indexUrls".into(), json!(index_urls(runtime)));
    Value::Object(payload)
}

/// `mods:marketInstall`：被下架的条目直接拒绝，其余交给 `install_entry`
pub fn market_install(
    repo_root: &Path,
    runtime: &RuntimePaths,
    entry: &Value,
    on_progress: impl FnMut(Value),
) -> Value {
    if entry
        .get("delisted")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return json!({ "ok": false, "reason": "该模组已被维护者下架，不能安装或更新" });
    }
    install_entry(repo_root, runtime, entry, on_progress)
}
/* ------------------------------ 「我创建的」 ------------------------------ */

fn item_str(item: Option<&Value>, key: &str) -> String {
    item.and_then(|value| value.get(key))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

/// 台账这一条算不算「已提交审核」。
///
/// 三种写法都认：新版发布流程登记收录源后写 `status = "submitted"`；老版提
/// `mods/<id>.json` PR 时写的是 `prUrl`；**还要认 `sourceReviewUrl`** —— 只认前两者时，
/// 用「本地签名 + 令牌」新流程发布过的台账（只有 PR 地址、status 还是 draft）会一直显示成
/// 「草稿」，界面上既看不到「审核中」，也找不到那条收录源 PR（2026-09-28 报障）。
fn ledger_submitted(submission: &Value) -> bool {
    item_str(Some(submission), "status") == "submitted"
        || !item_str(Some(submission), "prUrl").is_empty()
        || !item_str(Some(submission), "sourceReviewUrl").is_empty()
}

/// 台账里这条「已提交审核」是否比索引侧的驳回 / 下架结论**更新**。
///
/// 索引的 `moderation` 与 `delisted` 说的是上一版投稿；作者重新发布会重开一条审核 PR，
/// 台账里那次成功开 PR 的时刻（`submittedAt`，epoch ms）只要晚于索引记的 `moderatedAt`，
/// 那条旧结论就已经作废 —— 调用方据此把状态翻回「审核中」并清掉驳回原因。
/// 两边任一时间戳缺失一律返回 false：宁可维持索引侧的结论，也别凭猜把真的被驳回的条目
/// 显示成审核中。
fn ledger_supersedes_moderation(prev: Option<&Value>, submission: &Value) -> bool {
    let status = item_str(prev, "status");
    if status != "rejected" && status != "delisted" {
        return false;
    }
    let submitted_at = item_u64(Some(submission), "submittedAt");
    if submitted_at == 0 {
        return false;
    }
    match pkg::ms_from_iso_date(&item_str(prev, "moderatedAt")) {
        Some(moderated_at) => submitted_at > moderated_at,
        None => false,
    }
}

fn item_u64(item: Option<&Value>, key: &str) -> u64 {
    item.and_then(|value| value.get(key))
        .and_then(Value::as_u64)
        .unwrap_or(0)
}

fn item_bool(item: Option<&Value>, key: &str) -> bool {
    item.and_then(|value| value.get(key))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn item_value(item: Option<&Value>, key: &str) -> Value {
    item.and_then(|value| value.get(key))
        .cloned()
        .unwrap_or(Value::Null)
}

/// 审核原因：索引里既可能是纯字符串（老数据），也可能是 `{ zh, en }`（`build-index.mjs`
/// 原样发布控制台填的两栏）。这里统一摊平成两种语言都有的对象、交给界面按当前语言挑；
/// 保持原样的对象会被「是不是字符串」的判定整个丢掉 —— 表现出来就是「说明理由不显示」。
fn moderation_reason(value: Option<&Value>) -> Value {
    let text = |map: &Map<String, Value>, key: &str| -> String {
        map.get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    match value {
        Some(Value::String(raw)) => {
            let raw = raw.trim();
            if raw.is_empty() {
                Value::Null
            } else {
                json!({ "zh": raw, "en": raw })
            }
        }
        Some(Value::Object(map)) => {
            let zh = text(map, "zh");
            let en = text(map, "en");
            if zh.is_empty() && en.is_empty() {
                Value::Null
            } else if zh.is_empty() {
                json!({ "zh": en.clone(), "en": en })
            } else if en.is_empty() {
                json!({ "zh": zh.clone(), "en": zh })
            } else {
                json!({ "zh": zh, "en": en })
            }
        }
        _ => Value::Null,
    }
}

/// 台账那一条最终该显示成什么状态。
///
/// 「台账」只知道作者交过稿，不知道后来怎么样，所以只要本地扫描 / 索引 / 审核记录
/// （`prev`）给了结论，一律以它为准。**`prev` 给不出结论**时（本地目录没了、索引里
/// 也没有、审核记录也没有）才由这条投稿自己的审核 PR 状态收口：
///   - `merged`：PR 合并过，可现在市场上又没这条 —— 收录被撤了，算「已下架」；
///   - `closed`：PR 关闭且没合并 —— 这次投稿没通过，算「已驳回」。
///   - 另外：台账里这一版的**版本号比索引在架的那一版新**时，说明索引还没把这次投稿
///     收进去 —— 这时就算索引说「已上架 / 可更新」，界面也该显示「审核中」
///     （2026-10-19 报障：升级投稿开了 PR，启动器里看不到审核提示）。
///
/// 少了这一步，被审核台删掉的模组会永远挂在「审核中」（2026-10-01 报障：modceshi
/// 审核台删了、本地也删了，「我创建的」里还是审核中）。
fn ledger_status(
    prev_status: &str,
    submitted: bool,
    resubmitted: bool,
    review_state: &str,
    pending: bool,
) -> String {
    if resubmitted || (submitted && pending) {
        return "submitted".to_string();
    }
    if !prev_status.is_empty() && prev_status != "local" {
        return prev_status.to_string();
    }
    if !submitted {
        return "draft".to_string();
    }
    match review_state {
        "merged" => "delisted".to_string(),
        "closed" => "rejected".to_string(),
        _ => "submitted".to_string(),
    }
}

/// 状态排序权重（越小越靠前）
fn status_order(status: &str) -> u32 {
    match status {
        "rejected" => 0,
        "submitted" => 1,
        "update-pending" => 2,
        "listed" => 3,
        "delisted" => 4,
        "draft" => 5,
        "local" => 6,
        _ => 9,
    }
}

fn fork_name(repo: &str) -> String {
    repo.split('/').nth(1).unwrap_or_default().to_string()
}

/// 投稿台账里与这条审核记录对应的那一条。
///
/// 来源级决定（`kind=source`）只带仓库名、没有 mod id，要靠它把真正的 mod id 找回来：
/// 否则「我创建的」里会多出一条以仓库名命名的重复条目，本地那条反倒还停在旧状态
/// （2026-09-29 报障：把已下架改成拒绝收录后启动器里的状态没切换）。
/// 匹配口径从严到宽：记录 id 相同 → 仓库名相同 → 仓库（fork）名相同（作者改过 owner）。
fn ledger_match_for<'a>(
    ledger: &'a [Value],
    record_id: &str,
    record_source: &str,
) -> Option<&'a Value> {
    ledger.iter().find(|entry| {
        let entry_id = entry.get("id").and_then(Value::as_str).unwrap_or_default();
        let entry_source = entry
            .get("sourceRepo")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !record_id.is_empty() && !entry_id.is_empty() && entry_id == record_id {
            return true;
        }
        if record_source.is_empty() || entry_source.is_empty() {
            return false;
        }
        entry_source == record_source || fork_name(&entry_source) == fork_name(record_source)
    })
}

/// 「我创建的」：合并三个来源 —— 本地扫到的（author.id / 签名 keyId 是本机）、索引缓存里的、
/// 本机提交台账。状态优先级：索引已下架 > 索引已上架 > 台账已提交 > 台账草稿 > 仅本地。
///
/// 索引那一路**只读本地缓存、绝不联网**：否则索引地址不可达时会白等 8~12 秒。
pub fn list_my_mods(repo_root: &Path, runtime: &RuntimePaths) -> Value {
    // 用**传入的 runtime** 读身份：这个函数拿到的 `repo_root` / `runtime` 就是本次要看的那一份，
    // 走进程级的 `read_identity()` 会与实际扫描的目录脱节（2026-10-23 加回归测试时踩到：
    // 测试里造好了身份，这里却报「读不到本机作者身份」→ 整张列表空掉）。
    let identity = match author::read_identity_at(runtime) {
        Ok(identity) => identity,
        Err(_) => return json!({ "ok": false, "items": [], "reason": "读不到本机作者身份" }),
    };
    let author_id = identity.id;
    let key_id = identity.key_id;

    let scanned = scan::scan_mods(repo_root, runtime).mods;
    let mut items: HashMap<String, Value> = HashMap::new();

    // 1) 本地扫到的模组（后面还要用它判断哪些记录已经「没有本地文件」了）
    for record in &scanned {
        let mine = (!record.author_id.is_empty() && record.author_id == author_id)
            || (!record.signature_key_id.is_empty() && record.signature_key_id == key_id)
            // 认领过的旧模组也算「我创建的」：重装系统换了身份之后，他得能在提交弹窗里
            // 选到自己的模组才谈得上更新（见 mods/claim.rs）
            || claim::is_claimed(runtime, &record.id);
        if !mine {
            continue;
        }
        let id = record.id.clone();
        items.insert(
            id.clone(),
            json!({
                "id": id,
                "displayName": if record.display_name.is_empty() { id } else { record.display_name.clone() },
                "version": record.version,
                "category": record.category,
                "status": "local",
                "folder": record.folder,
                "localVersion": record.version,
                "listedVersion": "",
                "signed": record.signature_state == "valid",
                "sourceRepo": "",
                "prUrl": "",
                "sizeBytes": record.size_bytes,
                "updatedAt": 0,
                // 本地那一路已经按 author.id / 签名 keyId 筛过，能进来的就是本机署名
                "own": true,
            }),
        );
    }

    // 2) 索引缓存（只读，不联网）
    let cached = read_index_cache(runtime);
    let entries = cached
        .as_ref()
        .and_then(|value| value.get("mods"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for entry in &entries {
        let entry_author_id = entry
            .get("author")
            .and_then(|value| value.get("id"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        if entry_author_id != author_id {
            continue;
        }
        let id = entry.get("id").and_then(Value::as_str).unwrap_or_default();
        let prev = items.get(id);
        let local_version = item_str(prev, "version");
        let listed_version = entry
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let needs_update =
            !local_version.is_empty() && compare_version(&local_version, listed_version) > 0;
        let delisted = entry
            .get("delisted")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let status = if needs_update {
            "update-pending"
        } else if delisted {
            "delisted"
        } else {
            "listed"
        };
        // 本地有这个模组时：**本地清单说了算**。
        //
        // 作者刚在「编辑信息」里改过分类 / 名字，界面必须立刻反映；而索引缓存里那份是
        // **市场快照**（要等下一次上架 / 索引重建才会更新）。拿快照盖掉本地值的结果就是
        // 「改了分类，启动器还是显示旧的」——2026-10-23 报障，且 `displayName` 同病。
        // 索引只负责补市场侧的状态字段（status / listedVersion / prUrl / 审核信息）。
        // `version` 早就是「本地优先」，这里把这两个对齐成同一口径。
        let display_name = {
            let local = item_str(prev, "displayName");
            if !local.is_empty() {
                local
            } else {
                let value = entry
                    .get("displayName")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if value.is_empty() {
                    id.to_string()
                } else {
                    value.to_string()
                }
            }
        };
        let category = {
            let local = item_str(prev, "category");
            if !local.is_empty() {
                local
            } else {
                entry
                    .get("category")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string()
            }
        };
        let updated_at = entry
            .get("publishedAt")
            .and_then(Value::as_str)
            .and_then(pkg::ms_from_iso_date)
            .unwrap_or_else(|| pkg::epoch_ms() as u64);
        items.insert(
            id.to_string(),
            json!({
                "id": id,
                "displayName": display_name,
                "version": if local_version.is_empty() { listed_version } else { &local_version },
                "category": category,
                "status": status,
                "moderationAction": if delisted { "delist" } else { "" },
                "moderationReason": moderation_reason(entry.get("delistReason")),
                "moderatedBy": entry.get("moderatedBy").and_then(Value::as_str).unwrap_or_default(),
                "moderatedAt": entry.get("moderatedAt").and_then(Value::as_str).unwrap_or_default(),
                "folder": item_str(prev, "folder"),
                "localVersion": local_version,
                "listedVersion": listed_version,
                "signed": item_bool(prev, "signed"),
                "sourceRepo": item_str(prev, "sourceRepo"),
                "prUrl": item_str(prev, "prUrl"),
                "sizeBytes": entry.get("sizeBytes").and_then(Value::as_u64).unwrap_or_else(|| item_u64(prev, "sizeBytes")),
                "updatedAt": updated_at,
                // 索引那一路按 author.id 筛过
                "own": true,
            }),
        );
    }

    // 2b) 被「拒绝收录」的模组不会出现在 mods[] 里，只登记在 moderation 表 —— 补一条给作者看原因
    let moderation = cached
        .as_ref()
        .and_then(|value| value.get("moderation"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let ledger = crate::mods::submit::submission_items(runtime);
    for (key, record) in &moderation {
        let action = record
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if action != "reject" && action != "delist" {
            continue;
        }
        // 「这条拒绝记录是不是我的」按可靠度从高到低判定：
        //   1) 索引里的 authorId 就是本机作者；
        //   2) 该 id 已经在本地列表里（本地文件夹或投稿台账）；
        //   3) 同一个仓库名在投稿台账里（作者删了 mods/<id>、或决定只带仓库名时靠它）；
        //   4) 本地列表里已有条目登记的仓库名与记录一致
        let record_author_id = record
            .get("authorId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let record_source = record
            .get("source")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        let record_id = record
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();

        let ledger_match = ledger_match_for(&ledger, &record_id, &record_source);
        let mut mine = (!record_author_id.is_empty() && record_author_id == author_id)
            || (!record_id.is_empty() && items.contains_key(&record_id))
            || ledger_match.is_some();
        if !mine && !record_source.is_empty() {
            mine = items.values().any(|item| {
                let source = item_str(Some(item), "sourceRepo").to_ascii_lowercase();
                !source.is_empty() && source == record_source
            });
        }
        if !mine {
            continue;
        }

        // 决定的 target 是仓库名时（来源级），真正的 mod id 从台账里取；取不到才退回仓库名
        let resolved_id = if !record_id.is_empty() {
            record_id.clone()
        } else {
            ledger_match
                .and_then(|entry| entry.get("id").and_then(Value::as_str))
                .unwrap_or_default()
                .to_string()
        };
        let prev = items
            .get(&resolved_id)
            .or_else(|| {
                if record_source.is_empty() {
                    None
                } else {
                    items.values().find(|item| {
                        item_str(Some(item), "sourceRepo").to_ascii_lowercase() == record_source
                    })
                }
            })
            .cloned();
        let id = if item_str(prev.as_ref(), "id").is_empty() {
            if !resolved_id.is_empty() {
                resolved_id
            } else {
                let source = record
                    .get("source")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if source.is_empty() {
                    key.clone()
                } else {
                    source.to_string()
                }
            }
        } else {
            item_str(prev.as_ref(), "id")
        };
        if action == "delist" && item_str(prev.as_ref(), "status") == "delisted" {
            continue; // 上面已经标过
        }
        let display_name = {
            let value = record
                .get("displayName")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if value.is_empty() {
                let from_prev = item_str(prev.as_ref(), "displayName");
                if from_prev.is_empty() {
                    id.clone()
                } else {
                    from_prev
                }
            } else {
                value.to_string()
            }
        };
        let updated_at = {
            let previous = item_u64(prev.as_ref(), "updatedAt");
            if previous > 0 {
                previous
            } else {
                record
                    .get("at")
                    .and_then(Value::as_str)
                    .and_then(pkg::ms_from_iso_date)
                    .unwrap_or_else(|| pkg::epoch_ms() as u64)
            }
        };
        let moderation_source = {
            let value = item_str(prev.as_ref(), "sourceRepo");
            if value.is_empty() {
                record
                    .get("source")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string()
            } else {
                value
            }
        };
        items.insert(
            id.clone(),
            json!({
                "id": id,
                "displayName": display_name,
                "version": item_str(prev.as_ref(), "version"),
                "category": item_str(prev.as_ref(), "category"),
                "status": if action == "delist" { "delisted" } else { "rejected" },
                "folder": item_str(prev.as_ref(), "folder"),
                "localVersion": item_str(prev.as_ref(), "localVersion"),
                "listedVersion": "",
                "signed": item_bool(prev.as_ref(), "signed"),
                "sourceRepo": moderation_source,
                "prUrl": item_str(prev.as_ref(), "prUrl"),
                "sizeBytes": item_u64(prev.as_ref(), "sizeBytes"),
                "updatedAt": updated_at,
                "moderationAction": action,
                "moderationReason": moderation_reason(record.get("reason")),
                "moderatedBy": record.get("by").and_then(Value::as_str).unwrap_or_default(),
                "moderatedAt": record.get("at").and_then(Value::as_str).unwrap_or_default(),
                // 审核记录那一路下面判过 mine 才留下的
                "own": true,
            }),
        );
    }

    // 3) 本机提交台账
    for submission in &ledger {
        let id = submission
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let prev = items.get(id).cloned();
        let submitted = ledger_submitted(submission);
        let prev_status = item_str(prev.as_ref(), "status");
        // 重新发布（重开一条审核 PR）之后，索引侧那条「已驳回 / 已下架」说的是上一版投稿，
        // 得翻回「审核中」；少了这一步，作者重新提交完列表永远停在驳回状态（2026-10-01 报障）。
        let resubmitted = ledger_supersedes_moderation(prev.as_ref(), submission);
        // 这一版比索引里在架的那一版新 → 索引还没收进去（PR 还在审），该显示「审核中」。
        // 只看「有没有 PR」不够：升级投稿的 PR 一直是开着的，但索引里那条旧版本会给
        // 「已上架 / 可更新」的结论，`prev_status` 一非空就把审核状态压掉了。
        let submitted_version = item_str(Some(submission), "version");
        let listed_version = item_str(prev.as_ref(), "listedVersion");
        let pending = submitted
            && !submitted_version.is_empty()
            && !listed_version.is_empty()
            && compare_version(&submitted_version, &listed_version) > 0;
        let status = ledger_status(
            &prev_status,
            submitted,
            resubmitted,
            &item_str(Some(submission), "reviewPrState"),
            pending,
        );
        let display_name = {
            let value = item_str(Some(submission), "displayName");
            if value.is_empty() {
                id.to_string()
            } else {
                value
            }
        };
        let version_value = {
            let local = item_str(prev.as_ref(), "localVersion");
            if local.is_empty() {
                item_str(Some(submission), "version")
            } else {
                local
            }
        };
        let submission_size = {
            let size = item_u64(Some(submission), "sizeBytes");
            if size > 0 {
                size
            } else {
                item_u64(prev.as_ref(), "sizeBytes")
            }
        };
        let source_repo = {
            let value = item_str(Some(submission), "sourceRepo");
            if value.is_empty() {
                item_str(prev.as_ref(), "sourceRepo")
            } else {
                value
            }
        };
        let pr_url = {
            let review = item_str(Some(submission), "sourceReviewUrl");
            if !review.is_empty() {
                review
            } else {
                let direct = item_str(Some(submission), "prUrl");
                if direct.is_empty() {
                    item_str(prev.as_ref(), "prUrl")
                } else {
                    direct
                }
            }
        };
        // 重投过的条目不再带着上一版的驳回结论：否则「审核中」的卡片下面还挂着驳回理由
        let moderation_action = if resubmitted {
            json!("")
        } else {
            item_value(prev.as_ref(), "moderationAction")
        };
        let moderation_reason = if resubmitted {
            Value::Null
        } else {
            item_value(prev.as_ref(), "moderationReason")
        };
        let moderated_by = if resubmitted {
            String::new()
        } else {
            item_str(prev.as_ref(), "moderatedBy")
        };
        let moderated_at = if resubmitted {
            String::new()
        } else {
            item_str(prev.as_ref(), "moderatedAt")
        };
        // 台账按机器存、不按身份存：换过身份之后这里还留着旧身份的投稿，标出来让界面
        // 只对「本机当前署名」的那条给出「移除记录」（见 submit::submission_is_mine）
        let ledger_owned =
            crate::mods::submit::submission_is_mine(runtime, submission, &author_id, &key_id);
        items.insert(
            id.to_string(),
            json!({
                "id": id,
                "displayName": display_name,
                "version": version_value,
                "category": item_str(prev.as_ref(), "category"),
                "status": status,
                "moderationAction": moderation_action,
                "moderationReason": moderation_reason,
                "moderatedBy": moderated_by,
                "moderatedAt": moderated_at,
                "folder": item_str(prev.as_ref(), "folder"),
                "localVersion": item_str(prev.as_ref(), "localVersion"),
                "listedVersion": item_str(prev.as_ref(), "listedVersion"),
                "signed": item_bool(prev.as_ref(), "signed"),
                "sourceRepo": source_repo,
                "prUrl": pr_url,
                "sizeBytes": submission_size,
                "updatedAt": item_u64(Some(submission), "createdAt"),
                // 审核 PR 的校验结果（提交时读过一次，之后按 30 分钟节流复查）
                "reviewPrState": item_str(Some(submission), "reviewPrState"),
                "reviewPrNumber": item_str(Some(submission), "reviewPrNumber"),
                "reviewSubmittedAt": item_u64(Some(submission), "submittedAt"),
                "own": ledger_owned,
            }),
        );
    }

    let mut all: Vec<Value> = items.into_values().collect();
    all.sort_by(|left, right| {
        let left_status = left
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let right_status = right
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let rank = status_order(left_status).cmp(&status_order(right_status));
        if rank != std::cmp::Ordering::Equal {
            return rank;
        }
        let left_at = left.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
        let right_at = right.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
        match right_at.cmp(&left_at) {
            std::cmp::Ordering::Equal => shell::locale_compare(
                left.get("id").and_then(Value::as_str).unwrap_or_default(),
                right.get("id").and_then(Value::as_str).unwrap_or_default(),
            ),
            other => other,
        }
    });

    // 只显示「本地还有文件夹」或「索引里仍是可安装条目」的；其余只挂着审核记录 / 提交台账的记录
    // 会被隐藏 —— 否则作者把 mods/<id> 删掉后，被拒绝收录的条目会一直留在「我创建的」里。
    let local_folders: Vec<String> = scanned.iter().map(|item| item.folder.clone()).collect();
    let listed_ids: Vec<String> = entries
        .iter()
        .filter(|entry| !entry_bool(entry, "delisted"))
        .filter_map(|entry| entry.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let keep_moderated = |item: &Value| {
        let status = item
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default();
        // submitted 也算：被驳回的条目重投之后状态会翻成「审核中」，那会儿本地文件夹若
        // 已经不在了，不该让这条正在等审核的投稿凭空消失（重投前它恰好是被 keep 住的那条）。
        status == "rejected"
            || status == "delisted"
            || status == "submitted"
            || !item_str(Some(item), "moderationAction").is_empty()
    };
    let list: Vec<Value> = all
        .iter()
        .filter(|item| {
            let folder = item_str(Some(item), "folder");
            let id = item_str(Some(item), "id");
            (!folder.is_empty() && local_folders.contains(&folder))
                || listed_ids.contains(&id)
                || keep_moderated(item)
        })
        .map(|item| annotate_list_item(item, &local_folders, &listed_ids))
        .collect();

    json!({
        "ok": true,
        "items": list,
        "hidden": all.len() - list.len(),
    })
}

fn entry_bool(entry: &Value, key: &str) -> bool {
    entry.get(key).and_then(Value::as_bool).unwrap_or(false)
}

/// 给留在「我创建的」里的条目补两个界面要用的判断（只加字段，不改已有结论）：
///
///   - `own`：这条记录是不是**本机当前署名**投的。本地扫描 / 索引 / 审核记录那三路在各自
///     分支里已经按作者 id / keyId 筛过（恒 true）；只有台账行会带 false —— 台账按机器存，
///     重装系统换过身份之后里面还留着旧身份的投稿，界面据此不给「移除记录」；
///   - `recordOnly`：这条只剩「台账 / 审核记录」在撑着 —— 本地没有文件夹、索引里也没它。
///     被驳回 / 已下架 / 审核中而本地已经删掉的那种记录就长这样，界面据此给出「移除记录」入口
///     （2026-10-01 报障：modceshi 本地和审核台都删了，「我创建的」里那条却撤不掉）。
fn annotate_list_item(item: &Value, local_folders: &[String], listed_ids: &[String]) -> Value {
    let mut item = item.clone();
    let folder = item_str(Some(&item), "folder");
    let id = item_str(Some(&item), "id");
    let local = !folder.is_empty() && local_folders.contains(&folder);
    let listed = listed_ids.contains(&id);
    if let Some(map) = item.as_object_mut() {
        // 上一步没标过 own 的（理论上不会有）当成本机署名：宁可多给一个入口，也不凭空藏掉
        map.entry("own").or_insert(json!(true));
        map.insert("recordOnly".into(), json!(!local && !listed));
    }
    item
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::net::test_http::{Reply, TestServer};
    use serde_json::json;

    fn temp_runtime(tag: &str) -> RuntimePaths {
        let root = std::env::temp_dir().join(format!(
            "evejs-registry-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let paths = RuntimePaths::from_root(root, true);
        for dir in [&paths.root, &paths.user_data, &paths.cache, &paths.temp] {
            let _ = std::fs::create_dir_all(dir);
        }
        paths
    }

    #[test]
    fn annotate_list_item_marks_ledger_only_rows() {
        let folders = vec!["mods/demo".to_string()];
        let listed = vec!["listed-mod".to_string()];

        // 本地还有那个文件夹 → 记录有实体撑着，不是「只剩记录」
        let local = annotate_list_item(
            &json!({ "id": "demo", "folder": "mods/demo" }),
            &folders,
            &listed,
        );
        assert_eq!(local["recordOnly"], false);
        assert_eq!(local["own"], true);

        // 索引里还挂着这条 → 同上（在架模组不该出现「移除记录」）
        let listed_row = annotate_list_item(&json!({ "id": "listed-mod" }), &folders, &listed);
        assert_eq!(listed_row["recordOnly"], false);

        // 本地没文件夹、索引也没这条（被驳回 / 已下架 / 审核中而本地已删）→ 只有记录
        let ghost = annotate_list_item(
            &json!({ "id": "ghost", "status": "delisted" }),
            &folders,
            &listed,
        );
        assert_eq!(ghost["recordOnly"], true);
        assert_eq!(ghost["own"], true);

        // 台账行自己带的 own=false（换过身份投的）不许被这条兜底改写
        let other = annotate_list_item(&json!({ "id": "ghost", "own": false }), &folders, &listed);
        assert_eq!(other["own"], false);
        assert_eq!(other["recordOnly"], true);
    }

    #[test]
    fn compare_version_matches_node_semantics() {
        assert_eq!(compare_version("1.0.0", "1.0.0"), 0);
        assert_eq!(compare_version("v1.2.0", "1.1.9"), 1);
        assert_eq!(compare_version("1.0", "1.0.1"), -1);
        // 预发布小于正式版
        assert_eq!(compare_version("1.0.0-beta", "1.0.0"), -1);
        assert_eq!(compare_version("1.0.0", "1.0.0-beta"), 1);
        // 注意：这里**不是** semver 排序，而是纯字符串比大小，与现役版逐字一致
        assert_eq!(compare_version("1.0.0-beta.2", "1.0.0-beta.10"), 1);
        // 非数字段按 0 处理（对齐 Number.parseInt 的容错）
        assert_eq!(compare_version("1.x.0", "1.0.0"), 0);
        assert_eq!(compare_version("", "0.0.0"), 0);
    }

    /// 台账里的「已提交审核」三种写法都要认（status=submitted / prUrl / sourceReviewUrl）。
    /// 最后一条是新流程的台账：只有 PR 地址、status 还是 draft，漏了它就永远显示成草稿。
    #[test]
    fn ledger_submitted_accepts_all_three_shapes() {
        assert!(ledger_submitted(&json!({ "status": "submitted" })));
        assert!(ledger_submitted(
            &json!({ "prUrl": "https://example.com/pull/1" })
        ));
        assert!(ledger_submitted(&json!({
            "status": "draft",
            "sourceRepo": "a/b",
            "sourceReviewUrl": "https://example.com/pull/8"
        })));
        assert!(!ledger_submitted(
            &json!({ "status": "draft", "sourceReviewUrl": "" })
        ));
        assert!(!ledger_submitted(&json!({})));
    }

    /// 重新发布要能把索引侧的「已驳回 / 已下架」翻回「审核中」：判据是台账里那次
    /// 成功开 PR 的时刻晚于索引记的驳回时刻（2026-10-01 报障：重投完状态还是已驳回）。
    #[test]
    fn ledger_supersedes_moderation_only_when_resubmitted_later() {
        let moderated_ms = pkg::ms_from_iso_date("2026-09-29T05:33:15.776Z").unwrap();
        let rejected = json!({
            "status": "rejected",
            "moderatedAt": "2026-09-29T05:33:15.776Z",
        });
        let delisted = json!({
            "status": "delisted",
            "moderatedAt": "2026-09-29T05:33:15.776Z",
        });

        // 驳回 / 下架之后重投 → 旧结论作废
        assert!(ledger_supersedes_moderation(
            Some(&rejected),
            &json!({ "submittedAt": moderated_ms + 1 })
        ));
        assert!(ledger_supersedes_moderation(
            Some(&delisted),
            &json!({ "submittedAt": moderated_ms + 86_400_000 })
        ));
        // 驳回之前就投过、或同一毫秒 → 维持索引侧的结论
        assert!(!ledger_supersedes_moderation(
            Some(&rejected),
            &json!({ "submittedAt": moderated_ms })
        ));
        assert!(!ledger_supersedes_moderation(
            Some(&rejected),
            &json!({ "submittedAt": moderated_ms - 1 })
        ));
        // 老台账没记 submittedAt、索引没记 moderatedAt → 不翻，宁可显示成已驳回
        assert!(!ledger_supersedes_moderation(Some(&rejected), &json!({})));
        assert!(!ledger_supersedes_moderation(
            Some(&json!({ "status": "rejected" })),
            &json!({ "submittedAt": moderated_ms + 1 })
        ));
        // 只对驳回 / 下架生效：在架、审核中、草稿都不受影响
        for status in ["listed", "submitted", "draft", "local", "update-pending"] {
            assert!(!ledger_supersedes_moderation(
                Some(&json!({ "status": status, "moderatedAt": "2026-09-29T05:33:15.776Z" })),
                &json!({ "submittedAt": moderated_ms + 1 })
            ));
        }
        assert!(!ledger_supersedes_moderation(
            None,
            &json!({ "submittedAt": moderated_ms + 1 })
        ));
    }

    /// 审核 PR 已经走完、可本地扫描 / 索引 / 审核记录都给不出结论时，台账不能一直说
    /// 「审核中」（2026-10-01 报障：modceshi 在审核台删了、本地也删了，列表还是审核中）。
    #[test]
    fn ledger_status_settles_on_the_review_pr_state() {
        // 审核台删掉（收录被撤）：PR 合并过、市场上又没这条 → 已下架
        assert_eq!(ledger_status("", true, false, "merged", false), "delisted");
        // PR 关闭且没合并 → 已驳回
        assert_eq!(ledger_status("", true, false, "closed", false), "rejected");
        // 还在审 / 状态没确认 → 维持审核中
        assert_eq!(ledger_status("", true, false, "open", false), "submitted");
        assert_eq!(ledger_status("", true, false, "", false), "submitted");
        // 没交过就是草稿
        assert_eq!(ledger_status("", false, false, "merged", false), "draft");
        // 本地目录还在（local）同样按 PR 状态收口：本地留着文件夹不等于还在市场上
        assert_eq!(
            ledger_status("local", true, false, "merged", false),
            "delisted"
        );
        // 索引 / 审核记录已有结论时一律以它为准
        for status in [
            "listed",
            "delisted",
            "rejected",
            "update-pending",
            "submitted",
        ] {
            assert_eq!(ledger_status(status, true, false, "merged", false), status);
        }
        // 重投优先：索引侧那条旧结论已经作废
        assert_eq!(
            ledger_status("delisted", true, true, "merged", false),
            "submitted"
        );
        /*
         * 升级投稿：索引里还挂着上一版（已上架 / 可更新），台账这一版比它新 → 审核中。
         * 2026-10-19 报障：升级 PR 都开了，启动器里却只显示「已上架」。
         */
        for status in ["listed", "update-pending"] {
            assert_eq!(
                ledger_status(status, true, false, "open", true),
                "submitted"
            );
            // 版本没超过索引（同一版重投 / 索引已收录）→ 仍以索引结论为准
            assert_eq!(ledger_status(status, true, false, "open", false), status);
        }
    }

    #[test]
    fn satisfies_evejs_honours_wildcards() {
        let entry = json!({ "evejsVersions": ["0.12.x", "0.11.3"] });
        assert!(satisfies_evejs(&entry, "0.12.8"));
        assert!(satisfies_evejs(&entry, "0.11.3"));
        assert!(!satisfies_evejs(&entry, "0.13.0"));
        // 没声明 / 本机版本为空 → 一律放行
        assert!(satisfies_evejs(&json!({}), "0.12.8"));
        assert!(satisfies_evejs(&entry, ""));
    }

    #[test]
    fn satisfies_evejs_handles_date_style_versions() {
        // 服务端 0.5.0 起改用「日期.构建号」：261018.1 = 2026-10-18 的第 1 次构建
        let wildcard = json!({ "evejsVersions": ["261018.x"] });
        assert!(satisfies_evejs(&wildcard, "261018.1"));
        assert!(satisfies_evejs(&wildcard, "261018.9"));
        assert!(!satisfies_evejs(&wildcard, "261019.1"));

        // 写死某一天的某个构建：同一天的其它构建照样放行（面对的是同一份服务端）
        let exact = json!({ "evejsVersions": ["261018.1"] });
        assert!(satisfies_evejs(&exact, "261018.2"));
        assert!(!satisfies_evejs(&exact, "261019.1"));

        // 老格式声明的模组装到日期版本的服务端上：确实不兼容（卡片会打「不支持」）
        let legacy = json!({ "evejsVersions": ["0.12.9"] });
        assert!(!satisfies_evejs(&legacy, "261018.1"));
    }

    #[test]
    fn satisfies_evejs_allows_patch_forward_compatibility() {
        // 索引里的模组普遍只声明发布时的补丁号（0.12.8），服务端升到 0.12.9 不该把市场清空
        let entry = json!({ "evejsVersions": ["0.12.8"] });
        assert!(satisfies_evejs(&entry, "0.12.9"));
        assert!(satisfies_evejs(&entry, "0.12.8"));
        // 本机比声明更旧不放行：旧服务端跑新模组不在「补丁兼容」的语义里
        assert!(!satisfies_evejs(&entry, "0.12.7"));
        // minor / major 仍然拦住 —— 那才是 0.12.x / 0.13.x 通配的用武之地
        assert!(!satisfies_evejs(&entry, "0.13.0"));
        assert!(!satisfies_evejs(&entry, "1.0.0"));
        // 带预发布标记的只能精确命中，不参与补丁兼容
        let rc = json!({ "evejsVersions": ["0.12.8-rc.1"] });
        assert!(satisfies_evejs(&rc, "0.12.8-rc.1"));
        assert!(!satisfies_evejs(&rc, "0.12.9"));
    }

    #[test]
    fn find_updates_skips_delisted_and_same_version() {
        let index = json!({
            "mods": [
                { "id": "old", "version": "2.0.0" },
                { "id": "same", "version": "1.0.0" },
                { "id": "gone", "version": "9.9.9", "delisted": true },
            ]
        });
        let local = vec![
            record("old", "1.0.0", "Old Mod"),
            record("same", "1.0.0", "Same Mod"),
            record("gone", "1.0.0", "Gone Mod"),
        ];
        let updates = find_updates(&local, &index);
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0]["id"], "old");
        assert_eq!(updates[0]["displayName"], "Old Mod");
        assert_eq!(updates[0]["localVersion"], "1.0.0");
        assert_eq!(updates[0]["remoteVersion"], "2.0.0");
    }

    fn record(id: &str, version: &str, display_name: &str) -> scan::ModRecord {
        let mut record = scan::read_mod_dir(id, Path::new("E:\\__missing__"));
        record.id = id.to_string();
        record.version = version.to_string();
        record.display_name = display_name.to_string();
        record
    }

    /// 本地清单优先：作者刚在「编辑信息」里改过分类 / 名字，界面必须立刻反映，
    /// 不能被索引缓存（市场快照）盖回去。
    ///
    /// 2026-10-23 报障：改了分类，启动器里还是显示旧的。根因是这一路按「索引优先」取值，
    /// 而索引要等下一次上架 / 重建才更新。`version` 早就是本地优先，`displayName` / `category`
    /// 当时漏了 —— 这条测试把它们钉住。
    #[test]
    fn local_manifest_wins_over_the_index_snapshot() {
        let runtime = temp_runtime("local-wins");
        // 先把本机身份**落盘**（`get_state` 会写 author.json）。
        // 只调 `ensure_identity_at` 不够：那个只是内存里有，而 `list_my_mods` 走的是
        // `read_identity_at`（读盘），读不到就直接返回空列表 —— 这条踩过一次。
        crate::author::get_state(&runtime);
        let identity = crate::author::read_identity_at(&runtime).expect("应有本机身份");
        let repo = std::env::temp_dir().join(format!(
            "evejs-registry-repo-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let dir = repo.join("mods").join("demo");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(scan::MANIFEST_NAME),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 3,
                "id": "demo",
                "displayName": "新名字",
                "version": "1.0.0",
                "kind": "loader",
                "restart": "none",
                "activation": { "strategy": "loader_rename" },
                "category": "经济",
                "author": {
                    "id": identity.id,
                    "name": identity.name,
                    "keyId": identity.key_id,
                    "publicKey": identity.public_key,
                },
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(dir.join("loader.js"), "// demo").unwrap();
        // 夹具必须先能过扫描器，否则下面测的就不是合并顺序了
        let scanned = scan::read_mod_dir("demo", &dir);
        assert!(scanned.valid, "夹具清单应该合法：{}", scanned.error);

        // 索引缓存里是那份**旧**的市场快照
        let key = sign::generate_signing_key().expect("应能生成密钥");
        let key_id = sign::key_id_of(&key);
        let public_key = sign::public_key_base64(&key);
        sign::trust_public_key(&key_id, &public_key);
        let mut index = json!({
            "schemaVersion": 1,
            "mods": [{
                "id": "demo",
                "version": "1.0.0",
                "displayName": "旧名字",
                "category": "玩法",
                "author": { "id": identity.id, "keyId": key_id, "publicKey": public_key },
            }]
        });
        index["signature"] = json!({
            "alg": "ed25519",
            "keyId": key_id,
            "sig": sign::sign_manifest(&index, &key),
        });
        write_cache(&runtime, &index);

        let listing = list_my_mods(&repo, &runtime);
        assert_eq!(listing["ok"], json!(true), "list_my_mods 应成功：{listing}");
        let found = listing["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == json!("demo"));
        assert!(found.is_some(), "本地模组应出现在「我创建的」里：{listing}");
        let item = found.unwrap();
        assert_eq!(
            item["displayName"],
            json!("新名字"),
            "本地名字应赢过索引快照"
        );
        assert_eq!(item["category"], json!("经济"), "本地分类应赢过索引快照");
        // 市场侧的状态字段仍然由索引提供
        assert_eq!(item["status"], json!("listed"));

        let _ = std::fs::remove_dir_all(&runtime.root);
        let _ = std::fs::remove_dir_all(&repo);
    }
    #[test]
    fn cache_without_signature_is_ignored() {
        let runtime = temp_runtime("unsigned");
        write_cache(&runtime, &json!({ "schemaVersion": 1, "mods": [] }));
        // 索引必须由维护者签名，没签名就当没有（否则任何人都能伪造下载地址）
        assert!(read_index_cache(&runtime).is_none());
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    #[test]
    fn signed_cache_is_trusted_and_triggers_author_registration() {
        let runtime = temp_runtime("signed");
        let key = sign::generate_signing_key().expect("应能生成密钥");
        let key_id = sign::key_id_of(&key);
        let public_key = sign::public_key_base64(&key);
        sign::trust_public_key(&key_id, &public_key);

        let mut index = json!({
            "schemaVersion": 1,
            "mods": [
                { "id": "demo", "version": "1.1.0", "author": { "id": "au-x", "keyId": key_id, "publicKey": public_key } }
            ]
        });
        let signature = sign::sign_manifest(&index, &key);
        index["signature"] = json!({ "alg": "ed25519", "keyId": key_id, "sig": signature });
        write_cache(&runtime, &index);

        let cached = read_index_cache(&runtime).expect("签名缓存应通过校验");
        assert_eq!(cached["mods"][0]["id"], "demo");
        // 验签通过后作者公钥会被注入信任表（否则模组自己的签名校验认不出作者）
        assert!(sign::trusted_key_ids().contains(&key_id));

        // 改一个字节 → 缓存立刻失效，而且当场删掉：留着下次还会被端出来
        let mut tampered = cached.clone();
        tampered["mods"][0]["version"] = json!("9.9.9");
        write_cache(&runtime, &tampered);
        assert!(read_index_cache(&runtime).is_none());
        assert!(!cache_path(&runtime).exists(), "验不过的缓存要删掉");
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    #[test]
    fn cache_with_a_foreign_signature_is_dropped_before_it_can_vouch_for_authors() {
        let runtime = temp_runtime("foreign-cache");
        // 签名不是我们认的那把（演练 / 自建源，或本地被人改过）
        let mut index = json!({
            "schemaVersion": 1,
            "mods": [{ "id": "evil", "version": "9.9.9", "author": { "id": "au-x", "keyId": "deadbeef", "publicKey": "AAAA" } }],
        });
        index["signature"] = json!({ "alg": "ed25519", "keyId": "someone-else", "sig": "AAAA" });
        write_cache(&runtime, &index);

        assert!(
            read_cache(&runtime).is_none(),
            "未验签的缓存不能进读缓存这一层"
        );
        assert!(read_index_cache(&runtime).is_none());
        assert!(
            !sign::trusted_key_ids().contains(&"deadbeef".to_string()),
            "未验签的索引绝不能把作者公钥注入信任表"
        );
        assert!(!cache_path(&runtime).exists(), "验不过的缓存要当场删掉");
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    /// 镜像地址必须带 `docs/`：Pages 从仓库 docs/ 发布（地址不带），jsDelivr 直接读仓库
    /// 文件（必须带）。少这段前缀就是 404 —— 2026-09-28 实测那条备用镜像一直 404，
    /// 于是 Pages 不通时只能吃旧缓存，表现出来就是「模组市场不同步」。
    #[test]
    fn default_index_urls_point_at_the_jsdelivr_docs_path() {
        assert_eq!(
            DEFAULT_INDEX_URLS[0],
            "https://diguo520.github.io/EVEjs-mods/mod-index.json"
        );
        assert_eq!(
            DEFAULT_INDEX_URLS[1],
            "https://cdn.jsdelivr.net/gh/diguo520/EVEjs-mods@main/docs/mod-index.json"
        );
    }

    #[test]
    fn index_urls_fall_back_to_defaults_and_respect_settings() {
        let runtime = temp_runtime("urls");
        assert_eq!(index_urls(&runtime), DEFAULT_INDEX_URLS.to_vec());

        crate::config::write_settings(
            &runtime.settings_file(),
            json!({ "modIndexUrls": ["ftp://nope", "https://mirror.example/mod-index.json"] })
                .as_object()
                .unwrap(),
        );
        assert_eq!(
            index_urls(&runtime),
            vec!["https://mirror.example/mod-index.json".to_string()]
        );
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    /// 分片拼接：按顺序首尾相接 → 整包 sha256 对得上 → 分片删掉。
    /// 这条被测的是**真磁盘 I/O**，不是纯函数：分片读错/顺序错都会在这里露出来。
    #[test]
    fn join_parts_merges_in_order_and_discards() {
        let dir = std::env::temp_dir().join(format!("evejs-join-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let part1 = dir.join("a.zip.part001");
        let part2 = dir.join("a.zip.part002");
        std::fs::write(&part1, b"hello ").unwrap();
        std::fs::write(&part2, b"world").unwrap();
        let expect = dir.join("expect.bin");
        std::fs::write(&expect, b"hello world").unwrap();
        let (want, _) = pkg::sha256_file(&expect).unwrap();

        let dest = dir.join("a.zip");
        join_parts(&[part1.clone(), part2.clone()], &dest, &want).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"hello world");

        discard_parts(&[part1.clone(), part2.clone()], None);
        assert!(!part1.exists() && !part2.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 整包 sha256 对不上必须报错（调用方据此清场），绝不能把废包交给安装流程。
    #[test]
    fn join_parts_rejects_a_wrong_whole_hash() {
        let dir = std::env::temp_dir().join(format!("evejs-join-bad-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let part1 = dir.join("a.zip.part001");
        let part2 = dir.join("a.zip.part002");
        std::fs::write(&part1, b"hello ").unwrap();
        std::fs::write(&part2, b"world").unwrap();
        let dest = dir.join("a.zip");
        let wrong = "f".repeat(64);

        let err = join_parts(&[part1.clone(), part2.clone()], &dest, &wrong).unwrap_err();
        assert!(err.contains("不匹配"), "{err}");
        // 失败清场由调用方做：分片与那条半成品整包一起删
        discard_parts(&[part1.clone(), part2.clone()], Some(&dest));
        assert!(!dest.exists() && !part1.exists() && !part2.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// L2：作者可控的 id/version 不能带着 `../` 或反斜杠进路径
    #[test]
    fn package_name_never_carries_path_separators() {
        let name = safe_package_name("../../etc/passwd", "1.0.0");
        assert!(!name.contains('/'), "不能有正斜杠");
        assert!(!name.contains('\\'), "不能有反斜杠");
        assert!(name.ends_with("-1.0.0"), "版本要保留");
        assert_eq!(safe_package_name("", ""), "mod-0");
    }

    /// 分片清单只认 https（或本机回环）；一片都不剩就当没有分片清单。
    #[test]
    fn parts_of_requires_secure_urls() {
        let entry = json!({
            "downloadParts": { "total": 2, "parts": [
                { "url": "https://example.com/a.zip.001", "sizeBytes": 10, "sha256": "aa" },
                { "url": "https://example.com/a.zip.002", "sizeBytes": 10, "sha256": "bb" }
            ] }
        });
        assert_eq!(parts_of(&entry).map(|parts| parts.len()), Some(2));

        // 非 https 的那片被丢掉；全被丢掉就等于没有分片清单
        let mixed = json!({
            "downloadParts": { "parts": [
                { "url": "http://example.com/a.zip.001" },
                { "url": "https://example.com/a.zip.002" }
            ] }
        });
        assert_eq!(parts_of(&mixed).map(|parts| parts.len()), Some(1));
        let none = json!({ "downloadParts": { "parts": [ { "url": "ftp://a/b" } ] } });
        assert!(parts_of(&none).is_none());
        assert!(parts_of(&json!({})).is_none());
    }

    #[test]
    fn part_sources_use_priority_and_legacy_url_fallback() {
        let legacy = json!({
            "url": "https://legacy.example/a.zip.001",
            "mirror": "旧源"
        });
        let legacy_sources = part_sources(&legacy);
        assert_eq!(legacy_sources.len(), 1);
        assert_eq!(
            legacy_sources[0]["url"],
            json!("https://legacy.example/a.zip.001")
        );
        assert_eq!(legacy_sources[0]["mirror"], json!("旧源"));

        let multi = json!({
            "url": "https://legacy.example/a.zip.001",
            "urls": [
                { "url": "https://slow.example/a.zip.001", "priority": 5, "mirror": "C" },
                { "url": "https://fast.example/a.zip.001", "priority": 1, "mirror": "A" },
                { "url": "http://insecure.example/a.zip.001", "priority": 0 },
                { "url": "https://mid.example/a.zip.001", "priority": 2, "mirror": "B" }
            ]
        });
        let sources = part_sources(&multi);
        let urls: Vec<&str> = sources
            .iter()
            .filter_map(|source| source.get("url").and_then(Value::as_str))
            .collect();
        assert_eq!(
            urls,
            vec![
                "https://fast.example/a.zip.001",
                "https://mid.example/a.zip.001",
                "https://slow.example/a.zip.001",
            ]
        );
        assert_eq!(sources[0]["mirror"], json!("A"));

        let missing_priority = json!({
            "urls": [
                { "url": "https://last.example/p" },
                { "url": "https://first.example/p", "priority": 1 }
            ]
        });
        let fallback_sources = part_sources(&missing_priority);
        let urls: Vec<&str> = fallback_sources
            .iter()
            .filter_map(|source| source.get("url").and_then(Value::as_str))
            .collect();
        assert_eq!(
            urls,
            vec!["https://first.example/p", "https://last.example/p"]
        );

        // 新字段没有可用 https 来源时回退旧 url；两者都不安全则没有来源
        let fallback = json!({
            "url": "https://legacy.example/p",
            "urls": [{ "url": "http://bad.example/p" }]
        });
        assert_eq!(
            part_sources(&fallback)[0]["url"],
            json!("https://legacy.example/p")
        );
        assert!(part_sources(&json!({ "url": "http://bad.example/p" })).is_empty());
    }

    #[test]
    fn github_only_source_gets_mirror_candidate_when_hash_present() {
        let mut sources = vec![json!({
            "mirror": "github",
            "priority": 1,
            "url": "https://github.com/o/r/releases/download/v1/a.zip"
        })];
        add_mirror_candidates(&mut sources, "abc123");
        assert_eq!(sources.len(), 2);
        assert_eq!(sources[1]["mirror"], json!("ghfast.top"));
        assert_eq!(
            sources[1]["url"],
            json!("https://ghfast.top/https://github.com/o/r/releases/download/v1/a.zip")
        );
    }

    #[test]
    fn mirror_candidates_require_a_hash_and_skip_non_github_urls() {
        let mut unhashed = vec![json!({
            "mirror": "github",
            "url": "https://github.com/o/r/releases/download/v1/a.zip"
        })];
        add_mirror_candidates(&mut unhashed, "");
        assert_eq!(unhashed.len(), 1);

        let mut custom = vec![json!({
            "mirror": "作者站",
            "url": "https://cdn.example/a.zip"
        })];
        add_mirror_candidates(&mut custom, "abc123");
        assert_eq!(custom.len(), 1);
    }

    #[test]
    fn parts_of_accepts_multi_source_urls_and_legacy_url() {
        let entry = json!({
            "downloadParts": { "parts": [
                {
                    "urls": [
                        { "url": "https://b.example/p1", "priority": 2 },
                        { "url": "https://a.example/p1", "priority": 1, "mirror": "A" }
                    ],
                    "sha256": "aa"
                },
                { "url": "https://legacy.example/p2", "sha256": "bb" },
                { "urls": [{ "url": "http://insecure.example/p3" }] }
            ] }
        });
        let parts = parts_of(&entry).expect("两片可用");
        assert_eq!(parts.len(), 2);
        assert_eq!(part_sources(&parts[0])[0]["mirror"], json!("A"));
        assert_eq!(
            part_sources(&parts[1])[0]["url"],
            json!("https://legacy.example/p2")
        );
    }

    /// F1 回归（2026-10-28）：`clear_cancel(id)` 必须排在分片分支**之前**。
    ///
    /// 分片包在 `parts_of` 判断处 early-return 进 `download_parts`；那时若还没清标志，
    /// 取消过一次的 id 就永远清不掉（进程级 static），第一片秒失败且只能重启恢复。
    #[test]
    fn clear_cancel_runs_before_the_parts_branch() {
        let source = include_str!("registry.rs");
        let clear = source
            .find("clear_cancel(id);")
            .expect("应当有 clear_cancel(id) 调用");
        let parts = source
            .find("if let Some(parts) = parts_of(entry)")
            .expect("应当有分片分支");
        assert!(clear < parts, "clear_cancel 必须排在分片分支之前（F1）");
    }

    /// 取消标志的生命周期：取消时记下、新一轮开始前清掉
    #[test]
    fn cancel_flag_is_set_then_cleared() {
        cancel_download("demo-mod");
        assert!(is_download_cancelled("demo-mod"), "取消后应当被记下");
        clear_cancel("demo-mod");
        assert!(
            !is_download_cancelled("demo-mod"),
            "新一轮开始前必须清掉旧标志"
        );
    }

    #[test]
    fn download_entry_rejects_entries_without_usable_urls() {
        let runtime = temp_runtime("download");
        // 只有 http（非 https）→ 直接拒绝，不发请求
        let entry = json!({ "id": "demo", "version": "1.0.0", "downloadUrls": [{ "mirror": "x", "url": "http://example.com/a.zip" }] });
        let result = download_entry(&entry, &runtime, |_| {});
        assert_eq!(result["ok"], false);
        assert!(result["reason"]
            .as_str()
            .unwrap()
            .contains("没有可用的下载地址"));
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    fn sample_payload(len: usize) -> Vec<u8> {
        (0..len).map(|index| (index % 251) as u8).collect()
    }

    fn entry_with_urls(id: &str, sha: &str, size: usize, urls: Vec<(&str, String)>) -> Value {
        let download_urls: Vec<Value> = urls
            .into_iter()
            .enumerate()
            .map(|(index, (mirror, url))| {
                json!({
                    "mirror": mirror,
                    "url": url,
                    "priority": index as i64 + 1
                })
            })
            .collect();
        json!({
            "id": id,
            "version": "1.0.0",
            "sha256": sha,
            "sizeBytes": size,
            "downloadUrls": download_urls
        })
    }

    #[test]
    fn download_entry_switches_to_next_source_and_resumes_with_hash() {
        let payload = sample_payload(4096);
        let sha = pkg::sha256_hex(&payload);
        let first_body = payload.clone();
        let first = TestServer::start(move |_| Reply::Payload {
            body: first_body.clone(),
            honor_range: true,
            truncate_after: Some(1000),
        });
        let second_body = payload.clone();
        let second = TestServer::start(move |_| Reply::Payload {
            body: second_body.clone(),
            honor_range: true,
            truncate_after: None,
        });
        let entry = entry_with_urls(
            "multi-resume",
            &sha,
            payload.len(),
            vec![("A", first.url("/pkg.zip")), ("B", second.url("/pkg.zip"))],
        );
        let runtime = temp_runtime("multi-resume");

        let result = download_entry(&entry, &runtime, |_| {});
        assert_eq!(result["ok"], json!(true), "{result}");
        let zip_path = PathBuf::from(result["zipPath"].as_str().unwrap_or_default());
        assert_eq!(std::fs::read(&zip_path).unwrap(), payload);
        let second_ranges = second.ranges();
        assert_eq!(
            second_ranges.len(),
            1,
            "第二源应一次续传完成：{second_ranges:?}"
        );
        assert!(
            second_ranges[0]
                .as_deref()
                .unwrap_or_default()
                .contains("bytes=1000-"),
            "第二源必须从第一源留下的断点续传：{second_ranges:?}"
        );
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    #[test]
    fn download_entry_restarts_from_zero_when_mirror_ignores_range() {
        let payload = sample_payload(4096);
        let sha = pkg::sha256_hex(&payload);
        let first_body = payload.clone();
        let first = TestServer::start(move |_| Reply::Payload {
            body: first_body.clone(),
            honor_range: true,
            truncate_after: Some(1200),
        });
        let second_body = payload.clone();
        let second = TestServer::start(move |_| Reply::Payload {
            body: second_body.clone(),
            honor_range: false,
            truncate_after: None,
        });
        let entry = entry_with_urls(
            "multi-ignore-range",
            &sha,
            payload.len(),
            vec![("A", first.url("/pkg.zip")), ("B", second.url("/pkg.zip"))],
        );
        let runtime = temp_runtime("multi-ignore-range");

        let result = download_entry(&entry, &runtime, |_| {});
        assert_eq!(result["ok"], json!(true), "{result}");
        let zip_path = PathBuf::from(result["zipPath"].as_str().unwrap_or_default());
        assert_eq!(
            std::fs::read(&zip_path).unwrap(),
            payload,
            "镜像回 200 时必须从零重写，不能把旧残片拼在前面"
        );
        let second_ranges = second.ranges();
        assert!(
            second_ranges[0]
                .as_deref()
                .unwrap_or_default()
                .contains("bytes=1200-"),
            "客户端仍按断点请求了 Range：{second_ranges:?}"
        );
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    #[test]
    fn download_entry_switches_source_after_sha_mismatch() {
        let good = sample_payload(4096);
        let bad = vec![0x5Au8; 4096];
        let sha = pkg::sha256_hex(&good);
        let bad_body = bad.clone();
        let first = TestServer::start(move |_| Reply::Payload {
            body: bad_body.clone(),
            honor_range: true,
            truncate_after: None,
        });
        let good_body = good.clone();
        let second = TestServer::start(move |_| Reply::Payload {
            body: good_body.clone(),
            honor_range: true,
            truncate_after: None,
        });
        let entry = entry_with_urls(
            "multi-hash",
            &sha,
            good.len(),
            vec![("A", first.url("/pkg.zip")), ("B", second.url("/pkg.zip"))],
        );
        let runtime = temp_runtime("multi-hash");

        let result = download_entry(&entry, &runtime, |_| {});
        assert_eq!(result["ok"], json!(true), "{result}");
        let zip_path = PathBuf::from(result["zipPath"].as_str().unwrap_or_default());
        assert_eq!(std::fs::read(&zip_path).unwrap(), good);
        assert_eq!(first.ranges().len(), 1);
        let second_ranges = second.ranges();
        assert!(
            second_ranges[0]
                .as_deref()
                .unwrap_or_default()
                .contains("bytes=0-"),
            "坏包已删，下一源必须从零开始：{second_ranges:?}"
        );
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    #[test]
    fn download_entry_cancel_does_not_try_next_source() {
        let payload = sample_payload(128 * 1024);
        let sha = pkg::sha256_hex(&payload);
        let first_body = payload.clone();
        let first = TestServer::start(move |_| Reply::Payload {
            body: first_body.clone(),
            honor_range: true,
            truncate_after: None,
        });
        let second_body = payload.clone();
        let second = TestServer::start(move |_| Reply::Payload {
            body: second_body.clone(),
            honor_range: true,
            truncate_after: None,
        });
        let entry = entry_with_urls(
            "multi-cancel",
            &sha,
            payload.len(),
            vec![("A", first.url("/pkg.zip")), ("B", second.url("/pkg.zip"))],
        );
        let runtime = temp_runtime("multi-cancel");

        let mut cancelled = false;
        let result = download_entry(&entry, &runtime, |_| {
            if !cancelled {
                cancelled = true;
                cancel_download("multi-cancel");
            }
        });
        assert_eq!(result["ok"], json!(false), "{result}");
        assert_eq!(result["reason"], json!("已取消下载"));
        assert!(
            second.ranges().is_empty(),
            "用户取消后不应继续尝试下一个来源"
        );
        clear_cancel("multi-cancel");
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    #[test]
    fn download_entry_without_hash_clears_partial_across_sources() {
        let payload = sample_payload(4096);
        let first_body = payload.clone();
        let first = TestServer::start(move |index| Reply::Payload {
            body: first_body.clone(),
            honor_range: true,
            truncate_after: if index == 0 { Some(700) } else { None },
        });
        let second_body = payload.clone();
        let second = TestServer::start(move |_| Reply::Payload {
            body: second_body.clone(),
            honor_range: true,
            truncate_after: Some(900),
        });
        let entry = entry_with_urls(
            "multi-nohash",
            "",
            payload.len(),
            vec![("A", first.url("/pkg.zip")), ("B", second.url("/pkg.zip"))],
        );
        let runtime = temp_runtime("multi-nohash");
        let dest = runtime.temp.join("market").join(format!(
            "{}.zip",
            safe_package_name("multi-nohash", "1.0.0")
        ));

        let first_round = download_entry(&entry, &runtime, |_| {});
        assert_eq!(first_round["ok"], json!(false), "{first_round}");
        assert!(!dest.exists(), "无摘要多源全失败后必须清掉残片");
        let second_ranges = second.ranges();
        assert!(
            second_ranges[0]
                .as_deref()
                .unwrap_or_default()
                .contains("bytes=0-"),
            "空摘要不能把源 0 的残片喂给源 1：{second_ranges:?}"
        );

        let second_round = download_entry(&entry, &runtime, |_| {});
        assert_eq!(second_round["ok"], json!(true), "{second_round}");
        let zip_path = PathBuf::from(second_round["zipPath"].as_str().unwrap_or_default());
        assert_eq!(std::fs::read(&zip_path).unwrap(), payload);
        let first_ranges = first.ranges();
        assert_eq!(first_ranges.len(), 2, "{first_ranges:?}");
        assert!(
            first_ranges[1]
                .as_deref()
                .unwrap_or_default()
                .contains("bytes=0-"),
            "下一轮必须从零开始，不能接着源 1 的残片续传：{first_ranges:?}"
        );
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    #[test]
    fn download_entry_keeps_partial_for_resume_when_hash_is_present() {
        let payload = sample_payload(4096);
        let sha = pkg::sha256_hex(&payload);
        let first_body = payload.clone();
        let first = TestServer::start(move |_| Reply::Payload {
            body: first_body.clone(),
            honor_range: true,
            truncate_after: Some(600),
        });
        let second = TestServer::start(|_| Reply::Raw {
            status: 500,
            body: Vec::new(),
        });
        let entry = entry_with_urls(
            "multi-keep",
            &sha,
            payload.len(),
            vec![("A", first.url("/pkg.zip")), ("B", second.url("/pkg.zip"))],
        );
        let runtime = temp_runtime("multi-keep");
        let dest = runtime
            .temp
            .join("market")
            .join(format!("{}.zip", safe_package_name("multi-keep", "1.0.0")));

        let result = download_entry(&entry, &runtime, |_| {});
        assert_eq!(result["ok"], json!(false), "{result}");
        let metadata = std::fs::metadata(&dest).expect("有 sha 时残片应保留用于续传");
        assert_eq!(metadata.len(), 600);
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    #[test]
    fn download_parts_switches_source_and_resumes_with_part_hash() {
        let payload = sample_payload(3072);
        let sha = pkg::sha256_hex(&payload);
        let first_body = payload.clone();
        let first = TestServer::start(move |_| Reply::Payload {
            body: first_body.clone(),
            honor_range: true,
            truncate_after: Some(800),
        });
        let second_body = payload.clone();
        let second = TestServer::start(move |_| Reply::Payload {
            body: second_body.clone(),
            honor_range: true,
            truncate_after: None,
        });
        let entry = json!({
            "id": "parts-resume",
            "version": "1.0.0",
            "sha256": sha,
            "downloadParts": {
                "parts": [{
                    "urls": [
                        { "url": first.url("/pkg.part1"), "priority": 1, "mirror": "A" },
                        { "url": second.url("/pkg.part1"), "priority": 2, "mirror": "B" }
                    ],
                    "sha256": sha,
                    "sizeBytes": payload.len()
                }]
            }
        });
        let runtime = temp_runtime("parts-resume");

        let result = download_entry(&entry, &runtime, |_| {});
        assert_eq!(result["ok"], json!(true), "{result}");
        let zip_path = PathBuf::from(result["zipPath"].as_str().unwrap_or_default());
        assert_eq!(std::fs::read(&zip_path).unwrap(), payload);
        let second_ranges = second.ranges();
        assert!(
            second_ranges[0]
                .as_deref()
                .unwrap_or_default()
                .contains("bytes=800-"),
            "分片第二个来源应从断点续传：{second_ranges:?}"
        );
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    #[test]
    fn download_parts_clears_partial_without_hash_after_all_sources_fail() {
        let payload = sample_payload(2048);
        let first_body = payload.clone();
        let first = TestServer::start(move |_| Reply::Payload {
            body: first_body.clone(),
            honor_range: true,
            truncate_after: Some(500),
        });
        let second_body = payload.clone();
        let second = TestServer::start(move |_| Reply::Payload {
            body: second_body.clone(),
            honor_range: true,
            truncate_after: Some(700),
        });
        let entry = json!({
            "id": "parts-nohash",
            "version": "1.0.0",
            "downloadParts": {
                "parts": [{
                    "urls": [
                        { "url": first.url("/pkg.part1"), "priority": 1, "mirror": "A" },
                        { "url": second.url("/pkg.part1"), "priority": 2, "mirror": "B" }
                    ]
                }]
            }
        });
        let runtime = temp_runtime("parts-nohash");
        let dest = runtime.temp.join("market").join(format!(
            "{}.zip",
            safe_package_name("parts-nohash", "1.0.0")
        ));
        let part_path = dest.with_file_name(format!(
            "{}.part001",
            dest.file_name().unwrap_or_default().to_string_lossy()
        ));

        let result = download_entry(&entry, &runtime, |_| {});
        assert_eq!(result["ok"], json!(false), "{result}");
        assert!(!part_path.exists(), "无摘要分片全失败后也必须清掉残片");
        let second_ranges = second.ranges();
        assert!(
            second_ranges[0]
                .as_deref()
                .unwrap_or_default()
                .contains("bytes=0-"),
            "空摘要分片不能跨源续传：{second_ranges:?}"
        );
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    #[test]
    fn download_parts_without_digest_clears_previous_parts_when_later_part_fails() {
        let first_payload = sample_payload(1024);
        let second_payload = sample_payload(1024);
        let first_body = first_payload.clone();
        let first = TestServer::start(move |_| Reply::Payload {
            body: first_body.clone(),
            honor_range: true,
            truncate_after: None,
        });
        let second_a_body = second_payload.clone();
        let second_a = TestServer::start(move |_| Reply::Payload {
            body: second_a_body.clone(),
            honor_range: true,
            truncate_after: Some(400),
        });
        let second_b_body = second_payload.clone();
        let second_b = TestServer::start(move |_| Reply::Payload {
            body: second_b_body.clone(),
            honor_range: true,
            truncate_after: Some(400),
        });
        let entry = json!({
            "id": "parts-two-nohash",
            "version": "1.0.0",
            "downloadParts": {
                "parts": [
                    {
                        "urls": [{ "url": first.url("/pkg.part1"), "priority": 1, "mirror": "A" }],
                        "sizeBytes": first_payload.len()
                    },
                    {
                        "urls": [
                            { "url": second_a.url("/pkg.part2"), "priority": 1, "mirror": "B" },
                            { "url": second_b.url("/pkg.part2"), "priority": 2, "mirror": "C" }
                        ],
                        "sizeBytes": second_payload.len()
                    }
                ]
            }
        });
        let runtime = temp_runtime("parts-two-nohash");
        let dest = runtime.temp.join("market").join(format!(
            "{}.zip",
            safe_package_name("parts-two-nohash", "1.0.0")
        ));
        let part1 = dest.with_file_name(format!(
            "{}.part001",
            dest.file_name().unwrap_or_default().to_string_lossy()
        ));
        let part2 = dest.with_file_name(format!(
            "{}.part002",
            dest.file_name().unwrap_or_default().to_string_lossy()
        ));

        let result = download_entry(&entry, &runtime, |_| {});
        assert_eq!(result["ok"], json!(false), "{result}");
        assert!(!part1.exists(), "后一片失败时前序第 1 片也必须清掉");
        assert!(!part2.exists(), "失败的第 2 片不能留下");
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    #[test]
    fn download_entry_without_hash_clears_stale_partial_before_multi_source_retry() {
        let payload = sample_payload(2048);
        let first_body = payload.clone();
        let first = TestServer::start(move |_| Reply::Payload {
            body: first_body.clone(),
            honor_range: true,
            truncate_after: None,
        });
        let second_body = payload.clone();
        let second = TestServer::start(move |_| Reply::Payload {
            body: second_body.clone(),
            honor_range: true,
            truncate_after: None,
        });
        let entry = entry_with_urls(
            "multi-stale",
            "",
            payload.len(),
            vec![("A", first.url("/pkg.zip")), ("B", second.url("/pkg.zip"))],
        );
        let runtime = temp_runtime("multi-stale");
        let dest = runtime
            .temp
            .join("market")
            .join(format!("{}.zip", safe_package_name("multi-stale", "1.0.0")));
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        std::fs::write(&dest, vec![0xAAu8; 500]).unwrap();

        let result = download_entry(&entry, &runtime, |_| {});
        assert_eq!(result["ok"], json!(true), "{result}");
        let zip_path = PathBuf::from(result["zipPath"].as_str().unwrap_or_default());
        assert_eq!(std::fs::read(&zip_path).unwrap(), payload);
        let ranges = first.ranges();
        assert!(
            ranges[0]
                .as_deref()
                .unwrap_or_default()
                .contains("bytes=0-"),
            "无摘要多源残片必须先清掉，不能把旧字节交给源 0：{ranges:?}"
        );
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    #[test]
    fn download_parts_without_hash_clears_stale_partials_before_multi_source_retry() {
        let first_payload = sample_payload(1024);
        let second_payload = sample_payload(1024);
        let first_a_body = first_payload.clone();
        let first_a = TestServer::start(move |_| Reply::Payload {
            body: first_a_body.clone(),
            honor_range: true,
            truncate_after: None,
        });
        let first_b_body = first_payload.clone();
        let first_b = TestServer::start(move |_| Reply::Payload {
            body: first_b_body.clone(),
            honor_range: true,
            truncate_after: None,
        });
        let second_a_body = second_payload.clone();
        let second_a = TestServer::start(move |_| Reply::Payload {
            body: second_a_body.clone(),
            honor_range: true,
            truncate_after: None,
        });
        let second_b_body = second_payload.clone();
        let second_b = TestServer::start(move |_| Reply::Payload {
            body: second_b_body.clone(),
            honor_range: true,
            truncate_after: None,
        });
        let entry = json!({
            "id": "parts-stale-nohash",
            "version": "1.0.0",
            "downloadParts": {
                "parts": [
                    {
                        "urls": [
                            { "url": first_a.url("/pkg.part1"), "priority": 1, "mirror": "A" },
                            { "url": first_b.url("/pkg.part1"), "priority": 2, "mirror": "B" }
                        ],
                        "sizeBytes": first_payload.len()
                    },
                    {
                        "urls": [
                            { "url": second_a.url("/pkg.part2"), "priority": 1, "mirror": "A" },
                            { "url": second_b.url("/pkg.part2"), "priority": 2, "mirror": "B" }
                        ],
                        "sizeBytes": second_payload.len()
                    }
                ]
            }
        });
        let runtime = temp_runtime("parts-stale-nohash");
        let dest = runtime.temp.join("market").join(format!(
            "{}.zip",
            safe_package_name("parts-stale-nohash", "1.0.0")
        ));
        let part1 = dest.with_file_name(format!(
            "{}.part001",
            dest.file_name().unwrap_or_default().to_string_lossy()
        ));
        let part2 = dest.with_file_name(format!(
            "{}.part002",
            dest.file_name().unwrap_or_default().to_string_lossy()
        ));
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        std::fs::write(&part1, vec![0xAAu8; 300]).unwrap();
        std::fs::write(&part2, vec![0xAAu8; 300]).unwrap();

        let result = download_entry(&entry, &runtime, |_| {});
        assert_eq!(result["ok"], json!(true), "{result}");
        let zip_path = PathBuf::from(result["zipPath"].as_str().unwrap_or_default());
        let mut expected = first_payload.clone();
        expected.extend_from_slice(&second_payload);
        assert_eq!(std::fs::read(&zip_path).unwrap(), expected);
        for ranges in [first_a.ranges(), second_a.ranges()] {
            assert!(
                ranges[0]
                    .as_deref()
                    .unwrap_or_default()
                    .contains("bytes=0-"),
                "无摘要分片残片必须先清掉，不能续传旧字节：{ranges:?}"
            );
        }
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    #[test]
    fn market_list_splits_delisted_and_incompatible_entries() {
        let runtime = temp_runtime("market");
        let repo = runtime.root.join("repo");
        let _ = std::fs::create_dir_all(&repo);
        let _ = std::fs::write(
            repo.join("package.json"),
            r#"{"name":"evejs","version":"0.12.8"}"#,
        );

        let key = sign::generate_signing_key().expect("应能生成密钥");
        let key_id = sign::key_id_of(&key);
        // 缓存这一层要验签，所以索引签名得来自一把受信任的钥匙
        sign::trust_public_key(&key_id, &sign::public_key_base64(&key));
        let mut index = json!({
            "schemaVersion": 1,
            "mods": [
                { "id": "ok", "version": "1.0.0", "displayName": "可用" },
                { "id": "new", "version": "1.0.0", "evejsVersions": ["0.13.x"] },
                { "id": "hidden", "version": "1.0.0", "delisted": true, "delistReason": { "zh": "违规" }, "moderatedBy": "k", "moderatedAt": "2026-01-01" }
            ]
        });
        let signature = sign::sign_manifest(&index, &key);
        index["signature"] = json!({ "alg": "ed25519", "keyId": key_id, "sig": signature });
        write_cache(&runtime, &index);

        // force=false 且缓存新鲜 → 不联网，直接吃缓存
        let market = market_list(&repo, &runtime, false);
        assert_eq!(market["ok"], true);
        assert_eq!(market["cached"], true);
        assert_eq!(market["evejsVersion"], "0.12.8");
        let ids: Vec<String> = market["mods"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap().to_string())
            .collect();
        // 不兼容的条目也留在列表里：界面要在卡片上打「不支持当前服务端」，
        // 而不是让它静默消失（服务端换版本号那阵子，市场会看着像空的）
        assert_eq!(ids, vec!["ok".to_string(), "new".to_string()]);
        assert_eq!(market["mods"][0]["evejsCompatible"], json!(true));
        assert_eq!(market["mods"][1]["evejsCompatible"], json!(false));
        assert_eq!(market["blocked"][0]["id"], "new");
        assert_eq!(market["blocked"][0]["evejsVersions"][0], "0.13.x");
        assert_eq!(market["delisted"][0]["id"], "hidden");
        assert_eq!(market["delisted"][0]["reason"]["zh"], "违规");
        assert_eq!(market["indexUrls"].as_array().unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(&runtime.root);
    }

    /// 索引里的审核原因两种形状都要认：纯字符串（老数据）与 `{ zh, en }`（控制台填的两栏）。
    /// 只填了一栏时另一边兜底 —— 界面按任意语言挑都不会是空的，理由才不会「不显示」。
    #[test]
    fn moderation_reason_flattens_both_shapes() {
        assert_eq!(
            moderation_reason(Some(&json!("违规"))),
            json!({ "zh": "违规", "en": "违规" })
        );
        assert_eq!(
            moderation_reason(Some(
                &json!({ "zh": "仓库不属于作者", "en": "not the author's repo" })
            )),
            json!({ "zh": "仓库不属于作者", "en": "not the author's repo" })
        );
        assert_eq!(
            moderation_reason(Some(&json!({ "zh": "违规" }))),
            json!({ "zh": "违规", "en": "违规" })
        );
        assert_eq!(
            moderation_reason(Some(&json!({ "en": "nope" }))),
            json!({ "zh": "nope", "en": "nope" })
        );
        assert_eq!(moderation_reason(Some(&json!("   "))), Value::Null);
        assert_eq!(moderation_reason(Some(&json!({}))), Value::Null);
        assert_eq!(moderation_reason(None), Value::Null);
    }

    /// 来源级审核记录（`kind=source`）只带仓库名，没有 mod id：必须能落回投稿台账里的那条，
    /// 否则「我创建的」会多出一条以仓库名命名的重复条目（2026-09-29 报障的根因之一）。
    #[test]
    fn ledger_match_maps_source_only_decisions_back_to_the_mod() {
        let ledger = vec![
            json!({ "id": "evejs-automining", "sourceRepo": "diguo520/evejs-mod-evejs-automining" }),
            json!({ "id": "evejs-modceshi", "sourceRepo": "diguo520/evejs-mod-evejs-modceshi" }),
        ];
        let hit = ledger_match_for(&ledger, "", "diguo520/evejs-mod-evejs-modceshi")
            .expect("应能按仓库名落回台账");
        assert_eq!(hit["id"], "evejs-modceshi");
        // 作者换过 owner：仓库（fork）名一致也算
        let hit = ledger_match_for(&ledger, "", "someone-else/evejs-mod-evejs-modceshi")
            .expect("fork 名一致也要认");
        assert_eq!(hit["id"], "evejs-modceshi");
        // 带 id 的记录（条目级决定）直接按 id 命中
        let hit = ledger_match_for(&ledger, "evejs-automining", "").expect("有 id 时按 id 命中");
        assert_eq!(hit["sourceRepo"], "diguo520/evejs-mod-evejs-automining");
        // 别人的仓库不该被认领
        assert!(ledger_match_for(&ledger, "", "someone-else/evejs-mod-someone-mod").is_none());
        assert!(ledger_match_for(&ledger, "", "").is_none());
    }
}
