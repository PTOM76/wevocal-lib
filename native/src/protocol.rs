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
use crate::plugin::Plugin;

type Shared = Arc<Mutex<Box<dyn Plugin>>>;
use http::{Request, Response, StatusCode};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// アプリ固有の要求（メソッド, 道, クエリ, 本文）に答える。自分の要求でなければ None
pub type Extra = Arc<dyn Fn(&str, &str, &HashMap<String, String>, &[u8]) -> Option<Result<Vec<u8>, String>> + Send + Sync>;

/// UI のスレッドで関数を動かす（アプリが渡す。Tauri の run_on_main_thread）
pub type RunOnUi = Box<dyn Fn(Box<dyn FnOnce() + Send>) + Send + Sync>;

/// 窓口の状態（読み込んだプラグインと、DLL を置くフォルダー）
pub struct Host {
    /// 127.0.0.1 の窓口（ポート、トークン）
    server: Mutex<Option<(u16, String)>>,
    plugins: Mutex<HashMap<u32, Shared>>,
    /// UI のスレッドで動かす関数と、画面を前に出すアプリのウィンドウ（HWND）
    ui: Mutex<Option<(Arc<RunOnUi>, isize)>>,
    next: Mutex<u32>,
    cache: PathBuf,
    /// 32 ビットの VST を動かす子のプロセスの実行ファイルと、動いている子
    vst32_exe: Mutex<Option<PathBuf>>,
    vst32: Mutex<Option<Arc<crate::vst32::Child32>>>,
    /// 子で開いたプラグイン（この窓口の id → 子の id）
    remote: Mutex<HashMap<u32, u32>>,
    /// 起動のときに渡されたファイル（画面が /launch で受け取る）
    launch: Mutex<Vec<String>>,
    /// アプリ固有の要求（Studio の DSP など）
    extra: Mutex<Option<Extra>>,
    /// アプリを閉じる（ページが閉じてよいと答えたとき。/app/close）
    close: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    /// onnx をネイティブで動かす（feature onnx。アプリが set_onnx で置き場所を渡す）
    #[cfg(feature = "onnx")]
    onnx: Mutex<Option<Arc<crate::onnx::Onnx>>>,
}

