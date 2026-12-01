//! このパソコンの VST を探す（決まったフォルダーの VST2 の DLL と VST3）。VST2 は VSTPluginMain か main を書き出している DLL だけを拾う
use std::path::{Path, PathBuf};

/// macOS と Linux で、中身の代わりに送る場所の印（バンドルはフォルダーなので、中身を 1 つのバイト列にできない。WEVOCAL_PATH:場所）
pub const PATH_MARK: &[u8] = b"WEVOCAL_PATH:";

/// 探すフォルダー（Windows は 64 ビットと 32 ビットの Program Files の VST2 と VST3 の決まった場所。macOS と Linux はそれぞれの決まった場所）
fn roots() -> Vec<PathBuf> {
    let mut out = Vec::new();
    let home = std::env::var("HOME").ok().map(PathBuf::from);
    if cfg!(target_os = "macos") {
        for base in [Some(PathBuf::from("/")), home.clone()].into_iter().flatten() {
            out.push(base.join("Library/Audio/Plug-Ins/VST3"));
            out.push(base.join("Library/Audio/Plug-Ins/VST"));
        }
    } else if cfg!(unix) {
        for d in [".vst3", ".vst"] {
            if let Some(h) = &home {
                out.push(h.join(d));
            }
        }
        for d in ["/usr/lib/vst3", "/usr/local/lib/vst3", "/usr/lib/vst", "/usr/local/lib/vst"] {
            out.push(PathBuf::from(d));
        }
    }
    for pf in [std::env::var("ProgramFiles").ok(), std::env::var("ProgramFiles(x86)").ok()].into_iter().flatten() {
        let pf = PathBuf::from(pf);
        for sub in ["VSTPlugins", "Steinberg\\VSTPlugins", "Common Files\\VST2", "Common Files\\Steinberg\\VST2", "Common Files\\VST3"] {
            out.push(pf.join(sub));
        }
    }
    out.extend(EXTRA.lock().unwrap().iter().cloned());
    out
}

/// 利用者が足したフォルダー（画面が探すたびに渡す）
static EXTRA: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

pub fn set_extra_roots(dirs: Vec<String>) {
    *EXTRA.lock().unwrap() = dirs.into_iter().map(PathBuf::from).collect();
}

/// フォルダーを選ぶ画面を出す（選ばなければ None）
pub fn pick_folder() -> Option<String> {
    rfd::FileDialog::new().pick_folder().map(|p| p.to_string_lossy().to_string())
}

/// 見つけた VST（場所、ファイル名、VST3 か、32 ビットか）
#[derive(serde::Serialize)]
pub struct Found {
    path: String,
    name: String,
    vst3: bool,
    bits: u32,
}

pub fn scan() -> Vec<Found> {
    let mut out = Vec::new();
    for r in roots() {
        walk(&r, 0, &mut out);
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out.dedup_by(|a, b| a.path == b.path);
    out
}

fn walk(dir: &Path, depth: u32, out: &mut Vec<Found>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        let lower = name.to_lowercase();
        if p.is_dir() {
            // macOS と Linux は、バンドル（X.vst3、macOS の X.vst）をフォルダーのまま 1 つのプラグインにする
            if !cfg!(windows) && (lower.ends_with(".vst3") || (cfg!(target_os = "macos") && lower.ends_with(".vst"))) {
                push(&p, &name, lower.ends_with(".vst3"), out);
            } else if lower.ends_with(".vst3") {
                // VST3 の束（X.vst3/Contents/x86_64-win/X.vst3）は中の DLL を拾う
                for arch in ["x86_64-win", "x86-win"] {
                    let inner = p.join("Contents").join(arch).join(&name);
                    if inner.is_file() {
                        push(&inner, &name, true, out);
                        break;
                    }
                }
            } else if depth < 4 {
                walk(&p, depth + 1, out);
            }
        } else if lower.ends_with(".vst3") {
            push(&p, &name, true, out);
        } else if (lower.ends_with(".dll") || (!cfg!(windows) && lower.ends_with(".so"))) && exports_vst2(&p) {
            push(&p, &name, false, out);
        }
    }
}

fn push(p: &Path, name: &str, vst3: bool, out: &mut Vec<Found>) {
    // Windows は PE の見出しで 32 ビットか 64 ビットかを見る。macOS と Linux はアプリと同じもの（64 ビット）とみなす
    let bits = if !cfg!(windows) {
        64
    } else {
        match crate::vst32::machine(&crate::vst32::file_head(p)) {
            Some(0x14c) => 32,
            Some(0x8664) => 64,
            _ => return,
        }
    };
    out.push(Found { path: p.to_string_lossy().to_string(), name: name.to_string(), vst3, bits });
}

