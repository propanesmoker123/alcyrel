//! Tray icon: left click shows the main window; right click opens the custom dark tray popup.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

use crate::island::{contains, PxRect};

const TRAY_ID: &str = "nocturne-tray";
const MAX_TOOLTIP_UTF16: usize = 127;

pub const LABEL: &str = "tray";
/// Logical window dimensions (`280px` panel + `12px` transparent shadow padding around it).
pub const WIDTH: f64 = 304.0;
pub const HEIGHT: f64 = 388.0;
pub const STAGE_PAD: f64 = 12.0;
const EDGE_GAP: f64 = 6.0;

/// When true, closing the main window hides it to the tray instead of quitting.
pub static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(true);
static WAS_OPEN_ON_RIGHT_DOWN: AtomicBool = AtomicBool::new(false);
static LAST_BLUR_HIDE_MS: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(windows)]
pub(crate) unsafe fn raise_window_inner(hwnd: windows_sys::Win32::Foundation::HWND, keep_topmost: bool) {
    use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, IsIconic,
        SetForegroundWindow, SetWindowPos, ShowWindow, HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOMOVE,
        SWP_NOSIZE, SWP_SHOWWINDOW, SW_RESTORE, SW_SHOW,
    };

    if IsIconic(hwnd) != 0 {
        ShowWindow(hwnd, SW_RESTORE);
    } else {
        ShowWindow(hwnd, SW_SHOW);
    }
    let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW;
    if keep_topmost {
        SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags);
    }
    if SetForegroundWindow(hwnd) != 0 {
        return;
    }
    let fg = GetForegroundWindow();
    let fg_tid = if !fg.is_null() {
        GetWindowThreadProcessId(fg, std::ptr::null_mut())
    } else {
        0
    };
    let cur_tid = GetCurrentThreadId();
    let attached = fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(cur_tid, fg_tid, 1) != 0;
    SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags);
    if !keep_topmost {
        SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
    }
    BringWindowToTop(hwnd);
    SetForegroundWindow(hwnd);
    if attached {
        AttachThreadInput(cur_tid, fg_tid, 0);
    }
}

pub fn show_main(app: &AppHandle) {
    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(tray_win) = app_clone.get_webview_window(LABEL) {
            let _ = tray_win.hide();
        }
        if let Some(w) = app_clone.get_window("main") {
            if w.is_minimized().unwrap_or(false) {
                let _ = w.unminimize();
            }
            let _ = w.show();
            #[cfg(windows)]
            if let Ok(hwnd) = w.hwnd() {
                unsafe {
                    raise_window_inner(hwnd.0 as windows_sys::Win32::Foundation::HWND, false);
                }
            }
            let _ = w.set_focus();
            crate::emit_main_visibility(&app_clone, true);
        }
    });
}

/// Computes the physical `(x, y)` window origin and vertical anchor (`"bottom"` or `"top"`) so the
/// visible menu panel sits cleanly beside the taskbar inside `work_area`.
pub fn menu_origin(
    work_area: PxRect,
    click: (i32, i32),
    size: (i32, i32),
    pad: i32,
    gap: i32,
) -> ((i32, i32), &'static str) {
    let (left, top, right, bottom) = work_area;
    let panel_w = (size.0 - 2 * pad).max(1);
    let panel_h = (size.1 - 2 * pad).max(1);

    let min_panel_x = left + gap;
    let max_panel_x = (right - gap - panel_w).max(min_panel_x);
    let panel_x = (click.0 - panel_w / 2).clamp(min_panel_x, max_panel_x);

    let min_panel_y = top + gap;
    let max_panel_y = (bottom - gap - panel_h).max(min_panel_y);

    // Top taskbar (`click.1 < top`) or cursor near top edge without room above: anchor to top.
    let anchor_top = click.1 < top || (click.1.min(bottom) - gap - panel_h < min_panel_y && click.1 < (top + bottom) / 2);
    if anchor_top {
        let desired_top = click.1.max(top) + gap;
        let panel_y = desired_top.clamp(min_panel_y, max_panel_y);
        ((panel_x - pad, panel_y - pad), "top")
    } else {
        // Bottom/side taskbar: align the bottom of the visible panel right above `click.1.min(bottom) - gap`.
        let desired_bottom = click.1.min(bottom) - gap;
        let panel_bottom = desired_bottom.clamp(min_panel_y + panel_h, bottom - gap);
        let win_y = panel_bottom + pad - size.1;
        ((panel_x - pad, win_y), "bottom")
    }
}

