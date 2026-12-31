//! 评价与回复的**写路径**：本机身份签名 → POST 给评价服务 → 服务端验签入库。
//!
//! 读路径在 `ratings.rs`（多镜像 + 缓存 + 验签），写路径只有主门一个地址 ——
//! GitHub 那份是定时任务单向生成的**静态镜像**，收不了 POST。
//!
//! 三条硬约定，逐条对应服务端 `infra/src/write.js`：
//!   1. **签的就是发的**。服务端拿收到的原值验签，绝不「先 trim 再验签」——那样客户端少做
//!      一步就会收到「签名不匹配」这种跟真实原因无关的报错。所以正文一律先在本地规范化
//!      （去首尾空白、换行统一 `\n`），modId / sha256 用小写；形状不对服务端会**带原因拒掉**。
//!   2. **身份是懒建的**。本机还没有作者身份时，第一次打分就地建一套（`ensure_identity_at`）。
//!      这是对 S2-D11「读不建」的**有意偏离**：若只给发过模组的人建身份，等于「只有作者能评价」，
//!      而评价的主体恰恰是装过模组的普通玩家。私钥照旧只落本机（`_launcher/data/authors/`）。
//!   3. **不维护本地台账**。写成功后服务端会顺手重算快照，界面拿 `mods:reviews` 重拉一次就能看到
//!      自己那条（`mine` 是按本机 keyId 比出来的）。再存一份本地副本只会和服务器打架。
use std::time::Duration;

use ed25519_dalek::SigningKey;
use serde_json::{json, Map, Value};

use crate::author::{self, AuthorIdentity};
use crate::config;
use crate::mods::pkg;
use crate::mods::sign;
use crate::net;
use crate::runtime::RuntimePaths;

/// 写接口地址。默认只有自定义域这一个入口。
///
/// 本地演练（离线 e2e）用设置里的 `modReviewWriteUrls` 指到 `http://127.0.0.1:.../v1/reviews`，
/// 与读路径的 `modRatingUrls` 是**两个**键：读可以只读镜像，写必须有真后端。
pub const DEFAULT_REVIEW_WRITE_URLS: [&str; 1] = ["https://ping.5318.cm/v1/reviews"];

const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
/// 与服务端 `MAX_REVIEW_BODY` / `MAX_REPLY_BODY` 对齐再多留一点，超了在本地就拦下来，
/// 不用等服务端回一趟。
const MAX_REVIEW_BODY_CHARS: usize = 2000;
const MAX_REPLY_BODY_CHARS: usize = 1000;
const MAX_REPORT_REASON_CHARS: usize = 500;

/// 写地址：优先设置里的 `modReviewWriteUrls`，否则用默认那一条。
pub fn write_urls(runtime: &RuntimePaths) -> Vec<String> {
    // A6（2026-10-29）：与 snapshot::urls_from_settings 共用同一份读取口径
    config::urls_from_settings(
        &runtime.settings_file(),
        "modReviewWriteUrls",
        &DEFAULT_REVIEW_WRITE_URLS,
    )
}

/// 把「写入口地址」推导成某个动作的目标地址。
///
/// `modReviewWriteUrls` 里写的永远是**评价入口**（历史写法，离线演练也这么指），
/// 另外四个动作由它推导：去掉结尾的 `/reviews` 当根，再拼各自的后缀。
/// 服务端是**按路径**分派的（`/v1/replies`、`/v1/reports`…），0.3.0 却把五个动作全发到
/// `/v1/reviews`，于是作者回复撞进 `validateReview`，回一句「version 不合法」
/// （2026-10-02 报障）。这里改成分动作选路径，跟 `infra/README.md` 那张表对齐。
fn action_url(base: &str, action: &str) -> Result<String, String> {
    let trimmed = base.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("写地址是空的".to_string());
    }
    let root = trimmed.strip_suffix("/reviews").unwrap_or(trimmed);
    let path = match action {
        "review.upsert" => "/reviews",
        "review.retract" => "/reviews/retract",
        "reply.upsert" => "/replies",
        "reply.retract" => "/replies/retract",
        "report.create" => "/reports",
        "star.add" => "/stars",
        "star.remove" => "/stars/remove",
        "achievement.add" => "/achievements",
        other => return Err(format!("不认识的写动作：{other}")),
    };
    if root.is_empty() {
        return Err(format!("写地址 {base} 推不出 {action} 的目标地址"));
    }
    Ok(format!("{root}{path}"))
}

