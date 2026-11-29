//! 32 ビットの VST を、子のプロセス（wevocal-vst32.exe）に中継して開き、音を通して時間を測る。
//! cargo run --release --example vst32_test -- <32 ビットの dll> <wevocal-vst32.exe>
use http::Request;
use std::sync::Arc;
use wevocal_native::protocol::Host;

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let host = Arc::new(Host::new(std::env::temp_dir().join("wevocal-native-test")));
    host.set_vst32(a[2].clone().into());
    let req = |method: &str, uri: &str, body: Vec<u8>| Request::builder().method(method).uri(format!("http://x{uri}")).body(body).unwrap();
    let t = std::time::Instant::now();
    let res = host.handle_call(req("POST", &format!("/vst/open?sr=48000&block=1024&path={}", a[1].replace(' ', "%20")), Vec::new()));
    println!("open {} {} ms: {}", res.status(), t.elapsed().as_millis(), String::from_utf8_lossy(res.body()).chars().take(160).collect::<String>());
    let id = serde_json::from_slice::<serde_json::Value>(res.body()).map(|v| v["id"].as_u64().unwrap_or(0)).unwrap_or(0);
    let n = 1024;
    let mut body = Vec::new();
    body.extend_from_slice(&0u32.to_le_bytes());
    for i in 0..n * 2 {
        body.extend_from_slice(&(((i % n) as f32 * 0.05).sin() * 0.3).to_le_bytes());
    }
    let t = std::time::Instant::now();
    let mut energy = 0.0f64;
    for _ in 0..100 {
        let r = host.handle_call(req("POST", &format!("/vst/process?id={id}"), body.clone()));
        energy = r.body().chunks(4).map(|c| f32::from_le_bytes(c.try_into().unwrap()) as f64).map(|v| v * v).sum::<f64>();
    }
    println!("process 100 回 {} ms（最後の RMS {:.3}）", t.elapsed().as_millis(), (energy / (2 * n) as f64).sqrt());
    let r = host.handle_call(req("POST", &format!("/vst/close?id={id}"), Vec::new()));
    println!("close {}", r.status());
}
