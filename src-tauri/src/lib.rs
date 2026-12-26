mod browser_login;
mod clipboard;
mod deep_link;
mod discord_rpc;
mod download;
mod extension_bridge;
mod feedback;
mod http;
mod island;
mod journal;
mod lyrics;
mod net_proxy;
mod oauth_loopback;
mod obs_overlay;
#[cfg(windows)]
mod pairing_notification;
mod session_cookies;
#[cfg(windows)]
mod media;
mod tray;
mod wallpaper;
mod proxy;
mod quicksearch;
mod sc;
mod spotify;
mod session;
mod vk;
mod vk_oauth;
mod youtube;

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Emitter, Manager, WindowEvent};

static MAIN_VISIBLE: AtomicBool = AtomicBool::new(true);
static QUITTING: AtomicBool = AtomicBool::new(false);
static QUIT_READY_NOTIFY: std::sync::OnceLock<std::sync::Arc<tokio::sync::Notify>> =
    std::sync::OnceLock::new();
/// Serializes multi-chunk Windows Credential Manager (`CredWriteW` / `CredReadW` / `CredDeleteW`) bursts across threads.
pub(crate) static KEYRING_IO_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn quit_notify() -> std::sync::Arc<tokio::sync::Notify> {
    std::sync::Arc::clone(QUIT_READY_NOTIFY.get_or_init(|| std::sync::Arc::new(tokio::sync::Notify::new())))
}

/// Gives the main window a brief window (up to 600ms) to flush pending async IPC storage writes
/// before tearing down the process. If the main window is absent or unresponsive, exits cleanly
/// after the deadline.
fn request_graceful_quit(app: tauri::AppHandle) {
    if QUITTING.swap(true, Ordering::AcqRel) {
        return;
    }
    if let Some(main) = app.get_window("main") {
        let _ = main.hide();
        emit_main_visibility(&app, false);
        let notify = quit_notify();
        let _ = app.emit_to("main", "app:before-quit", ());
        tauri::async_runtime::spawn(async move {
            let _ = tokio::time::timeout(std::time::Duration::from_millis(600), notify.notified()).await;
            app.exit(0);
        });
    } else {
        app.exit(0);
    }
}

fn update_visibility_flag(flag: &AtomicBool, visible: bool) -> bool {
    flag.swap(visible, Ordering::AcqRel) != visible
}

pub(crate) fn emit_main_visibility(app: &tauri::AppHandle, visible: bool) {
    if update_visibility_flag(&MAIN_VISIBLE, visible) {
        let _ = app.emit_to("main", "window:visibility", visible);
    }
}

#[cfg(windows)]
pub(crate) async fn clear_webview_profile(view: &tauri::Webview) -> Result<(), String> {
    use webview2_com::{ClearBrowsingDataCompletedHandler, Microsoft::Web::WebView2::Win32::*};
    use windows::core::Interface;

    let (tx, rx) = tokio::sync::oneshot::channel();
    view.with_webview(move |platform| {
        let profile = unsafe {
            platform.controller().CoreWebView2()
                .and_then(|core| core.cast::<ICoreWebView2_13>())
                .and_then(|core| core.Profile())
                .and_then(|profile| profile.cast::<ICoreWebView2Profile2>())
        };
        match profile {
            Ok(profile) => {
                let handler = ClearBrowsingDataCompletedHandler::create(Box::new(move |result| {
                    let _ = tx.send(result.map_err(|error| error.to_string()));
                    Ok(())
                }));
                let _ = unsafe { profile.ClearBrowsingDataAll(&handler) };
            }
            Err(error) => { let _ = tx.send(Err(error.to_string())); }
        }
    }).map_err(|error| error.to_string())?;
    tokio::time::timeout(std::time::Duration::from_secs(10), rx).await
        .map_err(|_| "profile clear timed out".to_string())?
        .map_err(|_| "profile clear did not start".to_string())?
}

#[cfg(not(windows))]
pub(crate) async fn clear_webview_profile(view: &tauri::Webview) -> Result<(), String> {
    view.clear_all_browsing_data().map_err(|error| error.to_string())
}

