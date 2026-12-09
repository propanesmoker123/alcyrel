//! `Alcyrel Мост` unpacked browser extension bundler and cryptographic `127.0.0.1` pairing server.
//!
//! Security properties:
//! 1. Bundled extension files are plain, unminified, human-auditable JS/HTML/CSS materialized into
//!    `%LOCALAPPDATA%/com.nocturne.player/alcyrel-bridge/`.
//! 2. Pairing binds strictly to `127.0.0.1:0` with a 256-bit random one-time token passed only in
//!    the `#token=...` URL fragment (never in query strings or logs).
//! 3. `POST /alcyrel-pair/submit` enforces `Host` matching, `Origin: chrome-extension://<32 chars a..p>`,
//!    constant-time `X-Alcyrel-Token` verification, single-use claim, body size cap, and per-platform
//!    cookie domain allowlists (never `accounts.google.com`).

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

use crate::deep_link::AuthService;

pub const EV_PAIR_RESULT: &str = "extension:pair-result";
pub const EV_PAIR_STATE: &str = "extension:pair-state";

const EXT_DIR_NAME: &str = "alcyrel-bridge";
const PAIR_TIMEOUT: Duration = Duration::from_secs(240);
const MAX_HEAD_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 512 * 1024;
const ALLOWED_PLATFORMS: &[&str] = &["youtube", "vk", "spotify", "sc"];
const SYNC_KEYRING_SERVICE: &str = "Nocturne";
const SYNC_KEYRING_ACCOUNT: &str = "youtube-bridge-sync";
const SYNC_PORT_CANDIDATES: &[u16] = &[47831, 47832, 47833, 47834, 47835, 47836, 47837, 47838];

const EXT_MANIFEST: &str = include_str!("../../extension/alcyrel-bridge/manifest.json");
const EXT_BACKGROUND: &str = include_str!("../../extension/alcyrel-bridge/background.js");
const EXT_BRIDGE: &str = include_str!("../../extension/alcyrel-bridge/bridge.js");
const EXT_POPUP_HTML: &str = include_str!("../../extension/alcyrel-bridge/popup.html");
const EXT_POPUP_CSS: &str = include_str!("../../extension/alcyrel-bridge/popup.css");
const EXT_POPUP_JS: &str = include_str!("../../extension/alcyrel-bridge/popup.js");
const EXT_README: &str = include_str!("../../extension/alcyrel-bridge/README-ПРОЧИТАЙТЕ.txt");
const EXT_ICON_32: &[u8] = include_bytes!("../../extension/alcyrel-bridge/icon-32.png");
const EXT_ICON_128: &[u8] = include_bytes!("../../extension/alcyrel-bridge/icon-128.png");

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformPairOutcome {
    pub platform: String,
    /// `"connected"` | `"not-signed-in"` | `"error"`
    pub status: String,
    pub account_name: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairBatchResult {
    pub results: Vec<PlatformPairOutcome>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionBridgeStatus {
    pub pairing: bool,
    pub dir: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct YtBridgeSyncCreds {
    token: String,
    port: u16,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PairSyncOffer {
    pub port: u16,
    pub token: String,
    pub platforms: Vec<String>,
}

fn load_yt_sync_creds() -> Option<YtBridgeSyncCreds> {
    let _guard = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let entry = keyring::Entry::new(SYNC_KEYRING_SERVICE, SYNC_KEYRING_ACCOUNT).ok()?;
    let raw = entry.get_password().ok()?;
    let creds: YtBridgeSyncCreds = serde_json::from_str(&raw).ok()?;
    (!creds.token.is_empty() && creds.port >= 1024).then_some(creds)
}

fn save_yt_sync_creds(creds: &YtBridgeSyncCreds) -> Result<(), String> {
    let _guard = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let raw = serde_json::to_string(creds).map_err(|e| e.to_string())?;
    let entry =
        keyring::Entry::new(SYNC_KEYRING_SERVICE, SYNC_KEYRING_ACCOUNT).map_err(|e| e.to_string())?;
    entry.set_password(&raw).map_err(|e| e.to_string())
}

fn clear_yt_sync_creds() {
    let _guard = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    if let Ok(entry) = keyring::Entry::new(SYNC_KEYRING_SERVICE, SYNC_KEYRING_ACCOUNT) {
        let _ = entry.delete_credential();
    }
}

struct ActivePair {
    id: u64,
    cancel: oneshot::Sender<()>,
}

struct SyncRuntime {
    token: Option<String>,
    port: u16,
}

pub struct ExtensionBridgeState {
    next_id: std::sync::atomic::AtomicU64,
    active: Mutex<Option<ActivePair>>,
    sync: Mutex<SyncRuntime>,
    yt_needs_sync: AtomicBool,
}

impl ExtensionBridgeState {
    pub fn new() -> Self {
        Self {
            next_id: std::sync::atomic::AtomicU64::new(1),
            active: Mutex::new(None),
            sync: Mutex::new(SyncRuntime {
                token: None,
                port: 0,
            }),
            yt_needs_sync: AtomicBool::new(false),
        }
    }

    fn cancel_active(&self) -> bool {
        let mut g = self.active.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(prev) = g.take() {
            let _ = prev.cancel.send(());
            true
        } else {
            false
        }
    }

    fn clear_if_id(&self, id: u64) {
        let mut g = self.active.lock().unwrap_or_else(|p| p.into_inner());
        if g.as_ref().is_some_and(|a| a.id == id) {
            g.take();
        }
    }

    fn is_pairing(&self) -> bool {
        self.active
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some()
    }

    pub fn is_youtube_sync_paired(&self) -> bool {
        self.sync
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .token
            .is_some()
    }

    fn sync_token(&self) -> Option<String> {
        self.sync
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .token
            .clone()
    }

    fn sync_port(&self) -> u16 {
        self.sync
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .port
    }

    fn set_sync_port(&self, port: u16) {
        self.sync.lock().unwrap_or_else(|p| p.into_inner()).port = port;
    }

    fn set_sync_token(&self, token: Option<String>) {
        self.sync.lock().unwrap_or_else(|p| p.into_inner()).token = token;
    }

    pub fn youtube_needs_sync(&self) -> bool {
        self.yt_needs_sync.load(Ordering::Acquire)
    }

    pub fn set_youtube_needs_sync(&self, value: bool) {
        self.yt_needs_sync.store(value, Ordering::Release);
    }
}

pub fn is_youtube_sync_paired(app: &AppHandle) -> bool {
    app.state::<ExtensionBridgeState>().is_youtube_sync_paired()
}

pub fn request_youtube_sync(app: &AppHandle) {
    let st = app.state::<ExtensionBridgeState>();
    if st.is_youtube_sync_paired() {
        st.set_youtube_needs_sync(true);
    }
}

pub fn clear_youtube_needs_sync(app: &AppHandle) {
    app.state::<ExtensionBridgeState>().set_youtube_needs_sync(false);
}

pub fn revoke_youtube_sync(app: &AppHandle) {
    let st = app.state::<ExtensionBridgeState>();
    st.set_sync_token(None);
    st.set_youtube_needs_sync(false);
    clear_yt_sync_creds();
}

fn ensure_youtube_sync_offer(app: &AppHandle) -> Option<PairSyncOffer> {
    let st = app.state::<ExtensionBridgeState>();
    let port = st.sync_port();
    if port < 1024 {
        return None;
    }
    let token = match st.sync_token() {
        Some(existing) if !existing.is_empty() => existing,
        _ => random_token().ok()?,
    };
    let creds = YtBridgeSyncCreds {
        token: token.clone(),
        port,
    };
    if let Err(err) = save_yt_sync_creds(&creds) {
        crate::journal::write("auth", &format!("failed to persist YouTube bridge sync key: {err}"));
        return None;
    }
    st.set_sync_token(Some(token.clone()));
    st.set_youtube_needs_sync(false);
    Some(PairSyncOffer {
        port,
        token,
        platforms: vec!["youtube".into()],
    })
}

pub fn materialize_extension_files(target_dir: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(target_dir)
        .map_err(|e| format!("Не удалось создать папку расширения: {e}"))?;
    let files: &[(&str, &[u8])] = &[
        ("manifest.json", EXT_MANIFEST.as_bytes()),
        ("background.js", EXT_BACKGROUND.as_bytes()),
        ("bridge.js", EXT_BRIDGE.as_bytes()),
        ("popup.html", EXT_POPUP_HTML.as_bytes()),
        ("popup.css", EXT_POPUP_CSS.as_bytes()),
        ("popup.js", EXT_POPUP_JS.as_bytes()),
        ("README-ПРОЧИТАЙТЕ.txt", EXT_README.as_bytes()),
        ("icon-32.png", EXT_ICON_32),
        ("icon-128.png", EXT_ICON_128),
    ];
    for (name, content) in files {
        let path = target_dir.join(name);
        let unchanged = std::fs::read(&path)
            .ok()
            .is_some_and(|existing| existing.as_slice() == *content);
        if !unchanged {
            std::fs::write(&path, content)
                .map_err(|e| format!("Не удалось записать файл {name}: {e}"))?;
        }
    }
    Ok(target_dir.to_path_buf())
}

pub fn ensure_extension_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("Не удалось определить папку данных: {e}"))?;
    materialize_extension_files(&base.join(EXT_DIR_NAME))
}

async fn bind_sync_listener(preferred_port: Option<u16>) -> Option<(TcpListener, u16)> {
    if let Some(port) = preferred_port.filter(|&p| p >= 1024) {
        if let Ok(listener) = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)).await {
            return Some((listener, port));
        }
    }
    for &port in SYNC_PORT_CANDIDATES {
        if Some(port) == preferred_port {
            continue;
        }
        if let Ok(listener) = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)).await {
            return Some((listener, port));
        }
    }
    None
}

