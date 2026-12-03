//! VST2 の画面を、Windows の本物のウィンドウに出す（effEditOpen）。ウィンドウの操作は UI のスレッドで行う（呼ぶ側が UI のスレッドで呼ぶ）。
//! 画面の更新（effEditIdle）はウィンドウのタイマーで呼ぶ。ウィンドウを閉じたら effEditClose
#![cfg(windows)]
use std::ffi::c_void;
use std::sync::Mutex;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

/// 開いている画面（ウィンドウ → プラグインの番号と、effEditIdle などを呼ぶ関数）
struct Open {
    hwnd: HWND,
    id: u32,
    /// 画面の大きさ（中身）
    size: (i32, i32),
    idle: Box<dyn Fn() + Send>,
    close: Box<dyn Fn() + Send>,
}
unsafe impl Send for Open {}

static OPEN: Mutex<Vec<Open>> = Mutex::new(Vec::new());
const CLASS: &str = "WeVocalVstEditor\0";
const TIMER: usize = 1;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_TIMER => {
            if let Some(o) = OPEN.lock().unwrap().iter().find(|o| o.hwnd == hwnd) {
                (o.idle)();
            }
            0
        }
        WM_CLOSE => {
            close_window(hwnd);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wp, lp),
    }
}

fn close_window(hwnd: HWND) {
    let o = {
        let mut list = OPEN.lock().unwrap();
        let Some(i) = list.iter().position(|o| o.hwnd == hwnd) else { return };
        list.remove(i)
    };
    unsafe { KillTimer(hwnd, TIMER) };
    (o.close)();
    unsafe { DestroyWindow(hwnd) };
}

/// 親と兄弟（WebView2 のウィンドウ）に、子と兄弟の部分を描かないスタイルを付ける（無いと WebView2 が埋め込んだ画面の上に描いて隠す）
unsafe fn clip_siblings(parent: HWND, own: HWND) {
    let style = GetWindowLongW(parent, GWL_STYLE) as u32;
    if style & WS_CLIPCHILDREN == 0 {
        SetWindowLongW(parent, GWL_STYLE, (style | WS_CLIPCHILDREN) as i32);
    }
    let mut c = GetWindow(parent, GW_CHILD);
    while !c.is_null() {
        let s = GetWindowLongW(c, GWL_STYLE) as u32;
        if c != own && s & WS_CLIPSIBLINGS == 0 {
            SetWindowLongW(c, GWL_STYLE, (s | WS_CLIPSIBLINGS) as i32);
        }
        c = GetWindow(c, GW_HWNDNEXT);
    }
}

/// プラグイン id の画面が開いているか
pub fn is_open(id: u32) -> bool {
    OPEN.lock().unwrap().iter().any(|o| o.id == id)
}

/// 画面を閉じる（開いていなければ何もしない）
pub fn close(id: u32) {
    let hwnd = OPEN.lock().unwrap().iter().find(|o| o.id == id).map(|o| o.hwnd);
    if let Some(h) = hwnd {
        close_window(h);
    }
}

/// ウィンドウを作り、open(hwnd) で画面を付ける。open は (幅, 高さ) を返す（大きさが分からなければ None）。owner は前に出すアプリのウィンドウ
/// embed があれば、アプリのウィンドウ（owner）の子として、その位置（中身の座標。物理ピクセル）に埋め込む（FX のダイアログの中に出す）
pub fn open(id: u32, title: &str, owner: isize, embed: Option<(i32, i32)>, open: impl FnOnce(*mut c_void) -> Option<(i32, i32)>, idle: Box<dyn Fn() + Send>, close: Box<dyn Fn() + Send>) -> Result<(), String> {
    if is_open(id) {
        let hwnd = OPEN.lock().unwrap().iter().find(|o| o.id == id).map(|o| o.hwnd).unwrap();
        unsafe { SetForegroundWindow(hwnd) };
        return Ok(());
    }
    unsafe {
        let inst = GetModuleHandleW(std::ptr::null());
        let class = wide(CLASS);
        let wc = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(wndproc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: inst,
            hIcon: std::ptr::null_mut(),
            hCursor: LoadCursorW(std::ptr::null_mut(), IDC_ARROW),
            hbrBackground: std::ptr::null_mut(),
            lpszMenuName: std::ptr::null(),
            lpszClassName: class.as_ptr(),
        };
        // 2 回目以降は失敗するが、登録済みなので構わない
        RegisterClassW(&wc);
        let style = if embed.is_some() { WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN } else { WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX };
        let title = wide(title);
        let (x, y) = embed.unwrap_or((CW_USEDEFAULT, CW_USEDEFAULT));
        let hwnd = CreateWindowExW(0, class.as_ptr(), title.as_ptr(), style, x, y, 400, 300, owner as HWND, std::ptr::null_mut(), inst, std::ptr::null());
        if hwnd.is_null() {
            return Err("ウィンドウを作れない".into());
        }
        let Some((w, h)) = open(hwnd as *mut c_void) else {
            DestroyWindow(hwnd);
            return Err("このプラグインは画面を持たない".into());
        };
        // 中身の大きさ（w × h）になるよう、枠の分を足す
        let mut r = RECT { left: 0, top: 0, right: w, bottom: h };
        AdjustWindowRectEx(&mut r, style, 0, 0);
        if embed.is_some() {
            // 埋め込むときは枠が無いので中身の大きさのまま。WebView2 より手前に置く
            clip_siblings(owner as HWND, hwnd);
            SetWindowPos(hwnd, HWND_TOP, 0, 0, w, h, SWP_NOMOVE);
        } else {
            SetWindowPos(hwnd, std::ptr::null_mut(), 0, 0, r.right - r.left, r.bottom - r.top, SWP_NOMOVE | SWP_NOZORDER);
        }
        OPEN.lock().unwrap().push(Open { hwnd, id, size: (w, h), idle, close });
        SetTimer(hwnd, TIMER, 30, None);
        ShowWindow(hwnd, SW_SHOW);
    }
    Ok(())
}

/// タイトルでトップレベルのウィンドウを探す（無ければ 0）。サブウィンドウに埋め込むとき、画面の側が一時的に付けた印のタイトルで探す
pub fn find_window(title: &str) -> isize {
    let t = wide(title);
    unsafe { FindWindowW(std::ptr::null(), t.as_ptr()) as isize }
}

/// 埋め込んだ画面を動かす（中身の座標。物理ピクセル）。show が偽なら隠す
pub fn move_to(id: u32, x: i32, y: i32, show: bool) {
    let hwnd = OPEN.lock().unwrap().iter().find(|o| o.id == id).map(|o| o.hwnd);
    if let Some(h) = hwnd {
        unsafe {
            SetWindowPos(h, HWND_TOP, x, y, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE | if show { SWP_SHOWWINDOW } else { SWP_HIDEWINDOW });
        }
    }
}

/// 開いている画面の大きさ（中身。物理ピクセル）
pub fn size(id: u32) -> Option<(i32, i32)> {
    OPEN.lock().unwrap().iter().find(|o| o.id == id).map(|o| o.size)
}
