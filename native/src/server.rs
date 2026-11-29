//! 127.0.0.1 だけで待ち受ける HTTP の窓口（独自のスキームは WebView2 の UI のスレッドを通って 1 回に数 ms かかるため、音の処理の呼び出しはこちらで受ける）。
//! 起動ごとに作るトークン（?t=）が合う要求だけを受ける（ほかのアプリやブラウザーのサイトから呼ばれないように）。トークンは独自のスキームの /server で画面にだけ渡す
use crate::protocol::Host;
use std::sync::Arc;

/// 同時に答える数（Worker ごとに 1 つずつ呼ぶので、数本あれば足りる）
const THREADS: usize = 8;

/// 待ち受けを始め、(ポート, トークン) を返す
pub fn serve(host: Arc<Host>) -> Result<(u16, String), String> {
    let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").map_err(|e| e.to_string())?);
    let port = server.server_addr().to_ip().map(|a| a.port()).ok_or("no port")?;
    let mut raw = [0u8; 24];
    getrandom::getrandom(&mut raw).map_err(|e| e.to_string())?;
    let token: String = raw.iter().map(|b| format!("{b:02x}")).collect();
    for _ in 0..THREADS {
        let (server, host, token) = (server.clone(), host.clone(), token.clone());
        std::thread::spawn(move || {
            while let Ok(mut req) = server.recv() {
                let url = req.url().to_string();
                let ok = url.split(['?', '&']).any(|kv| kv == format!("t={token}"));
                let mut body = Vec::new();
                let _ = req.as_reader().read_to_end(&mut body);
                let res = if !ok && req.method() != &tiny_http::Method::Options {
                    http::Response::builder().status(403).body(Vec::new()).unwrap()
                } else {
                    let r = http::Request::builder().method(req.method().as_str()).uri(format!("http://127.0.0.1{url}")).body(body).unwrap();
                    host.handle_call(r)
                };
                let mut out = tiny_http::Response::from_data(res.body().clone()).with_status_code(res.status().as_u16());
                for (k, v) in res.headers() {
                    if let Ok(h) = tiny_http::Header::from_bytes(k.as_str().as_bytes(), v.as_bytes()) {
                        out.add_header(h);
                    }
                }
                let _ = req.respond(out);
            }
        });
    }
    Ok((port, token))
}

use std::io::Read;
