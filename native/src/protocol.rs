//! 画面と Worker から呼ぶ HTTP の窓口（アプリの src-tauri が独自のスキームに登録する。Windows では http://wevocal.localhost/…）。
//! Worker からも呼べるよう invoke ではなく HTTP にする。COEP のページから読めるよう、応答に Cross-Origin-Resource-Policy を付ける
//!
//! - POST /vst/open?sr=&block=&name=  本文は DLL の中身（または ?path= でディスクの場所）。答えは JSON（id、名前、入出力の数、つまみの名前と値、遅れ）
//! - POST /vst/process?id=  本文は [u32 つまみの数 n][f32 × n つまみの値（NaN は変えない）][f32 左][f32 右]。答えは [f32 左][f32 右]
//! - GET /vst/state?id=、POST /vst/state?id=  状態（チャンク）を読む、戻す
//! - POST /vst/editor/open?id=、/vst/editor/close?id=  プラグインの画面を Windows のウィンドウで開く、閉じる
//! - GET /vst/changes?id=  画面で動いたつまみ（JSON の [[番号, 値], …]。取ったら消える）
//! - POST /vst/close?id=
//! - GET /server（独自のスキームだけ）  音の処理を呼ぶための 127.0.0.1 の窓口（server.rs）の JSON { port, token }
use crate::vst2::Vst2;
use http::{Request, Response, StatusCode};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// UI のスレッドで関数を動かす（アプリが渡す。Tauri の run_on_main_thread）
pub type RunOnUi = Box<dyn Fn(Box<dyn FnOnce() + Send>) + Send + Sync>;

/// 窓口の状態（読み込んだプラグインと、DLL を置くフォルダー）
pub struct Host {
    /// 127.0.0.1 の窓口（ポート、トークン）
    server: Mutex<Option<(u16, String)>>,
    plugins: Mutex<HashMap<u32, Arc<Mutex<Vst2>>>>,
    /// UI のスレッドで動かす関数と、画面を前に出すアプリのウィンドウ（HWND）
    ui: Mutex<Option<(Arc<RunOnUi>, isize)>>,
    next: Mutex<u32>,
    cache: PathBuf,
}

impl Host {
    /// cache は、中身で渡された DLL を書き出すフォルダー（DLL はディスクからしか読めない）
    pub fn new(cache: PathBuf) -> Host {
        Host { server: Mutex::new(None), plugins: Mutex::new(HashMap::new()), ui: Mutex::new(None), next: Mutex::new(1), cache }
    }

    /// プラグインの画面を開けるようにする（UI のスレッドで動かす関数と、アプリのウィンドウ）
    pub fn set_ui(&self, run: RunOnUi, owner: isize) {
        *self.ui.lock().unwrap() = Some((Arc::new(run), owner));
    }

    fn plugin(&self, q: &HashMap<String, String>) -> Result<(u32, Arc<Mutex<Vst2>>), (StatusCode, String)> {
        let id: u32 = q.get("id").and_then(|s| s.parse().ok()).unwrap_or(0);
        let p = self.plugins.lock().unwrap().get(&id).cloned().ok_or((StatusCode::NOT_FOUND, format!("no plugin {id}")))?;
        Ok((id, p))
    }

    /// 画面を開く（UI のスレッドで。開くのは待たない）
    #[cfg(windows)]
    fn editor_open(&self, q: &HashMap<String, String>) -> Result<Vec<u8>, (StatusCode, String)> {
        let (id, p) = self.plugin(q)?;
        let (run, owner) = self.ui.lock().unwrap().clone().ok_or((StatusCode::SERVICE_UNAVAILABLE, "no ui".to_string()))?;
        if !p.lock().unwrap().has_editor() {
            return Err((StatusCode::UNPROCESSABLE_ENTITY, "no editor".into()));
        }
        let title = q.get("title").cloned().unwrap_or_else(|| p.lock().unwrap().name.clone());
        run(Box::new(move || {
            let (a, b, c) = (p.clone(), p.clone(), p);
            // 画面の更新は、音の処理が使っている間は飛ばす（UI のスレッドを待たせない）
            let idle = Box::new(move || {
                if let Ok(mut g) = b.try_lock() {
                    g.editor_idle();
                }
            });
            let close = Box::new(move || c.lock().unwrap().editor_close());
            if let Err(e) = crate::editor::open(id, &title, owner, |hwnd| a.lock().unwrap().editor_open(hwnd), idle, close) {
                eprintln!("VST editor: {e}");
            }
        }));
        Ok(Vec::new())
    }

