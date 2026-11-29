//! onnx のモデルをネイティブで動かす（ボーカル抽出など。onnxruntime-web の代わり）。onnxruntime の DLL（DirectML の版）は組み込まず、
//! 初めて使うときに NuGet から取ってきて、データのフォルダーに置いて読み込む。GPU（DirectML）で作れなければ CPU で作る
//!
//! テンソルの形（要求と答えの本文）: [u32 個数] それぞれ [u32 名前の長さ][名前][u32 次元の数][i64 × 次元][u64 バイト数][f32 の中身]
use ort::session::Session;
use ort::value::Tensor;
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// 取ってくる onnxruntime（DirectML の版）と DirectML の NuGet のパッケージと、その中の DLL
const ORT_PKG: &str = "https://www.nuget.org/api/v2/package/Microsoft.ML.OnnxRuntime.DirectML/1.22.0";
const ORT_DLL: &str = "runtimes/win-x64/native/onnxruntime.dll";
const DML_PKG: &str = "https://www.nuget.org/api/v2/package/Microsoft.AI.DirectML/1.15.4";
const DML_DLL: &str = "bin/x64-win/DirectML.dll";

pub struct Onnx {
    dir: PathBuf,
    sessions: Mutex<HashMap<u32, Session>>,
    next: Mutex<u32>,
}

static INIT: OnceLock<Result<(), String>> = OnceLock::new();

impl Onnx {
    /// dir は onnxruntime の DLL を置くフォルダー
    pub fn new(dir: PathBuf) -> Onnx {
        Onnx { dir, sessions: Mutex::new(HashMap::new()), next: Mutex::new(1) }
    }

    pub fn installed(&self) -> bool {
        self.dir.join("onnxruntime.dll").exists() && self.dir.join("DirectML.dll").exists()
    }

    /// DLL が無ければ取ってきて、読み込む（1 回だけ）
    pub fn ensure(&self) -> Result<(), String> {
        INIT.get_or_init(|| {
            if !self.installed() {
                std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
                fetch_from_nupkg(DML_PKG, DML_DLL, &self.dir.join("DirectML.dll"))?;
                fetch_from_nupkg(ORT_PKG, ORT_DLL, &self.dir.join("onnxruntime.dll"))?;
            }
            // DirectML.dll は onnxruntime.dll と同じフォルダーから読まれる
            ort::init_from(self.dir.join("onnxruntime.dll").to_string_lossy().to_string()).commit().map_err(|e| e.to_string())?;
            Ok(())
        })
        .clone()
    }

    /// モデルからセッションを作る（gpu なら DirectML を先に試す）。id を返す
    pub fn create(&self, model: &[u8], gpu: bool) -> Result<u32, String> {
        self.ensure()?;
        let mut eps = Vec::new();
        if gpu {
            eps.push(ort::execution_providers::DirectMLExecutionProvider::default().build());
        }
        eps.push(ort::execution_providers::CPUExecutionProvider::default().build());
        let session = Session::builder().and_then(|b| b.with_execution_providers(eps)).and_then(|b| b.commit_from_memory(model)).map_err(|e| e.to_string())?;
        let mut n = self.next.lock().unwrap();
        let id = *n;
        *n += 1;
        self.sessions.lock().unwrap().insert(id, session);
        Ok(id)
    }

    pub fn release(&self, id: u32) {
        self.sessions.lock().unwrap().remove(&id);
    }

    /// 推論する（本文はテンソルの形）
    pub fn run(&self, id: u32, body: &[u8]) -> Result<Vec<u8>, String> {
        let inputs = decode(body).ok_or("bad tensors")?;
        let mut sessions = self.sessions.lock().unwrap();
        let session = sessions.get_mut(&id).ok_or("no session")?;
        let mut values = Vec::new();
        for (name, dims, data) in inputs {
            let t = Tensor::from_array((dims, data)).map_err(|e| e.to_string())?;
            values.push((name, t.into_dyn()));
        }
        let outputs = session.run(values).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        out.extend_from_slice(&(outputs.len() as u32).to_le_bytes());
        for (name, value) in outputs.iter() {
            let (shape, data) = value.try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
            out.extend_from_slice(&(name.len() as u32).to_le_bytes());
            out.extend_from_slice(name.as_bytes());
            out.extend_from_slice(&(shape.len() as u32).to_le_bytes());
            for d in shape.iter() {
                out.extend_from_slice(&d.to_le_bytes());
            }
            out.extend_from_slice(&((data.len() * 4) as u64).to_le_bytes());
            for v in data {
                out.extend_from_slice(&v.to_le_bytes());
            }
        }
        Ok(out)
    }
}

fn decode(b: &[u8]) -> Option<Vec<(String, Vec<i64>, Vec<f32>)>> {
    let mut at = 0usize;
    let mut u32_ = |at: &mut usize| -> Option<u32> {
        let v = u32::from_le_bytes(b.get(*at..*at + 4)?.try_into().ok()?);
        *at += 4;
        Some(v)
    };
    let n = u32_(&mut at)?;
    let mut out = Vec::new();
    for _ in 0..n {
        let len = u32_(&mut at)? as usize;
        let name = String::from_utf8_lossy(b.get(at..at + len)?).into_owned();
        at += len;
        let nd = u32_(&mut at)? as usize;
        let mut dims = Vec::with_capacity(nd);
        for _ in 0..nd {
            dims.push(i64::from_le_bytes(b.get(at..at + 8)?.try_into().ok()?));
            at += 8;
        }
        let bytes = u64::from_le_bytes(b.get(at..at + 8)?.try_into().ok()?) as usize;
        at += 8;
        let data = b.get(at..at + bytes)?.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect();
        at += bytes;
        out.push((name, dims, data));
    }
    Some(out)
}

/// NuGet のパッケージ（zip）を取ってきて、中の 1 つのファイルを書き出す
fn fetch_from_nupkg(url: &str, inner: &str, to: &Path) -> Result<(), String> {
    let res = ureq::get(url).call().map_err(|e| format!("{url}: {e}"))?;
    let mut buf = Vec::new();
    res.into_reader().read_to_end(&mut buf).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(buf)).map_err(|e| e.to_string())?;
    let mut f = zip.by_name(inner).map_err(|e| format!("{inner}: {e}"))?;
    let mut data = Vec::new();
    f.read_to_end(&mut data).map_err(|e| e.to_string())?;
    std::fs::write(to, data).map_err(|e| e.to_string())
}
