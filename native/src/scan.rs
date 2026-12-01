//! このパソコンの VST を探す（決まったフォルダーの VST2 の DLL と VST3）。VST2 は VSTPluginMain か main を書き出している DLL だけを拾う
use std::path::{Path, PathBuf};

/// 探すフォルダー（64 ビットと 32 ビットの Program Files、VST2 と VST3 の決まった場所）
fn roots() -> Vec<PathBuf> {
    let mut out = Vec::new();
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
            // VST3 の束（X.vst3/Contents/x86_64-win/X.vst3）は中の DLL を拾う
            if lower.ends_with(".vst3") {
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
        } else if lower.ends_with(".dll") && exports_vst2(&p) {
            push(&p, &name, false, out);
        }
    }
}

fn push(p: &Path, name: &str, vst3: bool, out: &mut Vec<Found>) {
    let bits = match crate::vst32::machine(&crate::vst32::file_head(p)) {
        Some(0x14c) => 32,
        Some(0x8664) => 64,
        _ => return,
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
    if !(lower.ends_with(".dll") || lower.ends_with(".vst3")) {
        return None;
    }
    let canon = std::fs::canonicalize(&p).ok()?;
    if !roots().iter().filter_map(|r| std::fs::canonicalize(r).ok()).any(|r| canon.starts_with(r)) {
        return None;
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
