//! VST2 のホスト。64 ビットの DLL を読み込み、AEffect の dispatcher と processReplacing を直接呼ぶ（エミュレーターを通さない）
use std::ffi::{c_void, CStr};
use std::os::raw::c_char;
use std::path::Path;

type Dispatcher = unsafe extern "C" fn(*mut AEffect, i32, i32, isize, *mut c_void, f32) -> isize;
type Process = unsafe extern "C" fn(*mut AEffect, *const *const f32, *const *mut f32, i32);
type SetParameter = unsafe extern "C" fn(*mut AEffect, i32, f32);
type GetParameter = unsafe extern "C" fn(*mut AEffect, i32) -> f32;
type HostCallback = unsafe extern "C" fn(*mut AEffect, i32, i32, isize, *mut c_void, f32) -> isize;
type PluginMain = unsafe extern "C" fn(HostCallback) -> *mut AEffect;

/// VST2 の AEffect（aeffect.h と同じ並び）
#[repr(C)]
pub struct AEffect {
    magic: i32,
    dispatcher: Dispatcher,
    process: Option<Process>,
    set_parameter: SetParameter,
    get_parameter: GetParameter,
    num_programs: i32,
    num_params: i32,
    num_inputs: i32,
    num_outputs: i32,
    flags: i32,
    resvd1: isize,
    resvd2: isize,
    initial_delay: i32,
    real_qualities: i32,
    off_qualities: i32,
    io_ratio: f32,
    object: *mut c_void,
    user: *mut c_void,
    unique_id: i32,
    version: i32,
    process_replacing: Option<Process>,
    process_double_replacing: Option<unsafe extern "C" fn(*mut AEffect, *const *const f64, *const *mut f64, i32)>,
    future: [u8; 56],
}

const MAGIC: i32 = 0x5673_7450; // 'VstP'
const EFF_OPEN: i32 = 0;
const EFF_CLOSE: i32 = 1;
const EFF_GET_PARAM_NAME: i32 = 8;
const EFF_SET_SAMPLE_RATE: i32 = 10;
const EFF_SET_BLOCK_SIZE: i32 = 11;
const EFF_MAINS_CHANGED: i32 = 12;
const EFF_GET_CHUNK: i32 = 23;
const EFF_SET_CHUNK: i32 = 24;
const EFF_GET_EFFECT_NAME: i32 = 45;
const EFF_START_PROCESS: i32 = 71;
const EFF_STOP_PROCESS: i32 = 72;
const FLAG_PROGRAM_CHUNKS: i32 = 1 << 5;
const FLAG_HAS_EDITOR: i32 = 1;
const EFF_EDIT_GET_RECT: i32 = 13;
const EFF_EDIT_OPEN: i32 = 14;
const EFF_EDIT_CLOSE: i32 = 15;
const EFF_EDIT_IDLE: i32 = 19;

/// プラグインの画面で動いたつまみ（AEffect の番地 → (番号, 値)）
static CHANGES: std::sync::Mutex<std::collections::BTreeMap<usize, Vec<(i32, f32)>>> = std::sync::Mutex::new(std::collections::BTreeMap::new());

/// 読み込み中のプラグインが呼ぶホストの関数。版（2400）、サンプルレートなど最小限に答える
unsafe extern "C" fn host_callback(e: *mut AEffect, opcode: i32, index: i32, _value: isize, ptr: *mut c_void, opt: f32) -> isize {
    match opcode {
        // audioMasterAutomate: プラグインの画面でつまみが動いた。画面側が取りに来るまでためる
        0 => {
            CHANGES.lock().unwrap().entry(e as usize).or_default().push((index, opt));
            0
        }
        1 => 2400, // audioMasterVersion
        // audioMasterGetVendorString、audioMasterGetProductString
        32 | 33 => {
            if !ptr.is_null() {
                let s = if opcode == 32 { b"WeVocal\0".as_slice() } else { b"WeVocal\0".as_slice() };
                std::ptr::copy_nonoverlapping(s.as_ptr(), ptr as *mut u8, s.len());
            }
            1
        }
        34 => 1,  // audioMasterGetVendorVersion
        37 => 0,  // audioMasterCanDo（何もできないと答える）
        43 => 1,  // audioMasterGetCurrentProcessLevel（音の処理のスレッド）
        _ => 0,
    }
}

/// 読み込んだプラグイン 1 つ
pub struct Vst2 {
    effect: *mut AEffect,
    _lib: libloading::Library,
    pub name: String,
    pub inputs: usize,
    pub outputs: usize,
    pub params: Vec<String>,
    pub latency: i32,
    block: usize,
    scratch_in: Vec<Vec<f32>>,
    scratch_out: Vec<Vec<f32>>,
}