/// 正文规范化。服务端会拒「首尾有空白」和「带 CR」，所以这一步必须发生在**签名之前**。
fn normalise_body(raw: &str) -> String {
    raw.replace("\r\n", "\n")
        .replace('\r', "\n")
        .trim()
        .to_string()
}

/// 幂等键。服务端只在**第一次**插入时用它，之后改分是 UPSERT，所以够唯一就行。
/// 提交时用哪个 reviewId（2026-10-29：一人可以写多条之后，这条判定必须有唯一答案）。
///
/// · 带了合法的自己那条 id → 沿用它（服务端按 id 原地覆盖 = 编辑）；
/// · 没带 / 形状不合法 → 新开一条。
///
/// 以前无论传什么都换新 id，靠 `UNIQUE(mod_id, public_key)` 才「看起来是编辑」—— 那个约束已经放开。
fn review_id_for(submitted: &str) -> String {
    let trimmed = submitted.trim();
    if trimmed.is_empty() || bad_review_id(trimmed) {
        new_review_id()
    } else {
        trimmed.to_string()
    }
}

fn new_review_id() -> String {
    format!("rv-{}-{}", pkg::epoch_ms(), std::process::id())
}

fn text_field(args: &Value, key: &str) -> String {
    args.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string()
}

/// 本机身份 + 私钥。没有身份就现建一套（见文件头第 2 条）。
fn signing_identity(paths: &RuntimePaths) -> Result<(AuthorIdentity, SigningKey), String> {
    let identity = author::ensure_identity_at(paths)?;
    let key = author::read_signing_key(paths).ok_or_else(|| "本机身份私钥读不出来".to_string())?;
    Ok((identity, key))
}

/// 补上身份字段、签名、然后按顺序 POST 每个写地址（第一个成功就返回）。
fn post_signed(paths: &RuntimePaths, fields: Map<String, Value>, kind: &str) -> Value {
    let (identity, key) = match signing_identity(paths) {
        Ok(pair) => pair,
        Err(reason) => return json!({ "ok": false, "reason": reason }),
    };

    let mut body = fields;
    body.insert("identityId".to_string(), json!(identity.id));
    body.insert("publicKey".to_string(), json!(identity.public_key));
    let mut payload = Value::Object(body);
    let signature = sign::sign_manifest(&payload, &key);
    if let Some(object) = payload.as_object_mut() {
        object.insert(
            "signature".to_string(),
            json!({ "alg": "ed25519", "keyId": identity.key_id, "sig": signature }),
        );
    }

    let action = payload
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let urls = write_urls(paths);
    if urls.is_empty() {
        return json!({ "ok": false, "reason": "没有配置评价写地址" });
    }
    let mut failures: Vec<String> = Vec::new();
    for base in urls {
        let url = match action_url(&base, &action) {
            Ok(value) => value,
            Err(reason) => {
                failures.push(format!("{base} → {reason}"));
                continue;
            }
        };
        match post_one(&url, &payload) {
            Ok(value) => {
                let mut out = value;
                if let Some(object) = out.as_object_mut() {
                    object.insert("server".to_string(), json!(url));
                }
                return out;
            }
            Err(reason) => failures.push(format!("{url} → {reason}")),
        }
    }
    json!({ "ok": false, "reason": format!("{kind}失败：{}", failures.join("；")) })
}

fn post_one(url: &str, payload: &Value) -> Result<Value, String> {
    let body = serde_json::to_vec(payload).map_err(|err| format!("序列化请求失败：{err}"))?;
    let response = net::send(
        "POST",
        url,
        &[("Accept", "application/json")],
        Some((body.as_slice(), "application/json")),
        WRITE_TIMEOUT,
    )?;
    let parsed = response.json().unwrap_or(Value::Null);
    let reason = parsed
        .get("reason")
        .and_then(Value::as_str)
        .map(str::to_string);
    if !(200..300).contains(&response.status) {
        return Err(reason.unwrap_or_else(|| format!("HTTP {}", response.status)));
    }
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(reason.unwrap_or_else(|| "服务端没有返回 ok".to_string()));
    }
    Ok(parsed)
}