#[cfg(windows)]
pub(crate) fn configure_webview_defaults(view: &tauri::Webview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
    use windows::core::Interface;

    let _ = view.with_webview(|platform| {
        unsafe {
            if let Ok(settings) = platform
                .controller()
                .CoreWebView2()
                .and_then(|core| core.Settings())
            {
                // Suppress Edge's native browser context menu ("Save / Reload / Print")
                // across app windows; Alcyrel renders its own themed menus in React.
                let _ = settings.SetAreDefaultContextMenusEnabled(false);
                if let Ok(settings3) = settings.cast::<ICoreWebView2Settings3>() {
                    // Disables Edge's built-in Ctrl+F / F3 / Ctrl+P / F7 browser overlays while
                    // keeping standard text-editing keys (Ctrl+C/V/X/A/Z) and JS keydown intact.
                    let _ = settings3.SetAreBrowserAcceleratorKeysEnabled(false);
                }
            }
        }
    });
}

#[cfg(windows)]
pub(crate) async fn stop_webview(view: &tauri::Webview) {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let ok = view
        .with_webview(move |platform| {
            unsafe {
                if let Ok(core) = platform.controller().CoreWebView2() {
                    let _ = core.Stop();
                }
            }
            let _ = tx.send(());
        })
        .is_ok();
    if ok {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), rx).await;
    }
}

#[cfg(not(windows))]
pub(crate) async fn stop_webview(_view: &tauri::Webview) {}

/// Captures the caller's page-load sequence number and invokes navigation on the WebView2 UI
/// thread in one synchronous turn, preventing an in-flight stale navigation from firing
/// `PageLoadEvent::Started` in the cross-thread gap before `Navigate` takes effect.
#[cfg(windows)]
pub(crate) async fn navigate_after_seq<T, F>(
    view: &tauri::Webview,
    url: url::Url,
    snapshot_seq: F,
) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    use windows::core::HSTRING;

    let (tx, rx) = tokio::sync::oneshot::channel();
    view.with_webview(move |platform| {
        let result = (|| -> Result<T, String> {
            let seq = snapshot_seq();
            unsafe {
                platform
                    .controller()
                    .CoreWebView2()
                    .and_then(|core| core.Navigate(&HSTRING::from(url.as_str())))
                    .map_err(|error| error.to_string())?;
            }
            Ok(seq)
        })();
        let _ = tx.send(result);
    })
    .map_err(|error| error.to_string())?;
    tokio::time::timeout(std::time::Duration::from_secs(5), rx)
        .await
        .map_err(|_| "navigation start timed out".to_string())?
        .map_err(|_| "navigation start cancelled".to_string())?
}

#[cfg(not(windows))]
pub(crate) async fn navigate_after_seq<T, F>(
    view: &tauri::Webview,
    url: url::Url,
    snapshot_seq: F,
) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let seq = snapshot_seq();
    view.navigate(url).map_err(|error| error.to_string())?;
    Ok(seq)
}

#[derive(Default)]
struct FullscreenInner {
    active: bool,
    was_maximized: bool,
    #[cfg(windows)]
    saved_style: isize,
    #[cfg(windows)]
    saved_normal_rect: Option<windows_sys::Win32::Foundation::RECT>,
}

struct FullscreenState(std::sync::Mutex<FullscreenInner>);

impl FullscreenState {
    fn new() -> Self {
        Self(std::sync::Mutex::new(FullscreenInner::default()))
    }
}

#[cfg(windows)]
#[link(name = "dwmapi")]
extern "system" {
    fn DwmSetWindowAttribute(
        hwnd: windows_sys::Win32::Foundation::HWND,
        dw_attribute: u32,
        pv_attribute: *const core::ffi::c_void,
        cb_attribute: u32,
    ) -> i32;
}

pub(crate) fn is_main_fullscreen(app: &tauri::AppHandle) -> bool {
    app.state::<FullscreenState>()
        .0
        .lock()
        .map(|g| g.active)
        .unwrap_or(false)
}

#[tauri::command]
fn window_is_fullscreen(app: tauri::AppHandle) -> bool {
    let st = app.state::<FullscreenState>();
    let recorded = st.0.lock().map(|g| g.active).unwrap_or(false);
    #[cfg(windows)]
    {
        recorded
    }
    #[cfg(not(windows))]
    {
        app.get_window("main")
            .and_then(|w| w.is_fullscreen().ok())
            .unwrap_or(recorded)
    }
}

