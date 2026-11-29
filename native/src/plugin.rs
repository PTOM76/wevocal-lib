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

/// DLL を開く（VST2 の VSTPluginMain か、VST3 の GetPluginFactory）
pub fn open(path: &std::path::Path, sample_rate: f32, block: usize) -> Result<Box<dyn Plugin>, String> {
    match crate::vst2::Vst2::open(path, sample_rate, block) {
        Ok(p) => Ok(Box::new(p)),
        Err(e2) => crate::vst3::Vst3::open(path, sample_rate, block).map(|p| Box::new(p) as Box<dyn Plugin>).map_err(|e3| format!("{e2} / {e3}")),
    }
}