/// 本地先挡一遍形状：不合规的直接给原因，不用等一趟网络往返。
fn bad_mod_id(mod_id: &str) -> bool {
    mod_id.is_empty()
        || mod_id.len() > 64
        || !mod_id
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
        || mod_id.starts_with('-')
}

/// 与服务端 `write.js` 的 `REVIEW_ID_RE` **同一把尺子**：首字符是字母或数字，其余只允许
/// `[A-Za-z0-9._-]`，总长 8..=64。
///
/// 尺子必须一样：本地比服务端松，就会放一个服务端**一定**会拒掉的编号出去，用户只看到一句
/// 「reviewId 不合法」，既不知道哪来的也不知道干什么（2026-10-02 报障：界面上那份演练残留的
/// 假评论编号是 `rv-3`）。本地拦住时给一句能照着做的提示，比省一趟往返值钱。
fn bad_review_id(value: &str) -> bool {
    if !(8..=64).contains(&value.len()) {
        return true;
    }
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return true,
    }
    !value
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '.' || ch == '_')
}

fn shape_error(args: &Value, kind: &str) -> Option<String> {
    if bad_mod_id(&text_field(args, "modId")) {
        return Some("模组 id 不合法".to_string());
    }
    if args.get("reviewId").is_some() && bad_review_id(&text_field(args, "reviewId")) {
        return Some(format!("{kind}的评论编号不合法 —— 刷新一次模组市场再试"));
    }
    None
}

/* ------------------------------ 对外动作 ------------------------------ */

/// 跨用户成就公告上报：本机身份四件套签名 → POST /v1/achievements。
/// 同一 publicKey + achievementId 以第一次为准；失败静默（返回 ok:false，前端不弹错）。
pub fn submit_achievement(runtime: &RuntimePaths, args: &Value) -> Value {
    let achievement_id = text_field(args, "achievementId");
    let achievement_name = text_field(args, "achievementName");
    if achievement_id.is_empty()
        || achievement_id.len() > 64
        || !achievement_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
    {
        return json!({ "ok": false, "reason": "achievementId 不合法" });
    }
    if achievement_name.is_empty() || achievement_name.chars().count() > 120 {
        return json!({ "ok": false, "reason": "achievementName 不合法" });
    }
    let mut fields = Map::new();
    fields.insert("action".to_string(), json!("achievement.add"));
    fields.insert("achievementId".to_string(), json!(achievement_id));
    fields.insert("achievementName".to_string(), json!(achievement_name));
    let author_name = text_field(args, "authorName");
    if !author_name.is_empty() {
        fields.insert("authorName".to_string(), json!(author_name));
    }
    fields.insert("at".to_string(), json!(pkg::epoch_ms()));
    post_signed(runtime, fields, "成就上报")
}

/// 写评论 / 改评论。改是覆盖，不是追加 —— 服务端 `UNIQUE(mod_id, public_key)`。
///
/// v0.5 起「评分」换成星标（见 `submit_star`），这条路只写正文；`stars` 仍然**可选**地收下：
/// 已经装出去的 0.3.x–0.4.x 界面还会带 `stars: 1..5`，带上就原样进签名负载，
/// 服务端把它折算成一颗星（分值本身不再进聚合），老界面因此不用改也能继续用。
pub fn submit_review(runtime: &RuntimePaths, args: &Value) -> Value {
    if let Some(reason) = shape_error(args, "评价") {
        return json!({ "ok": false, "reason": reason });
    }
    let stars = match args.get("stars") {
        None | Some(Value::Null) => None,
        Some(value) => match value.as_i64() {
            Some(stars) if (1..=5).contains(&stars) => Some(stars),
            _ => return json!({ "ok": false, "reason": "打分只能是 1 到 5 星" }),
        },
    };
    let body = normalise_body(args.get("body").and_then(Value::as_str).unwrap_or_default());
    if body.chars().count() > MAX_REVIEW_BODY_CHARS {
        return json!({ "ok": false, "reason": format!("评价最多 {MAX_REVIEW_BODY_CHARS} 个字") });
    }
    // 不带分值 = 纯评论：空正文等于什么都没写。本地先拦一次，省一趟往返。
    if stars.is_none() && body.is_empty() {
        return json!({
            "ok": false,
            "reason": "评论不能是空的 —— 只想点赞就点星标，不用写评论",
        });
    }
    let version = text_field(args, "version");
    if version.is_empty() {
        return json!({ "ok": false, "reason": "缺少版本号 —— 重新刷新一次模组市场再来" });
    }
    let pkg_sha256 = text_field(args, "pkgSha256").to_lowercase();
    if pkg_sha256.len() != 64 || !pkg_sha256.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return json!({ "ok": false, "reason": "这个模组的安装包指纹拿不到，无法确认你真的装过" });
    }

    let mut fields = Map::new();
    fields.insert("action".to_string(), json!("review.upsert"));
    fields.insert("modId".to_string(), json!(text_field(args, "modId")));
    fields.insert("version".to_string(), json!(version));
    fields.insert("pkgSha256".to_string(), json!(pkg_sha256));
    if let Some(stars) = stars {
        fields.insert("stars".to_string(), json!(stars));
    }
    fields.insert("body".to_string(), json!(body));
    // 2026-10-29：编辑自己那条时带它的 id（服务端按 **id** 原地覆盖）；不带就新开一条。
    fields.insert(
        "reviewId".to_string(),
        json!(review_id_for(&text_field(args, "reviewId"))),
    );
    fields.insert("createdAt".to_string(), json!(pkg::epoch_ms() as u64));
    post_signed(runtime, fields, "提交评价")
}