#[cfg(windows)]
fn monitor_work_area(point: (i32, i32)) -> Option<PxRect> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };

    unsafe {
        let mon = MonitorFromPoint(POINT { x: point.0, y: point.1 }, MONITOR_DEFAULTTONEAREST);
        if mon.is_null() {
            return None;
        }
        let mut mi: MONITORINFO = std::mem::zeroed();
        mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if GetMonitorInfoW(mon, &mut mi) == 0 {
            return None;
        }
        Some((mi.rcWork.left, mi.rcWork.top, mi.rcWork.right, mi.rcWork.bottom))
    }
}

#[cfg(not(windows))]
fn monitor_work_area(_point: (i32, i32)) -> Option<PxRect> {
    None
}

fn place_menu(win: &WebviewWindow, click: (i32, i32)) -> &'static str {
    let monitors = win.available_monitors().unwrap_or_default();
    let rect = |m: &tauri::Monitor| -> PxRect {
        let (p, s) = (m.position(), m.size());
        (p.x, p.y, p.x + s.width as i32, p.y + s.height as i32)
    };
    let os_work = monitor_work_area(click);
    let probe = os_work
        .map(|w| ((w.0 + w.2) / 2, (w.1 + w.3) / 2))
        .unwrap_or(click);
    let target = monitors
        .iter()
        .find(|m| contains(rect(m), probe))
        .or_else(|| monitors.iter().find(|m| contains(rect(m), click)))
        .cloned()
        .or_else(|| win.primary_monitor().ok().flatten())
        .or_else(|| monitors.first().cloned());

    let scale = target.as_ref().map(|m| m.scale_factor()).unwrap_or(1.0);
    let fallback_work = target.as_ref().map(rect).unwrap_or((0, 0, 1920, 1080));
    let work_area = os_work.unwrap_or(fallback_work);

    let size = ((WIDTH * scale).round() as i32, (HEIGHT * scale).round() as i32);
    let pad = (STAGE_PAD * scale).round() as i32;
    let gap = (EDGE_GAP * scale).round() as i32;
    let ((x, y), anchor) = menu_origin(work_area, click, size, pad, gap);

    let _ = win.set_position(PhysicalPosition::new(x, y));
    let _ = win.set_size(PhysicalSize::new(size.0 as u32, size.1 as u32));
    anchor
}

pub fn create_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let win = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("tray.html".into()))
        .title("Alcyrel — трей")
        .inner_size(WIDTH, HEIGHT)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .focused(false)
        .visible(false)
        .build()?;
    #[cfg(windows)]
    crate::configure_webview_defaults(win.as_ref());
    Ok(win)
}

pub fn on_focus_lost(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(LABEL) {
        if win.is_visible().unwrap_or(false) {
            LAST_BLUR_HIDE_MS.store(now_ms(), Ordering::Release);
            let _ = win.hide();
        }
    }
}

fn open_menu(app: &AppHandle, click: (i32, i32)) {
    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(win) = app_clone.get_webview_window(LABEL) else {
            return;
        };
        if win.is_visible().unwrap_or(false) {
            let _ = win.hide();
            return;
        }
        let anchor = place_menu(&win, click);
        let _ = win.show();
        let _ = win.set_always_on_top(true);
        #[cfg(windows)]
        if let Ok(hwnd) = win.hwnd() {
            unsafe {
                raise_window_inner(hwnd.0 as windows_sys::Win32::Foundation::HWND, true);
            }
        }
        let _ = win.set_focus();
        let _ = app_clone.emit_to(LABEL, "tray:open", json!({ "anchor": anchor }));
        let _ = app_clone.emit_to("main", "player:request-state", ());
    });
}

pub fn create(app: &AppHandle) -> tauri::Result<TrayIcon> {
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Alcyrel")
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } => {
                show_main(tray.app_handle());
            }
            TrayIconEvent::Click {
                button: MouseButton::Right,
                button_state: MouseButtonState::Down,
                ..
            } => {
                let app = tray.app_handle();
                let visible_now = app
                    .get_webview_window(LABEL)
                    .and_then(|w| w.is_visible().ok())
                    .unwrap_or(false);
                let just_blurred =
                    now_ms().saturating_sub(LAST_BLUR_HIDE_MS.load(Ordering::Acquire)) < 200;
                if visible_now || just_blurred {
                    WAS_OPEN_ON_RIGHT_DOWN.store(true, Ordering::Release);
                    if let Some(w) = app.get_webview_window(LABEL) {
                        let _ = w.hide();
                    }
                } else {
                    WAS_OPEN_ON_RIGHT_DOWN.store(false, Ordering::Release);
                }
            }
            TrayIconEvent::Click {
                button: MouseButton::Right,
                button_state: MouseButtonState::Up,
                position,
                ..
            } => {
                if WAS_OPEN_ON_RIGHT_DOWN.swap(false, Ordering::AcqRel) {
                    return;
                }
                let click = (position.x.round() as i32, position.y.round() as i32);
                open_menu(tray.app_handle(), click);
            }
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)
}

