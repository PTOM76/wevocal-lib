//! VST3 のホスト。DLL の GetPluginFactory から音の処理のクラス（IComponent、IAudioProcessor）とコントローラー（IEditController）を作り、
//! 直接呼ぶ。ホストの側の COM のオブジェクト（IHostApplication、IBStream、IComponentHandler、IParameterChanges）はここで作る。
//! 関数の並び（vtable の番号）は VST3 SDK のヘッダーと同じ
use std::ffi::{c_char, c_void, CStr};
use std::path::Path;
use std::sync::{Arc, Mutex};

type TResult = i32;
const OK: TResult = 0;
const FALSE: TResult = 1;
const NO_INTERFACE: TResult = 0x8000_4002u32 as i32;
const NOT_IMPL: TResult = 0x8000_4001u32 as i32;

/// インターフェースの id（DECLARE_CLASS_IID の 4 つの数を Windows の並びにしたもの）
const fn tuid(l1: u32, l2: u32, l3: u32, l4: u32) -> [u8; 16] {
    [l1 as u8, (l1 >> 8) as u8, (l1 >> 16) as u8, (l1 >> 24) as u8, (l2 >> 16) as u8, (l2 >> 24) as u8, l2 as u8, (l2 >> 8) as u8, (l3 >> 24) as u8, (l3 >> 16) as u8, (l3 >> 8) as u8, l3 as u8, (l4 >> 24) as u8, (l4 >> 16) as u8, (l4 >> 8) as u8, l4 as u8]
}
const IID_FUNKNOWN: [u8; 16] = tuid(0x00000000, 0x00000000, 0xC0000000, 0x00000046);
const IID_ICOMPONENT: [u8; 16] = tuid(0xE831FF31, 0xF2D54301, 0x928EBBEE, 0x25697802);
const IID_IAUDIOPROCESSOR: [u8; 16] = tuid(0x42043F99, 0xB7DA453C, 0xA569E79D, 0x9AAEC33D);
const IID_IEDITCONTROLLER: [u8; 16] = tuid(0xDCD7BBE3, 0x7742448D, 0xA874AACC, 0x979C759E);
const IID_IHOSTAPPLICATION: [u8; 16] = tuid(0x58E595CC, 0xDB2D4969, 0x8B6AAF8C, 0x36A664E5);
const IID_IBSTREAM: [u8; 16] = tuid(0xC3BF6EA2, 0x30994752, 0x9B6BF990, 0x1EE33E9B);
const IID_IPARAMETERCHANGES: [u8; 16] = tuid(0xA4779663, 0x0BB64A56, 0xB44384A8, 0x466FEB9D);
const IID_IPARAMVALUEQUEUE: [u8; 16] = tuid(0x01263A18, 0xED074F6F, 0x98C9D356, 0x4686F9BA);
const IID_ICOMPONENTHANDLER: [u8; 16] = tuid(0x93A0BEA3, 0x0BD045DB, 0x8E890B0C, 0xC1E46AC6);
const IID_ICONNECTIONPOINT: [u8; 16] = tuid(0x70A4156F, 0x6E6E4026, 0x989148BF, 0xAA60D8D1);

/// COM のオブジェクトの関数の表を、番号で引いて呼ぶ
unsafe fn vt(obj: *mut c_void, i: usize) -> *const c_void {
    *(*(obj as *const *const *const c_void)).add(i)
}
macro_rules! call {
    ($obj:expr, $i:expr, fn($($t:ty),*) -> $r:ty, $($a:expr),*) => {{
        let f: unsafe extern "system" fn(*mut c_void $(, $t)*) -> $r = std::mem::transmute(vt($obj, $i));
        f($obj $(, $a)*)
    }};
}
unsafe fn release(obj: *mut c_void) {
    if !obj.is_null() {
        call!(obj, 2, fn() -> u32,);
    }
}
unsafe fn query(obj: *mut c_void, iid: &[u8; 16]) -> *mut c_void {
    let mut out: *mut c_void = std::ptr::null_mut();
    call!(obj, 0, fn(*const u8, *mut *mut c_void) -> TResult, iid.as_ptr(), &mut out);
    out
}