/// VST2 の入口（VSTPluginMain）の名前がファイルの中にあるか（書き出しの表を読まずに、名前の文字列で見る）
fn exports_vst2(p: &Path) -> bool {
    let Ok(data) = std::fs::read(p) else { return false };
    data.windows(13).any(|w| w == b"VSTPluginMain")
}

/// 探したフォルダーの中の、.dll か .vst3 だけを読む（ほかの場所は読ませない）
pub fn read_plugin(path: &str) -> Option<Vec<u8>> {
    let p = PathBuf::from(path);
    let lower = path.to_lowercase();
    if !(lower.ends_with(".dll") || lower.ends_with(".vst3") || lower.ends_with(".so") || lower.ends_with(".vst")) {
        return None;
    }
    let canon = std::fs::canonicalize(&p).ok()?;
    if !roots().iter().filter_map(|r| std::fs::canonicalize(r).ok()).any(|r| canon.starts_with(r)) {
        return None;
    }
    // バンドル（フォルダー）は、中身の代わりに場所の印を返す（読み込むときにネイティブ側がその場所から開く）
    if canon.is_dir() {
        let mut v = PATH_MARK.to_vec();
        v.extend_from_slice(canon.to_string_lossy().as_bytes());
        return Some(v);
    }
    std::fs::read(canon).ok()
}

/// REAPER の JSFX の置き場所（Effects）。Windows は %APPDATA%\REAPER、macOS は ~/Library/Application Support/REAPER、Linux は ~/.config/REAPER
fn reaper_effects() -> Option<PathBuf> {
    let base = if cfg!(windows) {
        std::env::var("APPDATA").ok().map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        std::env::var("HOME").ok().map(|h| PathBuf::from(h).join("Library/Application Support"))
    } else {
        std::env::var("XDG_CONFIG_HOME").ok().map(PathBuf::from).or_else(|| std::env::var("HOME").ok().map(|h| PathBuf::from(h).join(".config")))
    }?;
    Some(base.join("REAPER").join("Effects"))
}

/// 見つけた JSFX（場所、Effects からの相対のパス（Effects の外なら場所と同じ）、desc の名前）
#[derive(serde::Serialize)]
pub struct FoundJsfx {
    path: String,
    rel: String,
    name: String,
}

/// JSFX を探す（REAPER の Effects と、足したフォルダー。先頭 4 KB に desc: があるファイル。.jsfx-inc や画像などは除く）
pub fn scan_jsfx(extra: &[String]) -> Vec<FoundJsfx> {
    let effects = reaper_effects().and_then(|p| std::fs::canonicalize(p).ok());
    let mut roots: Vec<PathBuf> = effects.iter().cloned().collect();
    roots.extend(extra.iter().map(PathBuf::from));
    let mut out = Vec::new();
    fn walk(d: &Path, depth: u32, effects: &Option<PathBuf>, out: &mut Vec<FoundJsfx>) {
        let Ok(rd) = std::fs::read_dir(d) else { return };
        for e in rd.flatten() {
            if out.len() >= 5000 {
                return;
            }
            let p = e.path();
            if p.is_dir() {
                if depth < 6 && !e.file_name().to_string_lossy().starts_with('.') {
                    walk(&p, depth + 1, effects, out);
                }
                continue;
            }
            let lower = e.file_name().to_string_lossy().to_lowercase();
            let ext = lower.rsplit_once('.').map(|(_, x)| x.to_string());
            if !matches!(ext.as_deref(), None | Some("jsfx") | Some("txt")) && !lower.contains(' ') {
                continue;
            }
            let Ok(mut f) = std::fs::File::open(&p) else { continue };
            let mut head = vec![0u8; 4096];
            let n = std::io::Read::read(&mut f, &mut head).unwrap_or(0);
            let text = String::from_utf8_lossy(&head[..n]);
            let Some(desc) = text.lines().find_map(|l| l.trim_start().strip_prefix("desc:")) else { continue };
            let canon = std::fs::canonicalize(&p).unwrap_or(p.clone());
            let rel = effects.as_ref().and_then(|r| canon.strip_prefix(r).ok()).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_else(|| p.to_string_lossy().to_string());
            out.push(FoundJsfx { path: p.to_string_lossy().to_string(), rel, name: desc.trim().to_string() });
        }
    }
    for r in &roots {
        walk(r, 0, &effects, &mut out);
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out.dedup_by(|a, b| a.path == b.path);
    out
}

/// REAPER の JSFX を読む（Effects からの相対のパス。拡張子が無ければ .jsfx も試す。Effects の外は読ませない）
pub fn read_reaper_jsfx(rel: &str) -> Option<Vec<u8>> {
    let root = std::fs::canonicalize(reaper_effects()?).ok()?;
    let rel = rel.trim_start_matches(['/', '\\']);
    for cand in [rel.to_string(), format!("{rel}.jsfx")] {
        let Ok(p) = std::fs::canonicalize(root.join(&cand)) else { continue };
        if p.starts_with(&root) && p.is_file() {
            return std::fs::read(p).ok();
        }
    }
    None
}

/// フォルダーの中（サブフォルダーも。深さ 8 まで）から、名前が一致するファイルを探す（名前は小文字で比べる。名前 → 最初に見つけた場所）
pub fn find_files(dir: &str, names: &[String]) -> std::collections::HashMap<String, String> {
    let want: std::collections::HashSet<String> = names.iter().map(|n| n.to_lowercase()).collect();
    let mut out = std::collections::HashMap::new();
    fn walk(d: &Path, depth: u32, want: &std::collections::HashSet<String>, out: &mut std::collections::HashMap<String, String>) {
        if out.len() >= want.len() {
            return;
        }
        let Ok(rd) = std::fs::read_dir(d) else { return };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                if depth < 8 {
                    walk(&p, depth + 1, want, out);
                }
            } else {
                let name = e.file_name().to_string_lossy().to_lowercase();
                if want.contains(&name) && !out.contains_key(&name) {
                    out.insert(name, p.to_string_lossy().to_string());
                }
            }
        }
    }
    walk(Path::new(dir), 0, &want, &mut out);
    out
}