#[tauri::command]
async fn window_fullscreen(app: tauri::AppHandle, fullscreen: Option<bool>) -> Result<bool, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let app_clone = app.clone();
    app.run_on_main_thread(move || {
        let res = (|| -> Result<bool, String> {
            let w = app_clone.get_window("main").ok_or("main window not found")?;
            let st = app_clone.state::<FullscreenState>();
            let mut g = st.0.lock().map_err(|_| "lock poisoned")?;
            #[cfg(windows)]
            let current_fs = g.active;
            #[cfg(not(windows))]
            let current_fs = w.is_fullscreen().unwrap_or(g.active);
            let target = fullscreen.unwrap_or(!current_fs);
            if target == g.active && target == current_fs {
                return Ok(g.active);
            }

            #[cfg(windows)]
            {
                use windows_sys::Win32::Foundation::RECT;
                use windows_sys::Win32::Graphics::Gdi::{
                    GetMonitorInfoW, GetStockObject, MonitorFromWindow, BLACK_BRUSH, MONITORINFO,
                    MONITOR_DEFAULTTONEAREST,
                };
                use windows_sys::Win32::UI::WindowsAndMessaging::{
                    GetWindowLongPtrW, GetWindowPlacement, GetWindowRect, IsZoomed, SetClassLongPtrW,
                    SetWindowLongPtrW, SetWindowPlacement, SetWindowPos, ShowWindow, GCLP_HBRBACKGROUND,
                    GWL_STYLE, HWND_TOP, SWP_FRAMECHANGED, SWP_NOOWNERZORDER, SWP_SHOWWINDOW, SW_MAXIMIZE,
                    SW_SHOWMAXIMIZED, WINDOWPLACEMENT, WS_CAPTION, WS_CLIPCHILDREN, WS_CLIPSIBLINGS,
                    WS_MAXIMIZE, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_POPUP, WS_SYSMENU, WS_THICKFRAME,
                    WS_VISIBLE,
                };

                const DWMWA_TRANSITIONS_FORCEDISABLED: u32 = 3;
                const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
                const DWMWCP_DEFAULT: u32 = 0;
                const DWMWCP_DONOTROUND: u32 = 1;

                let hwnd = w.hwnd().map_err(|e| e.to_string())?.0 as windows_sys::Win32::Foundation::HWND;
                unsafe {
                    let mut mi: MONITORINFO = std::mem::zeroed();
                    mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
                    let mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                    if GetMonitorInfoW(mon, &mut mi) == 0 {
                        return Err("GetMonitorInfoW failed".into());
                    }

                    // Keep the Win32 backing brush pure black so async WebView2 resize frames never show desktop/white
                    let black = GetStockObject(BLACK_BRUSH);
                    if !black.is_null() {
                        SetClassLongPtrW(hwnd, GCLP_HBRBACKGROUND, black as isize);
                    }

                    let disable_transitions: u32 = 1;
                    let enable_transitions: u32 = 0;
                    let _ = DwmSetWindowAttribute(
                        hwnd,
                        DWMWA_TRANSITIONS_FORCEDISABLED,
                        &disable_transitions as *const u32 as *const core::ffi::c_void,
                        4,
                    );

                    if target {
                        let is_max = IsZoomed(hwnd) != 0 || w.is_maximized().unwrap_or(false);
                        g.was_maximized = is_max;
                        g.saved_style = GetWindowLongPtrW(hwnd, GWL_STYLE);
                        if is_max {
                            let mut wp: WINDOWPLACEMENT = std::mem::zeroed();
                            wp.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
                            if GetWindowPlacement(hwnd, &mut wp) != 0 && g.saved_normal_rect.is_none() {
                                g.saved_normal_rect = Some(wp.rcNormalPosition);
                            }
                        } else {
                            let mut r: RECT = std::mem::zeroed();
                            if GetWindowRect(hwnd, &mut r) != 0 {
                                g.saved_normal_rect = Some(r);
                            }
                        }

                        let _ = DwmSetWindowAttribute(
                            hwnd,
                            DWMWA_WINDOW_CORNER_PREFERENCE,
                            &DWMWCP_DONOTROUND as *const u32 as *const core::ffi::c_void,
                            4,
                        );

                        let strip_mask = (WS_CAPTION
                            | WS_THICKFRAME
                            | WS_MINIMIZEBOX
                            | WS_MAXIMIZEBOX
                            | WS_SYSMENU
                            | WS_MAXIMIZE) as isize;
                        let fs_style = (g.saved_style & !strip_mask)
                            | (WS_POPUP | WS_VISIBLE | WS_CLIPCHILDREN | WS_CLIPSIBLINGS) as isize;
                        SetWindowLongPtrW(hwnd, GWL_STYLE, fs_style);

                        let m = mi.rcMonitor;
                        let mon_w = m.right - m.left;
                        let mon_h = m.bottom - m.top;
                        SetWindowPos(
                            hwnd,
                            HWND_TOP,
                            m.left,
                            m.top,
                            mon_w,
                            mon_h,
                            SWP_FRAMECHANGED | SWP_NOOWNERZORDER | SWP_SHOWWINDOW,
                        );
                        g.active = true;
                        youtube::player::sync_fullscreen_bounds(&app_clone, true, mon_w, mon_h);
                    } else {
                        let _ = DwmSetWindowAttribute(
                            hwnd,
                            DWMWA_WINDOW_CORNER_PREFERENCE,
                            &DWMWCP_DEFAULT as *const u32 as *const core::ffi::c_void,
                            4,
                        );

                        let base_style = if g.saved_style != 0 {
                            (g.saved_style & !(WS_MAXIMIZE as isize)) | (WS_VISIBLE as isize)
                        } else {
                            GetWindowLongPtrW(hwnd, GWL_STYLE)
                        };
                        SetWindowLongPtrW(hwnd, GWL_STYLE, base_style);

                        if g.was_maximized {
                            // Single atomic transition from rcMonitor -> SW_MAXIMIZE (rcWork) without dropping to normal rect
                            ShowWindow(hwnd, SW_MAXIMIZE);
                            if let Some(normal_rect) = g.saved_normal_rect.take() {
                                let mut wp: WINDOWPLACEMENT = std::mem::zeroed();
                                wp.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
                                if GetWindowPlacement(hwnd, &mut wp) != 0 {
                                    wp.rcNormalPosition = normal_rect;
                                    wp.flags = 0;
                                    wp.showCmd = SW_SHOWMAXIMIZED as u32;
                                    SetWindowPlacement(hwnd, &wp);
                                }
                            }
                        } else if let Some(r) = g.saved_normal_rect.take() {
                            SetWindowPos(
                                hwnd,
                                HWND_TOP,
                                r.left,
                                r.top,
                                (r.right - r.left).max(640),
                                (r.bottom - r.top).max(480),
                                SWP_FRAMECHANGED | SWP_NOOWNERZORDER | SWP_SHOWWINDOW,
                            );
                        }
                        g.active = false;
                        youtube::player::sync_fullscreen_bounds(&app_clone, false, 0, 0);
                    }

                    let _ = DwmSetWindowAttribute(
                        hwnd,
                        DWMWA_TRANSITIONS_FORCEDISABLED,
                        &enable_transitions as *const u32 as *const core::ffi::c_void,
                        4,
                    );
                }
            }

            #[cfg(not(windows))]
            {
                w.set_fullscreen(target).map_err(|e| e.to_string())?;
                g.active = target;
            }

            journal::write("app", &format!("fullscreen -> {}", g.active));
            Ok(g.active)
        })();
        let _ = tx.send(res);
    })
    .map_err(|e| e.to_string())?;

    rx.await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn app_quit(app: tauri::AppHandle) {
    request_graceful_quit(app);
}