// プラグインは 1 度に 1 つのスレッドからだけ呼ぶ（呼ぶ側が Mutex で守る）
unsafe impl Send for Vst2 {}

fn dll_error<E: std::fmt::Display>(e: E) -> String {
    format!("VST: {e}")
}

impl Vst2 {
    /// DLL を読み込み、開いて、サンプルレートとブロックの大きさを伝え、処理を始められる状態にする
    pub fn open(path: &Path, sample_rate: f32, block: usize) -> Result<Vst2, String> {
        unsafe {
            let lib = libloading::Library::new(path).map_err(dll_error)?;
            // macOS の古い VST2 は main_macho
            let main: libloading::Symbol<PluginMain> = lib.get(b"VSTPluginMain\0").or_else(|_| lib.get(b"main\0")).or_else(|_| lib.get(b"main_macho\0")).map_err(|_| "VSTPluginMain が無い".to_string())?;
            let effect = main(host_callback);
            if effect.is_null() || (*effect).magic != MAGIC {
                return Err("VST2 のプラグインではない".into());
            }
            let mut p = Vst2 { effect, _lib: lib, name: String::new(), inputs: 0, outputs: 0, params: Vec::new(), latency: 0, block, scratch_in: Vec::new(), scratch_out: Vec::new() };
            p.dispatch(EFF_OPEN, 0, 0, std::ptr::null_mut(), 0.0);
            p.dispatch(EFF_SET_SAMPLE_RATE, 0, 0, std::ptr::null_mut(), sample_rate);
            p.dispatch(EFF_SET_BLOCK_SIZE, 0, block as isize, std::ptr::null_mut(), 0.0);
            p.dispatch(EFF_MAINS_CHANGED, 0, 1, std::ptr::null_mut(), 0.0);
            p.dispatch(EFF_START_PROCESS, 0, 0, std::ptr::null_mut(), 0.0);
            let e = &*effect;
            p.inputs = e.num_inputs.max(0) as usize;
            p.outputs = e.num_outputs.max(0) as usize;
            p.latency = e.initial_delay;
            p.params = (0..e.num_params).map(|i| p.text(EFF_GET_PARAM_NAME, i)).collect();
            p.name = p.text(EFF_GET_EFFECT_NAME, 0);
            p.scratch_in = vec![vec![0.0; block]; p.inputs.max(2)];
            p.scratch_out = vec![vec![0.0; block]; p.outputs.max(2)];
            Ok(p)
        }
    }

    fn dispatch(&mut self, op: i32, index: i32, value: isize, ptr: *mut c_void, opt: f32) -> isize {
        unsafe { ((*self.effect).dispatcher)(self.effect, op, index, value, ptr, opt) }
    }

    /// 文字列を返す opcode（名前など）。256 バイトの場所に書かせる
    fn text(&mut self, op: i32, index: i32) -> String {
        let mut buf = [0u8; 256];
        self.dispatch(op, index, 0, buf.as_mut_ptr() as *mut c_void, 0.0);
        unsafe { CStr::from_ptr(buf.as_ptr() as *const c_char) }.to_string_lossy().into_owned()
    }

    pub fn num_params(&self) -> usize {
        self.params.len()
    }

    pub fn get_param(&self, i: usize) -> f32 {
        unsafe { ((*self.effect).get_parameter)(self.effect, i as i32) }
    }

    pub fn set_param(&mut self, i: usize, v: f32) {
        unsafe { ((*self.effect).set_parameter)(self.effect, i as i32, v) }
    }

    /// 状態（チャンク）。チャンクを持たないプラグインは None（つまみの値だけで戻せる）
    pub fn get_state(&mut self) -> Option<Vec<u8>> {
        if unsafe { (*self.effect).flags } & FLAG_PROGRAM_CHUNKS == 0 {
            return None;
        }
        let mut ptr: *mut c_void = std::ptr::null_mut();
        let n = self.dispatch(EFF_GET_CHUNK, 0, 0, &mut ptr as *mut *mut c_void as *mut c_void, 0.0);
        if ptr.is_null() || n <= 0 {
            return None;
        }
        Some(unsafe { std::slice::from_raw_parts(ptr as *const u8, n as usize) }.to_vec())
    }

    pub fn set_state(&mut self, data: &[u8]) {
        let mut v = data.to_vec();
        self.dispatch(EFF_SET_CHUNK, 0, v.len() as isize, v.as_mut_ptr() as *mut c_void, 0.0);
    }