/** 音声ファイルを場所から読む（拡張子が音声のものだけ。ほかの DAW から読み込んだプロジェクトの、見つからない音声を元の場所から探す） */
pub fn read_audio(path: &str) -> Option<Vec<u8>> {
    let lower = path.to_lowercase();
    const EXT: [&str; 10] = [".wav", ".wave", ".mp3", ".flac", ".ogg", ".oga", ".opus", ".aif", ".aiff", ".m4a"];
    if !EXT.iter().any(|e| lower.ends_with(e)) {
        return None;
    }
    std::fs::read(path).ok()
}

/// プロジェクトファイルを場所から読む（起動のときに渡されたファイル。拡張子がプロジェクトのものだけ）
pub fn read_project(path: &str) -> Option<Vec<u8>> {
    let lower = path.to_lowercase();
    if ![".wvst", ".wvstudio", ".wvsp"].iter().any(|e| lower.ends_with(e)) {
        return None;
    }
    std::fs::read(path).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 仮の JSFX（拡張子なし、.jsfx、空白を含む名前）を探し、.jsfx-inc と desc の無いファイルは除く
    #[test]
    fn scan_jsfx_finds_desc_files() {
        let dir = std::env::temp_dir().join(format!("wevocal-jsfx-test-{}", std::process::id()));
        let sub = dir.join("mine");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join("plain"), "desc:Plain One\n@sample\n").unwrap();
        std::fs::write(sub.join("two.jsfx"), "// x\ndesc: Second\n").unwrap();
        std::fs::write(sub.join("Name v1.0 (Left)"), "desc:Third\n").unwrap();
        std::fs::write(sub.join("lib.jsfx-inc"), "desc:Not this\n").unwrap();
        std::fs::write(sub.join("notes.txt"), "no description here\n").unwrap();
        let found = scan_jsfx(&[dir.to_string_lossy().to_string()]);
        let names: Vec<_> = found.iter().filter(|f| f.path.contains("wevocal-jsfx-test")).map(|f| f.name.as_str()).collect();
        assert_eq!(names, vec!["Plain One", "Second", "Third"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 名前でファイルを探す（大文字小文字を区別しない、サブフォルダーも）
    #[test]
    fn find_files_by_name() {
        let dir = std::env::temp_dir().join(format!("wevocal-find-test-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("a/b")).unwrap();
        std::fs::write(dir.join("a/b/Vocal.WAV"), b"x").unwrap();
        let r = find_files(&dir.to_string_lossy(), &["vocal.wav".to_string(), "missing.wav".to_string()]);
        assert!(r.get("vocal.wav").is_some_and(|p| p.ends_with("Vocal.WAV")));
        assert!(!r.contains_key("missing.wav"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}