#[tauri::command]
fn app_quit_ready() {
    quit_notify().notify_one();
}

const SECRET_STORE_SERVICE: &str = "Nocturne";

fn secret_store_account(key: &str) -> Option<&'static str> {
    match key {
        "album-keys" => Some("alcyrel-album-keys"),
        _ => None,
    }
}

#[tauri::command]
async fn secret_store_get(window: tauri::Webview, key: String) -> Result<Option<String>, String> {
    if window.label() != "main" {
        return Err("Команда доступна только в главном окне".into());
    }
    let Some(account) = secret_store_account(&key) else {
        return Err("Неподдерживаемый ключ хранилища".into());
    };
    tokio::task::spawn_blocking(move || {
        #[cfg(windows)]
        {
            let _kr = KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            match keyring::Entry::new(SECRET_STORE_SERVICE, account).and_then(|e| e.get_password()) {
                Ok(v) if !v.is_empty() => Ok(Some(v)),
                Ok(_) | Err(keyring::Error::NoEntry) => Ok(None),
                Err(e) => Err(e.to_string()),
            }
        }
        #[cfg(not(windows))]
        {
            let _ = account;
            Ok(None)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn secret_store_set(window: tauri::Webview, key: String, value: Option<String>) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Команда доступна только в главном окне".into());
    }
    let Some(account) = secret_store_account(&key) else {
        return Err("Неподдерживаемый ключ хранилища".into());
    };
    tokio::task::spawn_blocking(move || {
        #[cfg(windows)]
        {
            let _kr = KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let entry = keyring::Entry::new(SECRET_STORE_SERVICE, account).map_err(|e| e.to_string())?;
            match value.filter(|v| !v.is_empty()) {
                Some(v) => entry.set_password(&v).map_err(|e| e.to_string()),
                None => match entry.delete_credential() {
                    Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                    Err(e) => Err(e.to_string()),
                },
            }
        }
        #[cfg(not(windows))]
        {
            let _ = (account, value);
            Ok(())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(windows)]
fn media_state() -> media::MediaState {
    media::MediaState::new()
}

#[cfg(not(windows))]
fn media_state() {}

#[cfg(windows)]
use media::media_update;

/// No SMTC outside Windows; keep the command so the UI can call it everywhere.
#[cfg(not(windows))]
#[tauri::command]
async fn media_update() {}

/// When Chrome/Edge/Brave/etc. launches `Alcyrel.exe` as a Native Messaging host,
/// runs the headless stdio↔NamedPipe bridge and returns `true` so `main()` exits
/// without initializing Tauri, WebView2, or the single-instance lock.
pub fn maybe_run_native_host() -> bool {
    extension_bridge::maybe_run_native_host()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.manage(pairing_notification::PairingNotification::default());
    builder
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            deep_link::handle_args(app, &args);
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(http::Http::new())
        .manage(browser_login::BrowserLoginState::new())
        .manage(extension_bridge::ExtensionBridgeState::new())
        .manage(deep_link::DeepLinkState::new())
        .manage(discord_rpc::DiscordRpcState::new())
        .manage(obs_overlay::ObsOverlayState::new())
        .manage(download::DownloadRegistry::default())
        .manage(vk::Limiter::new())
        .manage(session::SessionState::new())
        .manage(sc::ScState::new())
        .manage(spotify::SpotifyState::new())
        .manage(spotify::oauth::BrowserSession::new())
        .manage(youtube::YouTubeState::new())
        .manage(youtube::YtPlayerState::new())
        .register_asynchronous_uri_scheme_protocol("ytstream", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let webview_label = ctx.webview_label().to_owned();
            tauri::async_runtime::spawn(async move {
                let resp =
                    youtube::stream_server::handle_protocol_request(&app, &webview_label, request)
                        .await;
                responder.respond(resp);
            });
        })
        .manage(island::IslandState::new())
        .manage(FullscreenState::new())
        .manage(media_state())
        .invoke_handler(tauri::generate_handler![
            vk::vk_api,
            proxy::proxy_fetch,
            net_proxy::proxy_get_config,
            net_proxy::proxy_set_config,
            net_proxy::proxy_test,
            lyrics::lyrics_fetch,
            session::session_status,
            session::session_login,
            vk_oauth::session_browser_login,
            vk_oauth::session_browser_cancel,
            session::session_logout,
            deep_link::deep_link_take_return,
            deep_link::deep_link_take_app_link,
            sc::sc_status,
            sc::login::sc_login,
            sc::oauth::sc_browser_login,
            sc::oauth::sc_browser_cancel,
            sc::login::sc_logout,
            sc::api::sc_api,
            sc::stream::sc_stream,
            spotify::spotify_filter,
            spotify::spotify_control,
            spotify::spotify_status,
            spotify::oauth::spotify_browser,
            extension_bridge::extension_bridge_status,
            extension_bridge::extension_bridge_pair_start,
            extension_bridge::extension_bridge_pair_cancel,
            youtube::yt_status,
            youtube::yt_logout,
            youtube::yt_home,
            youtube::yt_search,
            youtube::yt_section,
            youtube::yt_stream,
            youtube::yt_captions,
            youtube::yt_like,
            youtube::yt_watch_later_edit,
            youtube::yt_subscribe,
            youtube::player::yt_player_play,
            youtube::player::yt_player_control,
            youtube::player::yt_player_state,
            youtube::player::yt_player_bounds,
            youtube::audio_stream_register,
            http::set_user_agent,
            island::island_set_hit_rect,
            island::island_configure,
            quicksearch::search_open,
            quicksearch::search_hide,
            clipboard::clipboard_invite_code,
            clipboard::clipboard_read_text,
            media_update,
            tray::set_close_to_tray,
            tray::tray_hide,
            tray::tray_show_main,
            tray::tray_open_search,
            #[cfg(windows)]
            pairing_notification::show_pairing_notification,
            #[cfg(windows)]
            pairing_notification::clear_pairing_notification,
            wallpaper::import_wallpaper,
            wallpaper::list_wallpapers,
            wallpaper::delete_wallpaper,
            journal::journal_write,
            journal::journal_tail,
            journal::journal_open_dir,
            feedback::send_feedback,
            feedback::fetch_notifications,
            window_fullscreen,
            window_is_fullscreen,
            app_quit,
            app_quit_ready,
            secret_store_get,
            secret_store_set,
            discord_rpc::discord_rpc_update,
            discord_rpc::discord_rpc_clear,
            discord_rpc::discord_rpc_status,
            obs_overlay::obs_overlay_configure,
            obs_overlay::obs_overlay_update,
            obs_overlay::obs_overlay_status,
            download::download_track,
            download::download_default_dir,
            download::download_reveal,
            download::download_cancel,
            download::download_list_local,
            download::download_local_stream,
            download::download_delete_local,
        ])
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => match window.label() {
                session::SESSION_LABEL => {
                    api.prevent_close();
                    session::login_window_closed(window.app_handle());
                }
                island::LABEL | quicksearch::LABEL | tray::LABEL => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                "main" => {
                    if tray::close_to_tray() {
                        api.prevent_close();
                        if window.hide().is_ok() {
                            emit_main_visibility(window.app_handle(), false);
                        }
                    } else {
                        api.prevent_close();
                        request_graceful_quit(window.app_handle().clone());
                    }
                }
                _ => {}
            },
            WindowEvent::Destroyed if window.label().starts_with(sc::login::LABEL_PREFIX) => sc::login::closed(window.app_handle(), window.label()),
            WindowEvent::Focused(_) | WindowEvent::Resized(_) if window.label() == "main" => {
                let visible = window.is_visible().unwrap_or(true) && !window.is_minimized().unwrap_or(false);
                emit_main_visibility(window.app_handle(), visible);
            }
            // The quick search panel goes away as soon as the user clicks anywhere else
            WindowEvent::Focused(false) if window.label() == quicksearch::LABEL => {
                let _ = window.hide();
            }
            WindowEvent::Focused(false) if window.label() == tray::LABEL => {
                tray::on_focus_lost(window.app_handle());
            }
            _ => {}
        })
        .setup(|app| {
            app.state::<http::Http>().network.initialize(app.handle())?;
            journal::init(app.handle());
            journal::install_panic_hook();
            browser_login::init_in_background(app.handle());
            extension_bridge::init_in_background(app.handle());
            if let Err(e) = deep_link::register_protocol() {
                journal::write("app", &format!("protocol register failed: {e}"));
            }
            if let Some(w) = app.get_webview_window("main") {
                #[cfg(windows)]
                configure_webview_defaults(w.as_ref());
                w.show()?;
            }
            if !vk_oauth::restore(app.handle()) {
                session::create_window(app.handle())?;
            }
            sc::init(app.handle());
            youtube::init(app.handle());
            let launch_args: Vec<String> = std::env::args().collect();
            if deep_link::find_in_args(&launch_args).is_some() {
                deep_link::handle_args(app.handle(), &launch_args);
            }
            match island::create_window(app.handle()) {
                Ok(_) => island::start(app.handle()),
                Err(e) => journal::write("app", &format!("island window failed: {e}")),
            }
            if let Err(e) = quicksearch::create_window(app.handle()) {
                journal::write("app", &format!("search window failed: {e}"));
            }
            if let Err(e) = tray::create_window(app.handle()) {
                journal::write("app", &format!("tray menu window failed: {e}"));
            }
            if let Err(e) = tray::create(app.handle()) {
                journal::write("app", &format!("tray icon failed: {e}"));
            }
            #[cfg(windows)]
            media::init(app.handle());
            spotify::prewarm_if_active(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                #[cfg(windows)]
                app.state::<pairing_notification::PairingNotification>().clear(None);
                app.state::<discord_rpc::DiscordRpcState>().clear_sync();
                app.state::<obs_overlay::ObsOverlayState>().shutdown_sync();
                browser_login::shutdown_all(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visibility_flag_deduplicates_unchanged_events() {
        let flag = AtomicBool::new(true);
        assert!(!update_visibility_flag(&flag, true));
        assert!(update_visibility_flag(&flag, false));
        assert!(!update_visibility_flag(&flag, false));
        assert!(update_visibility_flag(&flag, true));
        assert!(!update_visibility_flag(&flag, true));
    }
}
