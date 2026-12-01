//! VST2 と VST3 を同じに扱うための形（窓口 protocol.rs はこれだけを使う）
use std::ffi::c_void;

pub trait Plugin: Send {
    fn name(&self) -> String;
    fn inputs(&self) -> usize;
    fn outputs(&self) -> usize;
    /// つまみの名前（番号の順）
    fn params(&self) -> Vec<String>;
    fn latency(&self) -> i32;
    fn num_params(&self) -> usize {
        self.params().len()
    }
    fn get_param(&mut self, i: usize) -> f32;
    fn set_param(&mut self, i: usize, v: f32);
    /// 状態（保存して戻せる塊）。無ければ None
    fn get_state(&mut self) -> Option<Vec<u8>>;
    fn set_state(&mut self, data: &[u8]);
    /// 左右を処理する（長さは同じ）
    fn process(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]);
    fn has_editor(&self) -> bool;
    /// 画面を親のウィンドウに付け、(幅, 高さ) を返す
    fn editor_open(&mut self, parent: *mut c_void) -> Option<(i32, i32)>;
    fn editor_idle(&mut self);
    fn editor_close(&mut self);
    /// 画面で動いたつまみ（番号, 値）。取ったら消える
    fn take_changes(&mut self) -> Vec<(i32, f32)>;
}

/// プラグインの本体（読み込むファイル）。バンドル（X.vst3、macOS の X.vst のフォルダー）なら、中の OS ごとの場所（Windows は Contents/x86_64-win/X.vst3、
/// macOS は Contents/MacOS/X、Linux は Contents/x86_64-linux/X.so）。ファイルならそのまま
pub fn binary_of(path: &std::path::Path) -> std::path::PathBuf {
    if !path.is_dir() {
        return path.to_path_buf();
    }
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let stem = path.file_stem().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let contents = path.join("Contents");
    let cands = if cfg!(windows) {
        vec![contents.join("x86_64-win").join(&name)]
    } else if cfg!(target_os = "macos") {
        vec![contents.join("MacOS").join(&stem)]
    } else {
        vec![contents.join(format!("{}-linux", std::env::consts::ARCH)).join(format!("{stem}.so"))]
    };
    cands.into_iter().find(|p| p.is_file()).unwrap_or_else(|| path.to_path_buf())
}

/// DLL を開く（VST2 の VSTPluginMain か、VST3 の GetPluginFactory）。path はファイルかバンドル
pub fn open(path: &std::path::Path, sample_rate: f32, block: usize) -> Result<Box<dyn Plugin>, String> {
    match crate::vst2::Vst2::open(&binary_of(path), sample_rate, block) {
        Ok(p) => Ok(Box::new(p)),
        Err(e2) => crate::vst3::Vst3::open(path, sample_rate, block).map(|p| Box::new(p) as Box<dyn Plugin>).map_err(|e3| format!("{e2} / {e3}")),
    }
}