pub fn init_in_background(app: &AppHandle) {
    let saved_creds = load_yt_sync_creds();
    let preferred_port = saved_creds.as_ref().map(|c| c.port);
    if let Some(ref creds) = saved_creds {
        let st = app.state::<ExtensionBridgeState>();
        st.set_sync_token(Some(creds.token.clone()));
        st.set_sync_port(creds.port);
    }

    let app_dir = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _ = ensure_extension_dir(&app_dir);
    });

    let app_sync = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some((listener, bound_port)) = bind_sync_listener(preferred_port).await else {
            crate::journal::write("auth", "failed to bind local Alcyrel bridge sync port");
            return;
        };
        let st = app_sync.state::<ExtensionBridgeState>();
        st.set_sync_port(bound_port);
        if let Some(tok) = st.sync_token() {
            if preferred_port != Some(bound_port) {
                let _ = save_yt_sync_creds(&YtBridgeSyncCreds {
                    token: tok,
                    port: bound_port,
                });
            }
        }
        let expected_host = format!("127.0.0.1:{bound_port}");
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let app_conn = app_sync.clone();
            let host = expected_host.clone();
            tokio::spawn(async move {
                let st_conn = app_conn.state::<ExtensionBridgeState>();
                let expected_token = st_conn.sync_token();
                let need_sync = st_conn.youtube_needs_sync()
                    || app_conn.state::<crate::youtube::YouTubeState>().status().state
                        != crate::youtube::YtPhase::SignedIn;
                let app_apply = app_conn.clone();
                handle_sync_http(
                    stream,
                    &host,
                    expected_token.as_deref(),
                    need_sync,
                    move |raw_cookies| async move {
                        crate::youtube::apply_background_sync_cookies(&app_apply, &raw_cookies).await
                    },
                )
                .await;
            });
        }
    });
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Validates that `Origin` belongs strictly to a browser extension (`chrome-extension://<32 chars a..p>`).
pub fn is_valid_extension_origin(origin: &str) -> bool {
    let trimmed = origin.trim();
    if let Some(id) = trimmed.strip_prefix("chrome-extension://") {
        return id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b));
    }
    false
}

