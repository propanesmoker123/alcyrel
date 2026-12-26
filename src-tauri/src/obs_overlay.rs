//! Localhost-only OBS Browser Source overlay server («Остров для стримеров»).
//!
//! Serves a self-contained, transparent HTML/CSS/JS now-playing widget (`/` & `/overlay`),
//! real-time Server-Sent Events (`/api/events`), JSON state (`/api/state`), artwork proxy
//! (`/cover`), and plain streamer endpoints (`/now-playing.json`, `/now-playing.txt`) bound
//! strictly to `127.0.0.1` with zero external network exposure.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, watch, Mutex as AsyncMutex, Semaphore};
use tokio::time::{interval, timeout, MissedTickBehavior};
use url::{Host, Url};

pub const DEFAULT_PORT: u16 = 47312;
pub const MIN_PORT: u16 = 1024;
pub const MAX_PORT: u16 = 65535;

const MAX_COVER_CACHE_BYTES: usize = 4 * 1024 * 1024;
const MAX_SSE_CLIENTS: usize = 16;
const MAX_HTTP_HEADER_BYTES: usize = 8 * 1024;
const HTTP_READ_TIMEOUT: Duration = Duration::from_secs(5);
const COVER_FETCH_TIMEOUT: Duration = Duration::from_secs(8);
const SSE_PING_INTERVAL: Duration = Duration::from_secs(25);
const MAX_REDIRECT_HOPS: usize = 5;
const MAX_HIDE_ON_PAUSE_SEC: u16 = 300;
const MAX_COVER_URL_LEN: usize = 2048;
const MAX_TEXT_CHARS: usize = 240;
const MAX_SERVICE_NAME_CHARS: usize = 48;
const MAX_DURATION_SECS: f64 = 7.0 * 86_400.0;
const DEFAULT_ACCENT: &str = "#a855f7";

const OVERLAY_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'";

fn default_port() -> u16 {
    DEFAULT_PORT
}

fn default_style() -> String {
    "island".to_string()
}

fn default_display_mode() -> String {
    "always".to_string()
}

fn default_true() -> bool {
    true
}

fn default_hide_on_pause_sec() -> u16 {
    0
}

fn default_accent() -> String {
    DEFAULT_ACCENT.to_string()
}

fn default_playback_rate() -> f64 {
    1.0
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObsOverlayConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default = "default_style")]
    pub style: String,
    #[serde(default = "default_display_mode")]
    pub display_mode: String,
    #[serde(default = "default_true")]
    pub show_platform: bool,
    #[serde(default = "default_true")]
    pub show_brand: bool,
    #[serde(default = "default_hide_on_pause_sec")]
    pub hide_on_pause_sec: u16,
}

impl Default for ObsOverlayConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_PORT,
            style: default_style(),
            display_mode: default_display_mode(),
            show_platform: true,
            show_brand: true,
            hide_on_pause_sec: default_hide_on_pause_sec(),
        }
    }
}

impl ObsOverlayConfig {
    pub fn sanitized(&self) -> Self {
        let port = if self.port == 0 {
            DEFAULT_PORT
        } else {
            self.port.clamp(MIN_PORT, MAX_PORT)
        };
        let style = match self.style.as_str() {
            "island" | "card" | "minimal" => self.style.clone(),
            _ => default_style(),
        };
        let display_mode = match self.display_mode.as_str() {
            "always" | "onChange" => self.display_mode.clone(),
            _ => default_display_mode(),
        };
        Self {
            enabled: self.enabled,
            port,
            style,
            display_mode,
            show_platform: self.show_platform,
            show_brand: self.show_brand,
            hide_on_pause_sec: self.hide_on_pause_sec.min(MAX_HIDE_ON_PAUSE_SEC),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObsTrackUpdate {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub service: String,
    #[serde(default)]
    pub service_name: String,
    #[serde(default)]
    pub cover_url: Option<String>,
    #[serde(default)]
    pub cover_urls: Vec<String>,
    #[serde(default = "default_accent")]
    pub accent: String,
    #[serde(default)]
    pub duration_sec: f64,
    #[serde(default)]
    pub position_sec: f64,
    #[serde(default = "default_playback_rate")]
    pub playback_rate: f64,
    #[serde(default)]
    pub playing: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObsOverlayStatus {
    pub enabled: bool,
    pub running: bool,
    pub port: u16,
    pub url: String,
    pub json_url: String,
    pub txt_url: String,
    pub error: Option<String>,
}

#[derive(Clone, Debug)]
struct ObsTrackSnapshot {
    title: String,
    artist: String,
    service: String,
    service_name: String,
    cover_urls: Vec<String>,
    accent: String,
    duration_sec: f64,
    position_sec: f64,
    playback_rate: f64,
    playing: bool,
    cover_nonce: u64,
    cover_rev: u64,
    track_rev: u64,
    updated_at_ms: u64,
}

impl Default for ObsTrackSnapshot {
    fn default() -> Self {
        Self {
            title: String::new(),
            artist: String::new(),
            service: String::new(),
            service_name: String::new(),
            cover_urls: Vec::new(),
            accent: DEFAULT_ACCENT.to_string(),
            duration_sec: 0.0,
            position_sec: 0.0,
            playback_rate: 1.0,
            playing: false,
            cover_nonce: unix_now_ms(),
            cover_rev: 0,
            track_rev: 0,
            updated_at_ms: 0,
        }
    }
}

#[derive(Clone)]
struct CachedCover {
    url: String,
    bytes: Arc<Vec<u8>>,
    content_type: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ApiStatePayload<'a> {
    playing: bool,
    title: &'a str,
    artist: &'a str,
    service: &'a str,
    service_name: &'a str,
    cover_url: Option<String>,
    accent: &'a str,
    duration_sec: f64,
    position_sec: f64,
    playback_rate: f64,
    updated_at_ms: u64,
    track_rev: u64,
    config: ApiConfigPayload<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ApiConfigPayload<'a> {
    style: &'a str,
    display_mode: &'a str,
    show_platform: bool,
    show_brand: bool,
    hide_on_pause_sec: u16,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NowPlayingJsonPayload<'a> {
    playing: bool,
    title: &'a str,
    artist: &'a str,
    service: &'a str,
    service_name: &'a str,
    position_sec: f64,
    duration_sec: f64,
}

struct ActiveShutdown {
    port: u16,
    accept_stop: Option<oneshot::Sender<()>>,
    sse_stop: watch::Sender<bool>,
}

struct SharedData {
    config: ObsOverlayConfig,
    track: ObsTrackSnapshot,
    cover_cache: Option<CachedCover>,
    active: Option<ActiveShutdown>,
    last_error: Option<String>,
}

struct Inner {
    data: Mutex<SharedData>,
    state_tx: watch::Sender<u64>,
    lifecycle_lock: AsyncMutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Inner {
    fn new() -> Self {
        let (state_tx, _) = watch::channel(0u64);
        Self {
            data: Mutex::new(SharedData {
                config: ObsOverlayConfig::default(),
                track: ObsTrackSnapshot::default(),
                cover_cache: None,
                active: None,
                last_error: None,
            }),
            state_tx,
            lifecycle_lock: AsyncMutex::new(None),
        }
    }

    fn bump_revision(&self) {
        self.state_tx.send_modify(|rev| {
            *rev = rev.wrapping_add(1);
        });
    }

    fn status_snapshot(&self) -> ObsOverlayStatus {
        let g = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let running = g.active.is_some();
        let port = g.active.as_ref().map_or(g.config.port, |a| a.port);
        let base = format!("http://127.0.0.1:{port}");
        ObsOverlayStatus {
            enabled: g.config.enabled,
            running,
            port,
            url: format!("{base}/overlay"),
            json_url: format!("{base}/now-playing.json"),
            txt_url: format!("{base}/now-playing.txt"),
            error: g.last_error.clone(),
        }
    }

    fn apply_track_update(&self, update: ObsTrackUpdate) {
        let title = sanitize_text(&update.title, MAX_TEXT_CHARS);
        let artist = sanitize_text(&update.artist, MAX_TEXT_CHARS);
        let service = sanitize_service(&update.service);
        let service_name = sanitize_text(&update.service_name, MAX_SERVICE_NAME_CHARS);
        let mut cover_urls = Vec::with_capacity(4);
        let raw_candidates = update
            .cover_url
            .iter()
            .chain(update.cover_urls.iter());
        for raw in raw_candidates {
            if let Some(clean) = sanitize_cover_url(Some(raw.as_str())) {
                if !cover_urls.contains(&clean) {
                    cover_urls.push(clean);
                    if cover_urls.len() >= 4 {
                        break;
                    }
                }
            } else if !raw.trim().is_empty() {
                if let Ok(u) = Url::parse(raw.trim()) {
                    if let Some(host) = u.host_str() {
                        crate::journal::write("obs", &format!("rejected cover host: {host}"));
                    }
                }
            }
        }
        let accent = sanitize_accent(&update.accent);
        let duration_sec = if update.duration_sec.is_finite() && update.duration_sec > 0.0 {
            update.duration_sec.min(MAX_DURATION_SECS)
        } else {
            0.0
        };
        let position_sec = if update.position_sec.is_finite() && update.position_sec >= 0.0 {
            if duration_sec > 0.0 {
                update.position_sec.min(duration_sec)
            } else {
                update.position_sec
            }
        } else {
            0.0
        };
        let playback_rate = if update.playback_rate.is_finite() {
            update.playback_rate.clamp(0.25, 3.0)
        } else {
            1.0
        };
        let playing = update.playing && !title.is_empty();
        let now_ms = unix_now_ms();

        {
            let mut g = self.data.lock().unwrap_or_else(|e| e.into_inner());
            let track_changed = !title.is_empty()
                && (g.track.title != title
                    || g.track.artist != artist
                    || g.track.service != service);
            let cover_changed = g.track.cover_urls != cover_urls;

            if track_changed {
                g.track.track_rev = g.track.track_rev.wrapping_add(1);
            }
            if cover_changed {
                g.track.cover_rev = g.track.cover_rev.wrapping_add(1);
                if g.cover_cache
                    .as_ref()
                    .is_some_and(|c| !cover_urls.iter().any(|u| u == &c.url))
                {
                    g.cover_cache = None;
                }
            }

            g.track.title = title;
            g.track.artist = artist;
            g.track.service = service;
            g.track.service_name = service_name;
            g.track.cover_urls = cover_urls;
            g.track.accent = accent;
            g.track.duration_sec = duration_sec;
            g.track.position_sec = position_sec;
            g.track.playback_rate = playback_rate;
            g.track.playing = playing;
            g.track.updated_at_ms = now_ms;
        }
        self.bump_revision();
    }

    fn serialize_api_state(&self) -> String {
        let g = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let t = &g.track;
        let cover_url = (!t.cover_urls.is_empty())
            .then(|| format!("/cover?v={}-{}", t.cover_nonce, t.cover_rev));
        let (position_sec, updated_at_ms) = if t.playing && t.updated_at_ms > 0 {
            let now_ms = unix_now_ms();
            (live_position_sec(t, now_ms), now_ms)
        } else {
            (t.position_sec, t.updated_at_ms)
        };
        let payload = ApiStatePayload {
            playing: t.playing,
            title: &t.title,
            artist: &t.artist,
            service: &t.service,
            service_name: &t.service_name,
            cover_url,
            accent: &t.accent,
            duration_sec: t.duration_sec,
            position_sec,
            playback_rate: t.playback_rate,
            updated_at_ms,
            track_rev: t.track_rev,
            config: ApiConfigPayload {
                style: &g.config.style,
                display_mode: &g.config.display_mode,
                show_platform: g.config.show_platform,
                show_brand: g.config.show_brand,
                hide_on_pause_sec: g.config.hide_on_pause_sec,
            },
        };
        serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string())
    }

    fn serialize_now_playing_json(&self) -> String {
        let g = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let t = &g.track;
        let pos = live_position_sec(t, unix_now_ms());
        let payload = NowPlayingJsonPayload {
            playing: t.playing,
            title: &t.title,
            artist: &t.artist,
            service: &t.service,
            service_name: &t.service_name,
            position_sec: (pos * 100.0).round() / 100.0,
            duration_sec: t.duration_sec,
        };
        serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string())
    }

    fn format_now_playing_txt(&self) -> String {
        let g = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let t = &g.track;
        if !t.playing || t.title.is_empty() {
            return String::new();
        }
        if t.artist.is_empty() {
            t.title.clone()
        } else {
            format!("{} — {}", t.artist, t.title)
        }
    }

    fn stop_active_sync(&self) {
        let active = {
            let mut g = self.data.lock().unwrap_or_else(|e| e.into_inner());
            g.active.take()
        };
        if let Some(mut srv) = active {
            let _ = srv.sse_stop.send(true);
            if let Some(tx) = srv.accept_stop.take() {
                let _ = tx.send(());
            }
        }
    }
}

/// Thread-safe OBS overlay server state registered with Tauri (`app.manage(...)`).
pub struct ObsOverlayState {
    inner: Arc<Inner>,
}

impl Default for ObsOverlayState {
    fn default() -> Self {
        Self::new()
    }
}

impl ObsOverlayState {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Inner::new()),
        }
    }

