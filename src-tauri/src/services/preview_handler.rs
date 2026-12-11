// ============================================================================
// services/preview_handler.rs — 宿主 Windows Shell 预览处理器（IPreviewHandler）
// ============================================================================
// 资源管理器的「预览窗格」本质上是由文件关联的 Shell 预览处理器绘制到宿主窗口里的。
// 这里按同样的协议实现一个最小宿主：
//   1. 读 HKCR\.<ext>\ShellEx\{8895b1c6-b41f-4c1c-a562-0d564250836f} 找处理器 CLSID；
//   2. 在专用 STA 线程里 CoCreateInstance，按 IInitializeWithFile → Item → Stream
//      的顺序初始化；
//   3. 在主窗口里创建子窗口作为容器，SetWindow + DoPreview，随后跟随前端给的矩形移动。
// 处理器不可用（无注册、位数不匹配、初始化失败）时返回错误，由前端回退到应用内预览。
// 仅 Windows；macOS 保持应用内预览。
// ============================================================================

use serde::Deserialize;

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct PreviewRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[cfg(target_os = "windows")]
#[allow(non_snake_case)]
mod platform {
    use super::PreviewRect;
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;
    use windows::core::{interface, GUID, Interface, PCWSTR};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, IStream, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Shell::{
        IInitializeWithItem, IPreviewHandler, IShellItem, SHCreateItemFromParsingName,
        SHCreateStreamOnFileW,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, PostMessageW,
        RegisterClassW, SetWindowPos, TranslateMessage, CS_HREDRAW, CS_VREDRAW, MSG,
        SWP_NOACTIVATE, WM_APP, WNDCLASSW, WS_CHILD, WS_CLIPSIBLINGS, WS_VISIBLE,
    };

    // IInitializeWithFile / IInitializeWithStream 未收录在 windows crate 里，按官方 IID 手写
    #[interface("b7d14566-0509-4cce-a71f-0a554233bd9b")]
    unsafe trait IInitializeWithFile: windows::core::IUnknown {
        unsafe fn Initialize(&self, pszfilepath: PCWSTR, grfmode: u32) -> windows::core::Result<()>;
    }

    #[interface("b824b49d-22ac-4161-ac8a-9916e8fa3f7f")]
    unsafe trait IInitializeWithStream: windows::core::IUnknown {
        unsafe fn Initialize(&self, pstream: &IStream, grfmode: u32) -> windows::core::Result<()>;
    }

    const PREVIEW_HANDLER_CLSID: &str = "{8895B1C6-B41F-4C1C-A562-0D564250836F}";
    const HOST_CLASS_NAME: &str = "TagLauncherPreviewHost";
    const WM_PREVIEW_CMD: u32 = WM_APP + 7;

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    enum Cmd {
        Open {
            path: String,
            clsid: String,
            parent: isize,
            rect: PreviewRect,
            reply: Sender<Result<(), String>>,
        },
        Bounds(PreviewRect),
        Close,
    }

    #[derive(Clone)]
    struct Host {
        tx: Sender<Cmd>,
        wake: isize,
    }

    static HOST: OnceLock<Mutex<Option<Host>>> = OnceLock::new();

