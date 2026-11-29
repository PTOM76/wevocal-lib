//! 32 ビットの VST を動かす子のプロセス（64 ビットのアプリの中では 32 ビットの DLL を読めないため）。本体の窓口（protocol.rs）が起動し、要求を中継する。
//! 127.0.0.1 の窓口を開き、1 行目に「ポート トークン」を出す。VST の画面のために、メインのスレッドで Windows のメッセージループを回す。
//! 引数: <DLL を置くフォルダー> <画面を前に出すアプリのウィンドウ（HWND。10 進）>
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
fn main() {
    use std::io::Write;
    use std::sync::mpsc;
    use std::sync::Arc;
    use wevocal_native::protocol::Host;
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::WindowsAndMessaging::{DispatchMessageW, GetMessageW, PostThreadMessageW, TranslateMessage, MSG, WM_APP};

    let args: Vec<String> = std::env::args().collect();
    let cache = args.get(1).map(std::path::PathBuf::from).unwrap_or_else(|| std::env::temp_dir().join("wevocal-vst32"));
    let owner: isize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(0);
    let host = Arc::new(Host::new(cache));
    // 画面の操作はメインのスレッドで行う（メッセージで起こして、たまった関数を動かす）
    let (tx, rx) = mpsc::channel::<Box<dyn FnOnce() + Send>>();
    let main_thread = unsafe { GetCurrentThreadId() };
    let tx = std::sync::Mutex::new(tx);
    host.set_ui(
        Box::new(move |f| {
            let _ = tx.lock().unwrap().send(f);
            unsafe { PostThreadMessageW(main_thread, WM_APP, 0, 0) };
        }),
        owner,
    );
    if let Err(e) = host.start_server() {
        eprintln!("vst32: {e}");
        std::process::exit(1);
    }
    let (port, token) = host.server_info().expect("server");
    println!("{port} {token}");
    let _ = std::io::stdout().flush();
    // 親が終われば、標準入力が閉じるので終わる
    std::thread::spawn(|| {
        let mut buf = String::new();
        let _ = std::io::stdin().read_line(&mut buf);
        std::process::exit(0);
    });
    unsafe {
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
            if msg.hwnd.is_null() && msg.message == WM_APP {
                while let Ok(f) = rx.try_recv() {
                    f();
                }
                continue;
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

#[cfg(not(windows))]
fn main() {}
