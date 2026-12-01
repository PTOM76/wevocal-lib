//! ネイティブ版のファイルの出し入れ（画面のファイルの仕組み（File System Access）の代わり。許可を求めずにパスで読み書きする）。
//! /fs/pick（OS のファイルとフォルダーの画面）、/fs/list、/fs/read、/fs/write、/fs/remove、/fs/stat
use std::collections::HashMap;
use std::path::Path;

pub fn handle(method: &str, path: &str, q: &HashMap<String, String>, body: &[u8]) -> Option<Result<Vec<u8>, String>> {
    let p = || q.get("path").cloned().unwrap_or_default();
    let json = |v: serde_json::Value| Ok(v.to_string().into_bytes());
    Some(match (method, path) {
        ("GET", "/fs/pick") => json(pick(q)),
        ("GET", "/fs/list") => {
            let Ok(rd) = std::fs::read_dir(p()) else { return Some(Err("not a folder".into())) };
            let items: Vec<_> = rd.flatten().map(|e| serde_json::json!({ "name": e.file_name().to_string_lossy(), "dir": e.path().is_dir() })).collect();
            json(serde_json::Value::Array(items))
        }
        ("GET", "/fs/read") => std::fs::read(p()).map_err(|e| e.to_string()),
        ("POST", "/fs/write") => {
            let target = p();
            if let Some(dir) = Path::new(&target).parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            std::fs::write(&target, body).map(|_| Vec::new()).map_err(|e| e.to_string())
        }
        ("POST", "/fs/mkdir") => std::fs::create_dir_all(p()).map(|_| Vec::new()).map_err(|e| e.to_string()),
        ("POST", "/fs/remove") => {
            let target = p();
            let r = if Path::new(&target).is_dir() {
                if q.get("recursive").is_some_and(|v| v == "1") { std::fs::remove_dir_all(&target) } else { std::fs::remove_dir(&target) }
            } else {
                std::fs::remove_file(&target)
            };
            r.map(|_| Vec::new()).map_err(|e| e.to_string())
        }
        ("GET", "/fs/stat") => {
            let target = p();
            let m = std::fs::metadata(&target);
            json(match m {
                Ok(m) => serde_json::json!({ "exists": true, "dir": m.is_dir(), "size": m.len(), "modified": m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64) }),
                Err(_) => serde_json::json!({ "exists": false }),
            })
        }
        _ => return None,
    })
}

/// OS の画面で選ぶ。kind は dir（フォルダー）、open（ファイル。multiple=1 で複数）、save（保存先。name は初めの名前）。
/// exts はカンマ区切りの拡張子（. なし）。選ばなければ null、選んだら場所（複数なら配列）
fn pick(q: &HashMap<String, String>) -> serde_json::Value {
    let mut d = rfd::FileDialog::new();
    if let Some(exts) = q.get("exts").filter(|e| !e.is_empty()) {
        let list: Vec<&str> = exts.split(',').collect();
        d = d.add_filter(q.get("desc").map(String::as_str).unwrap_or("Files"), &list);
    }
    if let Some(name) = q.get("name") {
        d = d.set_file_name(name);
    }
    let s = |p: std::path::PathBuf| serde_json::Value::String(p.to_string_lossy().to_string());
    match q.get("kind").map(String::as_str).unwrap_or("open") {
        "dir" => d.pick_folder().map(s).unwrap_or(serde_json::Value::Null),
        "save" => d.save_file().map(s).unwrap_or(serde_json::Value::Null),
        _ if q.get("multiple").is_some_and(|v| v == "1") => d.pick_files().map(|v| serde_json::Value::Array(v.into_iter().map(s).collect())).unwrap_or(serde_json::Value::Null),
        _ => d.pick_file().map(s).unwrap_or(serde_json::Value::Null),
    }
}
