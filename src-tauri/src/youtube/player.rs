//! Authenticated child WebView2 fallback player for YouTube (`yt-player`).
//!
//! Used automatically whenever direct InnerTube extraction cannot yield playable streams
//! (e.g., VPN / datacenter IP bot-checks or SABR-only / cipher-only responses) while the user
//! has a YouTube session. Runs YouTube's real HTML5 player inside an isolated child WebView2
//! with zero Tauri IPC privileges (`capabilities/main.json` limits IPC to `"webviews": ["main"]`).

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use cookie::time::OffsetDateTime;
use serde_json::{json, Value};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, Rect, State, Webview, WebviewUrl};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

use super::auth::{self, YtStoredCookie};
use super::YouTubeState;
use crate::session_cookies::SessionCookie;

pub const LABEL: &str = "yt-player";
const YT_COOKIE_URLS: &[&str] = &["https://www.youtube.com/", "https://m.youtube.com/"];
const SCRIPT_ERROR: &str = "Встроенный плеер YouTube не ответил.";
const YT_PLAYER_IDLE_UNLOAD: Duration = Duration::from_secs(90);

#[derive(Clone, Debug)]
struct PendingPlayConfig {
    video_id: String,
    start_at: f64,
    volume: f64,
    muted: bool,
    rate: f64,
    audio_only: bool,
    quality: String,
    zoom_fill: bool,
    fullscreen: bool,
    captions_on: bool,
    caption_lang: String,
    want_play: bool,
}

impl Default for PendingPlayConfig {
    fn default() -> Self {
        Self {
            video_id: String::new(),
            start_at: 0.0,
            volume: 0.8,
            muted: false,
            rate: 1.0,
            audio_only: false,
            quality: "auto".to_owned(),
            zoom_fill: false,
            fullscreen: false,
            captions_on: false,
            caption_lang: String::new(),
            want_play: false,
        }
    }
}

type BoundsCacheKey = (i32, i32, i32, i32, bool);
type WindowedBounds = (i32, i32, i32, i32);

pub struct YtPlayerState {
    gate: AsyncMutex<()>,
    play_gen: AtomicU64,
    page_started: AtomicU32,
    page_finished_seq: AtomicU32,
    pending: Mutex<PendingPlayConfig>,
    last_cookie_fingerprint: Mutex<Option<String>>,
    last_cookie_pull: Mutex<Option<Instant>>,
    last_bounds: Mutex<Option<BoundsCacheKey>>,
    last_windowed_bounds: Mutex<Option<WindowedBounds>>,
    idle_task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

impl YtPlayerState {
    pub fn new() -> Self {
        Self {
            gate: AsyncMutex::new(()),
            play_gen: AtomicU64::new(0),
            page_started: AtomicU32::new(0),
            page_finished_seq: AtomicU32::new(0),
            pending: Mutex::new(PendingPlayConfig::default()),
            last_cookie_fingerprint: Mutex::new(None),
            last_cookie_pull: Mutex::new(None),
            last_bounds: Mutex::new(None),
            last_windowed_bounds: Mutex::new(None),
            idle_task: Mutex::new(None),
        }
    }

    fn cancel_idle_unload(&self) {
        if let Some(task) = self.idle_task.lock().unwrap_or_else(|e| e.into_inner()).take() {
            task.abort();
        }
    }

    fn arm_idle_unload(&self, app: &AppHandle) {
        let mut slot = self.idle_task.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = slot.take() {
            prev.abort();
        }
        let app_clone = app.clone();
        *slot = Some(tauri::async_runtime::spawn(async move {
            tokio::time::sleep(YT_PLAYER_IDLE_UNLOAD).await;
            let st = app_clone.state::<YtPlayerState>();
            let _gate = st.gate.lock().await;
            let active = {
                let g = st.pending.lock().unwrap_or_else(|e| e.into_inner());
                !g.video_id.is_empty() || g.want_play
            };
            if active {
                return;
            }
            if let Some(view) = app_clone.get_webview(LABEL) {
                pull_rotated_cookies_from_webview(&app_clone, &view, &st, true);
                crate::stop_webview(&view).await;
                let _ = view.close();
                *st.last_bounds.lock().unwrap_or_else(|e| e.into_inner()) = None;
                *st.last_cookie_fingerprint.lock().unwrap_or_else(|e| e.into_inner()) = None;
                crate::journal::write("youtube", "unloaded idle yt-player webview to reclaim memory");
            }
        }));
    }

    fn record_page_load_started(&self) -> u32 {
        self.page_started
            .fetch_add(1, Ordering::AcqRel)
            .wrapping_add(1)
    }

    fn record_page_load_finished(&self) -> u32 {
        let seq = self.page_started.load(Ordering::Acquire);
        self.page_finished_seq.store(seq, Ordering::Release);
        seq
    }

    fn page_started_seq(&self) -> u32 {
        self.page_started.load(Ordering::Acquire)
    }

    fn is_idle_loaded(&self) -> bool {
        let finished = self.page_finished_seq.load(Ordering::Acquire);
        let started = self.page_started.load(Ordering::Acquire);
        finished > 0 && started == finished
    }
}

fn main_only(window: &Webview) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Команда доступна только в главном окне".into());
    }
    Ok(())
}

