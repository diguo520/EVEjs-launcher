//! 模组控制面板 v1：声明式表单 + CLI 侧车。
//!
//! 模组在 `evejs-launcher.mod.json` 里声明：
//!
//! ```json
//! "launcherPanel": {
//!   "title": "我的模组设置",
//!   "provider": "cli",
//!   "cli": "tools/launcher-panel.js",
//!   "protocol": 1,
//!   "permissions": ["read", "write-config"]
//! }
//! ```
//!
//! 启动器用现有侧车机制拉起该 Node 脚本，一行 JSON 请求进、一行 JSON 回。渲染层只拿到
//! 经过白名单校验的 schema 与值，**不能**指定命令、路径或端口。
//!
//! 安全边界：
//!   - 只有**签名可信**且声明了 `launcherPanel.provider=cli` 的模组才能开面板
//!     （`kind` 不限：`loader` 这类大模组也可以在注入游戏的同时带一个启动器控制面板）；
//!   - 只执行清单里声明的相对路径脚本，且必须落在模组目录内；
//!   - 超时 20s、输出由 sidecar 限制在 8 MB 内；schema 再做组/字段数量上限；
//!   - 渲染层传来的 action 名做长度与字符校验，params 原样转发（由模组自己校验）。
use crate::mods::{join_relative_within, mods_root, scan};
use crate::runtime::RuntimePaths;
use crate::sidecar;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

const PANEL_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_GROUPS: usize = 50;
const MAX_FIELDS: usize = 400;
const MAX_ACTION_LEN: usize = 128;
const FIELD_TYPES: [&str; 8] = [
    "switch", "number", "slider", "text", "select", "button", "status", "table",
];

struct PanelMod {
    title: String,
    dir: PathBuf,
    cli: PathBuf,
}

fn err(value: impl Into<String>) -> Value {
    json!({ "ok": false, "reason": value.into() })
}

fn panel_cli(dir: &Path, manifest: &Map<String, Value>) -> Option<PathBuf> {
    let panel = manifest.get("launcherPanel").and_then(Value::as_object)?;
    let cli = panel.get("cli").and_then(Value::as_str)?;
    join_relative_within(dir, cli).filter(|path| path.is_file())
}

/// 找到某个模组的面板，并校验「签名可信 + kind=settings + provider=cli + 脚本存在」。
fn find_panel(repo_root: &Path, id: &str) -> Result<PanelMod, String> {
    let id = id.trim();
    if id.is_empty() {
        return Err("缺少模组 id".to_string());
    }
    let root = mods_root(repo_root);
    let entries = std::fs::read_dir(&root).map_err(|_| "mods 目录不存在".to_string())?;
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let folder = entry.file_name().to_string_lossy().to_string();
        let record = scan::read_mod_dir_light(&folder, &dir);
        if record.id != id && record.folder != id {
            continue;
        }
        if !record.signature_trusted {
            return Err("该模组签名不可信，已拒绝打开面板".to_string());
        }
        if record.panel_provider != "cli" {
            return Err("该模组没有声明可用的 CLI 面板".to_string());
        }
        if record.panel_title.trim().is_empty() {
            return Err("该模组没有声明面板标题".to_string());
        }
        let manifest = scan::read_manifest(&record.manifest_path)?;
        let cli =
            panel_cli(&dir, &manifest).ok_or_else(|| "面板脚本不存在或路径越界".to_string())?;
        return Ok(PanelMod {
            title: record.panel_title,
            dir,
            cli,
        });
    }
    Err("模组未安装".to_string())
}

async fn invoke(panel: &PanelMod, request: Value) -> Value {
    let mut line = match serde_json::to_string(&request) {
        Ok(line) => line,
        Err(reason) => return err(format!("构造面板请求失败：{reason}")),
    };
    line.push('\n');
    match sidecar::run_script(&panel.cli, &panel.dir, &[], Some(&line), PANEL_TIMEOUT).await {
        Ok(outcome) => {
            if !outcome.success {
                let detail = sidecar::first_line(&outcome.stderr);
                return err(if detail.is_empty() {
                    "面板脚本执行失败".to_string()
                } else {
                    detail
                });
            }
            let text = outcome.stdout.trim();
            if text.is_empty() {
                return err("面板脚本没有输出");
            }
            match serde_json::from_str::<Value>(text) {
                Ok(Value::Object(_)) => serde_json::from_str::<Value>(text).unwrap(),
                Ok(_) => err("面板脚本返回的不是 JSON 对象"),
                Err(reason) => err(format!("面板脚本返回的 JSON 无效：{reason}")),
            }
        }
        Err(reason) => err(reason),
    }
}