    /// Stops the local HTTP listener and closes active SSE clients immediately (safe in `RunEvent::Exit`).
    pub fn shutdown_sync(&self) {
        let was_running = {
            let g = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            g.active.is_some()
        };
        self.inner.stop_active_sync();
        if was_running {
            crate::journal::write("obs", "stopped overlay server on exit");
        }
    }

    /// Returns a snapshot of the current OBS overlay server status (callable from diagnostics/commands).
    pub fn status_snapshot(&self) -> ObsOverlayStatus {
        self.inner.status_snapshot()
    }
}

#[cfg(test)]
type MockCoverLoader = Arc<dyn Fn(&str) -> Option<(Vec<u8>, String)> + Send + Sync>;

#[derive(Clone)]
enum CoverBackend {
    Tauri(AppHandle),
    #[cfg(test)]
    Mock(MockCoverLoader),
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn live_position_sec(t: &ObsTrackSnapshot, now_ms: u64) -> f64 {
    if !t.playing || t.updated_at_ms == 0 {
        return t.position_sec;
    }
    let elapsed = now_ms.saturating_sub(t.updated_at_ms) as f64 / 1000.0;
    let next = t.position_sec + elapsed * t.playback_rate;
    if t.duration_sec > 0.0 {
        next.clamp(0.0, t.duration_sec)
    } else {
        next.max(0.0)
    }
}

fn sanitize_text(raw: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max_chars {
        collapsed
    } else {
        collapsed.chars().take(max_chars).collect()
    }
}

fn sanitize_service(raw: &str) -> String {
    match raw.trim() {
        "vk" | "sc" | "spotify" | "youtube" | "local" => raw.trim().to_string(),
        _ => String::new(),
    }
}

/// Validates `#rrggbb` hex accent color, falling back to `#a855f7`.
pub fn sanitize_accent(raw: &str) -> String {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() == 7
        && bytes[0] == b'#'
        && bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
    {
        trimmed.to_ascii_lowercase()
    } else {
        DEFAULT_ACCENT.to_string()
    }
}

/// Extracts `/local/cover/<64-hex>` path from a local `ytstream` cover URL.
pub fn extract_local_cover_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() > MAX_COVER_URL_LEN || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let rest = trimmed
        .strip_prefix("http://ytstream.localhost")
        .or_else(|| trimmed.strip_prefix("ytstream://localhost"))?;
    let clean_path = rest.split('?').next().unwrap_or(rest);
    let token = clean_path.strip_prefix("/local/cover/")?;
    if token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(clean_path.to_string())
    } else {
        None
    }
}

/// Extra safe artwork CDN suffixes (e.g. VK/Mail/Apple album art mirrors) beyond `proxy::origin_for`.
const EXTRA_ARTWORK_SUFFIXES: &[&str] = &[
    "vk-portal.net",
    "uma.media",
    "imgsmail.ru",
    "mzstatic.com",
];

fn matches_extra_artwork_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    EXTRA_ARTWORK_SUFFIXES.iter().any(|&suffix| {
        lower == suffix || lower.strip_suffix(suffix).is_some_and(|p| p.ends_with('.'))
    })
}

/// Validates that a remote artwork URL is public HTTPS on an approved music platform CDN,
/// blocking SSRF, DNS-rebinding, and arbitrary host fetches.
pub fn is_allowed_remote_cover_url(url: &Url) -> bool {
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    let raw = url.as_str();
    if raw.len() > MAX_COVER_URL_LEN || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    if let Some((_, rest)) = raw.split_once("://") {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        if authority.is_empty() || authority.contains(['@', ':', '\\']) {
            return false;
        }
    } else {
        return false;
    }
    let Some(Host::Domain(domain)) = url.host() else {
        return false;
    };
    if !crate::net_proxy::valid_domain(domain) {
        return false;
    }
    crate::proxy::origin_for(raw).is_some() || matches_extra_artwork_host(domain)
}

fn sanitize_cover_url(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if s.is_empty() || s.len() > MAX_COVER_URL_LEN {
        return None;
    }
    if extract_local_cover_path(s).is_some() {
        return Some(s.to_string());
    }
    if let Some((_, rest)) = s.split_once("://") {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        if authority.is_empty() || authority.contains(['@', ':', '\\']) {
            return None;
        }
    } else {
        return None;
    }
    let parsed = Url::parse(s).ok()?;
    is_allowed_remote_cover_url(&parsed).then(|| s.to_string())
}

fn sanitize_image_content_type(raw: &str) -> Option<String> {
    let mime = raw.split(';').next()?.trim().to_ascii_lowercase();
    let subtype = mime.strip_prefix("image/")?;
    if subtype.is_empty() || subtype.contains("svg") {
        return None;
    }
    if subtype
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'+'))
    {
        Some(mime)
    } else {
        None
    }
}

/// Magic-byte sniffer used only when an artwork CDN sends a generic `application/octet-stream`
/// or omits `Content-Type`. Rejects SVG, HTML, and unknown formats.
pub(crate) fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("image/jpeg");
    }
    if bytes.len() >= 8 && bytes[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some("image/png");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    None
}