    #[cfg(windows)]
    fn editor_close(&self, id: u32) {
        if let Some((run, _)) = self.ui.lock().unwrap().clone() {
            run(Box::new(move || crate::editor::close(id)));
        }
    }

    /// 127.0.0.1 の窓口を始める（音の処理の呼び出しは、独自のスキームより速いこちらで受ける）
    pub fn start_server(self: &Arc<Self>) -> Result<(), String> {
        let s = crate::server::serve(self.clone())?;
        *self.server.lock().unwrap() = Some(s);
        Ok(())
    }

    /// 独自のスキームで受けた要求（/server を含む）
    pub fn handle(&self, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
        if req.uri().path() == "/server" {
            let v = match &*self.server.lock().unwrap() {
                Some((port, token)) => serde_json::json!({ "port": port, "token": token }),
                None => serde_json::Value::Null,
            };
            return Response::builder().header("Access-Control-Allow-Origin", "*").header("Cross-Origin-Resource-Policy", "cross-origin").header("Content-Type", "application/json").body(v.to_string().into_bytes()).unwrap();
        }
        self.handle_call(req)
    }

    /// 要求に答える（独自のスキームと 127.0.0.1 の窓口の両方）
    pub fn handle_call(&self, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
        let path = req.uri().path().to_string();
        let query: HashMap<String, String> = req.uri().query().unwrap_or("").split('&').filter_map(|kv| kv.split_once('=')).map(|(k, v)| (k.to_string(), decode(v))).collect();
        let result = match (req.method().as_str(), path.as_str()) {
            ("OPTIONS", _) => Ok(Vec::new()),
            ("POST", "/vst/open") => self.open(&query, req.body()),
            ("POST", "/vst/process") => self.with(&query, |p| Ok(process(p, req.body()))),
            ("GET", "/vst/state") => self.with(&query, |p| Ok(p.get_state().unwrap_or_default())),
            ("POST", "/vst/state") => self.with(&query, |p| {
                p.set_state(req.body());
                Ok(Vec::new())
            }),
            #[cfg(windows)]
            ("POST", "/vst/editor/open") => self.editor_open(&query),
            #[cfg(windows)]
            ("POST", "/vst/editor/close") => {
                self.editor_close(query.get("id").and_then(|s| s.parse().ok()).unwrap_or(0));
                Ok(Vec::new())
            }
            ("GET", "/vst/changes") => self.with(&query, |p| Ok(serde_json::to_vec(&p.take_changes()).unwrap_or_default())),
            ("POST", "/vst/close") => {
                let id = query.get("id").and_then(|s| s.parse().ok()).unwrap_or(0);
                // 画面が開いていれば先に閉じる（プラグインを消す前に effEditClose を呼ぶ）。消すのは画面を閉じたあと
                #[cfg(windows)]
                self.editor_close(id);
                self.plugins.lock().unwrap().remove(&id);
                Ok(Vec::new())
            }
            ("GET", "/ping") => Ok(b"wevocal-native".to_vec()),
            _ => Err((StatusCode::NOT_FOUND, "not found".to_string())),
        };
        let (status, body) = match result {
            Ok(b) => (StatusCode::OK, b),
            Err((s, m)) => (s, m.into_bytes()),
        };
        Response::builder()
            .status(status)
            .header("Access-Control-Allow-Origin", "*")
            .header("Access-Control-Allow-Headers", "*")
            .header("Cross-Origin-Resource-Policy", "cross-origin")
            .header("Content-Type", "application/octet-stream")
            .body(body)
            .unwrap()
    }