#[tauri::command]
pub fn tray_hide(app: AppHandle) {
    if let Some(win) = app.get_webview_window(LABEL) {
        let _ = win.hide();
    }
}

#[tauri::command]
pub fn tray_show_main(app: AppHandle) {
    show_main(&app);
}

#[tauri::command]
pub fn tray_open_search(app: AppHandle) {
    if let Some(win) = app.get_webview_window(LABEL) {
        let _ = win.hide();
    }
    if app.get_window("main").is_some() {
        let _ = app.emit_to("main", "tray:open-search", ());
    } else {
        crate::quicksearch::search_open(app);
    }
}

/// Truncates `text` on a valid `char` boundary so its UTF-16 encoding fits within Windows'
/// 127-unit `NOTIFYICONDATAW.szTip` limit (128 WCHARs including NUL).
pub fn truncate_tooltip(text: &str) -> String {
    let mut out = String::new();
    let mut units = 0usize;
    for ch in text.chars() {
        let n = ch.len_utf16();
        if units + n > MAX_TOOLTIP_UTF16 {
            break;
        }
        out.push(ch);
        units += n;
    }
    out
}

pub fn set_tooltip(app: &AppHandle, text: &str) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(truncate_tooltip(text)));
    }
}

#[tauri::command]
pub fn set_close_to_tray(enabled: bool) {
    CLOSE_TO_TRAY.store(enabled, Ordering::Relaxed);
}

pub fn close_to_tray() -> bool {
    CLOSE_TO_TRAY.load(Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tooltip_truncates_by_utf16_code_units_without_splitting_surrogates() {
        let emojis = "🎵".repeat(100);
        let short = truncate_tooltip(&emojis);
        assert!(short.encode_utf16().count() <= MAX_TOOLTIP_UTF16);
        assert_eq!(short.encode_utf16().count(), 126);
        assert_eq!(short.chars().count(), 63);

        let mixed = format!("{}🎵", "a".repeat(126));
        let short_mixed = truncate_tooltip(&mixed);
        assert_eq!(short_mixed.encode_utf16().count(), 126);
        assert_eq!(short_mixed, "a".repeat(126));

        let exact = format!("{}a", "🎵".repeat(63));
        assert_eq!(truncate_tooltip(&exact), exact);
        assert_eq!(truncate_tooltip(&exact).encode_utf16().count(), 127);

        let ascii = "x".repeat(200);
        assert_eq!(truncate_tooltip(&ascii).encode_utf16().count(), 127);
    }

    #[test]
    fn menu_origin_sits_above_bottom_taskbar_and_clamps_right_edge() {
        // 1920x1080 monitor with a 48px bottom taskbar -> work area (0, 0, 1920, 1032)
        let ((x, y), anchor) = menu_origin((0, 0, 1920, 1032), (1860, 1056), (304, 388), 12, 6);
        assert_eq!(anchor, "bottom");
        // Panel width = 280; right-clamped panel_x = 1920 - 6 - 280 = 1634 -> win_x = 1622
        assert_eq!(x, 1622);
        // Panel bottom = 1032 - 6 = 1026 -> win_y = 1026 + 12 - 388 = 650
        assert_eq!(y, 650);
    }

    #[test]
    fn menu_origin_anchors_below_top_taskbar() {
        // Top taskbar: work area starts at y = 48, click inside taskbar at y = 24
        let ((x, y), anchor) = menu_origin((0, 48, 1920, 1080), (1700, 24), (304, 388), 12, 6);
        assert_eq!(anchor, "top");
        assert_eq!(x, 1548);
        // Panel top = 48 + 6 = 54 -> win_y = 54 - 12 = 42
        assert_eq!(y, 42);
    }

    #[test]
    fn menu_origin_handles_secondary_monitor_with_negative_x() {
        let ((x, y), anchor) = menu_origin((-1920, 0, 0, 1032), (-100, 1050), (304, 388), 12, 6);
        assert_eq!(anchor, "bottom");
        // Right edge of left monitor is x = 0: max_panel_x = 0 - 6 - 280 = -286 -> win_x = -298
        assert_eq!(x, -298);
        assert_eq!(y, 650);
    }
}