async fn fetch_single_cover(cover_url: &str, backend: &CoverBackend) -> Option<(Vec<u8>, String)> {
    match backend {
        #[cfg(test)]
        CoverBackend::Mock(fetcher) => {
            let (bytes, ct) = fetcher(cover_url)?;
            if bytes.is_empty() || bytes.len() > MAX_COVER_CACHE_BYTES {
                return None;
            }
            let safe_ct = sanitize_image_content_type(&ct)
                .or_else(|| sniff_image_mime(&bytes).map(str::to_string))?;
            Some((bytes, safe_ct))
        }
        CoverBackend::Tauri(app) => {
            if let Some(local_path) = extract_local_cover_path(cover_url) {
                let yt = app.state::<crate::youtube::YouTubeState>();
                let resp = yt.streamer().serve_local_cover("GET", &local_path, None);
                if resp.status().as_u16() != 200 {
                    return None;
                }
                let ct_hdr = resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string);
                let body = resp.into_body();
                if body.is_empty() || body.len() > MAX_COVER_CACHE_BYTES {
                    return None;
                }
                let ct = ct_hdr
                    .as_deref()
                    .and_then(sanitize_image_content_type)
                    .or_else(|| sniff_image_mime(&body).map(str::to_string))?;
                return Some((body, ct));
            }

            let initial_origin = crate::proxy::origin_for(cover_url);
            let host_label = Url::parse(cover_url)
                .ok()
                .and_then(|u| u.host_str().map(str::to_string))
                .unwrap_or_else(|| "unknown".into());
            let http = app.state::<crate::http::Http>();
            let ua = http.user_agent();
            let mut resp = match http
                .send_with_validated_redirects(
                    cover_url,
                    MAX_REDIRECT_HOPS,
                    |u| {
                        is_allowed_remote_cover_url(u)
                            && match initial_origin {
                                Some(orig) => {
                                    crate::proxy::origin_for(u.as_str()) == Some(orig)
                                        || u.host_str().is_some_and(matches_extra_artwork_host)
                                }
                                None => true,
                            }
                    },
                    |client, u| {
                        // Never send `image/avif` (breaks OBS Studio CEF builds on VK impg CDN)
                        // and never send `Origin` on plain cover GETs.
                        let mut req = client
                            .get(u.clone())
                            .header(reqwest::header::USER_AGENT, &ua)
                            .header(
                                reqwest::header::ACCEPT,
                                "image/png,image/jpeg,image/webp,*/*",
                            )
                            .timeout(COVER_FETCH_TIMEOUT);
                        if let Some(orig) = initial_origin {
                            let (_, referer) = crate::proxy::headers_for(orig);
                            req = req.header(reqwest::header::REFERER, referer);
                        }
                        req
                    },
                )
                .await
            {
                Ok(r) => r,
                Err(err) => {
                    crate::journal::write("obs", &format!("cover fetch error ({host_label}): {err}"));
                    return None;
                }
            };

            if !resp.status().is_success() {
                crate::journal::write(
                    "obs",
                    &format!("cover HTTP {} ({host_label})", resp.status().as_u16()),
                );
                return None;
            }
            let header_ct = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            if resp
                .content_length()
                .is_some_and(|n| n > MAX_COVER_CACHE_BYTES as u64)
            {
                return None;
            }
            let cap = resp
                .content_length()
                .map_or(0, |n| n.min(MAX_COVER_CACHE_BYTES as u64) as usize);
            let mut buf = Vec::with_capacity(cap);
            while let Some(chunk) = resp.chunk().await.ok()? {
                if buf.len() + chunk.len() > MAX_COVER_CACHE_BYTES {
                    return None;
                }
                buf.extend_from_slice(&chunk);
            }
            if buf.is_empty() {
                return None;
            }
            let ct = header_ct
                .as_deref()
                .and_then(sanitize_image_content_type)
                .or_else(|| sniff_image_mime(&buf).map(str::to_string));
            let Some(ct) = ct else {
                crate::journal::write(
                    "obs",
                    &format!(
                        "cover unsupported content-type ({host_label}): {}",
                        header_ct.as_deref().unwrap_or("none")
                    ),
                );
                return None;
            };
            Some((buf, ct))
        }
    }
}

async fn resolve_cover(inner: &Arc<Inner>, backend: &CoverBackend) -> Option<(Arc<Vec<u8>>, String)> {
    let cover_urls = {
        let g = inner.data.lock().unwrap_or_else(|e| e.into_inner());
        if g.track.cover_urls.is_empty() {
            return None;
        }
        if let Some(ref cached) = g.cover_cache {
            if g.track.cover_urls.iter().any(|u| u == &cached.url) {
                return Some((Arc::clone(&cached.bytes), cached.content_type.clone()));
            }
        }
        g.track.cover_urls.clone()
    };

    for candidate in &cover_urls {
        if let Some((bytes, ct)) = fetch_single_cover(candidate, backend).await {
            let arc = Arc::new(bytes);
            let mut g = inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if g.track.cover_urls.iter().any(|u| u == candidate) {
                g.cover_cache = Some(CachedCover {
                    url: candidate.clone(),
                    bytes: Arc::clone(&arc),
                    content_type: ct.clone(),
                });
            }
            return Some((arc, ct));
        }
    }
    None
}

async fn start_server_on(
    inner: Arc<Inner>,
    addr: SocketAddr,
    backend: CoverBackend,
) -> Result<(SocketAddr, tokio::task::JoinHandle<()>), std::io::Error> {
    let listener = TcpListener::bind(addr).await?;
    let bound_addr = listener.local_addr()?;
    let (accept_tx, mut accept_rx) = oneshot::channel::<()>();
    let (sse_stop_tx, sse_stop_rx) = watch::channel(false);

    {
        let mut g = inner.data.lock().unwrap_or_else(|e| e.into_inner());
        g.active = Some(ActiveShutdown {
            port: bound_addr.port(),
            accept_stop: Some(accept_tx),
            sse_stop: sse_stop_tx.clone(),
        });
        g.last_error = None;
    }

    let sse_slots = Arc::new(Semaphore::new(MAX_SSE_CLIENTS));
    let conn_slots = Arc::new(Semaphore::new(64));

    let handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut accept_rx => {
                    break;
                }
                accepted = listener.accept() => {
                    match accepted {
                        Ok((stream, _peer)) => {
                            let Ok(conn_permit) = Arc::clone(&conn_slots).try_acquire_owned() else {
                                drop(stream);
                                continue;
                            };
                            let inner_c = Arc::clone(&inner);
                            let backend_c = backend.clone();
                            let stop_c = sse_stop_rx.clone();
                            let sse_slots_c = Arc::clone(&sse_slots);
                            tokio::spawn(async move {
                                let _conn_permit = conn_permit;
                                handle_connection(stream, inner_c, backend_c, stop_c, sse_slots_c).await;
                            });
                        }
                        Err(_) => {
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    }
                }
            }
        }
        let _ = sse_stop_tx.send(true);
    });

    Ok((bound_addr, handle))
}

async fn read_request_line(stream: &mut TcpStream) -> Option<(String, String)> {
    let mut buf = Vec::with_capacity(512);
    let mut chunk = [0u8; 512];
    let read_res = timeout(HTTP_READ_TIMEOUT, async {
        loop {
            let n = stream.read(&mut chunk).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n")
                || buf.windows(2).any(|w| w == b"\n\n")
            {
                return Some(());
            }
            if buf.len() >= MAX_HTTP_HEADER_BYTES {
                return None;
            }
        }
    })
    .await
    .ok()
    .flatten();
    read_res?;

    let first_line_end = buf.iter().position(|&b| b == b'\n')?;
    let line = std::str::from_utf8(&buf[..first_line_end])
        .ok()?
        .trim_end_matches('\r');
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    let version = parts.next()?;
    if !version.starts_with("HTTP/1.") {
        return None;
    }
    Some((method, target))
}

const HTTP_WRITE_TIMEOUT: Duration = Duration::from_secs(5);

async fn write_bounded(stream: &mut TcpStream, bytes: &[u8]) -> bool {
    matches!(timeout(HTTP_WRITE_TIMEOUT, stream.write_all(bytes)).await, Ok(Ok(())))
}

async fn flush_bounded(stream: &mut TcpStream) -> bool {
    matches!(timeout(HTTP_WRITE_TIMEOUT, stream.flush()).await, Ok(Ok(())))
}

async fn write_sse_chunk(
    stream: &mut TcpStream,
    bytes: &[u8],
    stop_rx: &mut watch::Receiver<bool>,
) -> bool {
    tokio::select! {
        ok = async { write_bounded(stream, bytes).await && flush_bounded(stream).await } => ok,
        _ = stop_rx.changed() => false,
    }
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
    head_only: bool,
) {
    let mut header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        header.push_str(k);
        header.push_str(": ");
        header.push_str(v);
        header.push_str("\r\n");
    }
    header.push_str("\r\n");
    if !write_bounded(stream, header.as_bytes()).await {
        return;
    }
    if !head_only && !body.is_empty() && !write_bounded(stream, body).await {
        return;
    }
    let _ = flush_bounded(stream).await;
}

async fn handle_sse(
    mut stream: TcpStream,
    inner: Arc<Inner>,
    mut stop_rx: watch::Receiver<bool>,
    sse_slots: Arc<Semaphore>,
) {
    let Ok(_permit) = sse_slots.try_acquire_owned() else {
        write_http_response(
            &mut stream,
            "503 Service Unavailable",
            "text/plain; charset=utf-8",
            &[("Retry-After", "5"), ("Cache-Control", "no-store")],
            b"Too many overlay clients",
            false,
        )
        .await;
        return;
    };

    let headers = concat!(
        "HTTP/1.1 200 OK\r\n",
        "Content-Type: text/event-stream; charset=utf-8\r\n",
        "Cache-Control: no-cache\r\n",
        "Connection: keep-alive\r\n",
        "X-Accel-Buffering: no\r\n",
        "X-Content-Type-Options: nosniff\r\n",
        "Access-Control-Allow-Origin: *\r\n\r\n"
    );
    if !write_sse_chunk(&mut stream, headers.as_bytes(), &mut stop_rx).await {
        return;
    }

    let mut state_rx = inner.state_tx.subscribe();
    let initial = format!("data: {}\n\n", inner.serialize_api_state());
    if !write_sse_chunk(&mut stream, initial.as_bytes(), &mut stop_rx).await {
        return;
    }

    let mut ping = interval(SSE_PING_INTERVAL);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    // Consume the immediate first tick so we wait a full interval before sending `: ping`.
    ping.tick().await;

    loop {
        if *stop_rx.borrow() {
            break;
        }
        tokio::select! {
            res = state_rx.changed() => {
                if res.is_err() {
                    break;
                }
                let frame = format!("data: {}\n\n", inner.serialize_api_state());
                if !write_sse_chunk(&mut stream, frame.as_bytes(), &mut stop_rx).await {
                    break;
                }
            }
            _ = ping.tick() => {
                if !write_sse_chunk(&mut stream, b": ping\n\n", &mut stop_rx).await {
                    break;
                }
            }
            _ = stop_rx.changed() => {
                break;
            }
        }
    }
}