/// 点星 / 取消星标：GitHub 式点赞，二元、可取消、一人一颗（服务端幂等）。
///
/// 与评价的差别只有一处：**要版本号和包指纹的是评价，不是星标** ——
/// 点星不需要「装过」的凭据，服务端只要求这个模组在市场名单里（取消时连名单都不看）。
pub fn submit_star(runtime: &RuntimePaths, args: &Value) -> Value {
    if let Some(reason) = shape_error(args, "星标") {
        return json!({ "ok": false, "reason": reason });
    }
    if args.get("on").and_then(Value::as_bool).is_none() {
        return json!({ "ok": false, "reason": "星标要带 on: true / false" });
    }
    let on = args.get("on").and_then(Value::as_bool).unwrap_or(false);
    let mut fields = Map::new();
    fields.insert(
        "action".to_string(),
        json!(if on { "star.add" } else { "star.remove" }),
    );
    fields.insert("modId".to_string(), json!(text_field(args, "modId")));
    fields.insert("at".to_string(), json!(pkg::epoch_ms() as u64));
    post_signed(runtime, fields, if on { "点星" } else { "取消星标" })
}

/// 撤回自己的评价
pub fn retract_review(runtime: &RuntimePaths, args: &Value) -> Value {
    if let Some(reason) = shape_error(args, "撤回") {
        return json!({ "ok": false, "reason": reason });
    }
    let mut fields = Map::new();
    fields.insert("action".to_string(), json!("review.retract"));
    fields.insert("modId".to_string(), json!(text_field(args, "modId")));
    // 2026-10-29：带上「要撤的那一条」—— 一人多条之后，服务端不能再用 (modId, publicKey) 定位。
    // 不带就退回旧口径（删自己的全部），所以老调用方不受影响。
    let review_id = text_field(args, "reviewId");
    if !review_id.is_empty() {
        fields.insert("reviewId".to_string(), json!(review_id));
    }
    fields.insert("at".to_string(), json!(pkg::epoch_ms() as u64));
    post_signed(runtime, fields, "撤回评价")
}

/// 作者回复 / 改回复。鉴权在服务端：签名者的 keyId 必须命中该模组索引里记的作者 keyId。
pub fn submit_reply(runtime: &RuntimePaths, args: &Value) -> Value {
    if let Some(reason) = shape_error(args, "回复") {
        return json!({ "ok": false, "reason": reason });
    }
    let body = normalise_body(args.get("body").and_then(Value::as_str).unwrap_or_default());
    if body.is_empty() {
        return json!({ "ok": false, "reason": "回复不能是空的" });
    }
    if body.chars().count() > MAX_REPLY_BODY_CHARS {
        return json!({ "ok": false, "reason": format!("回复最多 {MAX_REPLY_BODY_CHARS} 个字") });
    }
    let mut fields = Map::new();
    fields.insert("action".to_string(), json!("reply.upsert"));
    fields.insert("modId".to_string(), json!(text_field(args, "modId")));
    fields.insert("reviewId".to_string(), json!(text_field(args, "reviewId")));
    fields.insert("body".to_string(), json!(body));
    fields.insert("at".to_string(), json!(pkg::epoch_ms() as u64));
    post_signed(runtime, fields, "发布回复")
}