/// 把 schema 收敛到可控范围：只留已知字段类型与必要字段，限制组/字段数量。
fn sanitize_schema(value: Value) -> Value {
    if value.get("ok").and_then(Value::as_bool) != Some(true) {
        return value;
    }
    let title = value
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let groups = value
        .get("groups")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut out_groups: Vec<Value> = Vec::new();
    let mut budget = MAX_FIELDS;
    for group in groups.into_iter().take(MAX_GROUPS) {
        let Some(group) = group.as_object() else {
            continue;
        };
        let title = group
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let description = group
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let fields = group
            .get("fields")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut out_fields: Vec<Value> = Vec::new();
        for field in fields {
            if budget == 0 {
                break;
            }
            let Some(field) = field.as_object() else {
                continue;
            };
            let key = field.get("key").and_then(Value::as_str).unwrap_or("");
            let kind = field.get("type").and_then(Value::as_str).unwrap_or("");
            if key.is_empty() || !FIELD_TYPES.contains(&kind) {
                continue;
            }
            out_fields.push(Value::Object(field.clone()));
            budget -= 1;
        }
        out_groups.push(json!({
            "title": title,
            "description": description,
            "fields": out_fields,
        }));
    }
    json!({ "ok": true, "title": title, "groups": out_groups })
}

/* {{NAV}} 启动器导航扩展（launcherUI） {{NAV}} */
//
// 模组在清单里用 `launcherUI` 声明它想往侧栏加什么：一个自建分组 + 多个入口，或
// 只有顶层 `items`（自动并进公共「模组」分组）。启动器只认下面这套白名单字段，
// **只给签名可信的模组**渲染，且每个入口必须绑定一个可用的页面：
//   - `page.type = "panel"`：打开该模组声明式 CLI 面板（需 launcherPanel.provider=cli）；
//   - `page.type = "web"`  ：内嵌模组自己的本机网页（仅允许 http://127.0.0.1 / localhost）。

const MAX_NAV_GROUPS: usize = 32;
const MAX_NAV_ITEMS: usize = 32;
const MAX_NAV_LABEL: usize = 40;
const MAX_NAV_SUB: usize = 60;
const MAX_NAV_ICON: usize = 40;

/// 取字符串字段并截断到 `max` 个字符（按字符数，不按字节）。
fn clamp_text(value: Option<&Value>, max: usize) -> String {
    value
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .chars()
        .take(max)
        .collect()
}

/// 入口 id / 分组 id：只允许字母数字与 `- _ .`，避免拼进 `view:id` 后产生歧义。
fn safe_nav_id(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= 64
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.')
}

/// `web` 页面只允许本机回环地址（http://127.0.0.1:<port> / http://localhost:<port>），
/// 挡掉协议伪冒、用户信息、`..` 与空白，避免被当成任意 URL 打开。
fn is_loopback_url(url: &str) -> bool {
    if url.is_empty()
        || url.contains("..")
        || url.chars().any(|ch| ch.is_whitespace() || ch == '\\')
    {
        return false;
    }
    let lower = url.to_ascii_lowercase();
    let rest = if let Some(rest) = lower.strip_prefix("http://127.0.0.1:") {
        rest
    } else if let Some(rest) = lower.strip_prefix("http://localhost:") {
        rest
    } else {
        return false;
    };
    let port = rest.split(['/', '?', '#']).next().unwrap_or("");
    matches!(port.parse::<u16>(), Ok(value) if value > 0)
}

/// 该模组是否真的有一份可用的 CLI 面板（签名可信由调用方先筛过）。
fn panel_ready(record: &scan::ModRecord, dir: &Path, manifest: &Map<String, Value>) -> bool {
    record.panel_provider == "cli"
        && !record.panel_title.trim().is_empty()
        && panel_cli(dir, manifest).is_some()
}

