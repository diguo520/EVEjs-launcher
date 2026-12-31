//! 游戏内 Local 聊天广播：调随包 sidecar `xmpp-broadcast.mjs` 发一条 groupchat。
//! 失败静默（返回 ok:false），不阻塞本地成就记录。
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;

const XMPP_CLI: &str = "xmpp-broadcast.mjs";
const XMPP_TIMEOUT: Duration = Duration::from_secs(8);

pub async fn broadcast(root: &Path, input: &Value) -> Value {
    let character_id = input
        .get("characterId")
        .map(|value| match value {
            Value::String(text) => text.trim().to_string(),
            Value::Number(number) => number.to_string(),
            _ => String::new(),
        })
        .unwrap_or_default();
    if character_id.is_empty() || !character_id.chars().all(|ch| ch.is_ascii_digit()) {
        return json!({ "ok": false, "reason": "characterId 不合法" });
    }
    let text = input
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if text.is_empty() || text.starts_with('/') {
        return json!({ "ok": false, "reason": "广播文本不合法" });
    }
    let mut args = vec![
        "--character-id".to_string(),
        character_id,
        "--text".to_string(),
        text,
        "--timeout-ms".to_string(),
        "5000".to_string(),
    ];
    if let Some(ca) = crate::clientcert::resolve_ca_path(root) {
        args.push("--ca".to_string());
        args.push(ca.to_string_lossy().to_string());
    }
    match crate::sidecar::run(root, XMPP_CLI, &args, XMPP_TIMEOUT).await {
        Ok(outcome) if outcome.success => json!({ "ok": true }),
        Ok(outcome) => {
            let detail = outcome
                .stderr
                .lines()
                .next()
                .unwrap_or_default()
                .trim()
                .to_string();
            json!({ "ok": false, "reason": if detail.is_empty() { "xmpp 广播失败".to_string() } else { detail } })
        }
        Err(reason) => json!({ "ok": false, "reason": reason }),
    }
}