pub fn retract_reply(runtime: &RuntimePaths, args: &Value) -> Value {
    if let Some(reason) = shape_error(args, "撤回回复") {
        return json!({ "ok": false, "reason": reason });
    }
    let mut fields = Map::new();
    fields.insert("action".to_string(), json!("reply.retract"));
    fields.insert("modId".to_string(), json!(text_field(args, "modId")));
    fields.insert("reviewId".to_string(), json!(text_field(args, "reviewId")));
    fields.insert("at".to_string(), json!(pkg::epoch_ms() as u64));
    post_signed(runtime, fields, "撤回回复")
}

/// 举报。服务端只入库、不自动处置：宁可攒着人工看，也不要随手机器审掉一条正常评价。
pub fn report_review(runtime: &RuntimePaths, args: &Value) -> Value {
    if let Some(reason) = shape_error(args, "举报") {
        return json!({ "ok": false, "reason": reason });
    }
    let reason_text = normalise_body(
        args.get("reason")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    if reason_text.chars().count() > MAX_REPORT_REASON_CHARS {
        return json!({ "ok": false, "reason": format!("举报理由最多 {MAX_REPORT_REASON_CHARS} 个字") });
    }
    let mut fields = Map::new();
    fields.insert("action".to_string(), json!("report.create"));
    fields.insert("modId".to_string(), json!(text_field(args, "modId")));
    fields.insert("reviewId".to_string(), json!(text_field(args, "reviewId")));
    fields.insert("reason".to_string(), json!(reason_text));
    fields.insert("at".to_string(), json!(pkg::epoch_ms() as u64));
    post_signed(runtime, fields, "举报")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_paths(label: &str) -> RuntimePaths {
        let dir = std::env::temp_dir().join(format!("evejs-review-{label}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("应能创建测试目录");
        RuntimePaths::from_root(dir, true)
    }

    #[test]
    fn body_is_normalised_before_signing() {
        // 服务端拒 CR / 首尾空白，所以规范化必须发生在签名之前（否则报「签名不匹配」）
        assert_eq!(normalise_body("  你好  "), "你好");
        assert_eq!(normalise_body("第一行\r\n第二行"), "第一行\n第二行");
        assert_eq!(normalise_body("第一行\r第二行"), "第一行\n第二行");
        assert_eq!(normalise_body("   \n  "), "");
    }

    /// 一人多条之后：编辑沿用传来的 id，新评论换新 id，形状不合法的 id 也不能被采用
    #[test]
    fn review_id_for_keeps_a_valid_edit_and_mints_otherwise() {
        assert_eq!(
            review_id_for("rv-1790882024887-29688"),
            "rv-1790882024887-29688"
        );
        assert!(review_id_for("").starts_with("rv-"));
        assert_ne!(review_id_for("rv-1"), "rv-1", "形状不合法（太短）不能用");
        assert!(review_id_for("rv 1790882024887").starts_with("rv-"));
    }

    #[test]
    fn review_id_shape_matches_server_whitelist() {
        let id = new_review_id();
        assert!(
            id.len() >= 8 && id.len() <= 64,
            "长度要落在服务端白名单里：{id}"
        );
        assert!(id.starts_with("rv-"), "统一前缀好排查：{id}");
        assert!(id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '.' || ch == '_'));
    }

    #[test]
    fn review_id_ruler_matches_the_server() {
        assert!(bad_review_id(""));
        assert!(
            bad_review_id("rv-1"),
            "短编号：服务端 REVIEW_ID_RE 要求至少 8 个字符"
        );
        assert!(bad_review_id("-rv-1234567"), "首字符必须是字母或数字");
        assert!(bad_review_id("rv 1790882024887"), "空格不在白名单里");
        assert!(!bad_review_id("rv-1790882024887-29688"));
        assert!(!bad_review_id("rv-1790882024887-29688.1"));
    }

    #[test]
    fn local_shape_checks_reject_before_hitting_the_network() {
        let bad = json!({ "modId": "EVEJS-AutoLockFire" });
        assert!(
            shape_error(&bad, "评价").is_some(),
            "大写 modId 本地就该拦下"
        );
        let ok = json!({ "modId": "evejs-autolockfire", "reviewId": "rv-1790882024887-29688" });
        assert!(shape_error(&ok, "评价").is_none());
        let short = json!({ "modId": "evejs-autolockfire", "reviewId": "rv-1" });
        assert!(
            shape_error(&short, "回复").is_some(),
            "演练残留那种短编号要本地拦下，不等服务端回一句看不懂的错"
        );
        assert!(bad_mod_id("-leading"));
        assert!(bad_mod_id("中文"));
        assert!(!bad_mod_id("evejs-autolockfire"));
    }

    #[test]
    fn submit_review_checks_stars_and_package_fingerprint_offline() {
        let paths = temp_paths("shape");
        let bad_stars = json!({
            "modId": "evejs-autolockfire", "version": "1.0.0",
            "pkgSha256": "a".repeat(64), "stars": 9
        });
        let verdict = submit_review(&paths, &bad_stars);
        assert_eq!(verdict.get("ok").and_then(Value::as_bool), Some(false));
        assert!(verdict
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .contains("1 到 5"));

        let bad_sha = json!({
            "modId": "evejs-autolockfire", "version": "1.0.0",
            "pkgSha256": "zz", "stars": 5
        });
        let verdict = submit_review(&paths, &bad_sha);
        assert!(verdict
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .contains("安装包指纹"));
    }

    #[test]
    fn comment_without_a_star_needs_text_and_no_score() {
        let paths = temp_paths("comment-only");
        // 不带分值 = 纯评论：空正文本地就该拦下（服务端也会拒，但别白跑一趟）
        let empty = json!({
            "modId": "evejs-autolockfire", "version": "1.0.0",
            "pkgSha256": "a".repeat(64), "body": "   "
        });
        let verdict = submit_review(&paths, &empty);
        assert_eq!(verdict.get("ok").and_then(Value::as_bool), Some(false));
        assert!(verdict
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .contains("评论不能是空的"));
    }

    #[test]
    fn submit_star_only_needs_mod_id_and_on_flag() {
        let paths = temp_paths("star-shape");
        // 缺 on：本地拦下，不去猜「加星还是取消」
        let no_flag = json!({ "modId": "evejs-autolockfire" });
        let verdict = submit_star(&paths, &no_flag);
        assert_eq!(verdict.get("ok").and_then(Value::as_bool), Some(false));
        assert!(verdict
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .contains("on: true / false"));

        // modId 形状不对同样本地拦下
        let bad_id = json!({ "modId": "EVEJS-AutoLockFire", "on": true });
        assert_eq!(
            submit_star(&paths, &bad_id)
                .get("ok")
                .and_then(Value::as_bool),
            Some(false)
        );
    }

    #[test]
    fn action_url_derives_every_endpoint_from_the_review_entry() {
        let base = "https://ping.5318.cm/v1/reviews";
        assert_eq!(action_url(base, "review.upsert").unwrap(), base);
        assert_eq!(
            action_url(base, "review.retract").unwrap(),
            "https://ping.5318.cm/v1/reviews/retract"
        );
        assert_eq!(
            action_url(base, "reply.upsert").unwrap(),
            "https://ping.5318.cm/v1/replies"
        );
        assert_eq!(
            action_url(base, "reply.retract").unwrap(),
            "https://ping.5318.cm/v1/replies/retract"
        );
        assert_eq!(
            action_url(base, "report.create").unwrap(),
            "https://ping.5318.cm/v1/reports"
        );
        assert_eq!(
            action_url(base, "star.add").unwrap(),
            "https://ping.5318.cm/v1/stars"
        );
        assert_eq!(
            action_url(base, "star.remove").unwrap(),
            "https://ping.5318.cm/v1/stars/remove"
        );
    }

    #[test]
    fn action_url_tolerates_a_trailing_slash_and_a_bare_root() {
        assert_eq!(
            action_url("https://ping.5318.cm/v1/reviews/", "reply.upsert").unwrap(),
            "https://ping.5318.cm/v1/replies"
        );
        assert_eq!(
            action_url("http://127.0.0.1:8080", "report.create").unwrap(),
            "http://127.0.0.1:8080/reports"
        );
    }

    #[test]
    fn action_url_refuses_unknown_actions_and_empty_bases() {
        assert!(action_url("https://ping.5318.cm/v1/reviews", "nope").is_err());
        assert!(action_url("", "reply.upsert").is_err());
    }
}