/// 把一个 `items[]` 条目收窄成导航项；不合法（缺字段、页面不可用、id 非法）就返回 `None`。
fn build_nav_item(record: &scan::ModRecord, raw: &Value, panel_ok: bool) -> Option<Value> {
    let obj = raw.as_object()?;
    let id = clamp_text(obj.get("id"), 64);
    if !safe_nav_id(&id) {
        return None;
    }
    let label = clamp_text(obj.get("label"), MAX_NAV_LABEL);
    if label.is_empty() {
        return None;
    }
    let sub = clamp_text(obj.get("sub"), MAX_NAV_SUB);
    let icon = clamp_text(obj.get("icon"), MAX_NAV_ICON);
    let page = obj.get("page").and_then(Value::as_object)?;
    let kind = page
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let page_json = match kind {
        "panel" => {
            if !panel_ok {
                return None; // 声明了面板入口却没有可用面板：整条不显示
            }
            json!({ "type": "panel" })
        }
        "web" => {
            let url = page.get("url").and_then(Value::as_str).unwrap_or("").trim();
            if !is_loopback_url(url) {
                return None;
            }
            json!({ "type": "web", "url": url })
        }
        _ => return None,
    };
    Some(json!({
        "id": id,
        "viewId": format!("mod:{}:{}", record.id, id),
        "modId": record.id,
        "label": label,
        "sub": sub,
        "icon": icon,
        "page": page_json,
    }))
}

/// 解析单个模组的 `launcherUI`，返回 `(groups, loose_items)`。
fn nav_of_manifest(
    record: &scan::ModRecord,
    dir: &Path,
    manifest: &Map<String, Value>,
) -> (Vec<Value>, Vec<Value>) {
    let Some(ui) = manifest.get("launcherUI").and_then(Value::as_object) else {
        return (Vec::new(), Vec::new());
    };
    let panel_ok = panel_ready(record, dir, manifest);
    let mut groups: Vec<Value> = Vec::new();
    if let Some(raw_groups) = ui.get("groups").and_then(Value::as_array) {
        for (index, raw_group) in raw_groups.iter().take(MAX_NAV_GROUPS).enumerate() {
            let Some(group) = raw_group.as_object() else {
                continue;
            };
            let title = clamp_text(group.get("title"), MAX_NAV_LABEL);
            if title.is_empty() {
                continue;
            }
            let mut group_id = clamp_text(group.get("id"), 64);
            if !safe_nav_id(&group_id) {
                group_id = format!("group{index}");
            }
            let items: Vec<Value> = group
                .get("items")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .take(MAX_NAV_ITEMS)
                        .filter_map(|item| build_nav_item(record, item, panel_ok))
                        .collect()
                })
                .unwrap_or_default();
            if items.is_empty() {
                continue;
            }
            let order = group.get("order").and_then(Value::as_i64).unwrap_or(20);
            groups.push(json!({
                // 跨模组唯一：命名空间用模组 id，避免两个模组都用 "starry" 撞 key
                "id": format!("{}:{}", record.id, group_id),
                "modId": record.id,
                "title": title,
                "order": order,
                "items": items,
            }));
        }
    }
    let loose: Vec<Value> = ui
        .get("items")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .take(MAX_NAV_ITEMS)
                .filter_map(|item| build_nav_item(record, item, panel_ok))
                .collect()
        })
        .unwrap_or_default();
    (groups, loose)
}