pub fn sanitize_platforms(raw: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for item in raw {
        let norm = match item.trim().to_ascii_lowercase().as_str() {
            "youtube" | "yt" => "youtube",
            "vk" => "vk",
            "spotify" => "spotify",
            "sc" | "soundcloud" => "sc",
            _ => continue,
        };
        if ALLOWED_PLATFORMS.contains(&norm) && !out.iter().any(|x| x == norm) {
            out.push(norm.to_owned());
        }
    }
    out
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| "Ошибка генерации защищённого ключа.".to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

const ONEST_CYR_WOFF2: &[u8] = include_bytes!(
    "../../node_modules/@fontsource-variable/onest/files/onest-cyrillic-wght-normal.woff2"
);
const ONEST_LAT_WOFF2: &[u8] = include_bytes!(
    "../../node_modules/@fontsource-variable/onest/files/onest-latin-wght-normal.woff2"
);

fn render_pairing_html(preselected: &[String], already_connected: &[String]) -> String {
    let preselected_json = serde_json::to_string(preselected).unwrap_or_else(|_| "[]".into());
    let already_json = serde_json::to_string(already_connected).unwrap_or_else(|_| "[]".into());
    format!(
        r##"<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="alcyrel-pair-page" content="1">
<link rel="icon" href="data:,">
<title>Войти в Alcyrel</title>
<style>
@font-face{{font-family:'Onest Variable';font-style:normal;font-display:swap;font-weight:100 900;src:url('/alcyrel-pair/fonts/onest-cyr.woff2') format('woff2');unicode-range:U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116}}
@font-face{{font-family:'Onest Variable';font-style:normal;font-display:swap;font-weight:100 900;src:url('/alcyrel-pair/fonts/onest-lat.woff2') format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}}
:root{{color-scheme:dark;--accent:#ff375f;--accent2:#ff6b3d;--green:#34d399;--bg:#07070a;--text:#f5f5f7;--muted:#8e8e98;--ease:cubic-bezier(.22,1,.36,1)}}
*{{box-sizing:border-box}}
::selection{{background:rgba(255,55,95,.32);color:#fff}}
html,body{{height:100%}}
body{{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--text);font:450 14px/1.5 'Onest Variable',-apple-system,BlinkMacSystemFont,"Segoe UI Variable Text","Segoe UI",sans-serif;font-optical-sizing:auto;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;overflow:hidden}}
.aurora{{position:fixed;inset:-20%;z-index:0;pointer-events:none;filter:blur(90px);opacity:.75}}
.aurora i{{position:absolute;border-radius:50%;mix-blend-mode:screen;animation:drift 18s var(--ease) infinite alternate}}
.aurora i:nth-child(1){{width:46vw;height:46vw;left:18%;top:8%;background:radial-gradient(circle,rgba(255,55,95,.55),transparent 62%)}}
.aurora i:nth-child(2){{width:40vw;height:40vw;right:12%;top:30%;background:radial-gradient(circle,rgba(124,58,237,.42),transparent 62%);animation-duration:22s;animation-delay:-6s}}
.aurora i:nth-child(3){{width:38vw;height:38vw;left:34%;bottom:2%;background:radial-gradient(circle,rgba(255,120,60,.32),transparent 62%);animation-duration:26s;animation-delay:-11s}}
@keyframes drift{{0%{{transform:translate3d(0,0,0) scale(1)}}50%{{transform:translate3d(4vw,-3vh,0) scale(1.08)}}100%{{transform:translate3d(-3vw,4vh,0) scale(.96)}}}}
main{{position:relative;z-index:1;width:100%;max-width:420px;padding:30px 26px 24px;border-radius:28px;background:linear-gradient(180deg,rgba(28,28,34,.78),rgba(16,16,20,.82));border:1px solid rgba(255,255,255,.09);backdrop-filter:blur(28px) saturate(1.4);-webkit-backdrop-filter:blur(28px) saturate(1.4);box-shadow:0 40px 100px -20px rgba(0,0,0,.8),inset 0 1px 0 rgba(255,255,255,.08);animation:rise .7s var(--ease) both}}
@keyframes rise{{from{{opacity:0;transform:translateY(18px) scale(.97)}}to{{opacity:1;transform:none}}}}
.hero{{display:flex;flex-direction:column;align-items:center;text-align:center;margin-bottom:22px}}
.logo{{position:relative;width:60px;height:60px;border-radius:19px;display:grid;place-items:center;margin-bottom:16px;background:linear-gradient(140deg,var(--accent),var(--accent2));box-shadow:0 16px 36px -10px rgba(255,55,95,.7),inset 0 1px 0 rgba(255,255,255,.35);animation:pop .8s var(--ease) .1s both}}
.logo::after{{content:"";position:absolute;inset:-6px;border-radius:24px;border:1px solid rgba(255,55,95,.35);animation:ring 2.6s ease-out infinite}}
@keyframes pop{{from{{opacity:0;transform:scale(.6) rotate(-8deg)}}to{{opacity:1;transform:none}}}}
@keyframes ring{{0%{{opacity:.9;transform:scale(.92)}}100%{{opacity:0;transform:scale(1.25)}}}}
.logo svg{{width:30px;height:30px}}
h1{{margin:0;font-size:25px;line-height:1.16;font-weight:750;letter-spacing:-.035em;color:#fff}}
.sub{{margin:7px 0 0;color:var(--muted);font-size:14px;font-weight:450;letter-spacing:-.01em}}
.storeCard{{display:flex;align-items:center;gap:12px;padding:14px;border-radius:18px;margin-bottom:14px;background:linear-gradient(135deg,rgba(255,55,95,.14),rgba(255,107,61,.06));border:1px solid rgba(255,55,95,.24);animation:rise .5s var(--ease) both}}
.storeCard .txt{{flex:1;min-width:0;font-size:13.5px;font-weight:600;color:#fff}}
.storeCard .txt span{{display:block;font-weight:500;font-size:12px;color:var(--muted);margin-top:1px}}
.storeBtn{{display:inline-flex;align-items:center;gap:6px;padding:9px 14px;border-radius:12px;background:#fff;color:#0b0b0e;font:650 13px/1 inherit;text-decoration:none;white-space:nowrap;transition:transform .15s var(--ease),box-shadow .15s ease}}
.storeBtn:hover{{transform:translateY(-1px);box-shadow:0 8px 20px -6px rgba(255,255,255,.4)}}
.ghostBtn{{width:34px;height:34px;flex:none;display:grid;place-items:center;border-radius:11px;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.05);color:#e5e7eb;cursor:pointer;transition:background .15s ease,transform .3s var(--ease)}}
.ghostBtn:hover{{background:rgba(255,255,255,.1);transform:rotate(90deg)}}
.list{{display:flex;flex-direction:column;gap:6px;margin-bottom:18px}}
.item{{display:flex;align-items:center;gap:12px;padding:10px 12px 10px 10px;border-radius:16px;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.05);cursor:pointer;user-select:none;transition:background .2s ease,border-color .2s ease,transform .2s var(--ease)}}
.item.enter{{animation:rowIn .55s var(--ease) both}}
@keyframes rowIn{{from{{opacity:0;transform:translateY(10px)}}to{{opacity:1;transform:none}}}}
.item:hover{{background:rgba(255,255,255,.06);border-color:rgba(255,255,255,.1)}}
.item:active{{transform:scale(.99)}}
.item.checked{{background:rgba(255,255,255,.075);border-color:rgba(255,255,255,.16)}}
.item.locked{{cursor:default}}
.icon{{width:36px;height:36px;flex:none;border-radius:11px;display:grid;place-items:center;box-shadow:inset 0 1px 0 rgba(255,255,255,.25),0 6px 14px -6px var(--glow,transparent)}}
.icon svg{{width:20px;height:20px}}
.name{{flex:1;min-width:0;font-weight:600;font-size:14.5px;letter-spacing:-.01em;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}}
.state{{font-size:11.5px;font-weight:600;padding:4px 9px;border-radius:999px;background:rgba(255,255,255,.06);color:var(--muted);text-decoration:none;white-space:nowrap;transition:background .15s ease,color .15s ease}}
a.state:hover{{background:rgba(255,255,255,.14);color:#fff}}
.state.ok{{background:rgba(52,211,153,.13);color:var(--green)}}
.state.kept{{background:rgba(147,197,253,.1);color:#a5c8ff}}
.state.wait{{width:64px;height:20px;padding:0;background:linear-gradient(90deg,rgba(255,255,255,.05),rgba(255,255,255,.14),rgba(255,255,255,.05));background-size:200% 100%;animation:shimmer 1.2s linear infinite;color:transparent}}
@keyframes shimmer{{from{{background-position:200% 0}}to{{background-position:-200% 0}}}}
.item input{{appearance:none;-webkit-appearance:none;width:20px;height:20px;margin:0;flex:none;border-radius:7px;border:1.5px solid rgba(255,255,255,.22);background:transparent;cursor:pointer;display:grid;place-items:center;transition:background .2s var(--ease),border-color .2s ease,transform .2s var(--ease)}}
.item input::after{{content:"";width:10px;height:6px;border:2px solid #fff;border-top:0;border-right:0;transform:rotate(-45deg) scale(0);margin-top:-2px;transition:transform .22s var(--ease)}}
.item input:checked{{background:var(--accent);border-color:var(--accent);box-shadow:0 4px 12px -3px rgba(255,55,95,.7)}}
.item input:checked::after{{transform:rotate(-45deg) scale(1)}}
.item input:disabled{{cursor:default;opacity:.55}}
.actions{{display:flex;gap:10px}}
button.primary,a.primary{{position:relative;overflow:hidden;flex:1;display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:14px 18px;border-radius:15px;border:0;background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff;font:650 15px/1.2 inherit;letter-spacing:-.01em;cursor:pointer;text-align:center;text-decoration:none;box-shadow:0 14px 30px -10px rgba(255,55,95,.75),inset 0 1px 0 rgba(255,255,255,.28);transition:transform .2s var(--ease),filter .2s ease,opacity .2s ease,box-shadow .2s ease}}
button.primary::before,a.primary::before{{content:"";position:absolute;inset:0;background:linear-gradient(110deg,transparent 30%,rgba(255,255,255,.35) 50%,transparent 70%);transform:translateX(-120%);transition:transform .8s var(--ease)}}
button.primary:hover:not(:disabled)::before,a.primary:hover::before{{transform:translateX(120%)}}
button.primary:hover:not(:disabled),a.primary:hover{{transform:translateY(-1px);filter:brightness(1.06)}}
button.primary:active:not(:disabled){{transform:scale(.985)}}
button.primary:disabled{{opacity:.38;cursor:not-allowed;box-shadow:none;filter:saturate(.6)}}
button.primary.busy{{opacity:1;filter:none}}
.spin{{width:16px;height:16px;border-radius:50%;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;animation:spin .7s linear infinite}}
@keyframes spin{{to{{transform:rotate(360deg)}}}}
:focus-visible{{outline:2px solid var(--accent);outline-offset:2px}}
.statusMsg{{min-height:18px;margin:12px 0 0;font-size:12.5px;line-height:1.45;color:var(--muted);text-align:center;transition:color .2s ease}}
.statusMsg.err{{color:#fca5a5}}
.statusMsg.done{{color:var(--green);font-weight:600}}
main.success .logo{{background:linear-gradient(140deg,#10b981,#34d399);box-shadow:0 16px 36px -10px rgba(52,211,153,.7),inset 0 1px 0 rgba(255,255,255,.35)}}
main.success .logo::after{{border-color:rgba(52,211,153,.4)}}
.hidden{{display:none !important}}
@media (prefers-reduced-motion:reduce){{*,*::before,*::after{{animation:none !important;transition:none !important}}}}
</style>
</head>
<body>
<div class="aurora" aria-hidden="true"><i></i><i></i><i></i></div>
<main id="card">
  <div class="hero">
    <div class="logo" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round"><path d="M4 10v4M8 6v12M12 3v18M16 7v10M20 10v4"/></svg>
    </div>
    <h1>Войти в Alcyrel</h1>
    <p class="sub">Выберите аккаунты для переноса</p>
  </div>

  <section id="missingBox" class="storeCard hidden">
    <div class="txt">Нужно расширение<span>«Alcyrel Мост» · Chrome Web Store</span></div>
    <a id="storeLink" href="https://chromewebstore.google.com/detail/jlpjgmlhbphfaicpehpkeonpemkkdjih" target="_blank" rel="noreferrer" class="storeBtn">Установить</a>
    <button type="button" id="retryPing" class="ghostBtn" aria-label="Проверить снова" title="Проверить снова"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg></button>
  </section>

  <div class="list" id="platformList"></div>

  <div class="actions" id="actionRow">
    <button type="button" id="confirmBtn" class="primary" disabled>Войти в Alcyrel</button>
  </div>
  <div class="actions hidden" id="returnRow">
    <a id="returnLink" href="nocturne://auth/return" class="primary">Открыть Alcyrel</a>
  </div>
  <p id="statusMsg" class="statusMsg">Ищем расширение…</p>
</main>
<script>
(() => {{
  const PRESELECTED = new Set({preselected_json});
  const ALREADY_CONNECTED = new Set({already_json});
  const ICONS = {{
    youtube: '<svg viewBox="0 0 24 24"><path fill="#fff" d="M9.5 7.8v8.4L16.8 12z"/></svg>',
    vk: '<svg viewBox="0 0 24 24"><path fill="#fff" d="M12.9 17.5C7 17.5 3.6 13.4 3.5 6.7h3c.1 4.9 2.2 7 3.9 7.4V6.7h2.8v4.2c1.7-.2 3.4-2.1 4-4.2H20c-.5 2.6-2.4 4.5-3.8 5.3 1.4.6 3.6 2.4 4.4 5.5h-3.1c-.7-2.1-2.3-3.7-4.5-3.9v3.9z"/></svg>',
    spotify: '<svg viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round"><path d="M6 9.4c4-1.2 8.4-.8 11.7 1.2M6.8 12.8c3.3-.9 6.8-.6 9.6 1M7.6 16c2.6-.6 5.2-.4 7.4.8"/></svg>',
    sc: '<svg viewBox="0 0 24 24"><path fill="#fff" d="M11 16.5h7.2a3.2 3.2 0 0 0 .3-6.4 4.7 4.7 0 0 0-7.5-2.6z"/><path stroke="#fff" stroke-width="1.6" stroke-linecap="round" d="M3.5 13.5v3M6 11.5v5M8.5 10v6.5"/></svg>',
  }};
  const PLATFORMS = [
    {{ id: 'youtube', label: 'YouTube', bg: 'linear-gradient(140deg,#ff2a4d,#e50914)', glow: 'rgba(255,0,51,.6)', url: 'https://www.youtube.com/' }},
    {{ id: 'vk', label: 'VK Музыка', bg: 'linear-gradient(140deg,#2787f5,#0062e0)', glow: 'rgba(0,119,255,.6)', url: 'https://vk.ru/' }},
    {{ id: 'spotify', label: 'Spotify', bg: 'linear-gradient(140deg,#3be477,#1db954)', glow: 'rgba(30,215,96,.55)', url: 'https://open.spotify.com/' }},
    {{ id: 'sc', label: 'SoundCloud', bg: 'linear-gradient(140deg,#ff7a1a,#ff3d00)', glow: 'rgba(255,85,0,.6)', url: 'https://soundcloud.com/' }},
  ];
  const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
  const token = hashParams.get('token') || '';
  let extReady = false;
  let manualToggle = false;
  let firstPaint = true;
  let sessions = {{}};
  const initial = PRESELECTED.size ? Array.from(PRESELECTED) : ['youtube'];
  const selected = new Set(initial.filter(id => !ALREADY_CONNECTED.has(id) || (PRESELECTED.size === 1 && PRESELECTED.has(id))));
  if (selected.size === 0 && PRESELECTED.has('youtube')) selected.add('youtube');

  const card = document.getElementById('card');
  const listEl = document.getElementById('platformList');
  const confirmBtn = document.getElementById('confirmBtn');
  const statusMsg = document.getElementById('statusMsg');
  const missingBox = document.getElementById('missingBox');
  const actionRow = document.getElementById('actionRow');
  const returnRow = document.getElementById('returnRow');

  function setStatus(text, cls) {{
    statusMsg.className = cls ? 'statusMsg ' + cls : 'statusMsg';
    statusMsg.textContent = text;
  }}

  function setBtnLabel(text, busy) {{
    confirmBtn.textContent = '';
    confirmBtn.classList.toggle('busy', Boolean(busy));
    if (busy) {{
      const sp = document.createElement('span');
      sp.className = 'spin';
      confirmBtn.appendChild(sp);
    }}
    confirmBtn.appendChild(document.createTextNode(text));
  }}

  function syncBtn() {{
    confirmBtn.disabled = !extReady || selected.size === 0 || !token;
  }}

  function applyDetectedSessions() {{
    if (manualToggle) return;
    const next = new Set();
    for (const p of PLATFORMS) {{
      if (ALREADY_CONNECTED.has(p.id) && !(PRESELECTED.size === 1 && PRESELECTED.has(p.id))) {{
        continue;
      }}
      if (PRESELECTED.has(p.id) || (sessions[p.id] && PRESELECTED.has('youtube'))) {{
        next.add(p.id);
      }}
    }}
    if (next.size === 0) {{
      for (const id of PRESELECTED) {{
        if (!ALREADY_CONNECTED.has(id) || PRESELECTED.size === 1) next.add(id);
      }}
      if (next.size === 0) next.add('youtube');
    }}
    selected.clear();
    for (const id of next) selected.add(id);
  }}

  function siteLink(p) {{
    const a = document.createElement('a');
    a.className = 'state';
    a.href = p.url;
    a.target = '_blank';
    a.rel = 'noreferrer';
    a.textContent = 'Войти на сайте ↗';
    a.addEventListener('click', (e) => e.stopPropagation());
    return a;
  }}

  function pill(cls, text) {{
    const s = document.createElement('span');
    s.className = cls ? 'state ' + cls : 'state';
    s.textContent = text;
    return s;
  }}

  function renderList(outcomes) {{
    listEl.textContent = '';
    const outcomeMap = new Map((outcomes || []).map(o => [o.platform, o]));
    PLATFORMS.forEach((p, idx) => {{
      const isChecked = selected.has(p.id);
      const row = document.createElement('label');
      row.className = 'item' + (isChecked ? ' checked' : '') + (outcomes ? ' locked' : '') + (firstPaint ? ' enter' : '');
      if (firstPaint) row.style.animationDelay = (120 + idx * 60) + 'ms';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = isChecked;
      cb.disabled = Boolean(outcomes);
      cb.addEventListener('change', () => {{
        manualToggle = true;
        if (cb.checked) selected.add(p.id); else selected.delete(p.id);
        row.classList.toggle('checked', cb.checked);
        syncBtn();
      }});
      const icon = document.createElement('span');
      icon.className = 'icon';
      icon.style.background = p.bg;
      icon.style.setProperty('--glow', p.glow);
      icon.innerHTML = ICONS[p.id] || '';
      const title = document.createElement('span');
      title.className = 'name';
      title.textContent = p.label;

      let right;
      const out = outcomeMap.get(p.id);
      if (out) {{
        if (out.status === 'connected') right = pill('ok', out.accountName ? ('✓ ' + out.accountName) : 'Подключено ✓');
        else if (out.status === 'not-signed-in') right = siteLink(p);
        else right = pill('', out.error || 'Не подключено');
      }} else if (ALREADY_CONNECTED.has(p.id) && !isChecked) {{
        right = pill('kept', 'Уже подключено в Alcyrel');
      }} else if (extReady) {{
        right = sessions[p.id] ? pill('ok', 'Аккаунт найден') : siteLink(p);
      }} else {{
        right = pill('wait', '…');
      }}
      row.append(cb, icon, title, right);
      listEl.appendChild(row);
    }});
    firstPaint = false;
    syncBtn();
  }}

  renderList(null);

  let leftForInstall = false;
  document.getElementById('storeLink')?.addEventListener('click', () => {{
    leftForInstall = true;
  }});

  document.getElementById('retryPing')?.addEventListener('click', () => {{
    if (!extReady) {{
      location.reload();
      return;
    }}
    setStatus('Ищем расширение…');
    window.postMessage({{ source: 'alcyrel-pair-page', type: 'ALCYREL_PAGE_PING' }}, location.origin);
  }});

  document.addEventListener('visibilitychange', () => {{
    if (document.visibilityState === 'visible' && !extReady && (leftForInstall || !missingBox.classList.contains('hidden'))) {{
      leftForInstall = false;
      location.reload();
    }}
  }});

  setTimeout(() => {{
    if (!extReady) {{
      missingBox.classList.remove('hidden');
      setStatus('');
    }}
  }}, 850);

  window.addEventListener('message', (ev) => {{
    if (ev.source !== window || ev.origin !== location.origin) return;
    const d = ev.data;
    if (!d || d.source !== 'alcyrel-bridge-ext') return;
    if (d.type === 'ALCYREL_EXT_READY') {{
      extReady = true;
      sessions = d.sessions || {{}};
      applyDetectedSessions();
      missingBox.classList.add('hidden');
      setStatus('');
      renderList(null);
    }} else if (d.type === 'ALCYREL_EXT_RESULT') {{
      if (d.ok && Array.isArray(d.results)) {{
        renderList(d.results);
        actionRow.classList.add('hidden');
        returnRow.classList.remove('hidden');
        const connectedCount = d.results.filter(r => r.status === 'connected').length;
        if (d.returnUrl) {{
          const ret = document.getElementById('returnLink');
          if (ret) ret.setAttribute('href', d.returnUrl);
        }}
        if (connectedCount > 0) {{
          card.classList.add('success');
          setStatus('Готово! Возвращаемся в Alcyrel…', 'done');
        }} else {{
          setStatus('Сначала войдите на сайте выбранных площадок');
        }}
        if (connectedCount > 0 && d.returnUrl) {{
          window.location.href = d.returnUrl;
          setTimeout(() => {{ try {{ window.close(); }} catch {{}} }}, 1500);
        }}
      }} else {{
        confirmBtn.disabled = false;
        setBtnLabel('Войти в Alcyrel', false);
        setStatus(d.error || 'Не удалось подключить', 'err');
      }}
    }}
  }});

  window.postMessage({{ source: 'alcyrel-pair-page', type: 'ALCYREL_PAGE_PING' }}, location.origin);

  confirmBtn.addEventListener('click', () => {{
    if (!extReady || selected.size === 0 || !token) return;
    confirmBtn.disabled = true;
    setBtnLabel('Подключаем…', true);
    setStatus('');
    window.postMessage({{
      source: 'alcyrel-pair-page',
      type: 'ALCYREL_PAGE_CONFIRM',
      token,
      platforms: Array.from(selected),
    }}, location.origin);
  }});
}})();
</script>
</body>
</html>"##
    )
}

#[derive(Debug)]
struct HttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_request(stream: &mut TcpStream) -> Option<HttpRequest> {
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    let head_end = loop {
        if buf.len() >= MAX_HEAD_BYTES {
            return None;
        }
        let max_read = (MAX_HEAD_BYTES - buf.len()).min(chunk.len());
        let n = tokio::time::timeout(Duration::from_secs(4), stream.read(&mut chunk[..max_read]))
            .await
            .ok()?
            .ok()?;
        if n == 0 {
            return None;
        }
        let prev = buf.len();
        buf.extend_from_slice(&chunk[..n]);
        let start = prev.saturating_sub(3);
        if let Some(pos) = buf[start..].windows(4).position(|w| w == b"\r\n\r\n") {
            break start + pos;
        }
    };

    let head_str = String::from_utf8(buf[..head_end].to_vec()).ok()?;
    let mut lines = head_str.split("\r\n");
    let mut req_line = lines.next()?.split_whitespace();
    let method = req_line.next()?.to_owned();
    let raw_target = req_line.next()?;
    let version = req_line.next()?;
    if !matches!(version, "HTTP/1.0" | "HTTP/1.1") || req_line.next().is_some() {
        return None;
    }
    let path = raw_target.split('?').next().unwrap_or(raw_target).to_owned();

    let mut headers = HashMap::new();
    for line in lines {
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
    }

    let content_len: usize = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    if content_len > MAX_BODY_BYTES {
        return None;
    }

    let already = buf.len().saturating_sub(head_end + 4);
    let mut body = Vec::with_capacity(content_len);
    if already > 0 {
        let take = already.min(content_len);
        body.extend_from_slice(&buf[head_end + 4..head_end + 4 + take]);
    }
    while body.len() < content_len {
        let rem = (content_len - body.len()).min(chunk.len());
        let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk[..rem]))
            .await
            .ok()?
            .ok()?;
        if n == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..n]);
    }

    Some(HttpRequest {
        method,
        path,
        headers,
        body,
    })
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    cors_origin: Option<&str>,
    extra_headers: &str,
    body: &[u8],
) {
    let cors = match cors_origin {
        Some(origin) => format!(
            "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, X-Alcyrel-Token, X-Alcyrel-Sync-Token\r\nVary: Origin\r\n"
        ),
        None => String::new(),
    };
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\n{cors}{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    if !body.is_empty() {
        let _ = stream.write_all(body).await;
    }
    let _ = stream.shutdown().await;
}

#[derive(Deserialize)]
struct SubmitBody {
    platforms: HashMap<String, Vec<Value>>,
}

#[derive(Deserialize)]
struct SyncBody {
    youtube: Option<Vec<Value>>,
}

/// Pure protocol validator/dispatcher for persistent background YouTube cookie sync from `Alcyrel Мост`.
/// Strictly enforces loopback `Host`, `chrome-extension://<32 chars a..p>` `Origin`, constant-time
/// `X-Alcyrel-Sync-Token`, and returns `410 Gone` after explicit logout so the extension wipes its key.
pub(crate) async fn handle_sync_http<F, Fut>(
    mut stream: TcpStream,
    expected_host: &str,
    expected_token: Option<&str>,
    need_sync: bool,
    apply_youtube: F,
) where
    F: FnOnce(Vec<Value>) -> Fut,
    Fut: std::future::Future<Output = Result<bool, String>>,
{
    let Some(req) = read_http_request(&mut stream).await else {
        return;
    };
    if req.headers.get("host").map(String::as_str) != Some(expected_host) {
        write_http_response(
            &mut stream,
            "400 Bad Request",
            "text/plain; charset=utf-8",
            None,
            "",
            b"bad host",
        )
        .await;
        return;
    }

    let path_only = req.path.split('?').next().unwrap_or("");
    if path_only != "/alcyrel-sync" && path_only != "/alcyrel-sync/status" {
        write_http_response(
            &mut stream,
            "404 Not Found",
            "application/json; charset=utf-8",
            None,
            "",
            br#"{"ok":false,"error":"not found"}"#,
        )
        .await;
        return;
    }

    let origin = req.headers.get("origin").cloned().unwrap_or_default();
    if !is_valid_extension_origin(&origin) {
        write_http_response(
            &mut stream,
            "403 Forbidden",
            "application/json; charset=utf-8",
            None,
            "",
            br#"{"ok":false,"error":"forbidden origin"}"#,
        )
        .await;
        return;
    }

    if req.method == "OPTIONS" {
        write_http_response(
            &mut stream,
            "204 No Content",
            "text/plain; charset=utf-8",
            Some(&origin),
            "",
            b"",
        )
        .await;
        return;
    }

    let Some(active_token) = expected_token.filter(|t| !t.is_empty()) else {
        write_http_response(
            &mut stream,
            "410 Gone",
            "application/json; charset=utf-8",
            Some(&origin),
            "",
            br#"{"ok":false,"revoked":true}"#,
        )
        .await;
        return;
    };

    let provided_token = req
        .headers
        .get("x-alcyrel-sync-token")
        .map(String::as_str)
        .unwrap_or("");
    if !constant_time_eq(provided_token.as_bytes(), active_token.as_bytes()) {
        write_http_response(
            &mut stream,
            "403 Forbidden",
            "application/json; charset=utf-8",
            Some(&origin),
            "",
            br#"{"ok":false,"error":"invalid sync token"}"#,
        )
        .await;
        return;
    }

    if path_only == "/alcyrel-sync/status" {
        if req.method != "GET" && req.method != "POST" {
            write_http_response(
                &mut stream,
                "405 Method Not Allowed",
                "application/json; charset=utf-8",
                Some(&origin),
                "",
                br#"{"ok":false,"error":"method not allowed"}"#,
            )
            .await;
            return;
        }
        let body = json!({
            "ok": true,
            "needSync": need_sync,
            "platforms": ["youtube"],
        })
        .to_string();
        write_http_response(
            &mut stream,
            "200 OK",
            "application/json; charset=utf-8",
            Some(&origin),
            "",
            body.as_bytes(),
        )
        .await;
        return;
    }

    if req.method != "POST" {
        write_http_response(
            &mut stream,
            "405 Method Not Allowed",
            "application/json; charset=utf-8",
            Some(&origin),
            "",
            br#"{"ok":false,"error":"method not allowed"}"#,
        )
        .await;
        return;
    }

    let Ok(parsed) = serde_json::from_slice::<SyncBody>(&req.body) else {
        write_http_response(
            &mut stream,
            "400 Bad Request",
            "application/json; charset=utf-8",
            Some(&origin),
            "",
            br#"{"ok":false,"error":"invalid payload"}"#,
        )
        .await;
        return;
    };
    let Some(raw_youtube) = parsed.youtube else {
        write_http_response(
            &mut stream,
            "400 Bad Request",
            "application/json; charset=utf-8",
            Some(&origin),
            "",
            br#"{"ok":false,"error":"missing youtube cookies"}"#,
        )
        .await;
        return;
    };

    let reply = match apply_youtube(raw_youtube).await {
        Ok(synced) => json!({ "ok": true, "synced": synced }).to_string(),
        Err(err) => json!({ "ok": false, "error": err }).to_string(),
    };
    write_http_response(
        &mut stream,
        "200 OK",
        "application/json; charset=utf-8",
        Some(&origin),
        "",
        reply.as_bytes(),
    )
    .await;
}

/// Pure protocol validator/dispatcher separated so unit tests can exercise every security check
/// on a real `127.0.0.1` socket without needing a full Tauri `AppHandle`.
pub(crate) async fn handle_pair_http<F, Fut>(
    mut stream: TcpStream,
    expected_host: &str,
    expected_token: &str,
    claimed: &AtomicBool,
    html_page: &str,
    apply: F,
) -> Option<Vec<PlatformPairOutcome>>
where
    F: FnOnce(Vec<(String, Vec<Value>)>) -> Fut,
    Fut: std::future::Future<Output = (Vec<PlatformPairOutcome>, Option<PairSyncOffer>)>,
{
    let req = read_http_request(&mut stream).await?;
    if req.headers.get("host").map(String::as_str) != Some(expected_host) {
        write_http_response(
            &mut stream,
            "400 Bad Request",
            "text/plain; charset=utf-8",
            None,
            "",
            b"bad host",
        )
        .await;
        return None;
    }

    if req.method == "GET" && req.path == "/alcyrel-pair" {
        let csp = "Content-Security-Policy: default-src 'none'; font-src 'self'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'\r\n";
        write_http_response(
            &mut stream,
            "200 OK",
            "text/html; charset=utf-8",
            None,
            csp,
            html_page.as_bytes(),
        )
        .await;
        return None;
    }

    if req.method == "GET" && req.path == "/alcyrel-pair/fonts/onest-cyr.woff2" {
        write_http_response(&mut stream, "200 OK", "font/woff2", None, "", ONEST_CYR_WOFF2).await;
        return None;
    }
    if req.method == "GET" && req.path == "/alcyrel-pair/fonts/onest-lat.woff2" {
        write_http_response(&mut stream, "200 OK", "font/woff2", None, "", ONEST_LAT_WOFF2).await;
        return None;
    }

    if req.path != "/alcyrel-pair/submit" {
        write_http_response(
            &mut stream,
            "404 Not Found",
            "text/plain; charset=utf-8",
            None,
            "",
            b"not found",
        )
        .await;
        return None;
    }

    let origin = req.headers.get("origin").cloned().unwrap_or_default();
    if !is_valid_extension_origin(&origin) {
        let err = json!({ "ok": false, "error": "Запрос разрешён только из расширения Alcyrel Мост." })
            .to_string();
        write_http_response(
            &mut stream,
            "403 Forbidden",
            "application/json; charset=utf-8",
            None,
            "",
            err.as_bytes(),
        )
        .await;
        return None;
    }

    if req.method == "OPTIONS" {
        write_http_response(
            &mut stream,
            "204 No Content",
            "text/plain; charset=utf-8",
            Some(&origin),
            "",
            b"",
        )
        .await;
        return None;
    }

    if req.method != "POST" {
        write_http_response(
            &mut stream,
            "405 Method Not Allowed",
            "application/json; charset=utf-8",
            Some(&origin),
            "",
            br#"{"ok":false,"error":"method not allowed"}"#,
        )
        .await;
        return None;
    }

    let provided_token = req
        .headers
        .get("x-alcyrel-token")
        .map(String::as_str)
        .unwrap_or("");
    if !constant_time_eq(provided_token.as_bytes(), expected_token.as_bytes()) {
        let err = json!({ "ok": false, "error": "Неверный или устаревший ключ подтверждения. Откройте подключение из Alcyrel заново." }).to_string();
        write_http_response(
            &mut stream,
            "403 Forbidden",
            "application/json; charset=utf-8",
            Some(&origin),
            "",
            err.as_bytes(),
        )
        .await;
        return None;
    }

    let Ok(parsed) = serde_json::from_slice::<SubmitBody>(&req.body) else {
        write_http_response(
            &mut stream,
            "400 Bad Request",
            "application/json; charset=utf-8",
            Some(&origin),
            "",
            br#"{"ok":false,"error":"invalid payload"}"#,
        )
        .await;
        return None;
    };

    let mut ordered_batches = Vec::new();
    for &p in ALLOWED_PLATFORMS {
        if let Some(cookies) = parsed.platforms.get(p) {
            ordered_batches.push((p.to_owned(), cookies.clone()));
        }
    }
    if ordered_batches.is_empty() {
        write_http_response(
            &mut stream,
            "400 Bad Request",
            "application/json; charset=utf-8",
            Some(&origin),
            "",
            br#"{"ok":false,"error":"no platforms selected"}"#,
        )
        .await;
        return None;
    }

    // Single-use claim only AFTER origin, token, and schema pass validation
    if claimed.swap(true, Ordering::AcqRel) {
        let err = json!({ "ok": false, "error": "Этот сеанс подключения уже завершён." }).to_string();
        write_http_response(
            &mut stream,
            "409 Conflict",
            "application/json; charset=utf-8",
            Some(&origin),
            "",
            err.as_bytes(),
        )
        .await;
        return None;
    }

    let (outcomes, sync_offer) = apply(ordered_batches).await;
    let first_connected = outcomes
        .iter()
        .find(|o| o.status == "connected")
        .and_then(|o| AuthService::from_name(&o.platform));
    let return_url = first_connected
        .map(AuthService::return_url)
        .unwrap_or_else(|| "nocturne://auth/return".to_owned());

    let mut reply_obj = json!({
        "ok": true,
        "results": outcomes,
        "returnUrl": return_url,
    });
    if let Some(sync) = sync_offer {
        reply_obj["sync"] = serde_json::to_value(sync).unwrap_or(Value::Null);
    }
    let reply = reply_obj.to_string();
    write_http_response(
        &mut stream,
        "200 OK",
        "application/json; charset=utf-8",
        Some(&origin),
        "",
        reply.as_bytes(),
    )
    .await;
    Some(outcomes)
}

async fn apply_single_platform(
    app: AppHandle,
    platform: String,
    raw_cookies: Vec<Value>,
    now: i64,
) -> Option<PlatformPairOutcome> {
    let outcome = match platform.as_str() {
        "youtube" => match crate::youtube::apply_extension_cookies(&app, &raw_cookies).await {
            Ok(Some(user)) => PlatformPairOutcome {
                platform,
                status: "connected".into(),
                account_name: Some(user.name),
                error: None,
            },
            Ok(None) => PlatformPairOutcome {
                platform,
                status: "not-signed-in".into(),
                account_name: None,
                error: None,
            },
            Err(err) => PlatformPairOutcome {
                platform,
                status: "error".into(),
                account_name: None,
                error: Some(err),
            },
        },
        "vk" => match crate::browser_login::validate_service_cookies(
            AuthService::Vk,
            &raw_cookies,
            now,
        ) {
            None => PlatformPairOutcome {
                platform,
                status: "not-signed-in".into(),
                account_name: None,
                error: None,
            },
            Some(validated) => {
                match crate::session::apply_extension_cookies(&app, validated.cookies).await {
                    Ok(true) => PlatformPairOutcome {
                        platform,
                        status: "connected".into(),
                        account_name: Some("VK Музыка".into()),
                        error: None,
                    },
                    Ok(false) => PlatformPairOutcome {
                        platform,
                        status: "not-signed-in".into(),
                        account_name: None,
                        error: None,
                    },
                    Err(err) => PlatformPairOutcome {
                        platform,
                        status: "error".into(),
                        account_name: None,
                        error: Some(err),
                    },
                }
            }
        },
        "spotify" => match crate::browser_login::validate_service_cookies(
            AuthService::Spotify,
            &raw_cookies,
            now,
        ) {
            None => PlatformPairOutcome {
                platform,
                status: "not-signed-in".into(),
                account_name: None,
                error: None,
            },
            Some(validated) => {
                match crate::spotify::apply_extension_cookies(&app, validated.cookies).await {
                    Ok(Some(name)) => PlatformPairOutcome {
                        platform,
                        status: "connected".into(),
                        account_name: Some(name),
                        error: None,
                    },
                    Ok(None) => PlatformPairOutcome {
                        platform,
                        status: "not-signed-in".into(),
                        account_name: None,
                        error: None,
                    },
                    Err(err) => PlatformPairOutcome {
                        platform,
                        status: "error".into(),
                        account_name: None,
                        error: Some(err),
                    },
                }
            }
        },
        "sc" => match crate::browser_login::validate_sc_extension_cookies(&raw_cookies, now) {
            None => PlatformPairOutcome {
                platform,
                status: "not-signed-in".into(),
                account_name: None,
                error: None,
            },
            Some(validated) => {
                match crate::sc::login::apply_extension_cookies(&app, validated).await {
                    Ok(Some(user)) => PlatformPairOutcome {
                        platform,
                        status: "connected".into(),
                        account_name: Some(user.name),
                        error: None,
                    },
                    Ok(None) => PlatformPairOutcome {
                        platform,
                        status: "not-signed-in".into(),
                        account_name: None,
                        error: None,
                    },
                    Err(err) => PlatformPairOutcome {
                        platform,
                        status: "error".into(),
                        account_name: None,
                        error: Some(err),
                    },
                }
            }
        },
        _ => return None,
    };
    Some(outcome)
}

async fn apply_platform_batches(
    app: &AppHandle,
    batches: Vec<(String, Vec<Value>)>,
) -> Vec<PlatformPairOutcome> {
    let now = now_secs();
    let mut handles = Vec::with_capacity(batches.len());
    for (platform, raw_cookies) in batches {
        let app_cl = app.clone();
        handles.push(tauri::async_runtime::spawn(async move {
            apply_single_platform(app_cl, platform, raw_cookies, now).await
        }));
    }
    let mut results = Vec::with_capacity(handles.len());
    for handle in handles {
        if let Ok(Some(outcome)) = handle.await {
            results.push(outcome);
        }
    }
    results
}

fn collect_already_connected(app: &AppHandle, client_reported: Option<&[String]>) -> Vec<String> {
    let mut raw = Vec::new();
    if let Some(list) = client_reported {
        raw.extend_from_slice(list);
    }
    if app.state::<crate::youtube::YouTubeState>().status().state == crate::youtube::YtPhase::SignedIn {
        raw.push("youtube".into());
    }
    if app.state::<crate::session::SessionState>().status().state == crate::session::Phase::Ready {
        raw.push("vk".into());
    }
    if app.state::<crate::spotify::SpotifyState>().is_signed_in() {
        raw.push("spotify".into());
    }
    if app.state::<crate::sc::ScState>().status().state == crate::sc::ScPhase::SignedIn {
        raw.push("sc".into());
    }
    sanitize_platforms(&raw)
}

#[tauri::command]
pub async fn extension_bridge_dir(app: AppHandle) -> Result<String, String> {
    let app_cl = app.clone();
    let dir = tauri::async_runtime::spawn_blocking(move || ensure_extension_dir(&app_cl))
        .await
        .map_err(|e| e.to_string())??;
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn extension_bridge_open_dir(app: AppHandle) -> Result<String, String> {
    let app_cl = app.clone();
    let dir = tauri::async_runtime::spawn_blocking(move || ensure_extension_dir(&app_cl))
        .await
        .map_err(|e| e.to_string())??;
    let dir_str = dir.to_string_lossy().into_owned();

    #[cfg(windows)]
    {
        let clean = dir_str
            .strip_prefix(r"\\?\")
            .unwrap_or(dir_str.as_str())
            .to_owned();
        if std::process::Command::new("explorer.exe")
            .arg(&clean)
            .spawn()
            .is_ok()
        {
            return Ok(clean);
        }
    }

    app.opener()
        .open_path(&dir_str, None::<&str>)
        .map_err(|e| format!("Не удалось открыть папку расширения: {e}"))?;
    Ok(dir_str)
}

#[tauri::command]
pub fn extension_bridge_status(
    app: AppHandle,
    st: State<'_, ExtensionBridgeState>,
) -> ExtensionBridgeStatus {
    let dir = app
        .path()
        .app_local_data_dir()
        .map(|d| d.join(EXT_DIR_NAME))
        .map(|p| {
            let s = p.to_string_lossy().into_owned();
            s.strip_prefix(r"\\?\").unwrap_or(&s).to_owned()
        })
        .unwrap_or_default();
    ExtensionBridgeStatus {
        pairing: st.is_pairing(),
        dir,
    }
}

#[tauri::command]
pub fn extension_bridge_pair_cancel(app: AppHandle, st: State<'_, ExtensionBridgeState>) {
    if st.cancel_active() {
        let _ = app.emit_to("main", EV_PAIR_STATE, json!({ "pairing": false }));
    }
}

#[tauri::command]
pub async fn extension_bridge_pair_start(
    app: AppHandle,
    st: State<'_, ExtensionBridgeState>,
    platforms: Vec<String>,
    already_connected: Option<Vec<String>>,
) -> Result<(), String> {
    let chosen = sanitize_platforms(&platforms);
    if chosen.is_empty() {
        return Err("Выберите хотя бы одну площадку для подключения.".into());
    }

    st.cancel_active();

    let already_in_alcyrel = collect_already_connected(&app, already_connected.as_deref());

    let listener = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|_| "Не удалось запустить локальный порт подключения на 127.0.0.1.".to_string())?;
    let addr = listener
        .local_addr()
        .map_err(|_| "Не удалось определить локальный порт 127.0.0.1.".to_string())?;

    let token = random_token()?;
    let pair_url = format!("http://{addr}/alcyrel-pair#token={token}");
    let html_page = Arc::new(render_pairing_html(&chosen, &already_in_alcyrel));

    app.opener()
        .open_url(&pair_url, None::<&str>)
        .map_err(|_| "Не удалось открыть ваш браузер по умолчанию.".to_string())?;

    let (cancel_tx, mut cancel_rx) = oneshot::channel();
    let pair_id = st.next_id.fetch_add(1, Ordering::Relaxed);
    {
        let mut g = st.active.lock().unwrap_or_else(|p| p.into_inner());
        *g = Some(ActivePair {
            id: pair_id,
            cancel: cancel_tx,
        });
    }
    let _ = app.emit_to("main", EV_PAIR_STATE, json!({ "pairing": true }));
    crate::journal::write("auth", "started Alcyrel bridge local pairing");

    let app_bg = app.clone();
    let expected_host = addr.to_string();
    let expected_token = Arc::new(token);
    let claimed = Arc::new(AtomicBool::new(false));

    tauri::async_runtime::spawn(async move {
        let (done_tx, mut done_rx) = oneshot::channel::<Vec<PlatformPairOutcome>>();
        let done_slot = Arc::new(Mutex::new(Some(done_tx)));
        let deadline = tokio::time::sleep(PAIR_TIMEOUT);
        tokio::pin!(deadline);

        loop {
            tokio::select! {
                biased;
                _ = &mut cancel_rx => {
                    break;
                }
                Ok(outcomes) = &mut done_rx => {
                    let connected_count = outcomes.iter().filter(|o| o.status == "connected").count();
                    let summary = outcomes
                        .iter()
                        .map(|o| format!("{}={}", o.platform, o.status))
                        .collect::<Vec<_>>()
                        .join(", ");
                    crate::journal::write(
                        "auth",
                        &format!("Alcyrel bridge pairing completed ({connected_count} connected: {summary})"),
                    );
                    if connected_count > 0 {
                        crate::tray::show_main(&app_bg);
                    }
                    let _ = app_bg.emit_to(
                        "main",
                        EV_PAIR_RESULT,
                        PairBatchResult { results: outcomes },
                    );
                    break;
                }
                _ = &mut deadline => {
                    crate::journal::write("auth", "Alcyrel bridge pairing timed out");
                    break;
                }
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { break };
                    let host = expected_host.clone();
                    let tok = Arc::clone(&expected_token);
                    let cl = Arc::clone(&claimed);
                    let html = Arc::clone(&html_page);
                    let app_conn = app_bg.clone();
                    let slot = Arc::clone(&done_slot);
                    tokio::spawn(async move {
                        let res = handle_pair_http(
                            stream,
                            &host,
                            &tok,
                            &cl,
                            &html,
                            move |batches| async move {
                                let outcomes = apply_platform_batches(&app_conn, batches).await;
                                let yt_connected = outcomes
                                    .iter()
                                    .any(|o| o.platform == "youtube" && o.status == "connected");
                                let sync_offer = if yt_connected {
                                    ensure_youtube_sync_offer(&app_conn)
                                } else {
                                    None
                                };
                                (outcomes, sync_offer)
                            },
                        )
                        .await;
                        if let Some(outcomes) = res {
                            if let Some(tx) = slot.lock().unwrap_or_else(|p| p.into_inner()).take() {
                                let _ = tx.send(outcomes);
                            }
                        }
                    });
                }
            }
        }

        app_bg
            .state::<ExtensionBridgeState>()
            .clear_if_id(pair_id);
        let _ = app_bg.emit_to("main", EV_PAIR_STATE, json!({ "pairing": false }));
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_origin_accepts_only_32_char_a_to_p_chromium_ids() {
        assert!(is_valid_extension_origin(
            "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
        ));
        assert!(!is_valid_extension_origin("https://www.youtube.com"));
        assert!(!is_valid_extension_origin("http://127.0.0.1:4321"));
        assert!(!is_valid_extension_origin("chrome-extension://short"));
        // 'q' and digits are outside Chromium's base16 a..p alphabet
        assert!(!is_valid_extension_origin(
            "chrome-extension://qbcdefghijklmnopabcdefghijklmnop"
        ));
        assert!(!is_valid_extension_origin(
            "chrome-extension://0bcdefghijklmnopabcdefghijklmnop"
        ));
        assert!(!is_valid_extension_origin(
            "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html"
        ));
    }

    #[test]
    fn embedded_manifest_has_minimal_permissions_and_never_touches_google_accounts() {
        let v: Value = serde_json::from_str(EXT_MANIFEST).expect("valid manifest.json");
        assert_eq!(v["manifest_version"].as_u64(), Some(3));
        let desc = v["description"].as_str().expect("description");
        assert!(
            desc.chars().count() <= 132,
            "Chrome Web Store caps manifest description at 132 chars, got {}",
            desc.chars().count()
        );
        let perms = v["permissions"].as_array().expect("permissions");
        assert_eq!(
            perms,
            &[
                Value::String("cookies".into()),
                Value::String("storage".into()),
                Value::String("alarms".into()),
            ]
        );
        let hosts: Vec<&str> = v["host_permissions"]
            .as_array()
            .expect("host_permissions")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(!hosts.iter().any(|h| h.contains("google.com")));
        assert!(!hosts.contains(&"<all_urls>"));
        assert!(hosts.contains(&"https://*.youtube.com/*"));
        assert!(hosts.contains(&"http://127.0.0.1/*"));

        let temp = std::env::temp_dir().join(format!("alcyrel-bridge-test-{}", uuid::Uuid::new_v4()));
        materialize_extension_files(&temp).unwrap();
        assert!(temp.join("manifest.json").is_file());
        assert!(temp.join("background.js").is_file());
        assert!(temp.join("bridge.js").is_file());
        assert!(temp.join("popup.html").is_file());
        assert!(temp.join("README-ПРОЧИТАЙТЕ.txt").is_file());
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn pairing_html_uses_chrome_web_store_and_preserves_already_connected_accounts() {
        let html = render_pairing_html(
            &["youtube".into(), "spotify".into(), "sc".into()],
            &["vk".into()],
        );
        assert!(html.contains("https://chromewebstore.google.com/detail/jlpjgmlhbphfaicpehpkeonpemkkdjih"));
        assert!(html.contains("Войти в Alcyrel"));
        assert!(html.contains("Аккаунт найден"));
        assert!(html.contains("Уже подключено в Alcyrel"));
        assert!(html.contains(r#"new Set(["youtube","spotify","sc"])"#));
        assert!(html.contains(r#"new Set(["vk"])"#));
        assert!(!html.contains("chrome://extensions"));
        assert!(!html.contains("browser://extensions"));
        assert!(!html.contains("edge://extensions"));
        assert!(!html.contains("Режим разработчика"));
        assert!(!html.contains("проверка магазина"));
        assert!(!html.contains("Защищённый локальный мост"));
        assert!(!html.contains("Пароли Google не читаются"));
        assert!(html.contains("'Onest Variable'"));
        assert!(html.contains("/alcyrel-pair/fonts/onest-cyr.woff2"));
    }

    #[tokio::test]
    async fn pairing_endpoint_enforces_origin_token_and_single_use_replay_protection() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host = addr.to_string();
        let token = "secret_nonce_token_0123456789abcdef";
        let claimed = Arc::new(AtomicBool::new(false));
        let html = render_pairing_html(&["youtube".into()], &["vk".into()]);

        let host_srv = host.clone();
        let cl_srv = Arc::clone(&claimed);
        tokio::spawn(async move {
            for _ in 0..4 {
                let Ok((sock, _)) = listener.accept().await else {
                    break;
                };
                let h = host_srv.clone();
                let c = Arc::clone(&cl_srv);
                let page = html.clone();
                let _ = handle_pair_http(sock, &h, token, &c, &page, |batches| async move {
                    let outcomes = batches
                        .into_iter()
                        .map(|(p, _)| PlatformPairOutcome {
                            platform: p,
                            status: "connected".into(),
                            account_name: Some("Test Channel".into()),
                            error: None,
                        })
                        .collect();
                    (
                        outcomes,
                        Some(PairSyncOffer {
                            port: 47831,
                            token: "sync_tok_test_0123456789abcdef0123456789".into(),
                            platforms: vec!["youtube".into()],
                        }),
                    )
                })
                .await;
            }
        });

        let client = reqwest::Client::new();
        let submit_url = format!("http://{addr}/alcyrel-pair/submit");
        let valid_ext_origin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

        // 1. Evil web origin must be rejected with 403 and NOT consume the token
        let r1 = client
            .post(&submit_url)
            .header("Origin", "https://evil.example")
            .header("X-Alcyrel-Token", token)
            .json(&json!({ "platforms": { "youtube": [] } }))
            .send()
            .await
            .unwrap();
        assert_eq!(r1.status().as_u16(), 403);
        assert!(!claimed.load(Ordering::Acquire));

        // 2. Wrong token from valid extension origin must be rejected with 403 and NOT consume the token
        let r2 = client
            .post(&submit_url)
            .header("Origin", valid_ext_origin)
            .header("X-Alcyrel-Token", "wrong_token_value")
            .json(&json!({ "platforms": { "youtube": [] } }))
            .send()
            .await
            .unwrap();
        assert_eq!(r2.status().as_u16(), 403);
        assert!(!claimed.load(Ordering::Acquire));

        // 3. Valid extension origin + valid token succeeds with 200
        let r3 = client
            .post(&submit_url)
            .header("Origin", valid_ext_origin)
            .header("X-Alcyrel-Token", token)
            .json(&json!({ "platforms": { "youtube": [] } }))
            .send()
            .await
            .unwrap();
        assert_eq!(r3.status().as_u16(), 200);
        let body3: Value = r3.json().await.unwrap();
        assert_eq!(body3["ok"].as_bool(), Some(true));
        assert_eq!(body3["results"][0]["status"].as_str(), Some("connected"));

        // 4. Replay of the exact same request must be rejected with 409 Conflict!
        let r4 = client
            .post(&submit_url)
            .header("Origin", valid_ext_origin)
            .header("X-Alcyrel-Token", token)
            .json(&json!({ "platforms": { "youtube": [] } }))
            .send()
            .await
            .unwrap();
        assert_eq!(r4.status().as_u16(), 409);
        assert_eq!(body3["sync"]["port"].as_u64(), Some(47831));
    }

    #[tokio::test]
    async fn background_sync_endpoint_enforces_origin_token_status_and_revocation() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host = addr.to_string();
        let active_token = Arc::new(Mutex::new(Some("sync_secret_0123456789abcdef0123456789".to_string())));
        let need_sync = Arc::new(AtomicBool::new(true));

        let host_srv = host.clone();
        let tok_srv = Arc::clone(&active_token);
        let need_srv = Arc::clone(&need_sync);
        tokio::spawn(async move {
            for _ in 0..6 {
                let Ok((sock, _)) = listener.accept().await else {
                    break;
                };
                let h = host_srv.clone();
                let tok = tok_srv.lock().unwrap().clone();
                let need = need_srv.load(Ordering::Acquire);
                let need_clear = Arc::clone(&need_srv);
                handle_sync_http(sock, &h, tok.as_deref(), need, move |cookies| async move {
                    if !cookies.is_empty() {
                        need_clear.store(false, Ordering::Release);
                        Ok(true)
                    } else {
                        Ok(false)
                    }
                })
                .await;
            }
        });

        let client = reqwest::Client::new();
        let status_url = format!("http://{addr}/alcyrel-sync/status");
        let sync_url = format!("http://{addr}/alcyrel-sync");
        let ext_origin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
        let valid_tok = "sync_secret_0123456789abcdef0123456789";

        // 1. Non-extension web origin rejected with 403
        let r1 = client
            .post(&status_url)
            .header("Origin", "https://evil.example")
            .header("X-Alcyrel-Sync-Token", valid_tok)
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(r1.status().as_u16(), 403);

        // 2. Wrong token rejected with 403
        let r2 = client
            .post(&status_url)
            .header("Origin", ext_origin)
            .header("X-Alcyrel-Sync-Token", "bad_token")
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(r2.status().as_u16(), 403);

        // 3. Valid status check reports needSync=true
        let r3 = client
            .post(&status_url)
            .header("Origin", ext_origin)
            .header("X-Alcyrel-Sync-Token", valid_tok)
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(r3.status().as_u16(), 200);
        let b3: Value = r3.json().await.unwrap();
        assert_eq!(b3["needSync"].as_bool(), Some(true));

        // 4. POST /alcyrel-sync applies cookies and clears needSync
        let r4 = client
            .post(&sync_url)
            .header("Origin", ext_origin)
            .header("X-Alcyrel-Sync-Token", valid_tok)
            .json(&json!({ "youtube": [{ "name": "SAPISID", "value": "abc" }] }))
            .send()
            .await
            .unwrap();
        assert_eq!(r4.status().as_u16(), 200);
        let b4: Value = r4.json().await.unwrap();
        assert_eq!(b4["synced"].as_bool(), Some(true));

        // 5. Next status check reports needSync=false
        let r5 = client
            .post(&status_url)
            .header("Origin", ext_origin)
            .header("X-Alcyrel-Sync-Token", valid_tok)
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(r5.status().as_u16(), 200);
        let b5: Value = r5.json().await.unwrap();
        assert_eq!(b5["needSync"].as_bool(), Some(false));

        // 6. After logout revokes the token, status returns 410 Gone so extension wipes stored credentials
        *active_token.lock().unwrap() = None;
        let r6 = client
            .post(&status_url)
            .header("Origin", ext_origin)
            .header("X-Alcyrel-Sync-Token", valid_tok)
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(r6.status().as_u16(), 410);
        let b6: Value = r6.json().await.unwrap();
        assert_eq!(b6["revoked"].as_bool(), Some(true));
    }
}
