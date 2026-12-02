//! 受控客户端增强组件清单。
//!
//! 有两层来源：
//!   1) **内置兜底**（本文件）：随启动器发布，永远不会被远程内容顶掉成更旧的版本；
//!   2) **运行时清单**：`https://evejs.5318.cm/down/dlss5.json`（我们自己的 R2），
//!      上游更新 -> 我们测试并镜像 -> 上传新 zip + 改这份清单，用户端无需换启动器即可收到更新。
//!
//! 两层都只接受**固定 URL + 固定 SHA-256**，绝不跟随上游 GitHub `latest`。

/// 组件 id（与上游 `evejs-launcher.mod.json` 的 `id` 一致）
pub const COMPONENT_ID: &str = "evejs-dlss5";

/// 展示名
pub const DISPLAY_NAME: &str = "EveJS DLSS5 + ReShade";

/// ZIP 内顶层目录名（包根 = `packages/<version>/DLSS5`）
pub const PACKAGE_ROOT_DIR: &str = "DLSS5";

/// 一个受控组件包
#[derive(Debug, Clone)]
pub struct PackageSpec {
    pub version: String,
    pub url: String,
    /// 小写十六进制 SHA-256
    pub sha256: String,
    /// 期望的 ZIP 字节数（0 表示不校验）
    pub size: u64,
    /// 上游 helper 接受的客户端构建号
    pub supported_client_builds: Vec<u32>,
}

/// 运行时清单地址（我们自己的 R2；信任边界与 `down/index.json` 相同）。
pub const MANIFEST_URL: &str = "https://evejs.5318.cm/down/dlss5.json";

/// 内置兜底的最新版（0.5.17）。
///
/// SHA-256 由维护者在测试通过后固定：`634e4356…b3026`（2,583,523 字节）。
pub fn embedded() -> PackageSpec {
    PackageSpec {
        version: "0.5.17".to_string(),
        url: "https://github.com/V0nCleef/EveJS-DLSS5/releases/download/v0.5.17/EveJS-DLSS5-0.5.17.zip".to_string(),
        sha256: "634e4356890cb23f5409f556ab655d467c9a0ae40c97d54d2cecd231c35b3026".to_string(),
        size: 2_583_523,
        supported_client_builds: vec![3_396_210, 3_724_492],
    }
}