// ---- ホストの側の COM のオブジェクト。先頭に関数の表の場所を置き、後ろに中身を持つ（数えずに作ったまま。プラグインが閉じるまで残す） ----

#[repr(C)]
struct Obj<T> {
    vtbl: *const *const c_void,
    iid: [u8; 16],
    data: T,
}

unsafe extern "system" fn qi<T>(this: *mut Obj<T>, iid: *const u8, out: *mut *mut c_void) -> TResult {
    let id = std::slice::from_raw_parts(iid, 16);
    if id == IID_FUNKNOWN || id == (*this).iid {
        *out = this as *mut c_void;
        OK
    } else {
        *out = std::ptr::null_mut();
        NO_INTERFACE
    }
}
unsafe extern "system" fn add_ref(_this: *mut c_void) -> u32 {
    1
}

fn make<T>(vtbl: &'static [*const c_void], iid: [u8; 16], data: T) -> *mut Obj<T> {
    Box::into_raw(Box::new(Obj { vtbl: vtbl.as_ptr(), iid, data }))
}

struct Table(Vec<*const c_void>);
unsafe impl Sync for Table {}
unsafe impl Send for Table {}

// IHostApplication: getName(String128)、createInstance（作らない）
unsafe extern "system" fn host_name(_this: *mut c_void, name: *mut u16) -> TResult {
    for (i, u) in "WeVocal".encode_utf16().chain(std::iter::once(0)).enumerate() {
        *name.add(i) = u;
    }
    OK
}
unsafe extern "system" fn host_create(_this: *mut c_void, _cid: *const u8, _iid: *const u8, out: *mut *mut c_void) -> TResult {
    *out = std::ptr::null_mut();
    NOT_IMPL
}
fn host_vtbl() -> &'static [*const c_void] {
    static T: std::sync::OnceLock<Table> = std::sync::OnceLock::new();
    &T.get_or_init(|| Table(vec![qi::<()> as *const c_void, add_ref as *const c_void, add_ref as *const c_void, host_name as *const c_void, host_create as *const c_void])).0
}

// IBStream（メモリの中）: read、write、seek、tell
struct Stream {
    data: Vec<u8>,
    pos: usize,
}
unsafe extern "system" fn s_read(this: *mut Obj<Stream>, buf: *mut u8, n: i32, read: *mut i32) -> TResult {
    let s = &mut (*this).data;
    let k = (n.max(0) as usize).min(s.data.len().saturating_sub(s.pos));
    std::ptr::copy_nonoverlapping(s.data.as_ptr().add(s.pos), buf, k);
    s.pos += k;
    if !read.is_null() {
        *read = k as i32;
    }
    OK
}
unsafe extern "system" fn s_write(this: *mut Obj<Stream>, buf: *const u8, n: i32, written: *mut i32) -> TResult {
    let s = &mut (*this).data;
    let n = n.max(0) as usize;
    if s.data.len() < s.pos + n {
        s.data.resize(s.pos + n, 0);
    }
    std::ptr::copy_nonoverlapping(buf, s.data.as_mut_ptr().add(s.pos), n);
    s.pos += n;
    if !written.is_null() {
        *written = n as i32;
    }
    OK
}
unsafe extern "system" fn s_seek(this: *mut Obj<Stream>, pos: i64, mode: i32, result: *mut i64) -> TResult {
    let s = &mut (*this).data;
    let base = match mode {
        1 => s.pos as i64,
        2 => s.data.len() as i64,
        _ => 0,
    };
    s.pos = (base + pos).clamp(0, s.data.len() as i64) as usize;
    if !result.is_null() {
        *result = s.pos as i64;
    }
    OK
}
unsafe extern "system" fn s_tell(this: *mut Obj<Stream>, pos: *mut i64) -> TResult {
    if !pos.is_null() {
        *pos = (*this).data.pos as i64;
    }
    OK
}
fn stream_vtbl() -> &'static [*const c_void] {
    static T: std::sync::OnceLock<Table> = std::sync::OnceLock::new();
    &T.get_or_init(|| Table(vec![qi::<Stream> as *const c_void, add_ref as *const c_void, add_ref as *const c_void, s_read as *const c_void, s_write as *const c_void, s_seek as *const c_void, s_tell as *const c_void])).0
}
/// 中身 data の IBStream を作って f に渡し、そのあとの中身を返す
fn with_stream(data: &[u8], f: impl FnOnce(*mut c_void)) -> Vec<u8> {
    let obj = make(stream_vtbl(), IID_IBSTREAM, Stream { data: data.to_vec(), pos: 0 });
    f(obj as *mut c_void);
    let b = unsafe { Box::from_raw(obj) };
    b.data.data
}