/// `modPanel:list`：列出所有「签名可信 + 声明了 CLI 面板」的模组，并顺带返回导航树。
///
/// 返回 `{ ok, panels, nav: { groups } }`：
///   - `panels`：模组页「打开面板」按钮用；
///   - `nav.groups`：侧栏动态分组（含只声明了 `launcherUI` 的大模组）。
pub fn list(repo_root: &Path, _runtime: &RuntimePaths) -> Value {
    let root = mods_root(repo_root);
    let mut panels: Vec<Value> = Vec::new();
    let mut nav_groups: Vec<Value> = Vec::new();
    let mut loose_items: Vec<Value> = Vec::new();
    let Ok(entries) = std::fs::read_dir(&root) else {
        return json!({ "ok": true, "panels": panels, "nav": { "groups": nav_groups } });
    };
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let folder = entry.file_name().to_string_lossy().to_string();
        let record = scan::read_mod_dir_light(&folder, &dir);
        // 签名不可信的模组：既不列面板，也不进导航（这是整套扩展的信任根）
        if !record.valid || !record.signature_trusted {
            continue;
        }
        let Ok(manifest) = scan::read_manifest(&record.manifest_path) else {
            continue;
        };
        if record.panel_provider == "cli"
            && !record.panel_title.trim().is_empty()
            && panel_cli(&dir, &manifest).is_some()
        {
            panels.push(json!({
                "id": record.id,
                "folder": record.folder,
                "title": record.panel_title,
                "version": record.version,
                "description": record.description,
                "permissions": record.panel_permissions,
            }));
        }
        let (groups, loose) = nav_of_manifest(&record, &dir, &manifest);
        nav_groups.extend(groups);
        loose_items.extend(loose);
    }
    panels.sort_by(|a, b| {
        a.get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .cmp(b.get("title").and_then(Value::as_str).unwrap_or(""))
    });
    // 只写了顶层 items 的小模组：统一并进一个公共「模组」分组（order 25，排在自建分组之后）
    if !loose_items.is_empty() {
        nav_groups.push(json!({
            "id": "mod-extra",
            "modId": "",
            "title": "模组",
            "order": 25,
            "items": loose_items,
        }));
    }
    nav_groups.sort_by(|a, b| {
        let left = a.get("order").and_then(Value::as_i64).unwrap_or(20);
        let right = b.get("order").and_then(Value::as_i64).unwrap_or(20);
        left.cmp(&right).then_with(|| {
            a.get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .cmp(b.get("title").and_then(Value::as_str).unwrap_or(""))
        })
    });
    json!({ "ok": true, "panels": panels, "nav": { "groups": nav_groups } })
}

pub async fn describe(repo_root: &Path, _runtime: &RuntimePaths, id: &str) -> Value {
    let panel = match find_panel(repo_root, id) {
        Ok(panel) => panel,
        Err(reason) => return err(reason),
    };
    let response = invoke(&panel, json!({ "id": 1, "method": "describe" })).await;
    let mut response = sanitize_schema(response);
    if let Some(map) = response.as_object_mut() {
        map.entry("title")
            .or_insert_with(|| json!(panel.title.clone()));
    }
    response
}

pub async fn state(repo_root: &Path, _runtime: &RuntimePaths, id: &str) -> Value {
    let panel = match find_panel(repo_root, id) {
        Ok(panel) => panel,
        Err(reason) => return err(reason),
    };
    let response = invoke(&panel, json!({ "id": 2, "method": "state" })).await;
    if response.get("ok").and_then(Value::as_bool) == Some(true)
        && !response.get("values").is_some_and(Value::is_object)
    {
        let values = Map::new();
        let mut response = response;
        if let Some(map) = response.as_object_mut() {
            map.insert("values".to_string(), Value::Object(values));
        }
        return response;
    }
    response
}