fn script_error(_: impl std::fmt::Display) -> String {
    SCRIPT_ERROR.into()
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub(crate) fn is_valid_video_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub(crate) fn is_embed_host_url(url: &url::Url) -> bool {
    if url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != super::stream_server::EMBED_HOST_PATH
    {
        return false;
    }
    #[cfg(windows)]
    {
        url.scheme() == "http"
            && url
                .host_str()
                .is_some_and(|h| h.eq_ignore_ascii_case("ytstream.localhost"))
    }
    #[cfg(not(windows))]
    {
        url.scheme() == "ytstream"
            && url
                .host_str()
                .is_some_and(|h| h.eq_ignore_ascii_case("localhost"))
    }
}

pub(crate) fn is_allowed_yt_player_nav(url: &url::Url) -> bool {
    if url.as_str() == "about:blank" || is_embed_host_url(url) {
        return true;
    }
    if url.scheme() != "https" || url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    matches!(
        url.host_str().map(str::to_ascii_lowercase).as_deref(),
        Some("www.youtube.com" | "m.youtube.com" | "youtube.com")
    )
}

fn main_scale_factor(app: &AppHandle) -> f64 {
    app.get_window("main")
        .and_then(|w| w.scale_factor().ok())
        .filter(|s| s.is_finite() && *s > 0.25 && *s < 8.0)
        .unwrap_or(1.0)
}

fn hidden_rect_physical(phys_w: i32, phys_h: i32) -> Rect {
    let cw = phys_w.clamp(120, 16384);
    let ch = phys_h.clamp(80, 16384);
    Rect {
        position: PhysicalPosition::new(-16000, -16000).into(),
        size: PhysicalSize::new(cw as u32, ch as u32).into(),
    }
}

fn clamp_bounds_scaled(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
    scale_factor: f64,
) -> (Rect, (i32, i32, i32, i32, bool)) {
    let scale = if scale_factor.is_finite() && scale_factor > 0.25 && scale_factor < 8.0 {
        scale_factor
    } else {
        1.0
    };
    let cw_log = if width.is_finite() && width >= 120.0 {
        width.clamp(120.0, 8192.0)
    } else {
        960.0
    };
    let ch_log = if height.is_finite() && height >= 80.0 {
        height.clamp(80.0, 8192.0)
    } else {
        540.0
    };
    let phys_w = (cw_log * scale).round().clamp(120.0, 16384.0) as i32;
    let phys_h = (ch_log * scale).round().clamp(80.0, 16384.0) as i32;
    if !visible
        || !x.is_finite()
        || !y.is_finite()
        || !width.is_finite()
        || !height.is_finite()
        || width < 120.0
        || height < 80.0
    {
        return (
            hidden_rect_physical(phys_w, phys_h),
            (-16000, -16000, phys_w, phys_h, false),
        );
    }
    let cx = (x * scale).clamp(-8192.0, 32768.0).floor() as i32;
    let cy = (y * scale).clamp(-8192.0, 32768.0).floor() as i32;
    let right = ((x + width) * scale).clamp(-8192.0, 49152.0).ceil() as i32;
    let bottom = ((y + height) * scale).clamp(-8192.0, 49152.0).ceil() as i32;
    let exact_w = (right - cx).clamp(120, 16384);
    let exact_h = (bottom - cy).clamp(80, 16384);
    let rect = Rect {
        position: PhysicalPosition::new(cx, cy).into(),
        size: PhysicalSize::new(exact_w as u32, exact_h as u32).into(),
    };
    (rect, (cx, cy, exact_w, exact_h, true))
}

#[cfg(test)]
fn clamp_bounds(x: f64, y: f64, width: f64, height: f64, visible: bool) -> (Rect, (i32, i32, i32, i32, bool)) {
    clamp_bounds_scaled(x, y, width, height, visible, 1.0)
}

fn cookie_fingerprint(cookies: &[YtStoredCookie]) -> String {
    let mut rows: Vec<(&str, &str, &str, &str)> = cookies
        .iter()
        .map(|c| (c.domain.as_str(), c.path.as_str(), c.name.as_str(), c.value.as_str()))
        .collect();
    rows.sort_unstable();
    let mut buf = Vec::with_capacity(rows.len() * 64);
    for (d, p, n, v) in rows {
        buf.extend_from_slice(d.as_bytes());
        buf.push(0);
        buf.extend_from_slice(p.as_bytes());
        buf.push(0);
        buf.extend_from_slice(n.as_bytes());
        buf.push(0);
        buf.extend_from_slice(v.as_bytes());
        buf.push(b'\n');
    }
    auth::sha1_hex(&buf)
}

fn is_syncable_rotated_cookie(name: &str) -> bool {
    matches!(
        name,
        "__Secure-1PSIDTS"
            | "__Secure-3PSIDTS"
            | "SIDCC"
            | "__Secure-1PSIDCC"
            | "__Secure-3PSIDCC"
            | "SAPISID"
            | "__Secure-1PAPISID"
            | "__Secure-3PAPISID"
            | "SID"
            | "__Secure-1PSID"
            | "__Secure-3PSID"
            | "LOGIN_INFO"
    )
}

fn merge_rotated_webview_cookies(
    existing: &[YtStoredCookie],
    webview_cookies: &[YtStoredCookie],
    now: i64,
) -> Option<Vec<YtStoredCookie>> {
    let mut out = existing.to_vec();
    let mut changed = false;
    for wc in webview_cookies {
        if !is_syncable_rotated_cookie(&wc.name) || wc.value.is_empty() {
            continue;
        }
        if wc.expires.is_some_and(|exp| exp <= now) {
            continue;
        }
        let bare = wc.domain.trim_start_matches('.').to_ascii_lowercase();
        if !auth::allowed_youtube_domain(&bare) {
            continue;
        }
        if let Some(slot) = out.iter_mut().find(|c| c.name == wc.name) {
            if slot.value != wc.value {
                slot.value = wc.value.clone();
                if wc.expires.is_some() {
                    slot.expires = wc.expires;
                }
                changed = true;
            }
        } else {
            out.push(wc.clone());
            changed = true;
        }
    }
    changed.then_some(out)
}

fn pull_rotated_cookies_from_webview(app: &AppHandle, view: &Webview, st: &YtPlayerState, force: bool) {
    if !force {
        let mut last = st.last_cookie_pull.lock().unwrap_or_else(|e| e.into_inner());
        if last.is_some_and(|t| t.elapsed() < Duration::from_secs(60)) {
            return;
        }
        *last = Some(Instant::now());
    } else if let Ok(mut last) = st.last_cookie_pull.lock() {
        *last = Some(Instant::now());
    }

    let yt_state = app.state::<YouTubeState>();
    let (has_existing, gen) = {
        let (cks, g) = yt_state.cookies_and_generation();
        (cks.is_some(), g)
    };
    if !has_existing {
        return;
    }
    let Ok(url) = "https://www.youtube.com/".parse() else {
        return;
    };
    let Ok(jar) = view.cookies_for_url(url) else {
        return;
    };
    let webview_cookies: Vec<YtStoredCookie> = jar
        .into_iter()
        .filter_map(|c| {
            let name = c.name().to_owned();
            let value = c.value().to_owned();
            if !is_syncable_rotated_cookie(&name) || value.is_empty() {
                return None;
            }
            let raw_dom = c.domain().unwrap_or(".youtube.com").to_ascii_lowercase();
            let bare = raw_dom.trim_start_matches('.');
            if !auth::allowed_youtube_domain(bare) {
                return None;
            }
            let domain = if raw_dom.starts_with('.') || bare == "youtube.com" {
                format!(".{bare}")
            } else {
                bare.to_owned()
            };
            let expires = c.expires_datetime().map(|dt| dt.unix_timestamp());
            Some(YtStoredCookie {
                name,
                value,
                domain,
                path: c.path().unwrap_or("/").to_owned(),
                secure: c.secure().unwrap_or(true),
                http_only: c.http_only().unwrap_or(true),
                expires,
            })
        })
        .collect();

    let now = now_secs();
    if let Some((merged, should_persist)) = yt_state.merge_rotated_with(gen, true, |current| {
        merge_rotated_webview_cookies(current, &webview_cookies, now)
    }) {
        let fp = cookie_fingerprint(&merged);
        if should_persist {
            super::persist_cookies_async(merged);
        }
        *st.last_cookie_fingerprint
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(fp);
        crate::journal::write("youtube", "synced rotated YouTube cookies back from yt-player");
    }
}

fn to_session_cookies(cookies: &[YtStoredCookie], now: i64) -> Vec<SessionCookie> {
    let mut out = Vec::with_capacity(cookies.len());
    for c in cookies {
        if c.expires.is_some_and(|exp| exp <= now) {
            continue;
        }
        let mut ck = cookie::Cookie::new(c.name.clone(), c.value.clone());
        ck.set_path(c.path.clone());
        ck.set_secure(c.secure);
        ck.set_http_only(c.http_only);
        if let Some(exp) = c.expires {
            if let Ok(dt) = OffsetDateTime::from_unix_timestamp(exp) {
                ck.set_expires(dt);
            }
        }
        out.push(SessionCookie {
            cookie: ck,
            domain: c.domain.clone(),
        });
    }
    out
}

fn yt_webview_profile(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(script_error)?
        .join("yt-webview"))
}