    /// 左右の入力を処理して、左右の出力に書く（長さは同じ。block より長ければ分けて呼ぶ）
    pub fn process(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]) {
        let n = in_l.len();
        let mut at = 0;
        while at < n {
            let m = (n - at).min(self.block);
            for (k, ch) in self.scratch_in.iter_mut().enumerate() {
                ch[..m].copy_from_slice(&(if k % 2 == 0 { in_l } else { in_r })[at..at + m]);
            }
            for ch in self.scratch_out.iter_mut() {
                ch[..m].fill(0.0);
            }
            let ins: Vec<*const f32> = self.scratch_in.iter().map(|c| c.as_ptr()).collect();
            let outs: Vec<*mut f32> = self.scratch_out.iter_mut().map(|c| c.as_mut_ptr()).collect();
            unsafe {
                if let Some(f) = (*self.effect).process_replacing {
                    f(self.effect, ins.as_ptr(), outs.as_ptr(), m as i32);
                }
            }
            out_l[at..at + m].copy_from_slice(&self.scratch_out[0][..m]);
            let r = if self.outputs >= 2 { 1 } else { 0 };
            out_r[at..at + m].copy_from_slice(&self.scratch_out[r][..m]);
            at += m;
        }
    }
}

impl Vst2 {
    pub fn has_editor(&self) -> bool {
        (unsafe { (*self.effect).flags } & FLAG_HAS_EDITOR) != 0
    }

    /// 画面を親のウィンドウ（HWND）に付け、大きさ（幅, 高さ）を返す
    pub fn editor_open(&mut self, parent: *mut c_void) -> Option<(i32, i32)> {
        if !self.has_editor() {
            return None;
        }
        self.dispatch(EFF_EDIT_OPEN, 0, 0, parent, 0.0);
        let mut rect: *mut i16 = std::ptr::null_mut();
        self.dispatch(EFF_EDIT_GET_RECT, 0, 0, &mut rect as *mut *mut i16 as *mut c_void, 0.0);
        if rect.is_null() {
            return Some((400, 300));
        }
        // ERect: top, left, bottom, right（16 ビット）
        let r = unsafe { std::slice::from_raw_parts(rect, 4) };
        Some(((r[3] - r[1]) as i32, (r[2] - r[0]) as i32))
    }

    pub fn editor_idle(&mut self) {
        self.dispatch(EFF_EDIT_IDLE, 0, 0, std::ptr::null_mut(), 0.0);
    }

    pub fn editor_close(&mut self) {
        self.dispatch(EFF_EDIT_CLOSE, 0, 0, std::ptr::null_mut(), 0.0);
    }

    /// 画面で動いたつまみ（前に取ってから）
    pub fn take_changes(&self) -> Vec<(i32, f32)> {
        CHANGES.lock().unwrap().remove(&(self.effect as usize)).unwrap_or_default()
    }
}

impl Drop for Vst2 {
    fn drop(&mut self) {
        CHANGES.lock().unwrap().remove(&(self.effect as usize));
        self.dispatch(EFF_STOP_PROCESS, 0, 0, std::ptr::null_mut(), 0.0);
        self.dispatch(EFF_MAINS_CHANGED, 0, 0, std::ptr::null_mut(), 0.0);
        self.dispatch(EFF_CLOSE, 0, 0, std::ptr::null_mut(), 0.0);
    }
}

impl crate::plugin::Plugin for Vst2 {
    fn name(&self) -> String {
        self.name.clone()
    }
    fn inputs(&self) -> usize {
        self.inputs
    }
    fn outputs(&self) -> usize {
        self.outputs
    }
    fn params(&self) -> Vec<String> {
        self.params.clone()
    }
    fn latency(&self) -> i32 {
        self.latency
    }
    fn num_params(&self) -> usize {
        self.params.len()
    }
    fn get_param(&mut self, i: usize) -> f32 {
        Vst2::get_param(self, i)
    }
    fn set_param(&mut self, i: usize, v: f32) {
        Vst2::set_param(self, i, v)
    }
    fn get_state(&mut self) -> Option<Vec<u8>> {
        Vst2::get_state(self)
    }
    fn set_state(&mut self, data: &[u8]) {
        Vst2::set_state(self, data)
    }
    fn process(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]) {
        Vst2::process(self, in_l, in_r, out_l, out_r)
    }
    fn has_editor(&self) -> bool {
        Vst2::has_editor(self)
    }
    fn editor_open(&mut self, parent: *mut c_void) -> Option<(i32, i32)> {
        Vst2::editor_open(self, parent)
    }
    fn editor_idle(&mut self) {
        Vst2::editor_idle(self)
    }
    fn editor_close(&mut self) {
        Vst2::editor_close(self)
    }
    fn take_changes(&mut self) -> Vec<(i32, f32)> {
        Vst2::take_changes(self)
    }
}