// IComponentHandler: beginEdit、performEdit(id, value)、endEdit、restartComponent。performEdit をためる
type Edits = Arc<Mutex<Vec<(u32, f64)>>>;
unsafe extern "system" fn h_ok(_this: *mut c_void, _id: u32) -> TResult {
    OK
}
unsafe extern "system" fn h_perform(this: *mut Obj<Edits>, id: u32, value: f64) -> TResult {
    (*this).data.lock().unwrap().push((id, value));
    OK
}
fn handler_vtbl() -> &'static [*const c_void] {
    static T: std::sync::OnceLock<Table> = std::sync::OnceLock::new();
    &T.get_or_init(|| Table(vec![qi::<Edits> as *const c_void, add_ref as *const c_void, add_ref as *const c_void, h_ok as *const c_void, h_perform as *const c_void, h_ok as *const c_void, h_ok as *const c_void])).0
}

// IParameterChanges と IParamValueQueue（ブロックの頭で 1 点だけ）
struct Queue {
    id: u32,
    value: f64,
}
unsafe extern "system" fn q_id(this: *mut Obj<Queue>) -> u32 {
    (*this).data.id
}
unsafe extern "system" fn q_count(_this: *mut c_void) -> i32 {
    1
}
unsafe extern "system" fn q_point(this: *mut Obj<Queue>, _index: i32, offset: *mut i32, value: *mut f64) -> TResult {
    *offset = 0;
    *value = (*this).data.value;
    OK
}
unsafe extern "system" fn q_add(_this: *mut c_void, _o: i32, _v: f64, index: *mut i32) -> TResult {
    if !index.is_null() {
        *index = 0;
    }
    FALSE
}
fn queue_vtbl() -> &'static [*const c_void] {
    static T: std::sync::OnceLock<Table> = std::sync::OnceLock::new();
    &T.get_or_init(|| Table(vec![qi::<Queue> as *const c_void, add_ref as *const c_void, add_ref as *const c_void, q_id as *const c_void, q_count as *const c_void, q_point as *const c_void, q_add as *const c_void])).0
}
struct Changes {
    queues: Vec<*mut Obj<Queue>>,
    count: usize,
}
unsafe extern "system" fn c_count(this: *mut Obj<Changes>) -> i32 {
    (*this).data.count as i32
}
unsafe extern "system" fn c_data(this: *mut Obj<Changes>, index: i32) -> *mut c_void {
    let d = &(*this).data;
    if (index as usize) < d.count {
        d.queues[index as usize] as *mut c_void
    } else {
        std::ptr::null_mut()
    }
}
unsafe extern "system" fn c_add(_this: *mut c_void, _id: *const u32, index: *mut i32) -> *mut c_void {
    if !index.is_null() {
        *index = 0;
    }
    std::ptr::null_mut()
}
fn changes_vtbl() -> &'static [*const c_void] {
    static T: std::sync::OnceLock<Table> = std::sync::OnceLock::new();
    &T.get_or_init(|| Table(vec![qi::<Changes> as *const c_void, add_ref as *const c_void, add_ref as *const c_void, c_count as *const c_void, c_data as *const c_void, c_add as *const c_void])).0
}

#[repr(C)]
struct ProcessSetup {
    mode: i32,
    sample_size: i32,
    max_block: i32,
    sample_rate: f64,
}
#[repr(C)]
struct AudioBus {
    channels: i32,
    silence: u64,
    buffers: *mut *mut f32,
}
#[repr(C)]
struct ProcessData {
    mode: i32,
    sample_size: i32,
    samples: i32,
    inputs: i32,
    outputs: i32,
    in_bus: *mut AudioBus,
    out_bus: *mut AudioBus,
    in_changes: *mut c_void,
    out_changes: *mut c_void,
    in_events: *mut c_void,
    out_events: *mut c_void,
    context: *mut c_void,
}
#[repr(C)]
struct ClassInfo {
    cid: [u8; 16],
    cardinality: i32,
    category: [c_char; 32],
    name: [c_char; 64],
}
#[repr(C)]
struct ParamInfo {
    id: u32,
    title: [u16; 128],
    short: [u16; 128],
    units: [u16; 128],
    steps: i32,
    default: f64,
    unit: i32,
    flags: i32,
}

