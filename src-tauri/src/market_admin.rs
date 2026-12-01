//! 玩家市场挂单的读写通道。
//!
//! 订单协议、校验与市场服务调用都在服务端自带的
//! `tools/ConfigEditor/core/editorCore.js`。启动器只通过随包侧车
//! `market-admin-cli.js` 调用它的 `market-status` / `market-orders` /
//! `market-place` / `market-modify` / `market-cancel`，不在 Rust 或渲染层
//! 复制第二套市场规则，也不直接写 market.sqlite。
//!
//! 读写都要求市场服务在线；侧车会连服务端市场服务的本地端口，失败时把原因原样透出。
use serde_json::Value;
use std::path::Path;
use std::time::Duration;

use crate::sidecar;

const MARKET_ADMIN_CLI: &str = "market-admin-cli.js";
const MARKET_ORDER_READ_TIMEOUT: Duration = Duration::from_secs(60);
const MARKET_ORDER_WRITE_TIMEOUT: Duration = Duration::from_secs(180);

async fn call(root: &Path, args: Vec<String>, stdin: Option<&str>, timeout: Duration) -> Value {
    sidecar::call_sidecar(root, MARKET_ADMIN_CLI, "玩家挂单", args, stdin, timeout).await
}

fn base_args(root: &Path, command: &str) -> Vec<String> {
    vec![
        command.to_string(),
        "--root".to_string(),
        root.to_string_lossy().to_string(),
    ]
}

pub async fn status(root: &Path) -> Value {
    call(
        root,
        base_args(root, "status"),
        None,
        MARKET_ORDER_READ_TIMEOUT,
    )
    .await
}

pub async fn orders(root: &Path, owner: &str, corp: bool) -> Value {
    let mut args = base_args(root, "orders");
    args.push("--owner".to_string());
    args.push(owner.to_string());
    if corp {
        args.push("--corp".to_string());
    }
    call(root, args, None, MARKET_ORDER_READ_TIMEOUT).await
}

pub async fn place(root: &Path, payload: &Value) -> Value {
    call(
        root,
        base_args(root, "place"),
        Some(&payload.to_string()),
        MARKET_ORDER_WRITE_TIMEOUT,
    )
    .await
}

pub async fn modify(root: &Path, payload: &Value) -> Value {
    call(
        root,
        base_args(root, "modify"),
        Some(&payload.to_string()),
        MARKET_ORDER_WRITE_TIMEOUT,
    )
    .await
}

pub async fn cancel(root: &Path, order_id: &str) -> Value {
    let mut args = base_args(root, "cancel");
    args.push("--order".to_string());
    args.push(order_id.to_string());
    call(root, args, None, MARKET_ORDER_WRITE_TIMEOUT).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vendored_cli_reuses_the_server_config_editor_core() {
        let vendored = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("vendor")
            .join("cli")
            .join(MARKET_ADMIN_CLI);
        assert!(vendored.is_file(), "随包侧车缺失：{}", vendored.display());
        let text = std::fs::read_to_string(vendored).unwrap();
        assert!(
            text.contains("tools")
                && text.contains("ConfigEditor")
                && text.contains("editorCore.js")
                && text.contains("market-orders")
                && text.contains("market-place")
                && text.contains("market-cancel"),
            "挂单侧车必须调用服务端 Config Editor core 的 market-* 命令"
        );
    }
}