async fn handle_connection(
    mut stream: TcpStream,
    inner: Arc<Inner>,
    backend: CoverBackend,
    stop_rx: watch::Receiver<bool>,
    sse_slots: Arc<Semaphore>,
) {
    let Some((method, target)) = read_request_line(&mut stream).await else {
        return;
    };

    if method == "OPTIONS" {
        write_http_response(
            &mut stream,
            "204 No Content",
            "text/plain; charset=utf-8",
            &[
                ("Access-Control-Allow-Origin", "*"),
                ("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS"),
                ("Cache-Control", "no-store"),
            ],
            b"",
            true,
        )
        .await;
        return;
    }

    let head_only = method == "HEAD";
    if method != "GET" && !head_only {
        write_http_response(
            &mut stream,
            "405 Method Not Allowed",
            "text/plain; charset=utf-8",
            &[("Allow", "GET, HEAD, OPTIONS"), ("Cache-Control", "no-store")],
            b"Method Not Allowed",
            false,
        )
        .await;
        return;
    }

    let path = target.split('?').next().unwrap_or(target.as_str());

    match path {
        "/" | "/overlay" => {
            write_http_response(
                &mut stream,
                "200 OK",
                "text/html; charset=utf-8",
                &[
                    ("Cache-Control", "no-store"),
                    ("Content-Security-Policy", OVERLAY_CSP),
                ],
                OVERLAY_HTML.as_bytes(),
                head_only,
            )
            .await;
        }
        "/api/state" => {
            let body = inner.serialize_api_state();
            write_http_response(
                &mut stream,
                "200 OK",
                "application/json; charset=utf-8",
                &[
                    ("Cache-Control", "no-store"),
                    ("Access-Control-Allow-Origin", "*"),
                ],
                body.as_bytes(),
                head_only,
            )
            .await;
        }
        "/api/events" if !head_only => {
            handle_sse(stream, inner, stop_rx, sse_slots).await;
        }
        "/api/events" => {
            write_http_response(
                &mut stream,
                "200 OK",
                "text/event-stream; charset=utf-8",
                &[
                    ("Cache-Control", "no-cache"),
                    ("Access-Control-Allow-Origin", "*"),
                ],
                b"",
                true,
            )
            .await;
        }
        "/cover" => {
            if let Some((bytes, content_type)) = resolve_cover(&inner, &backend).await {
                write_http_response(
                    &mut stream,
                    "200 OK",
                    &content_type,
                    &[
                        ("Cache-Control", "no-store"),
                        ("Access-Control-Allow-Origin", "*"),
                    ],
                    &bytes,
                    head_only,
                )
                .await;
            } else {
                write_http_response(
                    &mut stream,
                    "404 Not Found",
                    "text/plain; charset=utf-8",
                    &[("Cache-Control", "no-store")],
                    b"No cover",
                    head_only,
                )
                .await;
            }
        }
        "/now-playing.json" => {
            let body = inner.serialize_now_playing_json();
            write_http_response(
                &mut stream,
                "200 OK",
                "application/json; charset=utf-8",
                &[
                    ("Cache-Control", "no-store"),
                    ("Access-Control-Allow-Origin", "*"),
                ],
                body.as_bytes(),
                head_only,
            )
            .await;
        }
        "/now-playing.txt" => {
            let body = inner.format_now_playing_txt();
            write_http_response(
                &mut stream,
                "200 OK",
                "text/plain; charset=utf-8",
                &[
                    ("Cache-Control", "no-store"),
                    ("Access-Control-Allow-Origin", "*"),
                ],
                body.as_bytes(),
                head_only,
            )
            .await;
        }
        _ => {
            write_http_response(
                &mut stream,
                "404 Not Found",
                "text/plain; charset=utf-8",
                &[("Cache-Control", "no-store")],
                b"Not Found",
                head_only,
            )
            .await;
        }
    }
}

async fn stop_and_join(inner: &Arc<Inner>, handle_slot: &mut Option<tokio::task::JoinHandle<()>>) {
    inner.stop_active_sync();
    if let Some(handle) = handle_slot.take() {
        let _ = timeout(Duration::from_millis(500), handle).await;
    }
}

#[tauri::command]
pub async fn obs_overlay_configure(
    window: tauri::Webview,
    app: AppHandle,
    state: State<'_, ObsOverlayState>,
    config: ObsOverlayConfig,
) -> Result<ObsOverlayStatus, String> {
    if window.label() != "main" {
        return Err("Команда доступна только в главном окне".into());
    }
    let clean = config.sanitized();
    let inner = Arc::clone(&state.inner);
    let mut handle_slot = inner.lifecycle_lock.lock().await;

    let current_running_port = {
        let mut g = inner.data.lock().unwrap_or_else(|e| e.into_inner());
        g.config = clean.clone();
        if !clean.enabled {
            g.last_error = None;
        }
        g.active.as_ref().map(|a| a.port)
    };

    if !clean.enabled {
        if current_running_port.is_some() {
            stop_and_join(&inner, &mut handle_slot).await;
            crate::journal::write("obs", "stopped overlay server");
        }
        return Ok(inner.status_snapshot());
    }

    if current_running_port == Some(clean.port) {
        inner.bump_revision();
        return Ok(inner.status_snapshot());
    }

    if current_running_port.is_some() {
        stop_and_join(&inner, &mut handle_slot).await;
        crate::journal::write("obs", "restarting overlay server on new port");
    }

    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), clean.port);
    match start_server_on(Arc::clone(&inner), addr, CoverBackend::Tauri(app)).await {
        Ok((bound, handle)) => {
            *handle_slot = Some(handle);
            crate::journal::write(
                "obs",
                &format!("overlay server listening on http://{bound}/overlay"),
            );
            inner.bump_revision();
        }
        Err(err) => {
            let msg = if err.kind() == std::io::ErrorKind::AddrInUse {
                format!("Порт {} уже занят другой программой", clean.port)
            } else {
                format!("Не удалось запустить сервер на порту {}: {err}", clean.port)
            };
            {
                let mut g = inner.data.lock().unwrap_or_else(|e| e.into_inner());
                g.last_error = Some(msg);
            }
            crate::journal::write("obs", &format!("bind failed on 127.0.0.1:{}: {err}", clean.port));
        }
    }

    Ok(inner.status_snapshot())
}

#[tauri::command]
pub fn obs_overlay_update(
    window: tauri::Webview,
    state: State<'_, ObsOverlayState>,
    update: ObsTrackUpdate,
) {
    if window.label() != "main" {
        return;
    }
    state.inner.apply_track_update(update);
}

#[tauri::command]
pub fn obs_overlay_status(
    window: tauri::Webview,
    state: State<'_, ObsOverlayState>,
) -> Result<ObsOverlayStatus, String> {
    if window.label() != "main" {
        return Err("Команда доступна только в главном окне".into());
    }
    Ok(state.status_snapshot())
}