const K_STEREO: u64 = 3;

pub struct Vst3 {
    _lib: libloading::Library,
    component: *mut c_void,
    processor: *mut c_void,
    controller: *mut c_void,
    separate: bool,
    name: String,
    ids: Vec<u32>,
    titles: Vec<String>,
    values: Vec<f32>,
    pending: Vec<(u32, f64)>,
    changes: *mut Obj<Changes>,
    edits: Edits,
    has_in: bool,
    has_out: bool,
    block: usize,
    bufs: Vec<Vec<f32>>,
    view: *mut c_void,
    latency: i32,
}
unsafe impl Send for Vst3 {}

impl Vst3 {
    pub fn open(path: &Path, sample_rate: f32, block: usize) -> Result<Vst3, String> {
        unsafe {
            // 本体を読み込み、OS ごとの最初の関数を呼ぶ（Windows は InitDll、macOS は bundleEntry に CFBundle、Linux は ModuleEntry に読み込んだハンドル）
            let bin = crate::plugin::binary_of(path);
            #[cfg(windows)]
            let lib = {
                let lib = libloading::Library::new(&bin).map_err(|e| format!("VST3: {e}"))?;
                if let Ok(init) = lib.get::<unsafe extern "system" fn() -> bool>(b"InitDll\0") {
                    init();
                }
                lib
            };
            #[cfg(unix)]
            let lib = {
                let raw = libloading::os::unix::Library::new(&bin).map_err(|e| format!("VST3: {e}"))?.into_raw();
                let lib = libloading::Library::from(libloading::os::unix::Library::from_raw(raw));
                #[cfg(target_os = "macos")]
                if let Ok(entry) = lib.get::<unsafe extern "C" fn(*mut c_void) -> bool>(b"bundleEntry\0") {
                    entry(mac::bundle(path));
                }
                #[cfg(not(target_os = "macos"))]
                if let Ok(entry) = lib.get::<unsafe extern "C" fn(*mut c_void) -> bool>(b"ModuleEntry\0") {
                    entry(raw);
                }
                lib
            };
            let get: libloading::Symbol<unsafe extern "system" fn() -> *mut c_void> = lib.get(b"GetPluginFactory\0").map_err(|_| "GetPluginFactory が無い".to_string())?;
            let factory = get();
            if factory.is_null() {
                return Err("VST3 の factory を作れない".into());
            }
            // 音の処理のクラス（category が Audio Module Class）を探す
            let n = call!(factory, 4, fn() -> i32,);
            let mut class = None;
            for i in 0..n {
                let mut info: ClassInfo = std::mem::zeroed();
                if call!(factory, 5, fn(i32, *mut ClassInfo) -> TResult, i, &mut info) == OK && CStr::from_ptr(info.category.as_ptr()).to_bytes() == b"Audio Module Class" {
                    class = Some(info);
                    break;
                }
            }
            let class = class.ok_or("音を処理するクラスが無い")?;
            let host = make(host_vtbl(), IID_IHOSTAPPLICATION, ()) as *mut c_void;
            let mut component: *mut c_void = std::ptr::null_mut();
            if call!(factory, 6, fn(*const u8, *const u8, *mut *mut c_void) -> TResult, class.cid.as_ptr(), IID_ICOMPONENT.as_ptr(), &mut component) != OK || component.is_null() {
                return Err("音を処理するクラスを作れない".into());
            }
            call!(component, 3, fn(*mut c_void) -> TResult, host);
            let processor = query(component, &IID_IAUDIOPROCESSOR);
            if processor.is_null() {
                return Err("IAudioProcessor が無い".into());
            }
            // バス: 最初の入出力をステレオにして有効にする
            let ins = call!(component, 7, fn(i32, i32) -> i32, 0, 0).max(0) as usize;
            let outs = call!(component, 7, fn(i32, i32) -> i32, 0, 1).max(0) as usize;
            let mut arr: Vec<u64> = (0..ins + outs).map(|i| if i == 0 || i == ins { K_STEREO } else { 0 }).collect();
            arr.push(0);
            call!(processor, 3, fn(*mut u64, i32, *mut u64, i32) -> TResult, arr.as_mut_ptr(), ins as i32, arr.as_mut_ptr().add(ins), outs as i32);
            if ins > 0 {
                call!(component, 10, fn(i32, i32, i32, u8) -> TResult, 0, 0, 0, 1);
            }
            if outs > 0 {
                call!(component, 10, fn(i32, i32, i32, u8) -> TResult, 0, 1, 0, 1);
            }
            let setup = ProcessSetup { mode: 0, sample_size: 0, max_block: block as i32, sample_rate: sample_rate as f64 };
            call!(processor, 7, fn(*const ProcessSetup) -> TResult, &setup);
            // コントローラー（別のクラスなら作ってつなぐ。無ければ component が兼ねているか見る）
            let mut cc = [0u8; 16];
            call!(component, 5, fn(*mut u8) -> TResult, cc.as_mut_ptr());
            let mut controller: *mut c_void = std::ptr::null_mut();
            let separate = cc != [0u8; 16] && cc != class.cid;
            if separate {
                if call!(factory, 6, fn(*const u8, *const u8, *mut *mut c_void) -> TResult, cc.as_ptr(), IID_IEDITCONTROLLER.as_ptr(), &mut controller) == OK && !controller.is_null() {
                    call!(controller, 3, fn(*mut c_void) -> TResult, host);
                    // 音の処理とコントローラーを互いにつなぐ（IConnectionPoint::connect）
                    let (a, b) = (query(component, &IID_ICONNECTIONPOINT), query(controller, &IID_ICONNECTIONPOINT));
                    if !a.is_null() && !b.is_null() {
                        call!(a, 3, fn(*mut c_void) -> TResult, b);
                        call!(b, 3, fn(*mut c_void) -> TResult, a);
                    }
                    // 音の処理の状態をコントローラーに伝える
                    let st = with_stream(&[], |s| {
                        call!(component, 13, fn(*mut c_void) -> TResult, s);
                    });
                    with_stream(&st, |s| {
                        call!(controller, 5, fn(*mut c_void) -> TResult, s);
                    });
                }
            } else {
                controller = query(component, &IID_IEDITCONTROLLER);
            }
            // つまみの一覧
            let (mut ids, mut titles, mut values) = (Vec::new(), Vec::new(), Vec::new());
            if !controller.is_null() {
                let n = call!(controller, 8, fn() -> i32,);
                for i in 0..n.max(0) {
                    let mut info: ParamInfo = std::mem::zeroed();
                    if call!(controller, 9, fn(i32, *mut ParamInfo) -> TResult, i, &mut info) != OK {
                        continue;
                    }
                    let len = info.title.iter().position(|&u| u == 0).unwrap_or(128);
                    ids.push(info.id);
                    titles.push(String::from_utf16_lossy(&info.title[..len]));
                    values.push(info.default as f32);
                }
            }
            let edits: Edits = Default::default();
            if !controller.is_null() {
                let handler = make(handler_vtbl(), IID_ICOMPONENTHANDLER, edits.clone()) as *mut c_void;
                call!(controller, 16, fn(*mut c_void) -> TResult, handler);
            }
            let queues = ids.iter().map(|_| make(queue_vtbl(), IID_IPARAMVALUEQUEUE, Queue { id: 0, value: 0.0 })).collect();
            let changes = make(changes_vtbl(), IID_IPARAMETERCHANGES, Changes { queues, count: 0 });
            let latency = call!(processor, 6, fn() -> u32,) as i32;
            call!(component, 11, fn(u8) -> TResult, 1);
            call!(processor, 8, fn(u8) -> TResult, 1);
            let name = CStr::from_ptr(class.name.as_ptr()).to_string_lossy().into_owned();
            Ok(Vst3 { _lib: lib, component, processor, controller, separate, name, ids, titles, values, pending: Vec::new(), changes, edits, has_in: ins > 0, has_out: outs > 0, block, bufs: vec![vec![0.0; block]; 4], view: std::ptr::null_mut(), latency })
        }
    }
}