    fn with(&self, q: &HashMap<String, String>, f: impl FnOnce(&mut Vst2) -> Result<Vec<u8>, (StatusCode, String)>) -> Result<Vec<u8>, (StatusCode, String)> {
        let id: u32 = q.get("id").and_then(|s| s.parse().ok()).unwrap_or(0);
        let p = self.plugins.lock().unwrap().get(&id).cloned().ok_or((StatusCode::NOT_FOUND, format!("no plugin {id}")))?;
        let mut p = p.lock().unwrap();
        f(&mut p)
    }

    fn open(&self, q: &HashMap<String, String>, body: &[u8]) -> Result<Vec<u8>, (StatusCode, String)> {
        let sr: f32 = q.get("sr").and_then(|s| s.parse().ok()).unwrap_or(48000.0);
        let block: usize = q.get("block").and_then(|s| s.parse().ok()).unwrap_or(1024);
        let path = match q.get("path") {
            Some(p) => PathBuf::from(p),
            None => {
                // 中身ごとのフォルダーに、元の名前で書く（同じ DLL は 1 回だけ。名前で自分の場所を探すプラグインのため）
                let name = q.get("name").cloned().unwrap_or_else(|| "plugin.dll".into());
                let name = name.rsplit(['\\', '/']).next().unwrap_or("plugin.dll").to_string();
                let dir = self.cache.join(format!("{:016x}", fnv(body)));
                let file = dir.join(&name);
                if !file.exists() {
                    std::fs::create_dir_all(&dir).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
                    std::fs::write(&file, body).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
                }
                file
            }
        };
        let p = Vst2::open(&path, sr, block).map_err(|e| (StatusCode::UNPROCESSABLE_ENTITY, e))?;
        let info = serde_json::json!({
            "name": p.name,
            "inputs": p.inputs,
            "outputs": p.outputs,
            "params": p.params,
            "values": (0..p.num_params()).map(|i| p.get_param(i)).collect::<Vec<_>>(),
            "latency": p.latency,
        });
        let id = {
            let mut n = self.next.lock().unwrap();
            *n += 1;
            *n - 1
        };
        self.plugins.lock().unwrap().insert(id, Arc::new(Mutex::new(p)));
        let mut v = info;
        v["id"] = id.into();
        Ok(v.to_string().into_bytes())
    }
}

/// 本文: [u32 n][f32 × n][f32 左][f32 右]。答え: [f32 左][f32 右]
fn process(p: &mut Vst2, body: &[u8]) -> Vec<u8> {
    let f = |i: usize| f32::from_le_bytes(body[i * 4..i * 4 + 4].try_into().unwrap());
    if body.len() < 4 {
        return Vec::new();
    }
    let n = u32::from_le_bytes(body[..4].try_into().unwrap()) as usize;
    for i in 0..n.min(p.num_params()) {
        let v = f(1 + i);
        if !v.is_nan() {
            p.set_param(i, v);
        }
    }
    let rest = body.len() / 4 - 1 - n;
    let frames = rest / 2;
    let start = 1 + n;
    let in_l: Vec<f32> = (0..frames).map(|k| f(start + k)).collect();
    let in_r: Vec<f32> = (0..frames).map(|k| f(start + frames + k)).collect();
    let mut out_l = vec![0.0f32; frames];
    let mut out_r = vec![0.0f32; frames];
    p.process(&in_l, &in_r, &mut out_l, &mut out_r);
    let mut out = Vec::with_capacity(frames * 8);
    for v in out_l.iter().chain(out_r.iter()) {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

/// %XX をほどく（パスと名前）
fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn fnv(data: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in data {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}