const OVERLAY_HTML: &str = r##"<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Alcyrel OBS Overlay</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    background: transparent !important;
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    font-family: 'Inter', 'Segoe UI Variable Display', 'Segoe UI', -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
    user-select: none;
  }

  :root {
    --accent: #a855f7;
    --accent-rgb: 168, 85, 247;
    --ease: cubic-bezier(0.22, 1, 0.36, 1);
    --u: clamp(8px, min(calc(100vw / 28.75), calc(100vh / 6.875)), 96px);
  }

  .stage {
    width: 100%;
    height: 100%;
    font-size: var(--u);
    padding: 0.625em 0.75em;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .stage[data-style="card"] {
    --u: clamp(8px, min(calc(100vw / 30), calc(100vh / 8.5)), 96px);
  }

  .stage[data-style="minimal"] {
    --u: clamp(8px, min(calc(100vw / 28.75), calc(100vh / 6)), 96px);
  }

  .widget {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.875em;
    width: 100%;
    max-width: 28.5em;
    color: #fff;
    opacity: 0;
    transform: translateY(0.75em) scale(0.965);
    transition:
      opacity 360ms var(--ease),
      transform 420ms var(--ease),
      border-color 320ms ease,
      box-shadow 320ms ease;
    will-change: opacity, transform;
  }

  .widget.is-visible {
    opacity: 1;
    transform: translateY(0) scale(1);
  }

  /* ── Style 1: Island (dark glass capsule, 1:1 with Settings preview) ── */
  .widget[data-style="island"] {
    padding: 0.6875em 1em 0.9375em 0.75em;
    border-radius: 1.625em;
    background:
      radial-gradient(115% 160% at 8% 0%, rgba(var(--accent-rgb), 0.28), transparent 58%),
      linear-gradient(145deg, rgba(16, 14, 26, 0.92), rgba(10, 9, 17, 0.94));
    border: max(1px, 0.0625em) solid rgba(var(--accent-rgb), 0.30);
    box-shadow:
      0 0.875em 2em rgba(0, 0, 0, 0.50),
      0 0.125em 0.625em rgba(0, 0, 0, 0.34),
      inset 0 max(1px, 0.0625em) 0 rgba(255, 255, 255, 0.12);
    overflow: hidden;
  }

  /* ── Style 2: Studio Card (1:1 with Settings preview) ───────────────── */
  .widget[data-style="card"] {
    max-width: 29.5em;
    padding: 0.875em 1em;
    gap: 0.9375em;
    border-radius: 1.25em;
    background:
      radial-gradient(110% 150% at 0% 0%, rgba(var(--accent-rgb), 0.30), transparent 56%),
      linear-gradient(155deg, rgba(18, 16, 29, 0.94), rgba(10, 10, 18, 0.96));
    border: max(1px, 0.0625em) solid rgba(255, 255, 255, 0.11);
    box-shadow:
      0 1em 2.25em rgba(0, 0, 0, 0.54),
      0 0 0 max(1px, 0.0625em) rgba(var(--accent-rgb), 0.18),
      inset 0 max(1px, 0.0625em) 0 rgba(255, 255, 255, 0.13);
    overflow: hidden;
  }

  /* ── Style 3: Minimal (frameless over gameplay) ─────────────────────── */
  .widget[data-style="minimal"] {
    padding: 0.375em 0.25em;
    gap: 0.8125em;
    background: transparent;
    border: none;
    box-shadow: none;
    overflow: visible;
  }

  /* ── Cover artwork ──────────────────────────────────────────────────── */
  .cover {
    position: relative;
    flex: none;
    width: 3.375em;
    height: 3.375em;
    border-radius: 0.875em;
    overflow: hidden;
    background: linear-gradient(135deg, rgba(var(--accent-rgb), 0.45), rgba(22, 20, 36, 0.94));
    box-shadow:
      0 0.375em 1.125em rgba(0, 0, 0, 0.44),
      0 0 1.125em rgba(var(--accent-rgb), 0.24),
      inset 0 0 0 max(1px, 0.0625em) rgba(255, 255, 255, 0.14);
  }

  .widget[data-style="card"] .cover {
    width: 4.25em;
    height: 4.25em;
    border-radius: 0.875em;
  }

  .widget[data-style="minimal"] .cover {
    width: 3.25em;
    height: 3.25em;
    border-radius: 0.8125em;
    box-shadow:
      0 0.5em 1.375em rgba(0, 0, 0, 0.72),
      0 0 1.375em rgba(var(--accent-rgb), 0.36),
      inset 0 0 0 max(1px, 0.0625em) rgba(255, 255, 255, 0.22);
  }

  .cover img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    opacity: 0;
    transition: opacity 240ms ease;
  }

  .cover img.loaded {
    opacity: 1;
  }

  .cover-fallback {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: rgba(255, 255, 255, 0.84);
  }

  .cover-fallback svg {
    width: 1.375em;
    height: 1.375em;
  }

  /* ── Main column ────────────────────────────────────────────────────── */
  .body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.125em;
  }

  .widget[data-style="card"] .body {
    gap: 0.25em;
  }

  .meta-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5em;
    margin-bottom: 0.0625em;
  }

  .meta-row[hidden] {
    display: none;
  }

  .meta-left {
    display: flex;
    align-items: center;
    gap: 0.375em;
    min-width: 0;
  }

  .meta-right {
    display: flex;
    align-items: center;
    gap: 0.4375em;
    flex: none;
  }

  /* ── Platform badge ─────────────────────────────────────────────────── */
  .platform {
    display: inline-flex;
    align-items: center;
    gap: 0.3125em;
    height: 1.1875em;
    padding: 0 0.4375em 0 0.3125em;
    border-radius: 999px;
    font-size: 0.65625em;
    font-weight: 600;
    letter-spacing: 0.01em;
    color: rgba(246, 247, 255, 0.94);
    background: rgba(255, 255, 255, 0.09);
    border: max(1px, 0.0625em) solid rgba(255, 255, 255, 0.12);
    white-space: nowrap;
  }

  .platform[hidden] {
    display: none;
  }

  .widget[data-style="minimal"] .platform {
    background: rgba(12, 11, 20, 0.76);
    border-color: rgba(255, 255, 255, 0.16);
    box-shadow: 0 0.125em 0.625em rgba(0, 0, 0, 0.55);
  }

  .platform-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.15em;
    height: 1.15em;
    flex: none;
  }

  .platform-icon svg {
    display: none;
    width: 100%;
    height: 100%;
  }

  .platform[data-service="vk"] .ico-vk,
  .platform[data-service="sc"] .ico-sc,
  .platform[data-service="spotify"] .ico-spotify,
  .platform[data-service="youtube"] .ico-youtube,
  .platform[data-service="local"] .ico-local {
    display: block;
  }

  .platform[data-service="vk"] { background: rgba(0, 119, 255, 0.20); border-color: rgba(64, 150, 255, 0.36); }
  .platform[data-service="sc"] { background: rgba(255, 85, 0, 0.20); border-color: rgba(255, 115, 50, 0.36); }
  .platform[data-service="spotify"] { background: rgba(30, 215, 96, 0.18); border-color: rgba(30, 215, 96, 0.36); }
  .platform[data-service="youtube"] { background: rgba(255, 0, 51, 0.20); border-color: rgba(255, 68, 102, 0.36); }
  .platform[data-service="local"] { background: rgba(168, 85, 247, 0.20); border-color: rgba(192, 132, 252, 0.38); }

  /* ── Brand emblem (Alcyrel split-triangle SVG mark) ─────────────────── */
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 0.25em;
    opacity: 0.82;
    font-size: 0.625em;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: rgba(235, 230, 255, 0.85);
    white-space: nowrap;
  }

  .brand svg {
    width: 1.3em;
    height: 1.3em;
    flex: none;
  }

  .brand[hidden] {
    display: none;
  }

  .widget[data-style="minimal"] .brand {
    filter: drop-shadow(0 0.0625em 0.25em rgba(0, 0, 0, 0.85));
  }

  /* ── Title & Artist with automatic marquee ──────────────────────────── */
  .marquee {
    position: relative;
    overflow: hidden;
    white-space: nowrap;
    width: 100%;
  }

  .marquee.is-scrolling {
    -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 0.625em, #000 calc(100% - 0.875em), transparent 100%);
    mask-image: linear-gradient(90deg, transparent 0, #000 0.625em, #000 calc(100% - 0.875em), transparent 100%);
  }

  .marquee-track {
    display: inline-flex;
    align-items: baseline;
    will-change: transform;
  }

  .marquee.is-scrolling .marquee-track {
    animation: obs-marquee var(--dur, 12s) linear infinite;
  }

  .marquee-dup {
    display: none;
    padding-left: 2.25em;
  }

  .marquee.is-scrolling .marquee-dup {
    display: inline;
  }

  @keyframes obs-marquee {
    0%, 14% { transform: translateX(0); }
    88%, 100% { transform: translateX(var(--shift, 0px)); }
  }

  .title-box {
    font-size: 0.90625em;
    font-weight: 700;
    line-height: 1.28;
    letter-spacing: -0.015em;
    color: #ffffff;
  }

  .widget[data-style="card"] .title-box {
    font-size: 0.96875em;
  }

  .artist-box {
    font-size: 0.78125em;
    font-weight: 500;
    line-height: 1.3;
    color: rgba(226, 229, 245, 0.72);
  }

  .widget[data-style="card"] .artist-box {
    font-size: 0.8125em;
  }

  .widget[data-style="minimal"] .title-box {
    text-shadow: 0 0.125em 0.625em rgba(0, 0, 0, 0.92), 0 0.0625em 0.125em rgba(0, 0, 0, 0.95);
  }

  .widget[data-style="minimal"] .artist-box {
    color: rgba(242, 244, 255, 0.88);
    text-shadow: 0 0.125em 0.5em rgba(0, 0, 0, 0.92), 0 0.0625em 0.125em rgba(0, 0, 0, 0.95);
  }

  /* ── Equalizer bars ─────────────────────────────────────────────────── */
  .eq {
    display: inline-flex;
    align-items: flex-end;
    gap: 0.15625em;
    height: 1em;
    flex: none;
  }

  .eq i {
    display: block;
    width: 0.1875em;
    height: 100%;
    border-radius: 0.125em;
    background: var(--accent);
    box-shadow: 0 0 0.5em rgba(var(--accent-rgb), 0.55);
    transform-origin: bottom;
    transform: scaleY(0.24);
    transition: transform 240ms ease;
  }

  .widget.is-playing .eq i {
    animation: obs-eq 880ms ease-in-out infinite alternate;
  }

  .widget.is-playing .eq i:nth-child(2) {
    animation-duration: 660ms;
    animation-delay: -320ms;
  }

  .widget.is-playing .eq i:nth-child(3) {
    animation-duration: 1020ms;
    animation-delay: -560ms;
  }

  @keyframes obs-eq {
    0% { transform: scaleY(0.22); }
    50% { transform: scaleY(1); }
    100% { transform: scaleY(0.42); }
  }

  .side-eq {
    display: flex;
    align-items: center;
    flex: none;
  }

  .widget[data-style="card"] .side-eq {
    display: none;
  }

  .card-eq {
    display: none;
  }

  .widget[data-style="card"] .card-eq {
    display: inline-flex;
    height: 0.8125em;
  }

  /* ── Progress rail ──────────────────────────────────────────────────── */
  .island-progress {
    position: absolute;
    left: 1em;
    right: 1em;
    bottom: 0;
    height: 0.1875em;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.12);
    overflow: hidden;
  }

  .island-progress > i,
  .inline-progress-bar > i {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: inherit;
    background: linear-gradient(90deg, rgba(var(--accent-rgb), 0.78), var(--accent));
    box-shadow: 0 0 0.625em rgba(var(--accent-rgb), 0.72);
    transform-origin: left center;
    transform: scaleX(0);
    will-change: transform;
  }

  .widget[data-style="card"] .island-progress,
  .widget[data-style="minimal"] .island-progress {
    display: none;
  }

  .inline-progress {
    display: none;
    align-items: center;
    gap: 0.5em;
    margin-top: 0.25em;
  }

  .widget[data-style="card"] .inline-progress,
  .widget[data-style="minimal"] .inline-progress {
    display: flex;
  }

  .inline-progress-bar {
    flex: 1;
    height: 0.25em;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.14);
    overflow: hidden;
  }

  .widget[data-style="minimal"] .inline-progress-bar {
    height: 0.1875em;
    background: rgba(255, 255, 255, 0.24);
    box-shadow: 0 0.125em 0.5em rgba(0, 0, 0, 0.65);
  }

  .time-label {
    display: none;
    flex: none;
    font-size: 0.6875em;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    color: rgba(226, 229, 245, 0.68);
  }

  .widget[data-style="card"] .time-label {
    display: inline-block;
  }

  .widget.no-duration .island-progress,
  .widget.no-duration .inline-progress-bar {
    opacity: 0.35;
  }