fn build_configure_script(cfg: &PendingPlayConfig) -> String {
    let payload = json!({
        "videoId": cfg.video_id,
        "startAt": cfg.start_at,
        "volume": cfg.volume,
        "muted": cfg.muted,
        "rate": cfg.rate,
        "audioOnly": cfg.audio_only,
        "quality": cfg.quality,
        "zoomFill": cfg.zoom_fill,
        "fullscreen": cfg.fullscreen,
        "captionsOn": cfg.captions_on,
        "captionLang": cfg.caption_lang,
        "wantPlay": cfg.want_play,
    });
    format!(
        "(() => window.__alcyrelYtPlayer ? window.__alcyrelYtPlayer.configure({payload}) : 'missing')()"
    )
}

async fn eval(view: &Webview, script: &str) -> Result<String, String> {
    let (tx, rx) = oneshot::channel();
    let slot = Mutex::new(Some(tx));
    view.eval_with_callback(script.to_owned(), move |value| {
        if let Some(tx) = slot.lock().ok().and_then(|mut s| s.take()) {
            let _ = tx.send(value);
        }
    })
    .map_err(script_error)?;
    tokio::time::timeout(Duration::from_secs(3), rx)
        .await
        .map_err(script_error)?
        .map_err(script_error)
}

fn ensure_webview(app: &AppHandle) -> Result<(Webview, bool), String> {
    if let Some(view) = app.get_webview(LABEL) {
        return Ok((view, false));
    }
    let scale = main_scale_factor(app);
    let target_rect = hidden_rect_physical((960.0 * scale).round() as i32, (540.0 * scale).round() as i32);
    let profile = yt_webview_profile(app)?;
    let page_app = app.clone();
    let init_url: url::Url = "about:blank".parse().map_err(script_error)?;
    let builder = WebviewBuilder::new(LABEL, WebviewUrl::External(init_url))
        .data_directory(profile)
        .background_color(tauri::window::Color(0, 0, 0, 255))
        .initialization_script(include_str!("player_bridge.js"))
        .on_navigation(is_allowed_yt_player_nav)
        .on_download(|_, _| false)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_page_load(move |view, payload| match payload.event() {
            PageLoadEvent::Started => {
                page_app.state::<YtPlayerState>().record_page_load_started();
            }
            PageLoadEvent::Finished => {
                let st = page_app.state::<YtPlayerState>();
                st.record_page_load_finished();
                let cfg = st.pending.lock().ok().map(|g| g.clone());
                if let Some(cfg) = cfg {
                    if !cfg.video_id.is_empty() {
                        let _ = view.eval(build_configure_script(&cfg));
                    } else if payload.url().as_str() != "about:blank" {
                        // A stop arrived while /watch was still loading: halt playback immediately
                        // and park on about:blank so zero sound can leak through.
                        let _ = view.eval("(() => window.__alcyrelYtPlayer?.control('stop', null))()");
                        if let Ok(blank) = "about:blank".parse::<url::Url>() {
                            let _ = view.navigate(blank);
                        }
                    }
                }
            }
        });
    #[cfg(windows)]
    let builder = {
        let args = crate::net_proxy::browser_args(app, "--autoplay-policy=no-user-gesture-required");
        builder.additional_browser_args(args.as_deref().expect("autoplay policy"))
    };

    let parent = app.get_window("main").ok_or("Главное окно закрыто")?;
    let child = parent
        .add_child(builder, target_rect.position, target_rect.size)
        .map_err(script_error)?;
    let _ = child.show();
    crate::journal::write("youtube", "created yt-player child webview");
    Ok((child, true))
}

