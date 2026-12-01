//! 角色资产编辑器的读写通道。
//!
//! 账号、角色、技能、钱包和机库的记录形状与保存校验都在服务端自带的
//! `tools/ConfigEditor/core/editorCore.js`。启动器只通过随包侧车 `pilot-cli.js`
//! 调用它的 `pilots` / `pilot` / `pilot-catalog` / `pilot-save` 命令，
//! 不在 Rust 或渲染层复制第二套 SQLite 规则。
//!
//! 副作用边界：写操作只通过服务端 Config Editor 的 `pilot-save` 执行；该命令自己会
//! 获取 GameStore maintenance lease、校验整份载荷并生成 SQLite 备份。非源码文件之外
//! 不直接拼接 SQL。服务运行中读可以，写由 IPC 层统一拒绝。
use serde_json::Value;
use std::path::Path;
use std::time::Duration;

use crate::sidecar;

const PILOT_CLI: &str = "pilot-cli.js";
const PILOT_READ_TIMEOUT: Duration = Duration::from_secs(60);
const PILOT_CATALOG_TIMEOUT: Duration = Duration::from_secs(90);
const PILOT_SEARCH_TIMEOUT: Duration = Duration::from_secs(45);
const PILOT_SAVE_TIMEOUT: Duration = Duration::from_secs(180);

pub(crate) async fn call(
    root: &Path,
    args: Vec<String>,
    stdin: Option<&str>,
    timeout: Duration,
) -> Value {
    sidecar::call_sidecar(root, PILOT_CLI, "角色资产", args, stdin, timeout).await
}

pub async fn list(root: &Path) -> Value {
    call(
        root,
        vec![
            "list".to_string(),
            "--root".to_string(),
            root.to_string_lossy().to_string(),
        ],
        None,
        PILOT_READ_TIMEOUT,
    )
    .await
}

pub async fn read(root: &Path, character_id: &str, locale: &str) -> Value {
    let mut args = vec![
        "read".to_string(),
        "--root".to_string(),
        root.to_string_lossy().to_string(),
        "--id".to_string(),
        character_id.to_string(),
    ];
    push_locale(&mut args, locale);
    call(root, args, None, PILOT_READ_TIMEOUT).await
}

pub async fn catalog(root: &Path, locale: &str) -> Value {
    let mut args = vec![
        "catalog".to_string(),
        "--root".to_string(),
        root.to_string_lossy().to_string(),
    ];
    push_locale(&mut args, locale);
    call(root, args, None, PILOT_CATALOG_TIMEOUT).await
}

pub async fn search(root: &Path, kind: &str, query: &str, locale: &str) -> Value {
    let mut args = vec![
        "search".to_string(),
        "--root".to_string(),
        root.to_string_lossy().to_string(),
        "--kind".to_string(),
        kind.to_string(),
        "--query".to_string(),
        query.to_string(),
    ];
    push_locale(&mut args, locale);
    call(root, args, None, PILOT_SEARCH_TIMEOUT).await
}

fn push_locale(args: &mut Vec<String>, locale: &str) {
    let locale = locale.trim();
    if !locale.is_empty() {
        args.push("--locale".to_string());
        args.push(locale.to_string());
    }
}

pub async fn portrait(root: &Path, character_id: &str, size: u32) -> Value {
    call(
        root,
        vec![
            "portrait".to_string(),
            "--root".to_string(),
            root.to_string_lossy().to_string(),
            "--id".to_string(),
            character_id.to_string(),
            "--size".to_string(),
            size.clamp(64, 1024).to_string(),
        ],
        None,
        PILOT_READ_TIMEOUT,
    )
    .await
}

pub async fn save(root: &Path, payload: &Value) -> Value {
    call(
        root,
        vec![
            "save".to_string(),
            "--root".to_string(),
            root.to_string_lossy().to_string(),
        ],
        Some(&payload.to_string()),
        PILOT_SAVE_TIMEOUT,
    )
    .await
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
            .join(PILOT_CLI);
        assert!(vendored.is_file(), "随包侧车缺失：{}", vendored.display());
        let text = std::fs::read_to_string(vendored).unwrap();
        assert!(
            text.contains("tools")
                && text.contains("ConfigEditor")
                && text.contains("editorCore.js")
                && text.contains("pilot-save"),
            "角色侧车必须调用服务端 Config Editor core 的 pilot-save"
        );
        assert!(
            text.contains("silenceConsole") && text.contains("rawStdoutWrite"),
            "侧车必须把服务端日志移出 JSON stdout"
        );
        assert!(
            text.contains("sanitizeSecrets") && text.contains("restoreSensitiveAccountFields"),
            "侧车必须从读回包移除账号密钥，并在保存时从当前记录补回"
        );
        assert!(
            text.contains("types.jsonl")
                && text.contains("pilot-sde")
                && text.contains("--locale"),
            "角色类型本地化必须从本机 SDE 构建临时缓存，不能把全量名称塞回安装包"
        );
    }
}