</style>
</head>
<body>
<div id="stage" class="stage" data-style="island">
  <div id="widget" class="widget" data-style="island">
    <div class="cover">
      <div class="cover-fallback" aria-hidden="true">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
          <path d="M18.9 3.6v11.6a2.9 2.9 0 1 1-2-2.8V8.2l-7.5 1.6v8a2.9 2.9 0 1 1-2-2.8V6.5c0-.6.4-1.1 1-1.2l9.1-2c.8-.2 1.4.4 1.4 1.1z"/>
        </svg>
      </div>
      <img id="coverImg" alt="" decoding="async">
    </div>

    <div class="body">
      <div id="metaRow" class="meta-row">
        <div class="meta-left">
          <span id="platformBadge" class="platform" data-service="" hidden>
            <span class="platform-icon" aria-hidden="true">
              <svg class="ico-vk" viewBox="0 0 24 24"><path fill="#4d9dff" d="M6.79 7.3H4.05c.13 6.24 3.25 9.99 8.72 9.99h.31v-3.57c2.01.2 3.53 1.67 4.14 3.57h2.84c-.78-2.84-2.83-4.41-4.11-5.01 1.28-.74 3.08-2.54 3.51-4.98h-2.58c-.56 1.98-2.22 3.78-3.8 3.95V7.3H10.5v6.92c-1.6-.4-3.62-2.34-3.71-6.92Z"/></svg>
              <svg class="ico-sc" viewBox="0 0 24 24"><path fill="#ff6a1a" d="M23.999 14.165c-.052 1.796-1.612 3.169-3.4 3.169h-8.18a.68.68 0 0 1-.675-.683V7.862a.747.747 0 0 1 .452-.724s.75-.513 2.333-.513a5.364 5.364 0 0 1 2.763.755 5.433 5.433 0 0 1 2.57 3.54c.282-.08.574-.121.868-.12.884 0 1.73.358 2.347.992s.948 1.49.922 2.373ZM10.721 8.421c.247 2.98.427 5.697 0 8.672a.264.264 0 0 1-.53 0c-.395-2.946-.22-5.718 0-8.672a.264.264 0 0 1 .53 0ZM9.072 9.448c.285 2.659.37 4.986-.006 7.655a.277.277 0 0 1-.55 0c-.331-2.63-.256-5.02 0-7.655a.277.277 0 0 1 .556 0Zm-1.663-.257c.27 2.726.39 5.171 0 7.904a.266.266 0 0 1-.532 0c-.38-2.69-.257-5.21 0-7.904a.266.266 0 0 1 .532 0Zm-1.647.77a26.108 26.108 0 0 1-.008 7.147.272.272 0 0 1-.542 0 27.955 27.955 0 0 1 0-7.147.275.275 0 0 1 .55 0Z"/></svg>
              <svg class="ico-spotify" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10.5" fill="#1ed760"/><g fill="none" stroke="#0d1110" stroke-linecap="round"><path d="M6.4 9.5c3.8-1.3 7.8-1 11.4 1" stroke-width="1.9"/><path d="M7.2 12.6c3.2-.9 6.3-.6 9.4 1" stroke-width="1.7"/><path d="M8 15.5c2.6-.6 5.2-.4 7.7.9" stroke-width="1.5"/></g></svg>
              <svg class="ico-youtube" viewBox="0 0 24 24"><rect x="2" y="5" width="20" height="14" rx="4" fill="#ff0033"/><path d="M10 9.1v5.8l5.1-2.9L10 9.1Z" fill="#fff"/></svg>
              <svg class="ico-local" viewBox="0 0 24 24"><path fill="#c084fc" d="M18.9 3.6v11.6a2.9 2.9 0 1 1-2-2.8V8.2l-7.5 1.6v8a2.9 2.9 0 1 1-2-2.8V6.5c0-.6.4-1.1 1-1.2l9.1-2c.8-.2 1.4.4 1.4 1.1z"/></svg>
            </span>
            <span id="platformText"></span>
          </span>
        </div>
        <div class="meta-right">
          <span id="brandMark" class="brand" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
              <defs>
                <linearGradient id="alcyrelGrad" x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0%" stop-color="#c084fc"/>
                  <stop offset="100%" stop-color="#7c3aed"/>
                </linearGradient>
              </defs>
              <path d="M7.4 3.4L19.6 10.6L7.4 13.4Z" fill="url(#alcyrelGrad)"/>
              <path d="M4.6 15.2L20.4 11.8L4.6 20.8Z" fill="url(#alcyrelGrad)"/>
            </svg>
            <span>Alcyrel</span>
          </span>
          <span class="eq card-eq" aria-hidden="true"><i></i><i></i><i></i></span>
        </div>
      </div>

      <div id="titleBox" class="marquee title-box">
        <div class="marquee-track">
          <span id="titleText"></span>
          <span id="titleDup" class="marquee-dup" aria-hidden="true"></span>
        </div>
      </div>

      <div id="artistBox" class="marquee artist-box">
        <div class="marquee-track">
          <span id="artistText"></span>
          <span id="artistDup" class="marquee-dup" aria-hidden="true"></span>
        </div>
      </div>

      <div class="inline-progress">
        <div class="inline-progress-bar"><i id="inlineFill"></i></div>
        <span id="timeLabel" class="time-label">0:00 / 0:00</span>
      </div>
    </div>

    <div class="side-eq">
      <span class="eq" aria-hidden="true"><i></i><i></i><i></i></span>
    </div>

    <div class="island-progress"><i id="islandFill"></i></div>
  </div>
</div>