fn park_hidden(view: &Webview, st: &YtPlayerState) {
    let mut guard = st.last_bounds.lock().unwrap_or_else(|e| e.into_inner());
    let (w, h) = guard.map(|(_, _, w, h, _)| (w, h)).unwrap_or((960, 540));
    let key = (-16000, -16000, w, h, false);
    if *guard != Some(key) {
        let _ = view.set_bounds(hidden_rect_physical(w, h));
        *guard = Some(key);
    }
}

/// Synchronizes `yt-player` bounds on the Win32 main thread in the same message as `window_fullscreen`
/// so entering/exiting fullscreen moves & resizes atomically without black frames, poster flashes, or jumps.
pub(crate) fn sync_fullscreen_bounds(app: &AppHandle, entering_fullscreen: bool, monitor_w: i32, monitor_h: i32) {
    let Some(view) = app.get_webview(LABEL) else {
        return;
    };
    let st = app.state::<YtPlayerState>();
    let mut guard = st.last_bounds.lock().unwrap_or_else(|e| e.into_inner());
    let Some((cur_x, cur_y, cur_w, cur_h, visible)) = *guard else {
        return;
    };
    if !visible {
        return;
    }
    if entering_fullscreen {
        if monitor_w < 120 || monitor_h < 80 {
            return;
        }
        *st.last_windowed_bounds
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some((cur_x, cur_y, cur_w, cur_h));
        let key = (0, 0, monitor_w, monitor_h, true);
        if *guard != Some(key) {
            let rect = Rect {
                position: PhysicalPosition::new(0, 0).into(),
                size: PhysicalSize::new(monitor_w as u32, monitor_h as u32).into(),
            };
            let _ = view.set_bounds(rect);
            *guard = Some(key);
        }
    } else if let Some((wx, wy, ww, wh)) = *st
        .last_windowed_bounds
        .lock()
        .unwrap_or_else(|e| e.into_inner())
    {
        if ww >= 120 && wh >= 80 {
            let key = (wx, wy, ww, wh, true);
            if *guard != Some(key) {
                let rect = Rect {
                    position: PhysicalPosition::new(wx, wy).into(),
                    size: PhysicalSize::new(ww as u32, wh as u32).into(),
                };
                let _ = view.set_bounds(rect);
                *guard = Some(key);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn yt_player_play(
    app: AppHandle,
    window: Webview,
    yt_state: State<'_, YouTubeState>,
    st: State<'_, YtPlayerState>,
    video_id: String,
    start_at: Option<f64>,
    volume: Option<f64>,
    muted: Option<bool>,
    rate: Option<f64>,
    audio_only: Option<bool>,
    quality: Option<String>,
    zoom_fill: Option<bool>,
    fullscreen: Option<bool>,
    captions_on: Option<bool>,
    caption_lang: Option<String>,
    autoplay: Option<bool>,
) -> Result<bool, String> {
    main_only(&window)?;
    let vid = video_id.trim().to_owned();
    if !is_valid_video_id(&vid) {
        return Err("Некорректный идентификатор видео YouTube.".into());
    }

    st.cancel_idle_unload();
    let my_gen = st.play_gen.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
    {
        let mut g = st.pending.lock().unwrap_or_else(|e| e.into_inner());
        g.video_id = vid.clone();
        g.start_at = start_at
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(0.0);
        if let Some(v) = volume.filter(|v| v.is_finite()) {
            g.volume = v.clamp(0.0, 1.0);
        }
        if let Some(m) = muted {
            g.muted = m;
        }
        if let Some(r) = rate.filter(|r| r.is_finite()) {
            g.rate = r.clamp(0.25, 2.0);
        }
        if let Some(ao) = audio_only {
            g.audio_only = ao;
        }
        if let Some(q) = quality.filter(|s| !s.trim().is_empty()) {
            g.quality = q.trim().to_owned();
        }
        if let Some(zf) = zoom_fill {
            g.zoom_fill = zf;
        }
        if let Some(fs) = fullscreen {
            g.fullscreen = fs;
        }
        if let Some(co) = captions_on {
            g.captions_on = co;
        }
        if let Some(cl) = caption_lang {
            g.caption_lang = cl;
        }
        g.want_play = autoplay.unwrap_or(true);
    }

    let _gate = st.gate.lock().await;
    if st.play_gen.load(Ordering::Acquire) != my_gen {
        return Ok(false);
    }
    let (view, created) = ensure_webview(&app)?;
    if !created {
        pull_rotated_cookies_from_webview(&app, &view, &st, true);
    }

    let cookies = yt_state.cookies();
    let next_fp = cookies.as_deref().map(cookie_fingerprint);
    let prev_fp = st
        .last_cookie_fingerprint
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let cookies_changed = created || next_fp != prev_fp;

    if cookies_changed {
        let _ = crate::session_cookies::clear_for_urls(&view, YT_COOKIE_URLS, SCRIPT_ERROR).await;
        if let Some(ref cks) = cookies {
            let session_cks = to_session_cookies(cks, now_secs());
            let count = session_cks.len();
            crate::session_cookies::write(&view, session_cks, SCRIPT_ERROR).await?;
            crate::journal::write(
                "youtube",
                &format!("yt-player synced {count} YouTube session cookies"),
            );
        }
        *st.last_cookie_fingerprint
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = next_fp;
    }

    if st.play_gen.load(Ordering::Acquire) != my_gen {
        return Ok(false);
    }
    // Re-read the latest pending config after awaits so concurrent pause/volume/mute/rate/seek controls are respected.
    let cfg = st.pending.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if cfg.video_id != vid {
        return Ok(false);
    }

    let guest_mode = cookies.is_none();
    let on_expected_page = view.url().ok().is_some_and(|u| {
        if guest_mode {
            is_embed_host_url(&u)
        } else {
            u.host_str() == Some("www.youtube.com") && u.path() == "/watch"
        }
    });

    if !cookies_changed && on_expected_page && st.is_idle_loaded() {
        let script = build_configure_script(&cfg);
        if let Ok(raw) = eval(&view, &script).await {
            let trimmed = raw.trim().trim_matches('"');
            if matches!(trimmed, "spa" | "same" | "ok") {
                crate::journal::write(
                    "youtube",
                    &format!("yt-player switched video in-place ({trimmed}, guest={guest_mode}) for {vid}"),
                );
                return Ok(true);
            }
        }
    }

    let target_url: url::Url = if guest_mode {
        super::stream_server::embed_host_url()
            .parse()
            .map_err(script_error)?
    } else {
        let watch_url_str = if cfg.start_at >= 1.0 {
            format!(
                "https://www.youtube.com/watch?v={vid}&t={}s",
                cfg.start_at.floor() as u64
            )
        } else {
            format!("https://www.youtube.com/watch?v={vid}")
        };
        watch_url_str.parse().map_err(script_error)?
    };
    let app_for_seq = app.clone();
    crate::navigate_after_seq(&view, target_url, move || {
        app_for_seq.state::<YtPlayerState>().page_started_seq()
    })
    .await?;
    crate::journal::write(
        "youtube",
        &format!(
            "yt-player navigated to {} for video {vid}",
            if guest_mode { "guest embed host" } else { "watch page" }
        ),
    );
    Ok(true)
}

#[tauri::command]
pub async fn yt_player_control(
    app: AppHandle,
    window: Webview,
    st: State<'_, YtPlayerState>,
    action: String,
    value: Option<Value>,
) -> Result<bool, String> {
    main_only(&window)?;
    let act = action.trim();
    if !matches!(
        act,
        "play"
            | "pause"
            | "stop"
            | "seek"
            | "volume"
            | "mute"
            | "rate"
            | "quality"
            | "audioOnly"
            | "zoomFill"
            | "fullscreen"
            | "captions"
    ) {
        return Err("Неподдерживаемая команда плеера YouTube.".into());
    }

    {
        let mut g = st.pending.lock().unwrap_or_else(|e| e.into_inner());
        match act {
            "play" => g.want_play = true,
            "pause" => g.want_play = false,
            "stop" => {
                st.cancel_idle_unload();
    st.play_gen.fetch_add(1, Ordering::AcqRel);
                g.want_play = false;
                g.video_id.clear();
            }
            "seek" => {
                if let Some(sec) = value.as_ref().and_then(Value::as_f64).filter(|v| v.is_finite() && *v >= 0.0) {
                    g.start_at = sec;
                }
            }
            "volume" => {
                if let Some(vol) = value.as_ref().and_then(Value::as_f64).filter(|v| v.is_finite()) {
                    g.volume = vol.clamp(0.0, 1.0);
                }
            }
            "mute" => {
                if let Some(m) = value.as_ref().and_then(Value::as_bool) {
                    g.muted = m;
                }
            }
            "rate" => {
                if let Some(r) = value.as_ref().and_then(Value::as_f64).filter(|v| v.is_finite()) {
                    g.rate = r.clamp(0.25, 2.0);
                }
            }
            "quality" => {
                if let Some(q) = value.as_ref().and_then(Value::as_str) {
                    g.quality = q.to_owned();
                }
            }
            "audioOnly" => {
                if let Some(ao) = value.as_ref().and_then(Value::as_bool) {
                    g.audio_only = ao;
                }
            }
            "zoomFill" => {
                if let Some(zf) = value.as_ref().and_then(Value::as_bool) {
                    g.zoom_fill = zf;
                }
            }
            "fullscreen" => {
                if let Some(fs) = value.as_ref().and_then(Value::as_bool) {
                    g.fullscreen = fs;
                }
            }
            "captions" => {
                if let Some(obj) = value.as_ref().and_then(Value::as_object) {
                    if let Some(on) = obj.get("on").and_then(Value::as_bool) {
                        g.captions_on = on;
                    }
                    if let Some(lang) = obj.get("lang").and_then(Value::as_str) {
                        g.caption_lang = lang.to_owned();
                    }
                } else if let Some(on) = value.as_ref().and_then(Value::as_bool) {
                    g.captions_on = on;
                }
            }
            _ => {}
        }
    }

    let Some(view) = app.get_webview(LABEL) else {
        return Ok(false);
    };
    if act == "stop" || act == "pause" {
        pull_rotated_cookies_from_webview(&app, &view, &st, true);
    }
    if act == "stop" {
        park_hidden(&view, &st);
        let _ = eval(&view, "(() => window.__alcyrelYtPlayer ? Boolean(window.__alcyrelYtPlayer.control('stop', null)) : false)()").await;
        let _gate = st.gate.lock().await;
        let still_stopped = st
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .video_id
            .is_empty();
        if still_stopped {
            crate::stop_webview(&view).await;
            if let Ok(blank) = "about:blank".parse::<url::Url>() {
                let _ = view.navigate(blank);
            }
            st.arm_idle_unload(&app);
        }
        return Ok(true);
    }
    st.cancel_idle_unload();
    let val_json = value.unwrap_or(Value::Null);
    let act_json = Value::String(act.to_owned());
    let script = format!(
        "(() => window.__alcyrelYtPlayer ? Boolean(window.__alcyrelYtPlayer.control({act_json}, {val_json})) : false)()"
    );
    match eval(&view, &script).await {
        Ok(raw) => Ok(raw.trim() == "true"),
        Err(_) => Ok(false),
    }
}

#[tauri::command]
pub async fn yt_player_state(
    app: AppHandle,
    window: Webview,
    st: State<'_, YtPlayerState>,
) -> Result<Value, String> {
    main_only(&window)?;
    let Some(view) = app.get_webview(LABEL) else {
        return Ok(json!({ "ready": false, "playing": false, "buffering": false }));
    };
    pull_rotated_cookies_from_webview(&app, &view, &st, false);
    let raw = match eval(
        &view,
        "(() => window.__alcyrelYtPlayer ? JSON.stringify(window.__alcyrelYtPlayer.state()) : 'null')()",
    )
    .await
    {
        Ok(s) => s,
        Err(_) => {
            return Ok(json!({ "ready": false, "playing": false, "buffering": true }));
        }
    };
    let parsed: Value = serde_json::from_str::<String>(&raw)
        .ok()
        .and_then(|inner| serde_json::from_str::<Value>(&inner).ok())
        .or_else(|| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or(Value::Null);

    if parsed.is_object() && parsed.get("configured").and_then(Value::as_bool) == Some(false) {
        let cfg = st.pending.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if !cfg.video_id.is_empty() {
            let _ = view.eval(build_configure_script(&cfg));
        }
    }
    Ok(if parsed.is_object() {
        parsed
    } else {
        json!({ "ready": false, "playing": false, "buffering": true })
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn yt_player_bounds(
    app: AppHandle,
    window: Webview,
    st: State<'_, YtPlayerState>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> Result<(), String> {
    main_only(&window)?;
    let Some(view) = app.get_webview(LABEL) else {
        return Ok(());
    };
    let scale = main_scale_factor(&app);
    let is_fs = crate::is_main_fullscreen(&app);
    let mut guard = st.last_bounds.lock().unwrap_or_else(|e| e.into_inner());
    let (rect, key) = if !visible && (!width.is_finite() || width < 120.0 || !height.is_finite() || height < 80.0) {
        let (pw, ph) = guard
            .map(|(_, _, w, h, _)| (w, h))
            .unwrap_or(((960.0 * scale).round() as i32, (540.0 * scale).round() as i32));
        (hidden_rect_physical(pw, ph), (-16000, -16000, pw, ph, false))
    } else {
        clamp_bounds_scaled(x, y, width, height, visible, scale)
    };
    if key.4 && !is_fs {
        *st.last_windowed_bounds
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some((key.0, key.1, key.2, key.3));
    }
    if *guard == Some(key) {
        return Ok(());
    }
    let _ = view.set_bounds(rect);
    *guard = Some(key);
    Ok(())
}

/// Clears cookies, closes the child WebView2, and wipes its local profile on YouTube logout.
pub async fn reset_on_logout(app: &AppHandle) {
    let st = app.state::<YtPlayerState>();
    st.cancel_idle_unload();
    st.play_gen.fetch_add(1, Ordering::AcqRel);
    let _gate = st.gate.lock().await;
    *st.pending.lock().unwrap_or_else(|e| e.into_inner()) = PendingPlayConfig::default();
    *st.last_cookie_fingerprint
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = None;
    *st.last_bounds.lock().unwrap_or_else(|e| e.into_inner()) = None;
    *st.last_windowed_bounds
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = None;

    if let Some(view) = app.get_webview(LABEL) {
        crate::stop_webview(&view).await;
        let _ = crate::session_cookies::clear_for_urls(&view, YT_COOKIE_URLS, SCRIPT_ERROR).await;
        let _ = crate::clear_webview_profile(&view).await;
        let _ = view.close();
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
    if let Ok(profile) = yt_webview_profile(app) {
        for attempt in 0..6 {
            if std::fs::remove_dir_all(&profile).is_ok() || !profile.exists() {
                break;
            }
            if attempt < 5 {
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
        }
    }
    crate::journal::write("youtube", "reset yt-player webview on logout");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_video_id_strictly() {
        assert!(is_valid_video_id("1Ue4_fqWGS8"));
        assert!(is_valid_video_id("dQw4w9WgXcQ"));
        assert!(!is_valid_video_id(""));
        assert!(!is_valid_video_id("short"));
        assert!(!is_valid_video_id("1Ue4_fqWGS8&evil=1"));
        assert!(!is_valid_video_id("1Ue4/fqWGS8"));
    }

    #[test]
    fn navigation_allowlist_blocks_non_youtube_and_userinfo() {
        assert!(is_allowed_yt_player_nav(&"about:blank".parse().unwrap()));
        assert!(is_allowed_yt_player_nav(
            &"https://www.youtube.com/watch?v=1Ue4_fqWGS8".parse().unwrap()
        ));
        assert!(is_allowed_yt_player_nav(
            &"https://m.youtube.com/watch?v=1Ue4_fqWGS8".parse().unwrap()
        ));
        assert!(!is_allowed_yt_player_nav(
            &"http://www.youtube.com/watch?v=1Ue4_fqWGS8".parse().unwrap()
        ));
        assert!(!is_allowed_yt_player_nav(
            &"https://accounts.google.com/ServiceLogin".parse().unwrap()
        ));
        assert!(!is_allowed_yt_player_nav(
            &"https://evil.example/watch?v=1Ue4_fqWGS8".parse().unwrap()
        ));
        assert!(!is_allowed_yt_player_nav(
            &"https://user@www.youtube.com/watch?v=1Ue4_fqWGS8".parse().unwrap()
        ));
        assert!(!is_allowed_yt_player_nav(
            &"https://www.youtube.com:8443/watch?v=1Ue4_fqWGS8".parse().unwrap()
        ));
    }

    #[test]
    fn guest_embed_nav_allowlist_permits_only_embed_host_path() {
        let embed: url::Url = super::super::stream_server::embed_host_url().parse().unwrap();
        assert!(is_embed_host_url(&embed));
        assert!(is_allowed_yt_player_nav(&embed));

        let fake_token = "0".repeat(64);
        assert!(!is_allowed_yt_player_nav(
            &format!("http://ytstream.localhost/yt/stream/{fake_token}").parse().unwrap()
        ));
        assert!(!is_allowed_yt_player_nav(
            &"http://ytstream.localhost/other".parse().unwrap()
        ));
        assert!(!is_allowed_yt_player_nav(
            &"http://ytstream.localhost:8080/yt/embed".parse().unwrap()
        ));
        assert!(!is_allowed_yt_player_nav(
            &"http://user@ytstream.localhost/yt/embed".parse().unwrap()
        ));
        assert!(!is_allowed_yt_player_nav(
            &"https://ytstream.localhost/yt/embed".parse().unwrap()
        ));
    }

    #[test]
    fn clamp_bounds_parks_hidden_when_invisible_or_too_small() {
        let (_, hidden_key) = clamp_bounds(100.0, 100.0, 640.0, 360.0, false);
        assert!(!hidden_key.4);
        assert_eq!(hidden_key, (-16000, -16000, 640, 360, false));

        let (_, tiny_key) = clamp_bounds(100.0, 100.0, 50.0, 40.0, true);
        assert!(!tiny_key.4);
        assert_eq!(tiny_key, (-16000, -16000, 960, 540, false));

        let (_, nan_key) = clamp_bounds(f64::NAN, 10.0, 640.0, 360.0, true);
        assert!(!nan_key.4);
        assert_eq!(nan_key, (-16000, -16000, 640, 360, false));

        let (_, ok_key) = clamp_bounds(120.4, 80.6, 800.2, 450.8, true);
        assert_eq!(ok_key, (120, 80, 801, 452, true));

        let (_, dpi_key) = clamp_bounds_scaled(100.0, 50.0, 800.0, 450.0, true, 1.5);
        assert_eq!(dpi_key, (150, 75, 1200, 675, true));
    }

    #[test]
    fn to_session_cookies_skips_expired_and_preserves_dot_domain() {
        let cks = vec![
            YtStoredCookie {
                name: "SAPISID".into(),
                value: "abc".into(),
                domain: ".youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: false,
                expires: Some(2_000_000_000),
            },
            YtStoredCookie {
                name: "OLD".into(),
                value: "xyz".into(),
                domain: ".youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: true,
                expires: Some(1_000),
            },
        ];
        let out = to_session_cookies(&cks, 1_700_000_000);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].domain, ".youtube.com");
        assert_eq!(out[0].cookie.name(), "SAPISID");
        assert_eq!(out[0].cookie.secure(), Some(true));
        assert_eq!(out[0].cookie.http_only(), Some(false));
    }

    #[test]
    fn merge_rotated_webview_cookies_updates_tokens_and_ignores_non_auth_cookies() {
        let existing = vec![YtStoredCookie {
            name: "__Secure-1PSIDTS".into(),
            value: "old-token".into(),
            domain: ".youtube.com".into(),
            path: "/".into(),
            secure: true,
            http_only: true,
            expires: Some(2_000_000_000),
        }];
        let incoming = vec![
            YtStoredCookie {
                name: "__Secure-1PSIDTS".into(),
                value: "fresh-rotated-token".into(),
                domain: ".youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: true,
                expires: Some(2_000_003_600),
            },
            YtStoredCookie {
                name: "VISITOR_INFO1_LIVE".into(),
                value: "ignored".into(),
                domain: ".youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: true,
                expires: Some(2_000_003_600),
            },
            YtStoredCookie {
                name: "SIDCC".into(),
                value: "evil-domain".into(),
                domain: ".evil.example".into(),
                path: "/".into(),
                secure: true,
                http_only: true,
                expires: Some(2_000_003_600),
            },
        ];
        let merged = merge_rotated_webview_cookies(&existing, &incoming, 1_700_000_000)
            .expect("should detect rotated PSIDTS");
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].value, "fresh-rotated-token");
        // No change when called again with identical values
        assert!(merge_rotated_webview_cookies(&merged, &incoming, 1_700_000_000).is_none());
    }

    #[test]
    fn cookie_fingerprint_is_order_independent() {
        let a = YtStoredCookie {
            name: "SID".into(),
            value: "1".into(),
            domain: ".youtube.com".into(),
            path: "/".into(),
            secure: true,
            http_only: true,
            expires: None,
        };
        let b = YtStoredCookie {
            name: "SAPISID".into(),
            value: "2".into(),
            domain: ".youtube.com".into(),
            path: "/".into(),
            secure: true,
            http_only: false,
            expires: None,
        };
        assert_eq!(
            cookie_fingerprint(&[a.clone(), b.clone()]),
            cookie_fingerprint(&[b, a])
        );
    }

    #[test]
    fn guest_embed_bridge_and_player_bridge_do_not_conflict_in_subframes() {
        let bridge = include_str!("player_bridge.js");
        let embed = include_str!("embed_bridge.html");

        let subframe_guard_pos = bridge
            .find("window !== window.top")
            .expect("player_bridge.js must guard against running in WebView2 subframes");
        let bridge_export_pos = bridge
            .find("window.__alcyrelYtPlayer =")
            .expect("player_bridge.js must define window.__alcyrelYtPlayer");
        assert!(
            subframe_guard_pos < bridge_export_pos,
            "subframe guard must exit before watch-page playback controller initializes"
        );

        assert!(
            embed.contains("postCmd('addEventListener', ['onError'])"),
            "embed_bridge.html must subscribe to onError events from YouTube iframe API"
        );
        assert!(
            embed.contains("postCmd('addEventListener', ['onStateChange'])"),
            "embed_bridge.html must subscribe to onStateChange events from YouTube iframe API"
        );
        assert!(
            embed.contains("canAcceptEndedEvent()"),
            "embed_bridge.html must ignore stale ended events during in-place video switching"
        );
        assert!(
            embed.contains("!ctrl.lastError && (ctrl.playerState === -1"),
            "embed_bridge.html tick must not spam playVideo after a fatal embed error"
        );
    }
}
