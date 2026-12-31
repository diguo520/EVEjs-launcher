//! EVE 成就的补充数据源：挖矿体积（m³）。
//! 只读 Node sidecar `mining-volume.mjs`，读取 `_local/gameStore/gamestore.sqlite` 的
//! `mining_ledger_events`，按 `quantity × volume` 汇总。失败静默返回 ok:false。
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;

const MINING_CLI: &str = "mining-volume.mjs";
const MINING_TIMEOUT: Duration = Duration::from_secs(15);

pub async fn mining_volume(root: &Path, input: &Value) -> Value {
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
    let args = vec![
        "--data-root".to_string(),
        root.to_string_lossy().to_string(),
        "--character-id".to_string(),
        character_id.clone(),
    ];
    match crate::sidecar::run_json(root, MINING_CLI, &args, MINING_TIMEOUT).await {
        Ok(value) if value.get("ok").and_then(Value::as_bool) == Some(true) => {
            let volume = value
                .get("volumes")
                .and_then(|volumes| volumes.get(&character_id))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            json!({ "ok": true, "characterId": character_id, "volume": volume })
        }
        Ok(value) => {
            json!({ "ok": false, "reason": value.get("reason").cloned().unwrap_or(Value::Null) })
        }
        Err(reason) => json!({ "ok": false, "reason": reason }),
    }
}

const TAINT_CLI: &str = "gm-taint.mjs";

pub async fn gm_taint(root: &Path, input: &Value) -> Value {
    let character_id = input
        .get("characterId")
        .map(|value| match value {
            Value::String(text) => text.trim().to_string(),
            Value::Number(number) => number.to_string(),
            _ => String::new(),
        })
        .unwrap_or_default();
    if character_id.is_empty() || !character_id.chars().all(|ch| ch.is_ascii_digit()) {
        return json!({ "ok": false, "supported": false, "reason": "characterId 不合法" });
    }
    let args = vec![
        "--data-root".to_string(),
        root.to_string_lossy().to_string(),
        "--character-id".to_string(),
        character_id,
    ];
    match crate::sidecar::run_json(root, TAINT_CLI, &args, MINING_TIMEOUT).await {
        Ok(value) => value,
        Err(reason) => json!({ "ok": false, "supported": false, "reason": reason }),
    }
}

const METRICS_CLI: &str = "achievement-metrics.mjs";

/// 只读收集 EVE 成就指标（击败/探索/制造/ISK/成交/军团贡献/克隆/舰船收藏）。
pub async fn readonly_metrics(root: &Path, input: &Value) -> Value {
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
    let args = vec![
        "--data-root".to_string(),
        root.to_string_lossy().to_string(),
        "--character-id".to_string(),
        character_id,
    ];
    match crate::sidecar::run_json(root, METRICS_CLI, &args, MINING_TIMEOUT).await {
        Ok(value) => value,
        Err(reason) => json!({ "ok": false, "reason": reason }),
    }
}