<script>
(() => {
  const stage = document.getElementById('stage');
  const widget = document.getElementById('widget');
  const coverImg = document.getElementById('coverImg');
  const metaRow = document.getElementById('metaRow');
  const platformBadge = document.getElementById('platformBadge');
  const platformText = document.getElementById('platformText');
  const brandMark = document.getElementById('brandMark');
  const titleBox = document.getElementById('titleBox');
  const titleText = document.getElementById('titleText');
  const titleDup = document.getElementById('titleDup');
  const artistBox = document.getElementById('artistBox');
  const artistText = document.getElementById('artistText');
  const artistDup = document.getElementById('artistDup');
  const islandFill = document.getElementById('islandFill');
  const inlineFill = document.getElementById('inlineFill');
  const timeLabel = document.getElementById('timeLabel');

  const VALID_STYLES = new Set(['island', 'card', 'minimal']);
  const VALID_SERVICES = new Set(['vk', 'sc', 'spotify', 'youtube', 'local']);
  const HEX_RE = /^#[0-9a-f]{6}$/i;
  const queryStyleRaw = new URLSearchParams(location.search).get('style');
  const queryStyle = queryStyleRaw && VALID_STYLES.has(queryStyleRaw) ? queryStyleRaw : null;

  let state = null;
  let anchorPos = 0;
  let anchorPerf = performance.now();
  let lastTrackRev = -1;
  let lastPlaying = false;
  let lastHideSec = -1;
  let lastCoverUrl = null;
  let coverRetries = 0;
  let coverRetryTimer = null;
  let hideTimer = null;
  let rafId = 0;
  let isVisible = false;

  function clearCoverRetry() {
    if (coverRetryTimer !== null) {
      clearTimeout(coverRetryTimer);
      coverRetryTimer = null;
    }
  }

  coverImg.addEventListener('load', () => {
    clearCoverRetry();
    if (coverImg.naturalWidth > 0) coverImg.classList.add('loaded');
  });
  coverImg.addEventListener('error', () => {
    coverImg.classList.remove('loaded');
    if (lastCoverUrl && coverRetries < 2) {
      coverRetries += 1;
      const targetUrl = lastCoverUrl;
      const attempt = coverRetries;
      clearCoverRetry();
      coverRetryTimer = setTimeout(() => {
        coverRetryTimer = null;
        if (lastCoverUrl === targetUrl) {
          coverImg.src = targetUrl + '&r=' + attempt;
        }
      }, 1200 * attempt);
    }
  });

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const rs = r < 10 ? '0' + r : String(r);
    if (h > 0) {
      const ms = m < 10 ? '0' + m : String(m);
      return h + ':' + ms + ':' + rs;
    }
    return m + ':' + rs;
  }

  function applyAccent(raw) {
    const hex = typeof raw === 'string' && HEX_RE.test(raw) ? raw : '#a855f7';
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    document.documentElement.style.setProperty('--accent', hex);
    document.documentElement.style.setProperty('--accent-rgb', r + ', ' + g + ', ' + b);
  }

  function updateMarquee(box, textEl, dupEl, value) {
    const prev = textEl.textContent;
    if (prev !== value) {
      textEl.textContent = value;
    }
    box.classList.remove('is-scrolling');
    dupEl.textContent = '';
    if (!value) return;
    const overflow = textEl.scrollWidth - box.clientWidth;
    if (overflow > 4) {
      const gapPx = parseFloat(getComputedStyle(box).fontSize || '16') * 2.25;
      const shift = textEl.scrollWidth + gapPx;
      const dur = Math.max(7.5, shift / Math.max(24, gapPx));
      box.style.setProperty('--shift', '-' + shift + 'px');
      box.style.setProperty('--dur', dur.toFixed(2) + 's');
      dupEl.textContent = value;
      box.classList.add('is-scrolling');
    }
  }

  function clearHideTimer() {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function setVisible(next) {
    isVisible = next;
    widget.classList.toggle('is-visible', next);
    syncRaf();
  }

  function currentLivePos() {
    if (!state) return 0;
    const rate = Number.isFinite(state.playbackRate) ? Math.min(3, Math.max(0.25, state.playbackRate)) : 1;
    const extra = state.playing ? Math.max(0, (performance.now() - anchorPerf) / 1000) * rate : 0;
    const dur = Number.isFinite(state.durationSec) && state.durationSec > 0 ? state.durationSec : 0;
    const pos = Math.max(0, anchorPos + extra);
    return dur > 0 ? Math.min(dur, pos) : pos;
  }

  function renderProgress() {
    if (!state) return;
    const dur = Number.isFinite(state.durationSec) && state.durationSec > 0 ? state.durationSec : 0;
    const pos = currentLivePos();
    const frac = dur > 0 ? Math.min(1, Math.max(0, pos / dur)) : 0;
    const transform = 'scaleX(' + frac.toFixed(4) + ')';
    islandFill.style.transform = transform;
    inlineFill.style.transform = transform;
    timeLabel.textContent = dur > 0 ? formatTime(pos) + ' / ' + formatTime(dur) : (state.playing ? 'LIVE' : '0:00');
  }

  function tick() {
    rafId = 0;
    if (!state || !state.playing || !isVisible) return;
    renderProgress();
    rafId = requestAnimationFrame(tick);
  }

  function syncRaf() {
    if (state && state.playing && isVisible) {
      if (!rafId) rafId = requestAnimationFrame(tick);
    } else if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function applyState(next) {
    if (!next || typeof next !== 'object') return;
    const cfg = next.config && typeof next.config === 'object' ? next.config : {};
    const style = queryStyle || (VALID_STYLES.has(cfg.style) ? cfg.style : 'island');
    const displayMode = cfg.displayMode === 'onChange' ? 'onChange' : 'always';
    const showPlatform = cfg.showPlatform !== false;
    const showBrand = cfg.showBrand !== false;
    const hideOnPauseSec = Number.isFinite(cfg.hideOnPauseSec) ? Math.max(0, Math.min(300, cfg.hideOnPauseSec)) : 0;

    const prevStyle = widget.dataset.style;
    stage.dataset.style = style;
    widget.dataset.style = style;
    widget.classList.toggle('is-playing', Boolean(next.playing));
    widget.classList.toggle('no-duration', !(next.durationSec > 0));
    applyAccent(next.accent);

    const title = typeof next.title === 'string' ? next.title : '';
    const artist = typeof next.artist === 'string' ? next.artist : '';
    const service = typeof next.service === 'string' && VALID_SERVICES.has(next.service) ? next.service : '';
    const serviceName = typeof next.serviceName === 'string' ? next.serviceName : '';

    const hasPlatform = showPlatform && Boolean(service) && Boolean(serviceName);
    platformBadge.hidden = !hasPlatform;
    if (hasPlatform) {
      platformBadge.dataset.service = service;
      platformText.textContent = serviceName;
    }
    brandMark.hidden = !showBrand;
    metaRow.hidden = !hasPlatform && !showBrand && style !== 'card';

    const coverUrl = typeof next.coverUrl === 'string' && next.coverUrl.startsWith('/cover') ? next.coverUrl : null;
    if (coverUrl !== lastCoverUrl) {
      lastCoverUrl = coverUrl;
      coverRetries = 0;
      clearCoverRetry();
      coverImg.classList.remove('loaded');
      if (coverUrl) {
        coverImg.src = coverUrl;
        if (coverImg.complete && coverImg.naturalWidth > 0) {
          coverImg.classList.add('loaded');
        }
      } else {
        coverImg.removeAttribute('src');
      }
    }

    const dur = Number.isFinite(next.durationSec) && next.durationSec > 0 ? next.durationSec : 0;
    const basePos = Number.isFinite(next.positionSec) && next.positionSec > 0 ? next.positionSec : 0;
    const rate = Number.isFinite(next.playbackRate) ? Math.min(3, Math.max(0.25, next.playbackRate)) : 1;
    let computedPos = basePos;
    if (next.playing && Number.isFinite(next.updatedAtMs) && next.updatedAtMs > 0) {
      const skew = Date.now() - next.updatedAtMs;
      if (skew > 0 && skew < 60000) {
        computedPos = basePos + (skew / 1000) * rate;
      }
    }
    anchorPos = dur > 0 ? Math.min(dur, computedPos) : computedPos;
    anchorPerf = performance.now();

    const prevRev = lastTrackRev;
    const wasPlaying = lastPlaying;
    const prevHideSec = lastHideSec;
    const nextRev = typeof next.trackRev === 'number' ? next.trackRev : 0;
    lastTrackRev = nextRev;
    lastPlaying = Boolean(next.playing);
    lastHideSec = hideOnPauseSec;
    state = next;

    const titleChanged = titleText.textContent !== title;
    const artistChanged = artistText.textContent !== artist;
    if (titleChanged) titleText.textContent = title;
    if (artistChanged) artistText.textContent = artist;

    if (!title) {
      clearHideTimer();
      setVisible(false);
    } else if (displayMode === 'onChange') {
      const changed = nextRev !== prevRev || (next.playing && !wasPlaying);
      if (changed) {
        clearHideTimer();
        setVisible(true);
        hideTimer = setTimeout(() => {
          hideTimer = null;
          setVisible(false);
        }, 8000);
      } else if (isVisible && hideTimer === null) {
        hideTimer = setTimeout(() => {
          hideTimer = null;
          setVisible(false);
        }, next.playing ? 8000 : Math.max(1500, hideOnPauseSec * 1000));
      }
    } else {
      if (next.playing || hideOnPauseSec === 0) {
        clearHideTimer();
        setVisible(true);
      } else if (wasPlaying || prevRev === -1 || nextRev !== prevRev || prevHideSec !== hideOnPauseSec) {
        clearHideTimer();
        setVisible(true);
        hideTimer = setTimeout(() => {
          hideTimer = null;
          setVisible(false);
        }, hideOnPauseSec * 1000);
      }
    }

    renderProgress();
    syncRaf();

    if (prevStyle !== style || titleChanged || artistChanged) {
      requestAnimationFrame(() => {
        updateMarquee(titleBox, titleText, titleDup, title);
        updateMarquee(artistBox, artistText, artistDup, artist);
      });
    }
  }

  window.addEventListener('resize', () => {
    if (!state) return;
    updateMarquee(titleBox, titleText, titleDup, state.title || '');
    updateMarquee(artistBox, artistText, artistDup, state.artist || '');
  });

  function loadInitial() {
    fetch('/api/state', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => { if (data) applyState(data); })
      .catch(() => {});
  }

  let es = null;
  let retryTimer = null;
  function connectSse() {
    if (es) {
      es.close();
      es = null;
    }
    try {
      es = new EventSource('/api/events');
      es.onmessage = (ev) => {
        try {
          applyState(JSON.parse(ev.data));
        } catch {}
      };
      es.onerror = () => {
        if (es) {
          es.close();
          es = null;
        }
        if (retryTimer === null) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            loadInitial();
            connectSse();
          }, 2500);
        }
      };
    } catch {
      if (retryTimer === null) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          loadInitial();
          connectSse();
        }, 3000);
      }
    }
  }

  loadInitial();
  connectSse();
})();
</script>
</body>
</html>
"##;

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, BufReader};

    async fn http_request(addr: SocketAddr, raw_req: &str) -> String {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(raw_req.as_bytes()).await.unwrap();
        stream.flush().await.unwrap();
        let mut out = Vec::new();
        stream.read_to_end(&mut out).await.unwrap();
        String::from_utf8_lossy(&out).into_owned()
    }

    fn split_http(raw: &str) -> (&str, &str) {
        raw.split_once("\r\n\r\n").unwrap_or((raw, ""))
    }

    #[test]
    fn sanitizes_config_accent_and_cover_urls() {
        let cfg = ObsOverlayConfig {
            enabled: true,
            port: 80,
            style: "unknown".into(),
            display_mode: "bogus".into(),
            show_platform: false,
            show_brand: true,
            hide_on_pause_sec: 999,
        }
        .sanitized();
        assert_eq!(cfg.port, MIN_PORT);
        assert_eq!(cfg.style, "island");
        assert_eq!(cfg.display_mode, "always");
        assert_eq!(cfg.hide_on_pause_sec, MAX_HIDE_ON_PAUSE_SEC);

        let zero_port = ObsOverlayConfig {
            port: 0,
            ..Default::default()
        }
        .sanitized();
        assert_eq!(zero_port.port, DEFAULT_PORT);

        assert_eq!(sanitize_accent("#FF375F"), "#ff375f");
        assert_eq!(sanitize_accent("javascript:alert(1)"), DEFAULT_ACCENT);
        assert_eq!(sanitize_accent("#12345"), DEFAULT_ACCENT);
        assert_eq!(sanitize_accent("#gggggg"), DEFAULT_ACCENT);

        // Cover URL validation: public https & local ytstream covers allowed; private/IP/http rejected.
        let token = "a".repeat(64);
        assert_eq!(
            extract_local_cover_path(&format!("http://ytstream.localhost/local/cover/{token}")),
            Some(format!("/local/cover/{token}"))
        );
        assert_eq!(
            extract_local_cover_path(&format!("ytstream://localhost/local/cover/{token}")),
            Some(format!("/local/cover/{token}"))
        );
        assert_eq!(
            extract_local_cover_path("http://ytstream.localhost/local/cover/not64hex"),
            None
        );

        assert!(is_allowed_remote_cover_url(
            &Url::parse("https://sun9-1.userapi.com/impg/cover.jpg").unwrap()
        ));
        assert!(is_allowed_remote_cover_url(
            &Url::parse("https://i.scdn.co/image/cover.png").unwrap()
        ));
        assert!(!is_allowed_remote_cover_url(
            &Url::parse("https://127.0.0.1.nip.io/cover.png").unwrap()
        ));
        assert!(!is_allowed_remote_cover_url(
            &Url::parse("https://evil.example.com/cover.png").unwrap()
        ));
        assert!(!is_allowed_remote_cover_url(
            &Url::parse("http://sun9-1.userapi.com/impg/cover.jpg").unwrap()
        ));
        assert!(!is_allowed_remote_cover_url(
            &Url::parse("https://127.0.0.1/secret.png").unwrap()
        ));
        assert!(!is_allowed_remote_cover_url(
            &Url::parse("https://localhost/secret.png").unwrap()
        ));
        assert!(!is_allowed_remote_cover_url(
            &Url::parse("https://printer.local/a.png").unwrap()
        ));
        assert!(!is_allowed_remote_cover_url(
            &Url::parse("https://user@cdn.example.com/a.png").unwrap()
        ));
        assert!(!is_allowed_remote_cover_url(
            &Url::parse("https://cdn.example.com:8443/a.png").unwrap()
        ));

        // Default hide_on_pause_sec is 0 ("Не скрывать") so the overlay never disappears unexpectedly.
        assert_eq!(ObsOverlayConfig::default().hide_on_pause_sec, 0);

        // Extra safe artwork CDN hosts are allowed; evil/IP/http remain blocked.
        assert!(is_allowed_remote_cover_url(
            &Url::parse("https://is1-ssl.mzstatic.com/image/thumb/cover.jpg").unwrap()
        ));
        assert!(is_allowed_remote_cover_url(
            &Url::parse("https://cdn.vk-portal.net/cover.jpg").unwrap()
        ));

        // Magic-byte MIME sniffer detects JPEG/PNG/WebP/GIF and rejects SVG/HTML.
        assert_eq!(sniff_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("image/jpeg"));
        assert_eq!(
            sniff_image_mime(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
            Some("image/png")
        );
        assert_eq!(sniff_image_mime(b"RIFF1234WEBP"), Some("image/webp"));
        assert_eq!(sniff_image_mime(b"<svg xmlns='x'></svg>"), None);
        assert_eq!(sniff_image_mime(b"<html></html>"), None);

        // SVG must be rejected to prevent script execution on /cover.
        assert_eq!(sanitize_image_content_type("image/png; charset=binary"), Some("image/png".into()));
        assert_eq!(sanitize_image_content_type("image/jpeg"), Some("image/jpeg".into()));
        assert_eq!(sanitize_image_content_type("image/svg+xml"), None);
        assert_eq!(sanitize_image_content_type("text/html"), None);
    }

    #[tokio::test]
    async fn serves_overlay_json_txt_cover_and_rejects_post() {
        let inner = Arc::new(Inner::new());
        {
            let mut g = inner.data.lock().unwrap();
            g.config.enabled = true;
        }
        let png_bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        let png_copy = png_bytes.clone();
        let backend = CoverBackend::Mock(Arc::new(move |url| {
            // Simulate primary high-res URL failing and falling back to medium URL with octet-stream MIME.
            if url == "https://i.scdn.co/image/cover-m.png" {
                Some((png_copy.clone(), "application/octet-stream".to_string()))
            } else {
                None
            }
        }));

        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
        let (bound, handle) = start_server_on(Arc::clone(&inner), addr, backend)
            .await
            .unwrap();
        assert_eq!(bound.ip(), IpAddr::V4(Ipv4Addr::LOCALHOST));

        // 1. HTML overlay with strict CSP, viewport-responsive vector scaling, and transparent body.
        let html_resp = http_request(bound, "GET /overlay HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        let (hdr, body) = split_http(&html_resp);
        assert!(hdr.starts_with("HTTP/1.1 200 OK"));
        assert!(hdr.contains("Content-Security-Policy: default-src 'none'"));
        assert!(hdr.contains("Cache-Control: no-store"));
        assert!(body.contains("background: transparent !important;"));
        assert!(body.contains("calc(100vw / 28.75)"));
        assert!(!body.contains("innerHTML"));

        // 2. Idle /now-playing.txt is empty.
        let idle_txt = http_request(bound, "GET /now-playing.txt HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        assert_eq!(split_http(&idle_txt).1, "");

        // 3. Push a track with hostile XSS characters & fallback cover chain.
        inner.apply_track_update(ObsTrackUpdate {
            title: "<script>alert(1)</script>\nSong".into(),
            artist: "Кино & Co".into(),
            service: "spotify".into(),
            service_name: "Spotify".into(),
            cover_url: Some("https://i.scdn.co/image/missing-l.png".into()),
            cover_urls: vec![
                "https://i.scdn.co/image/missing-l.png".into(),
                "https://i.scdn.co/image/cover-m.png".into(),
            ],
            accent: "#1ED760".into(),
            duration_sec: 215.0,
            position_sec: 40.0,
            playback_rate: 1.0,
            playing: true,
        });

        let state_resp = http_request(bound, "GET /api/state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        let (s_hdr, s_body) = split_http(&state_resp);
        assert!(s_hdr.starts_with("HTTP/1.1 200 OK"));
        assert!(s_hdr.contains("Access-Control-Allow-Origin: *"));
        let state_json: serde_json::Value = serde_json::from_str(s_body).unwrap();
        assert_eq!(state_json["playing"], true);
        assert_eq!(state_json["title"], "<script>alert(1)</script> Song");
        assert_eq!(state_json["artist"], "Кино & Co");
        assert_eq!(state_json["accent"], "#1ed760");
        assert!(state_json["coverUrl"].as_str().unwrap().starts_with("/cover?v="));
        assert!(state_json["coverUrl"].as_str().unwrap().ends_with("-1"));
        assert_eq!(state_json["trackRev"], 1);

        let np_json_resp = http_request(bound, "GET /now-playing.json HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        let np_json: serde_json::Value = serde_json::from_str(split_http(&np_json_resp).1).unwrap();
        assert_eq!(np_json["service"], "spotify");
        assert_eq!(np_json["serviceName"], "Spotify");
        assert_eq!(np_json["durationSec"], 215.0);

        let np_txt_resp = http_request(bound, "GET /now-playing.txt HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        assert_eq!(split_http(&np_txt_resp).1, "Кино & Co — <script>alert(1)</script> Song");

        // 4. Cover endpoint serves cached image bytes with image/png content-type.
        let mut cover_stream = TcpStream::connect(bound).await.unwrap();
        cover_stream
            .write_all(b"GET /cover?v=1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();
        let mut cover_raw = Vec::new();
        cover_stream.read_to_end(&mut cover_raw).await.unwrap();
        let split_pos = cover_raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let cover_hdr = std::str::from_utf8(&cover_raw[..split_pos]).unwrap();
        assert!(cover_hdr.starts_with("HTTP/1.1 200 OK"));
        assert!(cover_hdr.contains("Content-Type: image/png"));
        assert_eq!(&cover_raw[split_pos + 4..], png_bytes.as_slice());

        // 5. Method not allowed & 404.
        let post_resp = http_request(bound, "POST /api/state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        assert!(post_resp.starts_with("HTTP/1.1 405 Method Not Allowed"));

        let missing_resp = http_request(bound, "GET /nope HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        assert!(missing_resp.starts_with("HTTP/1.1 404 Not Found"));

        // 6. Clean shutdown releases server cleanly.
        inner.stop_active_sync();
        timeout(Duration::from_secs(2), handle).await.unwrap().unwrap();
        assert!(!inner.status_snapshot().running);
    }

    #[tokio::test]
    async fn sse_streams_initial_state_and_live_updates_then_closes_on_shutdown() {
        let inner = Arc::new(Inner::new());
        let backend = CoverBackend::Mock(Arc::new(|_| None));
        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
        let (bound, handle) = start_server_on(Arc::clone(&inner), addr, backend)
            .await
            .unwrap();

        let mut stream = TcpStream::connect(bound).await.unwrap();
        stream
            .write_all(b"GET /api/events HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();
        stream.flush().await.unwrap();

        let mut reader = BufReader::new(stream);
        let mut status_line = String::new();
        reader.read_line(&mut status_line).await.unwrap();
        assert!(status_line.starts_with("HTTP/1.1 200 OK"));

        // Drain headers until blank line.
        loop {
            let mut hdr = String::new();
            reader.read_line(&mut hdr).await.unwrap();
            if hdr == "\r\n" || hdr == "\n" || hdr.is_empty() {
                break;
            }
        }

        // First SSE event reflects initial idle state.
        let mut first_data = String::new();
        reader.read_line(&mut first_data).await.unwrap();
        let payload1: serde_json::Value =
            serde_json::from_str(first_data.strip_prefix("data: ").unwrap().trim()).unwrap();
        assert_eq!(payload1["playing"], false);
        let mut blank = String::new();
        reader.read_line(&mut blank).await.unwrap();

        // Pushing a live track immediately emits a second SSE event.
        inner.apply_track_update(ObsTrackUpdate {
            title: "Midnight Tape".into(),
            artist: "Alcyrel Studio".into(),
            service: "vk".into(),
            service_name: "VK Музыка".into(),
            cover_url: None,
            cover_urls: Vec::new(),
            accent: "#a855f7".into(),
            duration_sec: 180.0,
            position_sec: 12.0,
            playback_rate: 1.0,
            playing: true,
        });

        let mut second_data = String::new();
        timeout(Duration::from_secs(2), reader.read_line(&mut second_data))
            .await
            .unwrap()
            .unwrap();
        let payload2: serde_json::Value =
            serde_json::from_str(second_data.strip_prefix("data: ").unwrap().trim()).unwrap();
        assert_eq!(payload2["playing"], true);
        assert_eq!(payload2["title"], "Midnight Tape");
        assert_eq!(payload2["serviceName"], "VK Музыка");

        // Shutdown closes both the listener and active SSE connections cleanly.
        inner.stop_active_sync();
        timeout(Duration::from_secs(2), handle).await.unwrap().unwrap();
    }

    #[test]
    fn api_state_advances_live_position_beyond_sixty_seconds() {
        let inner = Arc::new(Inner::new());
        {
            let mut g = inner.data.lock().unwrap();
            g.track.title = "Long Track".into();
            g.track.duration_sec = 300.0;
            g.track.position_sec = 10.0;
            g.track.playback_rate = 1.0;
            g.track.playing = true;
            g.track.updated_at_ms = unix_now_ms().saturating_sub(90_000);
        }
        let parsed: serde_json::Value = serde_json::from_str(&inner.serialize_api_state()).unwrap();
        let pos = parsed["positionSec"].as_f64().unwrap();
        assert!((98.0..=103.0).contains(&pos), "expected ~100s live position, got {pos}");
    }
}