impl crate::plugin::Plugin for Vst3 {
    fn name(&self) -> String {
        self.name.clone()
    }
    fn inputs(&self) -> usize {
        if self.has_in { 2 } else { 0 }
    }
    fn outputs(&self) -> usize {
        if self.has_out { 2 } else { 0 }
    }
    fn params(&self) -> Vec<String> {
        self.titles.clone()
    }
    fn latency(&self) -> i32 {
        self.latency
    }
    fn num_params(&self) -> usize {
        self.ids.len()
    }
    fn get_param(&mut self, i: usize) -> f32 {
        if self.controller.is_null() || i >= self.ids.len() {
            return self.values.get(i).copied().unwrap_or(0.0);
        }
        unsafe { call!(self.controller, 14, fn(u32) -> f64, self.ids[i]) as f32 }
    }
    fn set_param(&mut self, i: usize, v: f32) {
        let Some(&id) = self.ids.get(i) else { return };
        self.values[i] = v;
        self.pending.retain(|x| x.0 != id);
        self.pending.push((id, v as f64));
        if !self.controller.is_null() {
            unsafe { call!(self.controller, 15, fn(u32, f64) -> TResult, id, v as f64) };
        }
    }
    fn get_state(&mut self) -> Option<Vec<u8>> {
        // 音の処理の状態と、別のコントローラーの状態を、長さ（4 バイト）と中身で 2 つ並べる（エミュレーターと同じ形）
        let comp = with_stream(&[], |s| unsafe {
            call!(self.component, 13, fn(*mut c_void) -> TResult, s);
        });
        let ctrl = if self.separate && !self.controller.is_null() {
            with_stream(&[], |s| unsafe {
                call!(self.controller, 7, fn(*mut c_void) -> TResult, s);
            })
        } else {
            Vec::new()
        };
        let mut out = Vec::new();
        for part in [&comp, &ctrl] {
            out.extend_from_slice(&(part.len() as u32).to_le_bytes());
            out.extend_from_slice(part);
        }
        Some(out)
    }
    fn set_state(&mut self, data: &[u8]) {
        let part = |at: usize| -> Option<(&[u8], usize)> {
            let n = u32::from_le_bytes(data.get(at..at + 4)?.try_into().ok()?) as usize;
            Some((data.get(at + 4..at + 4 + n)?, at + 4 + n))
        };
        let Some((comp, next)) = part(0) else { return };
        let ctrl = part(next).map(|x| x.0).unwrap_or(&[]);
        unsafe {
            with_stream(comp, |s| {
                call!(self.component, 12, fn(*mut c_void) -> TResult, s);
            });
            if self.separate && !self.controller.is_null() {
                with_stream(comp, |s| {
                    call!(self.controller, 5, fn(*mut c_void) -> TResult, s);
                });
                if !ctrl.is_empty() {
                    with_stream(ctrl, |s| {
                        call!(self.controller, 6, fn(*mut c_void) -> TResult, s);
                    });
                }
            }
        }
    }
    fn process(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]) {
        let n = in_l.len();
        let mut at = 0;
        while at < n {
            let m = (n - at).min(self.block);
            self.bufs[0][..m].copy_from_slice(&in_l[at..at + m]);
            self.bufs[1][..m].copy_from_slice(&in_r[at..at + m]);
            let mut ins: [*mut f32; 2] = [self.bufs[0].as_mut_ptr(), self.bufs[1].as_mut_ptr()];
            let mut outs: [*mut f32; 2] = [self.bufs[2].as_mut_ptr(), self.bufs[3].as_mut_ptr()];
            let mut in_bus = AudioBus { channels: 2, silence: 0, buffers: ins.as_mut_ptr() };
            let mut out_bus = AudioBus { channels: 2, silence: 0, buffers: outs.as_mut_ptr() };
            // 変えたつまみを、ブロックの頭の 1 点として渡す
            unsafe {
                let ch = &mut (*self.changes).data;
                ch.count = self.pending.len().min(ch.queues.len());
                for (k, (id, v)) in self.pending.iter().take(ch.count).enumerate() {
                    (*ch.queues[k]).data = Queue { id: *id, value: *v };
                }
            }
            let mut data = ProcessData {
                mode: 0,
                sample_size: 0,
                samples: m as i32,
                inputs: self.has_in as i32,
                outputs: self.has_out as i32,
                in_bus: &mut in_bus,
                out_bus: &mut out_bus,
                in_changes: if self.pending.is_empty() { std::ptr::null_mut() } else { self.changes as *mut c_void },
                out_changes: std::ptr::null_mut(),
                in_events: std::ptr::null_mut(),
                out_events: std::ptr::null_mut(),
                context: std::ptr::null_mut(),
            };
            unsafe { call!(self.processor, 9, fn(*mut ProcessData) -> TResult, &mut data) };
            self.pending.clear();
            out_l[at..at + m].copy_from_slice(&self.bufs[2][..m]);
            out_r[at..at + m].copy_from_slice(&self.bufs[3][..m]);
            at += m;
        }
    }
    fn has_editor(&self) -> bool {
        !self.controller.is_null()
    }
    fn editor_open(&mut self, parent: *mut c_void) -> Option<(i32, i32)> {
        if self.controller.is_null() {
            return None;
        }
        unsafe {
            let view = call!(self.controller, 17, fn(*const c_char) -> *mut c_void, b"editor\0".as_ptr() as *const c_char);
            if view.is_null() {
                return None;
            }
            if call!(view, 3, fn(*const c_char) -> TResult, b"HWND\0".as_ptr() as *const c_char) != OK {
                release(view);
                return None;
            }
            let mut r = [0i32; 4];
            call!(view, 9, fn(*mut i32) -> TResult, r.as_mut_ptr());
            call!(view, 4, fn(*mut c_void, *const c_char) -> TResult, parent, b"HWND\0".as_ptr() as *const c_char);
            // 付けたあとに大きさが決まるものもあるので読み直す
            call!(view, 9, fn(*mut i32) -> TResult, r.as_mut_ptr());
            self.view = view;
            Some(((r[2] - r[0]).max(100), (r[3] - r[1]).max(60)))
        }
    }
    fn editor_idle(&mut self) {}
    fn editor_close(&mut self) {
        if self.view.is_null() {
            return;
        }
        unsafe {
            call!(self.view, 5, fn() -> TResult,);
            release(self.view);
        }
        self.view = std::ptr::null_mut();
    }
    fn take_changes(&mut self) -> Vec<(i32, f32)> {
        let edits: Vec<(u32, f64)> = std::mem::take(&mut *self.edits.lock().unwrap());
        edits.into_iter().filter_map(|(id, v)| self.ids.iter().position(|&x| x == id).map(|i| (i as i32, v as f32))).collect()
    }
}