    fn host_cell() -> &'static Mutex<Option<Host>> {
        HOST.get_or_init(|| Mutex::new(None))
    }

    fn ensure_host() -> Result<Host, String> {
        let cell = host_cell();
        let mut guard = cell.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(host) = guard.as_ref() {
            return Ok(host.clone());
        }
        let (ready_tx, ready_rx) = mpsc::channel::<(Sender<Cmd>, isize)>();
        std::thread::Builder::new()
            .name("tl-preview-handler".into())
            .spawn(move || thread_main(ready_tx))
            .map_err(|e| format!("无法启动系统预览线程：{e}"))?;
        let (tx, wake) = ready_rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "系统预览线程启动超时".to_string())?;
        let host = Host { tx, wake };
        *guard = Some(host.clone());
        Ok(host)
    }

    fn thread_main(ready: Sender<(Sender<Cmd>, isize)>) {
        unsafe {
            if CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_err() {
                return;
            }
            let (tx, rx) = mpsc::channel::<Cmd>();
            let wake = create_message_window();
            if wake.0.is_null() {
                return;
            }
            if ready.send((tx, wake.0 as isize)).is_err() {
                return;
            }
            let mut current: Option<(IPreviewHandler, HWND)> = None;

            let mut msg = MSG::default();
            loop {
                let ret = GetMessageW(&mut msg, None, 0, 0);
                if ret.0 <= 0 {
                    break;
                }
                if msg.message == WM_PREVIEW_CMD {
                    while let Ok(cmd) = rx.try_recv() {
                        match cmd {
                            Cmd::Open {
                                path,
                                clsid,
                                parent,
                                rect,
                                reply,
                            } => {
                                let result = open_handler(&mut current, &path, &clsid, parent, rect);
                                let _ = reply.send(result);
                            }
                            Cmd::Bounds(rect) => {
                                if let Some((handler, hwnd)) = current.as_ref() {
                                    let _ = SetWindowPos(
                                        *hwnd,
                                        None,
                                        rect.x,
                                        rect.y,
                                        rect.width.max(1),
                                        rect.height.max(1),
                                        SWP_NOACTIVATE,
                                    );
                                    let inner = RECT {
                                        left: 0,
                                        top: 0,
                                        right: rect.width.max(1),
                                        bottom: rect.height.max(1),
                                    };
                                    let _ = handler.SetRect(&inner);
                                }
                            }
                            Cmd::Close => {
                                close_current(&mut current);
                            }
                        }
                    }
                    continue;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }

            close_current(&mut current);
            let _ = DestroyWindow(wake);
        }
    }

    unsafe fn create_message_window() -> HWND {
        let Ok(hinst) = GetModuleHandleW(None) else {
            return HWND(std::ptr::null_mut());
        };
        let class = wide(HOST_CLASS_NAME);
        let title = wide("");
        let wc = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(host_wndproc),
            hInstance: windows::Win32::Foundation::HINSTANCE(hinst.0),
            lpszClassName: PCWSTR(class.as_ptr()),
            ..Default::default()
        };
        let _ = RegisterClassW(&wc);
        CreateWindowExW(
            Default::default(),
            PCWSTR(class.as_ptr()),
            PCWSTR(title.as_ptr()),
            Default::default(),
            0,
            0,
            0,
            0,
            None,
            None,
            Some(windows::Win32::Foundation::HINSTANCE(hinst.0)),
            None,
        )
        .unwrap_or(HWND(std::ptr::null_mut()))
    }

    unsafe extern "system" fn host_wndproc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    fn close_current(current: &mut Option<(IPreviewHandler, HWND)>) {
        if let Some((handler, hwnd)) = current.take() {
            unsafe {
                let _ = handler.Unload();
                drop(handler);
                let _ = DestroyWindow(hwnd);
            }
        }
    }

    fn open_handler(
        current: &mut Option<(IPreviewHandler, HWND)>,
        path: &str,
        clsid: &str,
        parent: isize,
        rect: PreviewRect,
    ) -> Result<(), String> {
        close_current(current);
        let Some(guid) = parse_guid(clsid) else {
            return Err("预览处理器 CLSID 无效".to_string());
        };
        unsafe {
            let Ok(hinst) = GetModuleHandleW(None) else {
                return Err("无法获取模块句柄".to_string());
            };
            let class = wide(HOST_CLASS_NAME);
            let title = wide("");
            let hwnd = match CreateWindowExW(
                Default::default(),
                PCWSTR(class.as_ptr()),
                PCWSTR(title.as_ptr()),
                WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS,
                rect.x,
                rect.y,
                rect.width.max(1),
                rect.height.max(1),
                Some(HWND(parent as *mut _)),
                None,
                Some(windows::Win32::Foundation::HINSTANCE(hinst.0)),
                None,
            ) {
                Ok(hwnd) => hwnd,
                Err(e) => return Err(format!("创建预览容器窗口失败：{e}")),
            };
            if hwnd.0.is_null() {
                return Err("创建预览容器窗口失败".to_string());
            }
            let handler: IPreviewHandler =
                match CoCreateInstance::<_, IPreviewHandler>(&guid, None, CLSCTX_ALL) {
                    Ok(handler) => handler,
                    Err(e) => {
                        let _ = DestroyWindow(hwnd);
                        return Err(format!("无法创建系统预览处理器：{e}"));
                    }
                };
            if let Err(e) = initialize_handler(&handler, path) {
                let _ = DestroyWindow(hwnd);
                return Err(e);
            }
            let inner = RECT {
                left: 0,
                top: 0,
                right: rect.width.max(1),
                bottom: rect.height.max(1),
            };
            if let Err(e) = handler.SetWindow(hwnd, &inner).and_then(|_| handler.DoPreview()) {
                let _ = DestroyWindow(hwnd);
                return Err(format!("系统预览初始化失败：{e}"));
            }
            *current = Some((handler, hwnd));
            Ok(())
        }
    }

    unsafe fn initialize_handler(handler: &IPreviewHandler, path: &str) -> Result<(), String> {
        let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
        let psz = PCWSTR(wide.as_ptr());
        const STGM_READ: u32 = 0;
        if let Ok(init) = handler.cast::<IInitializeWithFile>() {
            if init.Initialize(psz, STGM_READ).is_ok() {
                return Ok(());
            }
        }
        if let Ok(init) = handler.cast::<IInitializeWithItem>() {
            if let Ok(item) =
                SHCreateItemFromParsingName::<_, _, IShellItem>(psz, None)
            {
                if init.Initialize(&item, STGM_READ).is_ok() {
                    return Ok(());
                }
            }
        }
        if let Ok(init) = handler.cast::<IInitializeWithStream>() {
            if let Ok(stream) = SHCreateStreamOnFileW(psz, STGM_READ) {
                if init.Initialize(&stream, STGM_READ).is_ok() {
                    return Ok(());
                }
            }
        }
        Err("该文件类型不支持初始化系统预览".to_string())
    }

    fn parse_guid(raw: &str) -> Option<GUID> {
        let hex: String = raw
            .trim()
            .trim_matches(['{', '}'])
            .chars()
            .filter(|c| *c != '-')
            .collect();
        if hex.len() != 32 {
            return None;
        }
        u128::from_str_radix(&hex, 16)
            .ok()
            .map(GUID::from_u128)
    }

    /// 扩展名对应的 Shell 预览处理器 CLSID。
    /// 只认「CLSID 真的注册了 InprocServer32 / LocalServer32」的处理器：
    /// 有些扩展名残留了 ShellEx 映射但对应应用已卸载，直接使用会白白失败一次。
    pub fn find_handler_clsid(path: &str) -> Option<String> {
        use winreg::enums::HKEY_CLASSES_ROOT;
        use winreg::RegKey;
        let ext = std::path::Path::new(path)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| format!(".{}", e.to_ascii_lowercase()))?;
        let key = format!("{ext}\\ShellEx\\{PREVIEW_HANDLER_CLSID}");
        let root = RegKey::predef(HKEY_CLASSES_ROOT);
        let sub = root.open_subkey(&key).ok()?;
        let value: String = sub.get_value("").ok()?;
        let trimmed = value.trim();
        if trimmed.is_empty() {
            return None;
        }
        let clsid_key = format!("CLSID\\{trimmed}");
        let registered = root
            .open_subkey(&clsid_key)
            .ok()
            .map(|k| k.open_subkey("InprocServer32").is_ok() || k.open_subkey("LocalServer32").is_ok())
            .unwrap_or(false);
        registered.then(|| trimmed.to_string())
    }

    pub fn has_handler(path: &str) -> bool {
        find_handler_clsid(path).is_some()
    }

    pub fn open(parent: isize, path: &str, rect: PreviewRect) -> Result<(), String> {
        let clsid = find_handler_clsid(path).ok_or_else(|| "没有可用的系统预览处理器".to_string())?;
        let host = ensure_host()?;
        let (reply_tx, reply_rx) = mpsc::channel();
        host.tx
            .send(Cmd::Open {
                path: path.to_string(),
                clsid,
                parent,
                rect,
                reply: reply_tx,
            })
            .map_err(|_| "系统预览线程已退出".to_string())?;
        wake(&host);
        reply_rx
            .recv_timeout(Duration::from_secs(8))
            .map_err(|_| "系统预览处理超时".to_string())?
    }

    pub fn set_bounds(rect: PreviewRect) {
        let cell = host_cell();
        let guard = cell.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(host) = guard.as_ref() {
            if host.tx.send(Cmd::Bounds(rect)).is_ok() {
                wake(host);
            }
        }
    }

    pub fn close() {
        let cell = host_cell();
        let guard = cell.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(host) = guard.as_ref() {
            if host.tx.send(Cmd::Close).is_ok() {
                wake(host);
            }
        }
    }

    fn wake(host: &Host) {
        unsafe {
            let _ = PostMessageW(
                Some(HWND(host.wake as *mut _)),
                WM_PREVIEW_CMD,
                WPARAM(0),
                LPARAM(0),
            );
        }
    }
}

#[cfg(target_os = "windows")]
pub use platform::{close, has_handler, open, set_bounds};

#[cfg(not(target_os = "windows"))]
pub fn has_handler(_path: &str) -> bool {
    false
}

#[cfg(not(target_os = "windows"))]
pub fn open(_parent: isize, _path: &str, _rect: PreviewRect) -> Result<(), String> {
    Err("系统预览仅在 Windows 上可用".to_string())
}

#[cfg(not(target_os = "windows"))]
pub fn set_bounds(_rect: PreviewRect) {}

#[cfg(not(target_os = "windows"))]
pub fn close() {}
