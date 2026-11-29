//! 32 ビットの VST を動かす子のプロセス（bin/wevocal-vst32.rs）の起動と、要求の中継（HTTP/1.1 を TcpStream でそのまま話す）
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};

/// 動いている子のプロセス
pub struct Child32 {
    port: u16,
    token: String,
    _child: Child,
    /// 閉じると子が終わる（親が終わったときに子も終わるように）
    _stdin: ChildStdin,
}

/// PE の Machine（0x14c は 32 ビット、0x8664 は 64 ビット）
pub fn machine(head: &[u8]) -> Option<u16> {
    let pe = u32::from_le_bytes(head.get(0x3c..0x40)?.try_into().ok()?) as usize;
    if head.get(pe..pe + 4)? != b"PE\0\0" {
        return None;
    }
    Some(u16::from_le_bytes(head.get(pe + 4..pe + 6)?.try_into().ok()?))
}

/// ファイルの頭（PE の見出しまで）を読む
pub fn file_head(path: &Path) -> Vec<u8> {
    let mut buf = vec![0u8; 4096];
    let n = std::fs::File::open(path).and_then(|mut f| f.read(&mut buf)).unwrap_or(0);
    buf.truncate(n);
    buf
}

impl Child32 {
    /// 子のプロセスを起動し、1 行目の「ポート トークン」を読む
    pub fn spawn(exe: &Path, cache: &Path, owner: isize) -> Result<Child32, String> {
        let mut cmd = Command::new(exe);
        cmd.arg(cache).arg(owner.to_string()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // コンソールの窓を出さない
            cmd.creation_flags(0x0800_0000);
        }
        let mut child = cmd.spawn().map_err(|e| format!("vst32: {e}"))?;
        let stdin = child.stdin.take().ok_or("vst32: stdin")?;
        let mut line = String::new();
        BufReader::new(child.stdout.take().ok_or("vst32: stdout")?).read_line(&mut line).map_err(|e| e.to_string())?;
        let mut it = line.split_whitespace();
        let port = it.next().and_then(|s| s.parse().ok()).ok_or("vst32: port")?;
        let token = it.next().ok_or("vst32: token")?.to_string();
        Ok(Child32 { port, token, _child: child, _stdin: stdin })
    }

    /// 子に要求を送り、(状態, 本文) を返す。path_query は「/vst/process?id=3」のような形（トークンは足す）
    pub fn call(&self, method: &str, path_query: &str, body: &[u8]) -> Result<(u16, Vec<u8>), String> {
        let mut s = TcpStream::connect(("127.0.0.1", self.port)).map_err(|e| e.to_string())?;
        s.set_nodelay(true).ok();
        let sep = if path_query.contains('?') { '&' } else { '?' };
        let head = format!("{method} {path_query}{sep}t={} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", self.token, body.len());
        s.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
        s.write_all(body).map_err(|e| e.to_string())?;
        let mut all = Vec::new();
        s.read_to_end(&mut all).map_err(|e| e.to_string())?;
        let split = all.windows(4).position(|w| w == b"\r\n\r\n").ok_or("vst32: bad response")?;
        let head = String::from_utf8_lossy(&all[..split]).to_string();
        let status = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(500);
        let mut body = all[split + 4..].to_vec();
        // 分けて送られた（chunked）ときはほどく
        if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
            body = unchunk(&body);
        }
        Ok((status, body))
    }
}

fn unchunk(mut b: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let Some(nl) = b.windows(2).position(|w| w == b"\r\n") else { break };
        let n = usize::from_str_radix(String::from_utf8_lossy(&b[..nl]).trim(), 16).unwrap_or(0);
        if n == 0 {
            break;
        }
        let start = nl + 2;
        out.extend_from_slice(&b[start..(start + n).min(b.len())]);
        b = &b[(start + n + 2).min(b.len())..];
    }
    out
}

/// 子の実行ファイルの場所（アプリが渡す。無ければ 32 ビットの VST は開けない）
pub type Vst32Exe = Option<PathBuf>;