impl Drop for Vst3 {
    fn drop(&mut self) {
        unsafe {
            crate::plugin::Plugin::editor_close(self);
            call!(self.processor, 8, fn(u8) -> TResult, 0);
            call!(self.component, 11, fn(u8) -> TResult, 0);
            if self.separate && !self.controller.is_null() {
                call!(self.controller, 4, fn() -> TResult,);
                release(self.controller);
            }
            call!(self.component, 4, fn() -> TResult,);
            release(self.processor);
            release(self.component);
        }
    }
}

/// macOS の CFBundle（VST3 の bundleEntry に渡す。プラグインが自分の中のファイルを探すのに使う）
#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::c_void;
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFURLCreateFromFileSystemRepresentation(alloc: *const c_void, buf: *const u8, len: isize, is_dir: u8) -> *const c_void;
        fn CFBundleCreate(alloc: *const c_void, url: *const c_void) -> *mut c_void;
    }
    /// バンドルのフォルダーの CFBundle（プラグインを閉じるまで使うので解放しない）
    pub fn bundle(path: &std::path::Path) -> *mut c_void {
        use std::os::unix::ffi::OsStrExt;
        let bytes = path.as_os_str().as_bytes();
        unsafe {
            let url = CFURLCreateFromFileSystemRepresentation(std::ptr::null(), bytes.as_ptr(), bytes.len() as isize, 1);
            if url.is_null() {
                return std::ptr::null_mut();
            }
            CFBundleCreate(std::ptr::null(), url)
        }
    }
}