impl Host {
    /// cache は、中身で渡された DLL を書き出すフォルダー（DLL はディスクからしか読めない）
    pub fn new(cache: PathBuf) -> Host {
        Host { server: Mutex::new(None), plugins: Mutex::new(HashMap::new()), ui: Mutex::new(None), next: Mutex::new(1), cache, vst32_exe: Mutex::new(None), vst32: Mutex::new(None), remote: Mutex::new(HashMap::new()), launch: Mutex::new(Vec::new()), extra: Mutex::new(None), close: Mutex::new(None), #[cfg(feature = "onnx")] onnx: Mutex::new(None) }
    }

    /// 32 ビットの VST を動かす子のプロセスの実行ファイル（wevocal-vst32.exe）
    pub fn set_vst32(&self, exe: PathBuf) {
        *self.vst32_exe.lock().unwrap() = Some(exe);
    }

    /// onnx をネイティブで動かす（dir は onnxruntime の DLL を置くフォルダー）
    #[cfg(feature = "onnx")]
    pub fn set_onnx(&self, dir: PathBuf) {
        *self.onnx.lock().unwrap() = Some(Arc::new(crate::onnx::Onnx::new(dir)));
    }

    #[cfg(feature = "onnx")]
    fn onnx(&self, method: &str, path: &str, q: &HashMap<String, String>, body: &[u8]) -> Result<Vec<u8>, (StatusCode, String)> {
        let o = self.onnx.lock().unwrap().clone().ok_or((StatusCode::NOT_FOUND, "no onnx".to_string()))?;
        let id: u32 = q.get("id").and_then(|s| s.parse().ok()).unwrap_or(0);
        let err = |e: String| (StatusCode::UNPROCESSABLE_ENTITY, e);
        match (method, path) {
            ("GET", "/onnx/runtime") => Ok(serde_json::json!({ "installed": o.installed() }).to_string().into_bytes()),
            ("POST", "/onnx/runtime") => o.ensure().map(|_| Vec::new()).map_err(err),
            ("POST", "/onnx/create") => o.create(body, q.get("gpu").is_some_and(|v| v == "1")).map(|id| serde_json::json!({ "id": id }).to_string().into_bytes()).map_err(err),
            ("POST", "/onnx/run") => o.run(id, body).map_err(err),
            ("POST", "/onnx/release") => {
                o.release(id);
                Ok(Vec::new())
            }
            _ => Err((StatusCode::NOT_FOUND, "not found".into())),
        }
    }

    /// アプリ固有の要求に答える関数を足す
    pub fn set_extra(&self, f: Extra) {
        *self.extra.lock().unwrap() = Some(f);
    }

    /// アプリを閉じる関数（ページの確認が済んだら呼ぶ）
    pub fn set_close(&self, f: Arc<dyn Fn() + Send + Sync>) {
        *self.close.lock().unwrap() = Some(f);
    }

    /// 起動のときに渡されたファイル（関連付けたプロジェクトファイルをダブルクリックしたとき）
    pub fn set_launch(&self, files: Vec<String>) {
        *self.launch.lock().unwrap() = files;
    }

    /// 127.0.0.1 の窓口の (ポート, トークン)
    pub fn server_info(&self) -> Option<(u16, String)> {
        self.server.lock().unwrap().clone()
    }

    /// 子のプロセス（初めてなら起動する）
    fn child32(&self) -> Result<Arc<crate::vst32::Child32>, (StatusCode, String)> {
        let mut g = self.vst32.lock().unwrap();
        if let Some(c) = &*g {
            return Ok(c.clone());
        }
        let exe = self.vst32_exe.lock().unwrap().clone().ok_or((StatusCode::UNPROCESSABLE_ENTITY, "32 ビットの VST には対応していない".to_string()))?;
        let owner = self.ui.lock().unwrap().as_ref().map_or(0, |u| u.1);
        let c = Arc::new(crate::vst32::Child32::spawn(&exe, &self.cache.join("vst32"), owner).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?);
        *g = Some(c.clone());
        Ok(c)
    }

    /// 子で開いたプラグインへの要求を、そのまま子に送る（id を子の id に替える）
    fn forward(&self, req: &Request<Vec<u8>>, remote_id: u32) -> Response<Vec<u8>> {
        let path = req.uri().path();
        let query: String = req.uri().query().unwrap_or("").split('&').filter(|kv| !kv.starts_with("id=") && !kv.starts_with("t=") && !kv.is_empty()).map(|kv| format!("&{kv}")).collect();
        let target = format!("{path}?id={remote_id}{query}");
        let result = self.child32().and_then(|c| c.call(req.method().as_str(), &target, req.body()).map_err(|e| (StatusCode::BAD_GATEWAY, e)));
        let (status, body) = match result {
            Ok((s, b)) => (StatusCode::from_u16(s).unwrap_or(StatusCode::OK), b),
            Err((s, m)) => (s, m.into_bytes()),
        };
        respond(status, body)
    }

    /// プラグインの画面を開けるようにする（UI のスレッドで動かす関数と、アプリのウィンドウ）
    pub fn set_ui(&self, run: RunOnUi, owner: isize) {
        *self.ui.lock().unwrap() = Some((Arc::new(run), owner));
    }

    fn plugin(&self, q: &HashMap<String, String>) -> Result<(u32, Shared), (StatusCode, String)> {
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
        let title = q.get("title").cloned().unwrap_or_else(|| p.lock().unwrap().name());
        // x、y があれば、アプリのウィンドウに埋め込む（FX のダイアログの中）
        let embed = match (q.get("x").and_then(|v| v.parse().ok()), q.get("y").and_then(|v| v.parse().ok())) {
            (Some(x), Some(y)) => Some((x, y)),
            _ => None,
        };
        let parent = q.get("parent").cloned();
        run(Box::new(move || {
            let (a, b, c) = (p.clone(), p.clone(), p);
            // 画面の更新は、音の処理が使っている間は飛ばす（UI のスレッドを待たせない）
            let idle = Box::new(move || {
                if let Ok(mut g) = b.try_lock() {
                    g.editor_idle();
                }
            });
            let close = Box::new(move || c.lock().unwrap().editor_close());
            // parent（タイトル）があれば、そのウィンドウ（サブウィンドウの FX のダイアログ）に埋め込む。見つからなければアプリのメインのウィンドウ
            let host = parent.as_deref().map(crate::editor::find_window).filter(|h| *h != 0).unwrap_or(owner);
            if let Err(e) = crate::editor::open(id, &title, host, embed, |hwnd| a.lock().unwrap().editor_open(hwnd), idle, close) {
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
        // アプリ固有の要求
        if let Some(extra) = self.extra.lock().unwrap().clone() {
            if let Some(r) = extra(req.method().as_str(), &path, &query, req.body()) {
                return match r {
                    Ok(b) => respond(StatusCode::OK, b),
                    Err(e) => respond(StatusCode::UNPROCESSABLE_ENTITY, e.into_bytes()),
                };
            }
        }
        // 子（32 ビット）で開いたプラグインは、子に送る
        let id: u32 = query.get("id").and_then(|s| s.parse().ok()).unwrap_or(0);
        let remote = self.remote.lock().unwrap().get(&id).copied();
        if let Some(r) = remote {
            let res = self.forward(&req, r);
            if path == "/vst/close" {
                self.remote.lock().unwrap().remove(&id);
            }
            return res;
        }
        // 32 ビットの DLL は、64 ビットのプロセスでは読めないので子に送る（子は 32 ビットなので自分で読む）
        if cfg!(target_pointer_width = "64") && path == "/vst/open" && req.method() == "POST" {
            let head = match query.get("path") {
                Some(p) => crate::vst32::file_head(std::path::Path::new(p)),
                None => req.body().get(..4096.min(req.body().len())).unwrap_or(&[]).to_vec(),
            };
            if crate::vst32::machine(&head) == Some(0x14c) {
                return self.open32(&req);
            }
        }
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
            #[cfg(windows)]
            ("POST", "/vst/editor/move") => {
                let n = |k: &str| query.get(k).and_then(|v| v.parse::<i32>().ok()).unwrap_or(0);
                let (id, x, y, show) = (n("id") as u32, n("x"), n("y"), n("show") != 0);
                if let Some((run, _)) = self.ui.lock().unwrap().clone() {
                    run(Box::new(move || crate::editor::move_to(id, x, y, show)));
                }
                Ok(Vec::new())
            }
            #[cfg(windows)]
            ("GET", "/vst/editor/size") => {
                let id = query.get("id").and_then(|s| s.parse().ok()).unwrap_or(0);
                Ok(crate::editor::size(id).map(|(w, h)| serde_json::json!({ "w": w, "h": h }).to_string().into_bytes()).unwrap_or_default())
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
            ("POST", "/app/close") => {
                if let Some(f) = self.close.lock().unwrap().clone() {
                    f();
                }
                Ok(Vec::new())
            }
            ("GET", "/launch") => Ok(serde_json::to_vec(&std::mem::take(&mut *self.launch.lock().unwrap())).unwrap_or_default()),
            ("GET", "/file/project") => query.get("path").and_then(|p| crate::scan::read_project(p)).ok_or((StatusCode::NOT_FOUND, "not found".to_string())),
            ("GET", "/file/audio") => query.get("path").and_then(|p| crate::scan::read_audio(p)).ok_or((StatusCode::NOT_FOUND, "not found".to_string())),
            ("GET", "/vst/scan") => Ok(serde_json::to_vec(&crate::scan::scan()).unwrap_or_default()),
            // 本文は足したフォルダーの一覧（JSON）
            ("POST", "/vst/scan") => {
                crate::scan::set_extra_roots(serde_json::from_slice(req.body()).unwrap_or_default());
                Ok(serde_json::to_vec(&crate::scan::scan()).unwrap_or_default())
            }
            // フォルダーの中からファイルを名前で探す（本文は {"dir": "…", "names": ["a.wav", …]}。答えは 名前（小文字）→ 場所）
            ("POST", "/file/find") => {
                let v: serde_json::Value = serde_json::from_slice(req.body()).unwrap_or_default();
                let dir = v["dir"].as_str().unwrap_or("").to_string();
                let names: Vec<String> = v["names"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
                Ok(serde_json::to_vec(&crate::scan::find_files(&dir, &names)).unwrap_or_default())
            }
            // ファイルの出し入れ（fs.rs。画面のファイルの仕組みの代わり）
            (m, p) if p.starts_with("/fs/") => crate::fs::handle(m, p, &query, req.body()).unwrap_or_else(|| Err("not found".into())).map_err(|e| (StatusCode::BAD_REQUEST, e)),
            // JSFX を探す（本文は足したフォルダーの一覧（JSON））
            ("POST", "/jsfx/scan") => Ok(serde_json::to_vec(&crate::scan::scan_jsfx(&serde_json::from_slice::<Vec<String>>(req.body()).unwrap_or_default())).unwrap_or_default()),
            ("GET", "/jsfx/file") => query.get("path").and_then(|p| crate::scan::read_reaper_jsfx(p)).ok_or((StatusCode::NOT_FOUND, "not found".to_string())),
            ("GET", "/vst/pickdir") => Ok(serde_json::to_vec(&crate::scan::pick_folder()).unwrap_or_default()),
            ("GET", "/vst/file") => query.get("path").and_then(|p| crate::scan::read_plugin(p)).ok_or((StatusCode::FORBIDDEN, "not a plugin".to_string())),
            #[cfg(feature = "onnx")]
            (m, p) if p.starts_with("/onnx/") => self.onnx(m, p, &query, req.body()),
            _ => Err((StatusCode::NOT_FOUND, "not found".to_string())),
        };
        let (status, body) = match result {
            Ok(b) => (StatusCode::OK, b),
            Err((s, m)) => (s, m.into_bytes()),
        };
        respond(status, body)
    }

    /// 32 ビットの DLL を子で開き、この窓口の id を付けて返す
    fn open32(&self, req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
        let target = format!("/vst/open?{}", req.uri().query().unwrap_or("").split('&').filter(|kv| !kv.starts_with("t=")).collect::<Vec<_>>().join("&"));
        let result = self.child32().and_then(|c| c.call("POST", &target, req.body()).map_err(|e| (StatusCode::BAD_GATEWAY, e)));
        match result {
            Ok((200, body)) => {
                let Ok(mut v) = serde_json::from_slice::<serde_json::Value>(&body) else { return respond(StatusCode::BAD_GATEWAY, b"bad json".to_vec()) };
                let remote_id = v["id"].as_u64().unwrap_or(0) as u32;
                let id = {
                    let mut n = self.next.lock().unwrap();
                    *n += 1;
                    *n - 1
                };
                self.remote.lock().unwrap().insert(id, remote_id);
                v["id"] = id.into();
                respond(StatusCode::OK, v.to_string().into_bytes())
            }
            Ok((s, body)) => respond(StatusCode::from_u16(s).unwrap_or(StatusCode::BAD_GATEWAY), body),
            Err((s, m)) => respond(s, m.into_bytes()),
        }
    }

    fn with(&self, q: &HashMap<String, String>, f: impl FnOnce(&mut dyn Plugin) -> Result<Vec<u8>, (StatusCode, String)>) -> Result<Vec<u8>, (StatusCode, String)> {
        let id: u32 = q.get("id").and_then(|s| s.parse().ok()).unwrap_or(0);
        let p = self.plugins.lock().unwrap().get(&id).cloned().ok_or((StatusCode::NOT_FOUND, format!("no plugin {id}")))?;
        let mut p = p.lock().unwrap();
        f(p.as_mut())
    }

    fn open(&self, q: &HashMap<String, String>, body: &[u8]) -> Result<Vec<u8>, (StatusCode, String)> {
        let sr: f32 = q.get("sr").and_then(|s| s.parse().ok()).unwrap_or(48000.0);
        let block: usize = q.get("block").and_then(|s| s.parse().ok()).unwrap_or(1024);
        // 本文が場所の印（WEVOCAL_PATH:場所）なら、その場所から読む（macOS と Linux の VST3 はフォルダーなので、中身を送れない）
        let marked = body.strip_prefix(crate::scan::PATH_MARK).map(|p| PathBuf::from(String::from_utf8_lossy(p).to_string()));
        let path = match q.get("path").map(PathBuf::from).or(marked) {
            Some(p) => p,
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
        let mut p = crate::plugin::open(&path, sr, block).map_err(|e| (StatusCode::UNPROCESSABLE_ENTITY, e))?;
        let info = serde_json::json!({
            "name": p.name(),
            "inputs": p.inputs(),
            "outputs": p.outputs(),
            "params": p.params(),
            "values": (0..p.num_params()).map(|i| p.get_param(i)).collect::<Vec<_>>(),
            "latency": p.latency(),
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
fn process(p: &mut dyn Plugin, body: &[u8]) -> Vec<u8> {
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

fn respond(status: StatusCode, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Headers", "*")
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        .header("Content-Type", "application/octet-stream")
        .body(body)
        .unwrap()
}