pub async fn action(
    repo_root: &Path,
    _runtime: &RuntimePaths,
    id: &str,
    action: &str,
    params: &Value,
) -> Value {
    let action = action.trim();
    if action.is_empty()
        || action.len() > MAX_ACTION_LEN
        || action.chars().any(|ch| ch.is_control())
    {
        return err("面板动作名无效");
    }
    let panel = match find_panel(repo_root, id) {
        Ok(panel) => panel,
        Err(reason) => return err(reason),
    };
    invoke(
        &panel,
        json!({
            "id": 3,
            "method": "action",
            "action": action,
            "params": params,
        }),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_urls_only() {
        for ok in [
            "http://127.0.0.1:26410/",
            "http://127.0.0.1:26410/map",
            "http://localhost:8080/panel?x=1",
        ] {
            assert!(is_loopback_url(ok), "{ok} 应放行");
        }
        for bad in [
            "",
            "https://127.0.0.1:26410/",
            "http://example.com/",
            "http://127.0.0.1:0/",
            "http://127.0.0.1:26410/../secret",
            "http://user@127.0.0.1:26410/",
            "http://127.0.0.1:26410/a b",
        ] {
            assert!(!is_loopback_url(bad), "{bad} 应被拒绝");
        }
    }

    fn manifest_for(ui: Value, panel: Value) -> Value {
        json!({
            "schemaVersion": 3,
            "id": "demo",
            "displayName": "Demo",
            "version": "1.0.0",
            "kind": "loader",
            "restart": "none",
            "activation": { "strategy": "loader_rename" },
            "launcherPanel": panel,
            "launcherUI": ui,
        })
    }

    fn setup_mod(label: &str, manifest: Value) -> (PathBuf, scan::ModRecord, Map<String, Value>) {
        let dir = std::env::temp_dir().join(format!("evejs-nav-{label}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("tools")).unwrap();
        std::fs::write(
            dir.join(scan::MANIFEST_NAME),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        std::fs::write(dir.join("tools").join("launcher-panel.js"), "// noop").unwrap();
        let record = scan::read_mod_dir_light("demo", &dir);
        let map = scan::read_manifest(&dir.join(scan::MANIFEST_NAME)).unwrap();
        (dir, record, map)
    }

    #[test]
    fn nav_keeps_only_usable_items_and_namespaces_ids() {
        let panel =
            json!({ "title": "演示设置", "provider": "cli", "cli": "tools/launcher-panel.js" });
        let ui = json!({
            "groups": [{
                "id": "starry",
                "title": "演示组",
                "order": 20,
                "items": [
                    { "id": "demo", "label": "演示", "sub": "DEMO", "icon": "sliders", "page": { "type": "panel" } },
                    // 非法 id：含斜杠，整条丢弃
                    { "id": "bad/id", "label": "坏", "page": { "type": "panel" } },
                    // web 指向非回环：丢弃
                    { "id": "evil", "label": "外部", "page": { "type": "web", "url": "http://example.com/" } },
                    // 未知页面类型：丢弃
                    { "id": "weird", "label": "怪", "page": { "type": "iframe" } }
                ]
            }],
            "items": [
                { "id": "quick", "label": "快捷设置", "icon": "sliders", "page": { "type": "panel" } }
            ]
        });
        let (dir, record, map) = setup_mod("usable", manifest_for(ui, panel));
        let (groups, loose) = nav_of_manifest(&record, &dir, &map);
        assert_eq!(groups.len(), 1);
        let items = groups[0]["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "只保留 demo 一条");
        assert_eq!(items[0]["viewId"], "mod:demo:demo");
        assert_eq!(groups[0]["id"], "demo:starry");
        assert_eq!(loose.len(), 1);
        assert_eq!(loose[0]["viewId"], "mod:demo:quick");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn nav_drops_panel_items_when_no_usable_panel() {
        // 没有 launcherPanel：panel 入口都不可用，整组消失
        let ui = json!({
            "groups": [{
                "id": "g", "title": "组",
                "items": [{ "id": "a", "label": "A", "page": { "type": "panel" } }]
            }]
        });
        let (dir, record, map) = setup_mod("nopanel", manifest_for(ui, json!(null)));
        let (groups, _loose) = nav_of_manifest(&record, &dir, &map);
        assert!(groups.is_empty(), "没有可用面板时 panel 入口不应出现");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn schema_filters_unknown_field_types_and_caps() {
        let schema = json!({
            "ok": true,
            "groups": [{
                "title": "常规",
                "fields": [
                    {"key": "a", "type": "switch", "label": "A"},
                    {"key": "b", "type": "evil", "label": "B"},
                    {"type": "switch"},
                ],
            }],
        });
        let out = sanitize_schema(schema);
        let fields = out["groups"][0]["fields"].as_array().unwrap();
        assert_eq!(fields.len(), 1);
        assert_eq!(fields[0]["key"], json!("a"));
    }

    #[tokio::test]
    async fn invoke_roundtrips_one_json_line() {
        if crate::sidecar::node_executable().is_err() {
            return; // 没装 Node 的环境跳过（CI 有 setup-node）
        }
        let root = std::env::temp_dir().join(format!("evejs-mod-panel-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let script = root.join("panel.js");
        std::fs::write(
            &script,
            r#"
let buf = "";
process.stdin.on("data", (chunk) => { buf += chunk; });
process.stdin.on("end", () => {
  const request = JSON.parse(buf.trim());
  process.stdout.write(JSON.stringify({
    id: request.id,
    ok: true,
    values: { rate: 2 },
  }));
});
"#,
        )
        .unwrap();
        let panel = PanelMod {
            title: "test".to_string(),
            dir: root.clone(),
            cli: script,
        };
        let response = invoke(&panel, json!({ "id": 1, "method": "state" })).await;
        assert_eq!(response["ok"], json!(true));
        assert_eq!(response["values"]["rate"], json!(2));
        let _ = std::fs::remove_dir_all(&root);
    }
}
