//! 发布包里的 `.ps1` 未必带 UTF-8 BOM。中文系统的 Windows PowerShell 5.1 见到无 BOM
//! 文件会按 ANSI（CP936/GBK）解码：注释里的框线字符（U+2550 等）的 UTF-8 续字节会把
//! 行尾换行吃掉，注释吞掉下一行，脚本直接解析失败（`UnexpectedToken`）。运行前补上
//! BOM，PowerShell 就稳定按 UTF-8 读，脚本内容一个字都不改。
use std::fs;
use std::io;
use std::path::Path;

const BOM: [u8; 3] = [0xEF, 0xBB, 0xBF];

/// 给单个脚本补 BOM；已有 BOM 就跳过。
pub fn ensure_bom(script: &Path) -> io::Result<()> {
    let bytes = fs::read(script)?;
    if bytes.starts_with(&BOM) {
        return Ok(());
    }
    let mut out = Vec::with_capacity(bytes.len() + BOM.len());
    out.extend_from_slice(&BOM);
    out.extend_from_slice(&bytes);
    fs::write(script, out)
}

/// 把目录树下所有 `.ps1` 补上 BOM（解压/换版后、跑安装向导前统一处理）。
pub fn ensure_bom_tree(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if path.file_name().and_then(|name| name.to_str()) == Some("node_modules") {
                continue;
            }
            ensure_bom_tree(&path);
        } else if path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("ps1"))
        {
            let _ = ensure_bom(&path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_bom_prepends_once_and_keeps_content() {
        let dir = crate::testdir::temp_dir("ps-script", "bom");
        let script = dir.join("a.ps1");
        let text = "# 标题\nWrite-Host 1\n";
        fs::write(&script, text).unwrap();
        ensure_bom(&script).unwrap();
        ensure_bom(&script).unwrap();
        let bytes = fs::read(&script).unwrap();
        assert!(bytes.starts_with(&BOM));
        assert_eq!(bytes.len(), BOM.len() + text.len());
        assert_eq!(&bytes[BOM.len()..], text.as_bytes());
    }

    #[test]
    fn ensure_bom_tree_walks_nested_and_ignores_other_files() {
        let dir = crate::testdir::temp_dir("ps-script", "tree");
        let nested = dir.join("tools").join("Setup");
        fs::create_dir_all(&nested).unwrap();
        let script = nested.join("Setup.ps1");
        fs::write(&script, "Write-Host 1\n").unwrap();
        let bat = nested.join("Run.bat");
        fs::write(&bat, "echo 1\n").unwrap();
        ensure_bom_tree(&dir);
        assert!(fs::read(&script).unwrap().starts_with(&BOM));
        assert_eq!(fs::read(&bat).unwrap(), b"echo 1\n");
    }
}
