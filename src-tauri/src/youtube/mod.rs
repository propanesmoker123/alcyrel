//! YouTube integration: InnerTube feed/search/library/captions + local HD stream proxy + account state.
//! Works both signed-in (via `Alcyrel Мост` cookies + `SAPISIDHASH`) and in clean guest mode.

pub mod auth;
pub mod parser;
pub mod player;
pub mod stream_server;

pub use player::YtPlayerState;

use std::collections::HashSet;
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::http::Http;
use auth::YtStoredCookie;
use parser::{
    YtCaptionLine, YtCaptionTrack, YtChapter, YtChip, YtHomeFeed, YtSearchResults,
    YtSectionResponse, YtUser, YtVideoItem,
};
use stream_server::StreamServer;

pub const EV_STATUS: &str = "youtube:status";

const YT_ORIGIN: &str = "https://www.youtube.com";
const WEB_CLIENT_VERSION: &str = "2.20250320.01.00";
const VISIONOS_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.15";
const ANDROID_VR_UA: &str = "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip";
const IOS_UA: &str =
    "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";
const VISITOR_TTL: Duration = Duration::from_secs(3600);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum YtPhase {
    Checking,
    SignedIn,
    SignedOut,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YtStatus {
    pub state: YtPhase,
    pub user: Option<YtUser>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YtVideoFormat {
    pub quality_label: String,
    pub height: u32,
    pub fps: u32,
    pub url: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YtStreamResponse {
    pub audio_url: String,
    pub video_url: Option<String>,
    pub video_quality: Option<String>,
    pub video_formats: Vec<YtVideoFormat>,
    pub hls_url: Option<String>,
    pub duration_sec: u32,
    pub is_live: bool,
    pub chapters: Vec<YtChapter>,
    pub caption_tracks: Vec<YtCaptionTrack>,
    pub related: Vec<YtVideoItem>,
}

struct YtInner {
    cookies: Option<Vec<YtStoredCookie>>,
    user: Option<YtUser>,
    phase: YtPhase,
    generation: u64,
    last_cookie_save: Option<Instant>,
}

pub struct YouTubeState {
    inner: Mutex<YtInner>,
    visitor_data: RwLock<Option<(String, Instant)>>,
    vision_visitor_data: RwLock<Option<(String, Instant)>>,
    streamer: StreamServer,
}

impl YouTubeState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(YtInner {
                cookies: None,
                user: None,
                phase: YtPhase::SignedOut,
                generation: 0,
                last_cookie_save: None,
            }),
            visitor_data: RwLock::new(None),
            vision_visitor_data: RwLock::new(None),
            streamer: StreamServer::new(),
        }
    }

    fn lock_inner(&self) -> std::sync::MutexGuard<'_, YtInner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn status(&self) -> YtStatus {
        let g = self.lock_inner();
        YtStatus {
            state: g.phase,
            user: g.user.clone(),
        }
    }

    pub fn cookies(&self) -> Option<Vec<YtStoredCookie>> {
        self.lock_inner().cookies.clone()
    }

    pub fn cookies_and_generation(&self) -> (Option<Vec<YtStoredCookie>>, u64) {
        let g = self.lock_inner();
        (g.cookies.clone(), g.generation)
    }

    fn set_checking(&self, cookies: Vec<YtStoredCookie>, cached_user: Option<YtUser>) -> u64 {
        let mut g = self.lock_inner();
        g.generation = g.generation.wrapping_add(1);
        g.cookies = Some(cookies);
        if cached_user.is_some() {
            g.user = cached_user;
        }
        g.phase = YtPhase::Checking;
        g.generation
    }

    fn commit_signed_in(&self, expected_gen: u64, cookies: Vec<YtStoredCookie>, user: YtUser) -> bool {
        let mut g = self.lock_inner();
        if g.generation != expected_gen {
            return false;
        }
        g.cookies = Some(cookies);
        g.user = Some(user);
        g.phase = YtPhase::SignedIn;
        g.last_cookie_save = Some(Instant::now());
        true
    }

    /// Replaces in-memory cookies when an authoritative full cookie jar arrives (e.g. from Alcyrel bridge).
    pub(super) fn apply_rotated_cookies(
        &self,
        expected_gen: u64,
        updated: Vec<YtStoredCookie>,
        force_save: bool,
    ) -> bool {
        let mut g = self.lock_inner();
        if g.generation != expected_gen || g.cookies.is_none() {
            return false;
        }
        g.cookies = Some(updated);
        let should_persist = force_save
            || g.last_cookie_save
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(25));
        if should_persist {
            g.last_cookie_save = Some(Instant::now());
        }
        should_persist
    }

    /// Atomically merges `Set-Cookie` headers into the latest in-memory cookie jar when the
    /// session generation still matches, preventing parallel requests from overwriting each other's
    /// rotated `*PSIDTS` / `SIDCC` tokens.
    pub(super) fn merge_set_cookie_headers_atomic(
        &self,
        expected_gen: u64,
        set_cookies: &[String],
        now: i64,
        force_save: bool,
    ) -> Option<Vec<YtStoredCookie>> {
        if set_cookies.is_empty() {
            return None;
        }
        let mut g = self.lock_inner();
        if g.generation != expected_gen {
            return None;
        }
        let current = g.cookies.as_deref()?;
        let merged = auth::merge_set_cookie_headers(current, set_cookies, now)?;
        g.cookies = Some(merged.clone());
        let should_persist = force_save
            || g.last_cookie_save
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(25));
        if should_persist {
            g.last_cookie_save = Some(Instant::now());
            Some(merged)
        } else {
            None
        }
    }

    /// Atomically merges rotated cookies pulled from the `yt-player` WebView2 into the latest
    /// in-memory cookie jar, returning the merged jar if persistence is due.
    pub(super) fn merge_rotated_with<F>(
        &self,
        expected_gen: u64,
        force_save: bool,
        merger: F,
    ) -> Option<(Vec<YtStoredCookie>, bool)>
    where
        F: FnOnce(&[YtStoredCookie]) -> Option<Vec<YtStoredCookie>>,
    {
        let mut g = self.lock_inner();
        if g.generation != expected_gen {
            return None;
        }
        let current = g.cookies.as_deref()?;
        let merged = merger(current)?;
        g.cookies = Some(merged.clone());
        let should_persist = force_save
            || g.last_cookie_save
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(25));
        if should_persist {
            g.last_cookie_save = Some(Instant::now());
        }
        Some((merged, should_persist))
    }

    fn update_channel_id(&self, channel_id: &str) -> Option<YtUser> {
        let mut g = self.lock_inner();
        let u = g.user.as_mut()?;
        if u.channel_id.as_deref() == Some(channel_id) {
            return None;
        }
        u.channel_id = Some(channel_id.to_owned());
        Some(u.clone())
    }

    pub fn sign_out(&self) {
        let mut g = self.lock_inner();
        g.generation = g.generation.wrapping_add(1);
        g.cookies = None;
        g.user = None;
        g.phase = YtPhase::SignedOut;
        g.last_cookie_save = None;
    }

    pub fn streamer(&self) -> &StreamServer {
        &self.streamer
    }
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn emit_status(app: &AppHandle) {
    let st = app.state::<YouTubeState>();
    let _ = app.emit_to("main", EV_STATUS, st.status());
}

const COOKIE_ROTATION_INTERVAL: Duration = Duration::from_secs(8 * 60);

pub(super) fn persist_cookies_async(cookies: Vec<YtStoredCookie>) {
    tauri::async_runtime::spawn_blocking(move || {
        let _ = auth::save_cookies(&cookies);
    });
}

fn spawn_cookie_keepalive(app: &AppHandle) {
    static STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if STARTED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(COOKIE_ROTATION_INTERVAL).await;
            let st = app.state::<YouTubeState>();
            let http = app.state::<Http>();
            let (Some(cks), gen) = st.cookies_and_generation() else {
                continue;
            };
            if let Some(set_cookies) = ping_cookie_rotation_headers(&http, &cks).await {
                if let Some(rotated) = st.merge_set_cookie_headers_atomic(gen, &set_cookies, now_secs(), true) {
                    persist_cookies_async(rotated);
                }
            }
            // Also refresh via InnerTube account_menu so SIDCC / PSIDTS stay warm during long idle sessions.
            // If Chrome DBSC rotated __Secure-1PSIDTS behind our back, ask Alcyrel Мост to push fresh cookies.
            let fresh = st.cookies().unwrap_or(cks);
            if let Ok(val) = innertube_web_post(
                &http,
                Some(&st),
                "account/account_menu",
                json!({
                    "deviceTheme": "DEVICE_THEME_SELECTED",
                    "userInterfaceTheme": "USER_INTERFACE_THEME_DARK"
                }),
                Some(&fresh),
                None,
            )
            .await
            {
                if parser::is_explicitly_logged_out(&val)
                    && crate::extension_bridge::is_youtube_sync_paired(&app)
                {
                    crate::extension_bridge::request_youtube_sync(&app);
                }
            }
        }
    });
}

static YT_BG_SYNC_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn cookie_values_equal(a: &[YtStoredCookie], b: &[YtStoredCookie]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut left: Vec<(&str, &str, &str)> = a
        .iter()
        .map(|c| (c.name.as_str(), c.domain.as_str(), c.value.as_str()))
        .collect();
    let mut right: Vec<(&str, &str, &str)> = b
        .iter()
        .map(|c| (c.name.as_str(), c.domain.as_str(), c.value.as_str()))
        .collect();
    left.sort_unstable();
    right.sort_unstable();
    left == right
}

pub fn init(app: &AppHandle) {
    spawn_cookie_keepalive(app);
    let app_bg = app.clone();
    tauri::async_runtime::spawn(async move {
        let (saved, cached_profile) = tokio::task::spawn_blocking(|| {
            (auth::load_cookies(), auth::load_profile())
        })
        .await
        .unwrap_or((None, None));

        let Some(saved) = saved else {
            if crate::extension_bridge::is_youtube_sync_paired(&app_bg) {
                crate::extension_bridge::request_youtube_sync(&app_bg);
            }
            return;
        };

        let st = app_bg.state::<YouTubeState>();
        // If another login/sync already established a session while Credential Manager was loading, do not clobber it.
        if st.status().state != YtPhase::SignedOut {
            return;
        }
        let gen = st.set_checking(saved.clone(), cached_profile.clone());
        emit_status(&app_bg);

        let http = app_bg.state::<Http>();
        match verify_saved_session(&http, &saved, cached_profile.as_ref()).await {
            SessionVerifyOutcome::Active {
                user,
                cookies: active_cookies,
                cookies_changed,
            } => {
                if cookies_changed {
                    persist_cookies_async(active_cookies.clone());
                }
                let user_to_save = user.clone();
                let _ = tokio::task::spawn_blocking(move || auth::save_profile(&user_to_save)).await;
                if st.commit_signed_in(gen, active_cookies, user) {
                    crate::extension_bridge::clear_youtube_needs_sync(&app_bg);
                    crate::journal::write("youtube", "restored saved YouTube session");
                    emit_status(&app_bg);
                }
            }
            SessionVerifyOutcome::ExplicitlyLoggedOut => {
                if crate::extension_bridge::is_youtube_sync_paired(&app_bg) {
                    // Chrome DBSC likely rotated __Secure-1PSIDTS while Alcyrel was closed.
                    // Request fresh cookies from Alcyrel Мост and wait up to 130 seconds
                    // (covering the 2-minute offline backoff cycle of extension 1.2.2 and 1-minute cycle of 1.2.1)
                    // before showing SignedOut. Guest browsing remains immediately usable meanwhile.
                    crate::extension_bridge::request_youtube_sync(&app_bg);
                    for _ in 0..260 {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        let (_, cur_gen) = st.cookies_and_generation();
                        if cur_gen != gen || st.status().state == YtPhase::SignedIn {
                            return;
                        }
                    }
                    let (_, cur_gen) = st.cookies_and_generation();
                    if cur_gen != gen {
                        return;
                    }
                    let _ = tokio::task::spawn_blocking(auth::clear_cookies).await;
                    st.sign_out();
                    crate::journal::write(
                        "youtube",
                        "saved YouTube session expired, awaiting Alcyrel bridge auto-sync",
                    );
                    emit_status(&app_bg);
                } else {
                    let _ = tokio::task::spawn_blocking(auth::clear_cookies).await;
                    st.sign_out();
                    crate::journal::write("youtube", "saved YouTube session expired, signed out");
                    emit_status(&app_bg);
                }
            }
            SessionVerifyOutcome::Indeterminate { cookies: active_cookies } => {
                // Transient challenge, rate-limit, or offline boot: never destroy saved credentials!
                let fallback = cached_profile.unwrap_or_else(|| YtUser {
                    channel_id: None,
                    name: "YouTube Аккаунт".into(),
                    handle: None,
                    avatar: None,
                });
                if st.commit_signed_in(gen, active_cookies, fallback) {
                    emit_status(&app_bg);
                }
            }
        }
    });
}

pub async fn apply_background_sync_cookies(
    app: &AppHandle,
    raw_cookies: &[Value],
) -> Result<bool, String> {
    let _guard = YT_BG_SYNC_LOCK.lock().await;
    if !crate::extension_bridge::is_youtube_sync_paired(app) {
        return Ok(false);
    }
    let Some(validated) = auth::validate_youtube_cookies(raw_cookies, now_secs()) else {
        return Ok(false);
    };
    let compacted = auth::compact_cookies_for_storage(&validated);
    let st = app.state::<YouTubeState>();
    let http = app.state::<Http>();
    let need_sync = app
        .state::<crate::extension_bridge::ExtensionBridgeState>()
        .youtube_needs_sync();

    if st.status().state == YtPhase::SignedIn {
        let (existing, gen) = st.cookies_and_generation();
        if let Some(ref cur) = existing {
            if cookie_values_equal(cur, &compacted) && !need_sync {
                crate::extension_bridge::clear_youtube_needs_sync(app);
                return Ok(true);
            }
        }
        if st.apply_rotated_cookies(gen, compacted.clone(), true) {
            persist_cookies_async(compacted);
            crate::extension_bridge::clear_youtube_needs_sync(app);
            crate::journal::write("youtube", "synced fresh YouTube cookies from Alcyrel bridge");
            return Ok(true);
        }
    }

    let cached_profile = tokio::task::spawn_blocking(auth::load_profile)
        .await
        .ok()
        .flatten();
    match verify_saved_session(&http, &compacted, cached_profile.as_ref()).await {
        SessionVerifyOutcome::Active {
            user,
            cookies: active_cookies,
            ..
        } => {
            if !crate::extension_bridge::is_youtube_sync_paired(app) {
                return Ok(false);
            }
            let final_jar = auth::compact_cookies_for_storage(&active_cookies);
            let gen = st.set_checking(final_jar.clone(), Some(user.clone()));
            let _ = auth::save_cookies(&final_jar);
            auth::save_profile(&user);
            if st.commit_signed_in(gen, final_jar, user) {
                crate::extension_bridge::clear_youtube_needs_sync(app);
                crate::journal::write("youtube", "restored YouTube session via Alcyrel bridge auto-sync");
                emit_status(app);
                return Ok(true);
            }
            Ok(false)
        }
        _ => Ok(false),
    }
}

pub async fn apply_extension_cookies(
    app: &AppHandle,
    raw_cookies: &[Value],
) -> Result<Option<YtUser>, String> {
    let Some(validated) = auth::validate_youtube_cookies(raw_cookies, now_secs()) else {
        return Ok(None);
    };
    let http = app.state::<Http>();
    let st = app.state::<YouTubeState>();
    let mut working = validated;
    if let Some(rotated) = ping_cookie_rotation(&http, &working).await {
        working = rotated;
    }
    let profile = fetch_account_profile(&http, Some(&st), &working).await?;
    let Some(mut user) = profile else {
        return Ok(None);
    };
    if user.channel_id.is_none() {
        if let Some(cid) = fetch_guide_channel_id(&http, Some(&st), &working).await {
            user.channel_id = Some(cid);
        }
    }
    let compacted = auth::compact_cookies_for_storage(&working);
    let gen = st.set_checking(compacted.clone(), Some(user.clone()));
    auth::save_cookies(&compacted).map_err(|err| {
        crate::journal::write("youtube", &format!("failed to persist YouTube session: {err}"));
        "Не удалось сохранить вход YouTube в защищённом хранилище Windows.".to_string()
    })?;
    auth::save_profile(&user);
    st.commit_signed_in(gen, compacted, user.clone());
    crate::extension_bridge::clear_youtube_needs_sync(app);
    crate::journal::write("youtube", "connected YouTube account via Alcyrel bridge");
    emit_status(app);
    Ok(Some(user))
}

fn is_valid_visitor_data(vd: &str) -> bool {
    !vd.is_empty() && vd.len() <= 2048 && vd.bytes().all(|b| b.is_ascii_graphic())
}

fn extract_visitor_data_from_html(html: &str) -> Option<String> {
    let marker = "\"VISITOR_DATA\":\"";
    let start = html.find(marker)? + marker.len();
    let end = html[start..].find('"')? + start;
    let vd = html[start..end].trim().to_owned();
    is_valid_visitor_data(&vd).then_some(vd)
}

async fn mint_client_visitor_data(
    http: &Http,
    client_name: &str,
    client_version: &str,
    ua: &str,
) -> Option<String> {
    let resp = http
        .post(format!("{YT_ORIGIN}/youtubei/v1/visitor_id?prettyPrint=false"))
        .ok()?
        .header(reqwest::header::USER_AGENT, ua)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .timeout(Duration::from_secs(8))
        .json(&json!({
            "context": {
                "client": {
                    "clientName": client_name,
                    "clientVersion": client_version,
                    "hl": "ru",
                    "gl": "RU"
                }
            }
        }))
        .send()
        .await
        .ok()?;
    let v = resp.json::<Value>().await.ok()?;
    v["responseContext"]["visitorData"]
        .as_str()
        .map(str::trim)
        .filter(|s| is_valid_visitor_data(s))
        .map(str::to_owned)
}

async fn ensure_vision_visitor_data(
    http: &Http,
    st: &YouTubeState,
    force_refresh: bool,
) -> Option<String> {
    if !force_refresh {
        if let Ok(g) = st.vision_visitor_data.read() {
            if let Some((ref vd, at)) = *g {
                if at.elapsed() < VISITOR_TTL {
                    return Some(vd.clone());
                }
            }
        }
    }
    // Always mint a VISIONOS-scoped visitorData via /youtubei/v1/visitor_id.
    // Reusing a WEB HTML visitorData causes YouTube to reject VISIONOS /player calls
    // on music/Topic videos with UNPLAYABLE / LOGIN_REQUIRED anti-bot prompts.
    let vd = mint_client_visitor_data(http, "VISIONOS", "0.1", VISIONOS_UA).await?;
    if let Ok(mut g) = st.vision_visitor_data.write() {
        *g = Some((vd.clone(), Instant::now()));
    }
    Some(vd)
}

async fn ensure_visitor_data(http: &Http, st: &YouTubeState) -> Option<String> {
    if let Ok(g) = st.visitor_data.read() {
        if let Some((ref vd, at)) = *g {
            if at.elapsed() < VISITOR_TTL {
                return Some(vd.clone());
            }
        }
    }
    let ua = http.user_agent();
    let mut found = mint_client_visitor_data(http, "WEB", WEB_CLIENT_VERSION, &ua).await;
    if found.is_none() {
        if let Ok(resp) = http
            .get("https://www.youtube.com/?hl=ru&gl=RU")
            .ok()?
            .header(reqwest::header::USER_AGENT, &ua)
            .header(reqwest::header::ACCEPT_LANGUAGE, "ru-RU,ru;q=0.9,en;q=0.8")
            .timeout(Duration::from_secs(10))
            .send()
            .await
        {
            if let Ok(html) = resp.text().await {
                found = extract_visitor_data_from_html(&html);
            }
        }
    }
    if found.is_none() {
        found = mint_client_visitor_data(http, "VISIONOS", "0.1", VISIONOS_UA).await;
    }
    let vd = found?;
    if let Ok(mut g) = st.visitor_data.write() {
        *g = Some((vd.clone(), Instant::now()));
    }
    Some(vd)
}

fn web_context(visitor_data: Option<&str>) -> Value {
    let mut client = json!({
        "clientName": "WEB",
        "clientVersion": WEB_CLIENT_VERSION,
        "hl": "ru",
        "gl": "RU",
        "platform": "DESKTOP",
    });
    if let Some(vd) = visitor_data {
        client["visitorData"] = Value::String(vd.to_owned());
    }
    json!({ "client": client })
}

fn extract_set_cookie_headers(headers: &reqwest::header::HeaderMap) -> Vec<String> {
    headers
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok().map(str::to_owned))
        .collect()
}

async fn ping_cookie_rotation_headers(http: &Http, cookies: &[YtStoredCookie]) -> Option<Vec<String>> {
    let now = now_secs();
    let ck_hdr = auth::cookie_header(cookies, now);
    if ck_hdr.is_empty() {
        return None;
    }
    let resp = http
        .get("https://www.youtube.com/sw.js_data")
        .ok()?
        .header(reqwest::header::USER_AGENT, http.user_agent())
        .header(reqwest::header::ACCEPT_LANGUAGE, "ru-RU,ru;q=0.9,en;q=0.8")
        .header(reqwest::header::REFERER, "https://www.youtube.com/")
        .header(reqwest::header::COOKIE, ck_hdr)
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .ok()?;
    let set_cookies = extract_set_cookie_headers(resp.headers());
    (!set_cookies.is_empty()).then_some(set_cookies)
}

async fn ping_cookie_rotation(http: &Http, cookies: &[YtStoredCookie]) -> Option<Vec<YtStoredCookie>> {
    let set_cookies = ping_cookie_rotation_headers(http, cookies).await?;
    auth::merge_set_cookie_headers(cookies, &set_cookies, now_secs())
}

async fn innertube_web_post_with_headers(
    http: &Http,
    state: Option<&YouTubeState>,
    endpoint: &str,
    mut body: Value,
    cookies: Option<&[YtStoredCookie]>,
    visitor_data: Option<&str>,
) -> Result<(Value, Vec<String>), String> {
    let guest_vd = if cookies.is_none() {
        visitor_data
    } else {
        None
    };
    if body.get("context").is_none() {
        body["context"] = web_context(guest_vd);
    }
    let gen_before = state.map(|s| s.cookies_and_generation().1);
    let url = format!("{YT_ORIGIN}/youtubei/v1/{endpoint}?prettyPrint=false");
    let ua = http.user_agent();
    let mut req = http
        .post(url)
        .map_err(|_| "Некорректный адрес YouTube.")?
        .header(reqwest::header::USER_AGENT, &ua)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT_LANGUAGE, "ru-RU,ru;q=0.9,en;q=0.8")
        .header(reqwest::header::ORIGIN, YT_ORIGIN)
        .header(reqwest::header::REFERER, "https://www.youtube.com/")
        .header("X-Origin", YT_ORIGIN)
        .header("X-Youtube-Client-Name", "1")
        .header("X-Youtube-Client-Version", WEB_CLIENT_VERSION)
        .timeout(Duration::from_secs(16));

    if let Some(vd) = visitor_data {
        if cookies.is_none() {
            req = req.header("X-Goog-Visitor-Id", vd);
        }
    }

    if let Some(cks) = cookies {
        let now = now_secs();
        let ck_hdr = auth::cookie_header(cks, now);
        if !ck_hdr.is_empty() {
            req = req.header(reqwest::header::COOKIE, ck_hdr);
        }
        if let Some(auth_hdr) = auth::sapisid_authorization_header(cks, YT_ORIGIN, now) {
            req = req
                .header(reqwest::header::AUTHORIZATION, auth_hdr)
                .header("X-Goog-AuthUser", "0")
                .header("X-Youtube-Bootstrap-Logged-In", "true");
        }
    }

    let resp = req
        .json(&body)
        .send()
        .await
        .map_err(|_| "Не удалось подключиться к YouTube. Проверьте соединение с интернетом.".to_string())?;

    let set_cookies = extract_set_cookie_headers(resp.headers());
    if let (Some(_), Some(st), Some(gen)) = (cookies, state, gen_before) {
        if let Some(rotated) = st.merge_set_cookie_headers_atomic(gen, &set_cookies, now_secs(), false) {
            persist_cookies_async(rotated);
        }
    }

    if !resp.status().is_success() {
        return Err(format!("YouTube ответил ошибкой HTTP {}", resp.status().as_u16()));
    }
    let json_val = resp
        .json::<Value>()
        .await
        .map_err(|_| "Некорректный ответ YouTube API.".to_string())?;
    Ok((json_val, set_cookies))
}

async fn innertube_web_post(
    http: &Http,
    state: Option<&YouTubeState>,
    endpoint: &str,
    body: Value,
    cookies: Option<&[YtStoredCookie]>,
    visitor_data: Option<&str>,
) -> Result<Value, String> {
    let (val, _) =
        innertube_web_post_with_headers(http, state, endpoint, body, cookies, visitor_data).await?;
    Ok(val)
}

async fn fetch_account_profile(
    http: &Http,
    state: Option<&YouTubeState>,
    cookies: &[YtStoredCookie],
) -> Result<Option<YtUser>, String> {
    let body = json!({
        "deviceTheme": "DEVICE_THEME_SELECTED",
        "userInterfaceTheme": "USER_INTERFACE_THEME_DARK"
    });
    let res = innertube_web_post(http, state, "account/account_menu", body, Some(cookies), None).await?;
    Ok(parser::parse_account_menu(&res))
}

async fn fetch_guide_channel_id(
    http: &Http,
    state: Option<&YouTubeState>,
    cookies: &[YtStoredCookie],
) -> Option<String> {
    let guide = innertube_web_post(http, state, "guide", json!({}), Some(cookies), None)
        .await
        .ok()?;
    if parser::is_explicitly_logged_out(&guide) {
        return None;
    }
    parser::find_uc_browse_id(&guide)
}

enum SessionVerifyOutcome {
    Active {
        user: YtUser,
        cookies: Vec<YtStoredCookie>,
        cookies_changed: bool,
    },
    ExplicitlyLoggedOut,
    Indeterminate {
        cookies: Vec<YtStoredCookie>,
    },
}

async fn verify_saved_session(
    http: &Http,
    saved: &[YtStoredCookie],
    cached_user: Option<&YtUser>,
) -> SessionVerifyOutcome {
    let mut working = saved.to_vec();
    let mut cookies_changed = false;
    if let Some(rotated) = ping_cookie_rotation(http, &working).await {
        working = rotated;
        cookies_changed = true;
    }

    let menu_body = json!({
        "deviceTheme": "DEVICE_THEME_SELECTED",
        "userInterfaceTheme": "USER_INTERFACE_THEME_DARK"
    });

    // 1. Primary check with full cookie jar
    let primary_logged_out;
    if let Ok((res, hdrs)) = innertube_web_post_with_headers(
        http,
        None,
        "account/account_menu",
        menu_body.clone(),
        Some(&working),
        None,
    )
    .await
    {
        if let Some(rotated) = auth::merge_set_cookie_headers(&working, &hdrs, now_secs()) {
            working = rotated;
            cookies_changed = true;
        }
        if let Some(mut user) = parser::parse_account_menu(&res) {
            if user.channel_id.is_none() {
                user.channel_id = cached_user
                    .and_then(|u| u.channel_id.clone())
                    .or(fetch_guide_channel_id(http, None, &working).await);
            }
            return SessionVerifyOutcome::Active {
                user,
                cookies: working,
                cookies_changed,
            };
        }
        primary_logged_out = parser::is_explicitly_logged_out(&res);
    } else {
        return SessionVerifyOutcome::Indeterminate { cookies: working };
    }

    // 2. Fallback without short-lived rotating tokens (`*PSIDTS` + `*SIDCC`) which expire
    // while the PC/app was shut down, letting Google re-mint fresh rotating tokens from the
    // long-lived SID/SAPISID session cookies.
    let stripped = auth::without_rotating_tokens(&working);
    let mut stripped_logged_out = primary_logged_out;
    let mut stripped_jar = stripped.clone();
    if stripped.len() < working.len() {
        if let Some(rotated) = ping_cookie_rotation(http, &stripped).await {
            stripped_jar = rotated;
        }
        if let Ok((res2, hdrs2)) = innertube_web_post_with_headers(
            http,
            None,
            "account/account_menu",
            menu_body,
            Some(&stripped_jar),
            None,
        )
        .await
        {
            let mut next_jar = stripped_jar.clone();
            if let Some(rotated) = auth::merge_set_cookie_headers(&next_jar, &hdrs2, now_secs()) {
                next_jar = rotated;
            }
            if let Some(mut user) = parser::parse_account_menu(&res2) {
                if user.channel_id.is_none() {
                    user.channel_id = cached_user
                        .and_then(|u| u.channel_id.clone())
                        .or(fetch_guide_channel_id(http, None, &next_jar).await);
                }
                return SessionVerifyOutcome::Active {
                    user,
                    cookies: next_jar,
                    cookies_changed: true,
                };
            }
            stripped_logged_out = parser::is_explicitly_logged_out(&res2);
        } else {
            return SessionVerifyOutcome::Indeterminate { cookies: working };
        }
    }

    // 3. Check `/youtubei/v1/guide` on BOTH the full jar and the stripped jar:
    // if YouTube reports `loggedOut == false`, keep the session alive!
    for (candidate_jar, force_changed) in [
        (working.clone(), cookies_changed),
        (stripped_jar, true),
    ] {
        if candidate_jar.is_empty() {
            continue;
        }
        if let Ok((guide, hdrs3)) = innertube_web_post_with_headers(
            http,
            None,
            "guide",
            json!({}),
            Some(&candidate_jar),
            None,
        )
        .await
        {
            let mut active_jar = candidate_jar;
            let mut changed = force_changed;
            if let Some(rotated) = auth::merge_set_cookie_headers(&active_jar, &hdrs3, now_secs()) {
                active_jar = rotated;
                changed = true;
            }
            if !parser::is_explicitly_logged_out(&guide) {
                let cid = parser::find_uc_browse_id(&guide)
                    .or_else(|| cached_user.and_then(|u| u.channel_id.clone()));
                let user = YtUser {
                    channel_id: cid,
                    name: cached_user
                        .map(|u| u.name.clone())
                        .unwrap_or_else(|| "YouTube Аккаунт".into()),
                    handle: cached_user.and_then(|u| u.handle.clone()),
                    avatar: cached_user.and_then(|u| u.avatar.clone()),
                };
                return SessionVerifyOutcome::Active {
                    user,
                    cookies: active_jar,
                    cookies_changed: changed,
                };
            }
        } else {
            return SessionVerifyOutcome::Indeterminate { cookies: working };
        }
    }

    if primary_logged_out && stripped_logged_out {
        SessionVerifyOutcome::ExplicitlyLoggedOut
    } else {
        SessionVerifyOutcome::Indeterminate { cookies: working }
    }
}

fn guest_default_chips(active_id: &str) -> Vec<YtChip> {
    let presets = [
        ("music", "Музыка", "музыка клипы хиты 2026 official video"),
        ("all", "Все", "популярные видео тренды музыка"),
        ("mixes", "Джемы", "музыкальный микс плейлист хиты"),
        ("ru-hits", "Русские хиты", "русская музыка клипы новинки"),
        ("pop", "Поп-музыка", "pop music official video hits"),
        ("hiphop", "Рэп и хип-хоп", "хип хоп рэп клипы official video"),
        ("phonk", "Фонк и электроника", "phonk electronic music mix"),
        ("rock", "Рок", "рок музыка клипы live official video"),
        ("lofi", "Lo-Fi и чилл", "lofi hip hop chill beats to relax"),
        ("gaming", "Видеоигры", "игровая музыка саундтреки видеоигры"),
        ("live", "Живые выступления", "live performance concert music"),
        ("new", "Недавно опубликованные", "премьера клипа новинки музыки"),
    ];
    presets
        .into_iter()
        .map(|(id, label, q)| YtChip {
            id: id.into(),
            label: label.into(),
            selected: id == active_id,
            continuation: None,
            query_fallback: Some(q.into()),
        })
        .collect()
}

fn ensure_music_and_all_chips(mut chips: Vec<YtChip>, active_id: &str) -> Vec<YtChip> {
    if chips.is_empty() {
        return guest_default_chips(active_id);
    }
    let has_music = chips.iter().any(|c| c.id == "music");
    let has_all = chips.iter().any(|c| c.id == "all");
    if !has_music {
        chips.insert(
            0,
            YtChip {
                id: "music".into(),
                label: "Музыка".into(),
                selected: active_id == "music",
                continuation: None,
                query_fallback: Some("музыка клипы хиты official video".into()),
            },
        );
    } else if let Some(pos) = chips.iter().position(|c| c.id == "music") {
        if pos > 0 {
            let music_chip = chips.remove(pos);
            chips.insert(0, music_chip);
        }
    }
    if !has_all {
        chips.insert(
            1.min(chips.len()),
            YtChip {
                id: "all".into(),
                label: "Все".into(),
                selected: active_id == "all",
                continuation: None,
                query_fallback: Some("популярные видео музыка".into()),
            },
        );
    }
    for c in &mut chips {
        c.selected = c.id == active_id;
    }
    chips
}

#[tauri::command]
pub fn yt_status(st: State<'_, YouTubeState>) -> YtStatus {
    st.status()
}

#[tauri::command]
pub async fn yt_logout(app: AppHandle, st: State<'_, YouTubeState>) -> Result<(), String> {
    crate::extension_bridge::revoke_youtube_sync(&app);
    auth::clear_cookies();
    st.sign_out();
    player::reset_on_logout(&app).await;
    crate::journal::write("youtube", "signed out of YouTube");
    emit_status(&app);
    crate::browser_login::clear_saved_profiles(&app).await;
    Ok(())
}

#[tauri::command]
pub async fn yt_home(
    http: State<'_, Http>,
    st: State<'_, YouTubeState>,
    chip_id: Option<String>,
    continuation: Option<String>,
    query_fallback: Option<String>,
) -> Result<YtHomeFeed, String> {
    let target_chip = chip_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("music")
        .to_owned();
    let cookies = st.cookies();
    let signed_in = cookies.is_some();
    let vd = ensure_visitor_data(&http, &st).await;

    // 1. If a continuation token was passed (either browse chip/scroll token or `search:<token>`), fetch it directly
    if let Some(token) = continuation.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(search_tok) = token.strip_prefix("search:") {
            let raw = innertube_web_post(
                &http,
                Some(&st),
                "search",
                json!({ "continuation": search_tok }),
                cookies.as_deref(),
                vd.as_deref(),
            )
            .await?;
            let parsed = parser::parse_search_response(&raw);
            return Ok(YtHomeFeed {
                chips: Vec::new(),
                active_chip: target_chip,
                shelves: Vec::new(),
                items: parsed.videos,
                continuation: parsed.continuation.map(|t| format!("search:{t}")),
                signed_in,
            });
        }

        let raw = innertube_web_post(
            &http,
            Some(&st),
            "browse",
            json!({ "continuation": token }),
            cookies.as_deref(),
            vd.as_deref(),
        )
        .await?;
        let (chips, shelves, items, next_cont) = parser::parse_home_browse(&raw, signed_in);
        if !items.is_empty() || !shelves.is_empty() {
            return Ok(YtHomeFeed {
                chips: if chips.is_empty() {
                    Vec::new()
                } else {
                    ensure_music_and_all_chips(chips, &target_chip)
                },
                active_chip: target_chip,
                shelves,
                items,
                continuation: next_cont,
                signed_in,
            });
        }
    }

    // 2. When signed in, inspect FEwhat_to_watch to get real personalized chips + shelves (`Вы давно не слушали`, etc.)
    let mut base_chips = Vec::new();
    let mut base_shelves = Vec::new();
    let mut base_items = Vec::new();
    let mut base_cont = None;

    if signed_in {
        if let Ok(home_raw) = innertube_web_post(
            &http,
            Some(&st),
            "browse",
            json!({ "browseId": "FEwhat_to_watch" }),
            cookies.as_deref(),
            vd.as_deref(),
        )
        .await
        {
            let (chips, shelves, items, cont) = parser::parse_home_browse(&home_raw, true);
            base_chips = chips;
            base_shelves = shelves;
            base_items = items;
            base_cont = cont;

            // If user asked for `music` (default) and YouTube returned a real `Музыка` chip token, load that chip feed!
            if target_chip == "music" {
                if let Some(music_tok) = base_chips
                    .iter()
                    .find(|c| c.id == "music")
                    .and_then(|c| c.continuation.clone())
                {
                    if let Ok(music_raw) = innertube_web_post(
                        &http,
                        Some(&st),
                        "browse",
                        json!({ "continuation": music_tok }),
                        cookies.as_deref(),
                        vd.as_deref(),
                    )
                    .await
                    {
                        let (_, m_shelves, m_items, m_cont) =
                            parser::parse_home_browse(&music_raw, true);
                        if !m_items.is_empty() || !m_shelves.is_empty() {
                            return Ok(YtHomeFeed {
                                chips: ensure_music_and_all_chips(base_chips, "music"),
                                active_chip: "music".into(),
                                shelves: if m_shelves.is_empty() {
                                    base_shelves
                                } else {
                                    m_shelves
                                },
                                items: m_items,
                                continuation: m_cont,
                                signed_in: true,
                            });
                        }
                    }
                }
            } else if target_chip == "all" && (!base_items.is_empty() || !base_shelves.is_empty())
            {
                return Ok(YtHomeFeed {
                    chips: ensure_music_and_all_chips(base_chips, "all"),
                    active_chip: "all".into(),
                    shelves: base_shelves,
                    items: base_items,
                    continuation: base_cont,
                    signed_in: true,
                });
            }
        }
    }

    // 3. Guest mode OR fallback when chip has no continuation token: build rich curated feed via InnerTube search
    let chips = ensure_music_and_all_chips(base_chips, &target_chip);
    let search_q = query_fallback
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            chips
                .iter()
                .find(|c| c.id == target_chip)
                .and_then(|c| c.query_fallback.clone())
        })
        .unwrap_or_else(|| "музыка клипы хиты official video".into());

    let search_raw = innertube_web_post(
        &http,
        Some(&st),
        "search",
        json!({ "query": search_q }),
        cookies.as_deref(),
        vd.as_deref(),
    )
    .await?;
    let parsed_search = parser::parse_search_response(&search_raw);
    let mut main_results = parsed_search.videos;
    let fallback_cont = parsed_search
        .continuation
        .map(|t| format!("search:{t}"))
        .or(base_cont);

    let shelves = base_shelves;
    if main_results.is_empty() {
        main_results = base_items;
    }

    Ok(YtHomeFeed {
        chips,
        active_chip: target_chip,
        shelves,
        items: main_results,
        continuation: fallback_cont,
        signed_in,
    })
}

/// Encodes YouTube search filter chips into the protobuf `params` (`sp`) value used by `/youtubei/v1/search`.
/// Returns `None` when every filter is at its default (relevance / any time / any length / all types).
pub fn encode_search_sp_params(
    sort: Option<&str>,
    upload_date: Option<&str>,
    duration: Option<&str>,
    item_type: Option<&str>,
) -> Option<String> {
    use base64::Engine as _;

    let sort_v: Option<u8> = match sort {
        Some("rating") => Some(1),
        Some("date") => Some(2),
        Some("views") => Some(3),
        _ => None,
    };
    let date_v: Option<u8> = match upload_date {
        Some("hour") => Some(1),
        Some("today") => Some(2),
        Some("week") => Some(3),
        Some("month") => Some(4),
        Some("year") => Some(5),
        _ => None,
    };
    let type_v: Option<u8> = match item_type {
        Some("video") => Some(1),
        Some("channel") => Some(2),
        Some("playlist") => Some(3),
        _ => None,
    };
    let dur_v: Option<u8> = match duration {
        Some("short") => Some(1),
        Some("long") => Some(2),
        Some("medium") => Some(3),
        _ => None,
    };

    let mut filters = Vec::new();
    if let Some(v) = date_v {
        filters.extend_from_slice(&[0x08, v]);
    }
    if let Some(v) = type_v {
        filters.extend_from_slice(&[0x10, v]);
    }
    if let Some(v) = dur_v {
        filters.extend_from_slice(&[0x18, v]);
    }

    let mut out = Vec::new();
    if let Some(v) = sort_v {
        out.extend_from_slice(&[0x08, v]);
    }
    if !filters.is_empty() {
        out.push(0x12);
        out.push(filters.len() as u8);
        out.extend_from_slice(&filters);
    }
    (!out.is_empty()).then(|| base64::engine::general_purpose::STANDARD.encode(out))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn yt_search(
    http: State<'_, Http>,
    st: State<'_, YouTubeState>,
    query: String,
    continuation: Option<String>,
    sort: Option<String>,
    upload_date: Option<String>,
    duration: Option<String>,
    item_type: Option<String>,
) -> Result<YtSearchResults, String> {
    let cookies = st.cookies();
    let vd = ensure_visitor_data(&http, &st).await;

    if let Some(tok) = continuation.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let raw = innertube_web_post(
            &http,
            Some(&st),
            "search",
            json!({ "continuation": tok }),
            cookies.as_deref(),
            vd.as_deref(),
        )
        .await?;
        return Ok(parser::parse_search_response(&raw));
    }

    let q = query.trim();
    if q.is_empty() || q.len() > 300 {
        return Ok(YtSearchResults {
            videos: Vec::new(),
            playlists: Vec::new(),
            channels: Vec::new(),
            continuation: None,
        });
    }
    let mut body = json!({ "query": q });
    if let Some(sp) = encode_search_sp_params(
        sort.as_deref(),
        upload_date.as_deref(),
        duration.as_deref(),
        item_type.as_deref(),
    ) {
        body["params"] = Value::String(sp);
    }
    let raw = innertube_web_post(
        &http,
        Some(&st),
        "search",
        body,
        cookies.as_deref(),
        vd.as_deref(),
    )
    .await?;
    Ok(parser::parse_search_response(&raw))
}

async fn resolve_own_channel_id(
    app: &AppHandle,
    http: &Http,
    st: &YouTubeState,
    cookies: &[YtStoredCookie],
) -> Option<String> {
    let mut found = None;
    if let Ok(Some(profile)) = fetch_account_profile(http, Some(st), cookies).await {
        found = profile.channel_id;
    }
    if found.is_none() {
        found = fetch_guide_channel_id(http, Some(st), cookies).await;
    }
    if let Some(ref cid) = found {
        if let Some(updated_user) = st.update_channel_id(cid) {
            auth::save_profile(&updated_user);
            emit_status(app);
        }
    }
    found
}

#[tauri::command]
pub async fn yt_section(
    app: AppHandle,
    http: State<'_, Http>,
    st: State<'_, YouTubeState>,
    kind: String,
    target_id: Option<String>,
    continuation: Option<String>,
) -> Result<YtSectionResponse, String> {
    let cookies = st.cookies();
    let signed_in = cookies.is_some();
    let mut user = st.status().user;
    let vd = ensure_visitor_data(&http, &st).await;

    let is_channel_kind = matches!(kind.as_str(), "channel" | "your-videos" | "channel-detail");
    let is_playlist_kind = matches!(kind.as_str(), "playlist-detail" | "liked" | "watch-later");

    if let Some(tok) = continuation.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(next_tok) = tok.strip_prefix("next:") {
            let raw = innertube_web_post(
                &http,
                Some(&st),
                "next",
                json!({ "continuation": next_tok }),
                cookies.as_deref(),
                vd.as_deref(),
            )
            .await?;
            let (_, _, videos, next_c) = parser::parse_mix_playlist_next(&raw);
            return Ok(YtSectionResponse {
                title: String::new(),
                subtitle: None,
                avatar: None,
                banner: None,
                subscribed: None,
                videos,
                playlists: Vec::new(),
                chips: Vec::new(),
                continuation: next_c.map(|c| format!("next:{c}")),
                signed_in,
            });
        }

        let raw = innertube_web_post(
            &http,
            Some(&st),
            "browse",
            json!({ "continuation": tok }),
            cookies.as_deref(),
            vd.as_deref(),
        )
        .await?;
        if is_playlist_kind {
            let (videos, pl_cont) = parser::parse_playlist_browse(&raw);
            return Ok(YtSectionResponse {
                title: String::new(),
                subtitle: None,
                avatar: None,
                banner: None,
                subscribed: None,
                videos,
                playlists: Vec::new(),
                chips: Vec::new(),
                continuation: pl_cont,
                signed_in,
            });
        }
        let mut videos = Vec::new();
        let mut playlists = Vec::new();
        let mut seen_v = HashSet::new();
        let mut seen_p = HashSet::new();
        parser::collect_videos_and_playlists(&raw, &mut videos, &mut playlists, &mut seen_v, &mut seen_p);
        if is_channel_kind {
            if let Some(cid) = target_id
                .as_deref()
                .filter(|s| parser::valid_playlist_or_browse_id(s))
                .or_else(|| user.as_ref().and_then(|u| u.channel_id.as_deref()))
            {
                for v in &mut videos {
                    if v.channel_id.is_none() {
                        v.channel_id = Some(cid.to_owned());
                    }
                }
            }
        }
        return Ok(YtSectionResponse {
            title: String::new(),
            subtitle: None,
            avatar: None,
            banner: None,
            subscribed: None,
            videos,
            playlists,
            chips: parser::parse_filter_chips(&raw),
            continuation: parser::extract_continuation_token(&raw),
            signed_in,
        });
    }

    // YouTube Mixes / Radio playlists (`RDEM...`, `RDQM...`, `RDAO...`, `RD...`) are served by `/youtubei/v1/next`
    if kind == "playlist-detail" {
        let pid = target_id
            .as_deref()
            .map(str::trim)
            .filter(|s| parser::valid_playlist_or_browse_id(s))
            .ok_or("Некорректный идентификатор плейлиста YouTube.")?;
        let raw_pid = pid.strip_prefix("VL").unwrap_or(pid);
        if raw_pid.starts_with("RD") && !raw_pid.starts_with("RDCLAK") {
            let next_raw = innertube_web_post(
                &http,
                Some(&st),
                "next",
                json!({ "playlistId": raw_pid }),
                cookies.as_deref(),
                vd.as_deref(),
            )
            .await?;
            let (mix_title, mix_sub, mix_videos, mix_cont) = parser::parse_mix_playlist_next(&next_raw);
            let cover = mix_videos.first().map(|v| v.thumbnail.clone()).filter(|s| !s.is_empty());
            return Ok(YtSectionResponse {
                title: mix_title.unwrap_or_else(|| "Микс YouTube".into()),
                subtitle: mix_sub,
                avatar: cover,
                banner: None,
                subscribed: None,
                videos: mix_videos,
                playlists: Vec::new(),
                chips: Vec::new(),
                continuation: mix_cont.map(|c| format!("next:{c}")),
                signed_in,
            });
        }
    }

    let (browse_id, fallback_title) = match kind.as_str() {
        "history" => ("FEhistory".to_owned(), "История"),
        "playlists" => ("FEplaylist_aggregation".to_owned(), "Плейлисты"),
        "watch-later" => ("VLWL".to_owned(), "Смотреть позже"),
        "liked" => ("VLLL".to_owned(), "Понравившиеся"),
        "channel" | "your-videos" => {
            let mut cid = target_id
                .as_deref()
                .filter(|s| parser::valid_playlist_or_browse_id(s))
                .map(str::to_owned)
                .or_else(|| user.as_ref().and_then(|u| u.channel_id.clone()));
            if cid.is_none() {
                if let Some(ref cks) = cookies {
                    cid = resolve_own_channel_id(&app, &http, &st, cks).await;
                    user = st.status().user;
                }
            }
            match cid {
                Some(id) => (
                    id,
                    if kind == "your-videos" {
                        "Ваши видео"
                    } else {
                        "Мой канал"
                    },
                ),
                None => {
                    // Account has not created a public UC channel yet — still surface their saved playlists on "Мой канал"
                    let mut fallback_playlists = Vec::new();
                    let mut fallback_videos = Vec::new();
                    if kind == "channel" && signed_in {
                        let mut seen_v = HashSet::new();
                        let mut seen_p = HashSet::new();
                        if let Ok(pl_raw) = innertube_web_post(
                            &http,
                            Some(&st),
                            "browse",
                            json!({ "browseId": "FEplaylist_aggregation" }),
                            cookies.as_deref(),
                            vd.as_deref(),
                        )
                        .await
                        {
                            parser::collect_videos_and_playlists(
                                &pl_raw,
                                &mut fallback_videos,
                                &mut fallback_playlists,
                                &mut seen_v,
                                &mut seen_p,
                            );
                        }
                    }
                    return Ok(YtSectionResponse {
                        title: if kind == "your-videos" {
                            "Ваши видео".into()
                        } else {
                            user.as_ref()
                                .map(|u| u.name.clone())
                                .unwrap_or_else(|| "Мой канал".into())
                        },
                        subtitle: user.as_ref().and_then(|u| u.handle.clone()),
                        avatar: user.as_ref().and_then(|u| u.avatar.clone()),
                        banner: None,
                        subscribed: None,
                        videos: fallback_videos,
                        playlists: fallback_playlists,
                        chips: Vec::new(),
                        continuation: None,
                        signed_in,
                    });
                }
            }
        }
        "playlist-detail" => {
            let pid = target_id
                .as_deref()
                .map(str::trim)
                .filter(|s| parser::valid_playlist_or_browse_id(s))
                .ok_or("Некорректный идентификатор плейлиста YouTube.")?;
            let full = if pid.starts_with("VL")
                || pid.starts_with("MPRE")
                || pid.starts_with("FE")
                || pid.starts_with("UC")
            {
                pid.to_owned()
            } else {
                format!("VL{pid}")
            };
            (full, "Плейлист")
        }
        "channel-detail" => {
            let cid = target_id
                .as_deref()
                .map(str::trim)
                .filter(|s| parser::valid_playlist_or_browse_id(s))
                .ok_or("Некорректный идентификатор канала YouTube.")?;
            (cid.to_owned(), "Канал")
        }
        _ => return Err("Неизвестный раздел YouTube.".into()),
    };

    if matches!(
        kind.as_str(),
        "history" | "playlists" | "watch-later" | "liked"
    ) && !signed_in
    {
        return Ok(YtSectionResponse {
            title: fallback_title.into(),
            subtitle: None,
            avatar: None,
            banner: None,
            subscribed: None,
            videos: Vec::new(),
            playlists: Vec::new(),
            chips: Vec::new(),
            continuation: None,
            signed_in: false,
        });
    }

    let mut req_body = json!({ "browseId": browse_id });
    if is_channel_kind {
        // Videos tab params ("EgZ2aWRlb3PyBgQKAjoA") returns the channel's chronological Videos grid
        req_body["params"] = Value::String("EgZ2aWRlb3PyBgQKAjoA".into());
    }

    let mut raw = innertube_web_post(
        &http,
        Some(&st),
        "browse",
        req_body,
        cookies.as_deref(),
        vd.as_deref(),
    )
    .await?;

    let mut videos = Vec::new();
    let mut playlists = Vec::new();
    let mut seen_v = HashSet::new();
    let mut seen_p = HashSet::new();
    let playlist_continuation = if is_playlist_kind {
        let (pl_videos, pl_cont) = parser::parse_playlist_browse(&raw);
        videos = pl_videos;
        pl_cont
    } else {
        parser::collect_videos_and_playlists(&raw, &mut videos, &mut playlists, &mut seen_v, &mut seen_p);
        None
    };

    // Fallback for playlists/mixes whose `VL...` browse page returned empty (e.g., radio/special playlists)
    if kind == "playlist-detail" && videos.is_empty() {
        let raw_pid = browse_id.strip_prefix("VL").unwrap_or(&browse_id);
        if let Ok(next_raw) = innertube_web_post(
            &http,
            Some(&st),
            "next",
            json!({ "playlistId": raw_pid }),
            cookies.as_deref(),
            vd.as_deref(),
        )
        .await
        {
            let (mix_title, mix_sub, mix_videos, mix_cont) = parser::parse_mix_playlist_next(&next_raw);
            if !mix_videos.is_empty() {
                let parsed_hdr = parser::parse_section_header(&raw);
                let cover = parsed_hdr
                    .avatar
                    .or_else(|| mix_videos.first().map(|v| v.thumbnail.clone()).filter(|s| !s.is_empty()));
                return Ok(YtSectionResponse {
                    title: parsed_hdr
                        .title
                        .or(mix_title)
                        .unwrap_or_else(|| fallback_title.into()),
                    subtitle: parsed_hdr.subtitle.or(mix_sub),
                    avatar: cover,
                    banner: parsed_hdr.banner,
                    subscribed: parsed_hdr.subscribed,
                    videos: mix_videos,
                    playlists,
                    chips: Vec::new(),
                    continuation: mix_cont.map(|c| format!("next:{c}")),
                    signed_in,
                });
            }
        }
    }

    // Match real YouTube channel behavior: when a channel's Videos tab has 0 public uploads
    // (common for listener accounts on "Мой канал" or Shorts/Playlists-only channels),
    // automatically gather shelves/Shorts/playlists from Channel Home & Channel Playlists!
    if is_channel_kind && videos.is_empty() {
        if let Ok(home_raw) = innertube_web_post(
            &http,
            Some(&st),
            "browse",
            json!({ "browseId": browse_id }),
            cookies.as_deref(),
            vd.as_deref(),
        )
        .await
        {
            parser::collect_videos_and_playlists(
                &home_raw,
                &mut videos,
                &mut playlists,
                &mut seen_v,
                &mut seen_p,
            );
            if videos.is_empty() && playlists.is_empty() {
                raw = home_raw;
            }
        }
        if kind == "channel" && playlists.is_empty() {
            if let Ok(ch_pl_raw) = innertube_web_post(
                &http,
                Some(&st),
                "browse",
                json!({
                    "browseId": browse_id,
                    "params": "EglwbGF5bGlzdHPyBgQKAkIA"
                }),
                cookies.as_deref(),
                vd.as_deref(),
            )
            .await
            {
                let mut dummy_v = Vec::new();
                parser::collect_videos_and_playlists(
                    &ch_pl_raw,
                    &mut dummy_v,
                    &mut playlists,
                    &mut seen_v,
                    &mut seen_p,
                );
            }
        }
        if kind == "channel" && signed_in && playlists.is_empty() {
            if let Ok(own_pl_raw) = innertube_web_post(
                &http,
                Some(&st),
                "browse",
                json!({ "browseId": "FEplaylist_aggregation" }),
                cookies.as_deref(),
                vd.as_deref(),
            )
            .await
            {
                let mut dummy_v = Vec::new();
                parser::collect_videos_and_playlists(
                    &own_pl_raw,
                    &mut dummy_v,
                    &mut playlists,
                    &mut seen_v,
                    &mut seen_p,
                );
            }
        }
    }

    // Fallback for accounts where playlists live under FElibrary
    if kind == "playlists" && playlists.is_empty() && signed_in {
        if let Ok(lib_raw) = innertube_web_post(
            &http,
            Some(&st),
            "browse",
            json!({ "browseId": "FElibrary" }),
            cookies.as_deref(),
            vd.as_deref(),
        )
        .await
        {
            parser::collect_videos_and_playlists(
                &lib_raw,
                &mut videos,
                &mut playlists,
                &mut seen_v,
                &mut seen_p,
            );
            raw = lib_raw;
        }
    }

    let parsed_hdr = parser::parse_section_header(&raw);
    let header_title = parsed_hdr
        .title
        .or_else(|| {
            (kind == "channel")
                .then(|| user.as_ref().map(|u| u.name.clone()))
                .flatten()
        })
        .unwrap_or_else(|| fallback_title.into());

    let subtitle = parsed_hdr
        .subtitle
        .or_else(|| (kind == "channel").then(|| user.as_ref().and_then(|u| u.handle.clone())).flatten());

    let avatar = parsed_hdr
        .avatar
        .or_else(|| (kind == "channel").then(|| user.as_ref().and_then(|u| u.avatar.clone())).flatten());

    if is_channel_kind {
        for v in &mut videos {
            if v.channel_name.is_empty() || v.channel_name == "YouTube" {
                v.channel_name = header_title.clone();
            }
            if v.channel_id.is_none() {
                v.channel_id = Some(browse_id.clone());
            }
            if v.channel_avatar.is_none() {
                v.channel_avatar = avatar.clone();
            }
        }
    }

    Ok(YtSectionResponse {
        title: header_title,
        subtitle,
        avatar,
        banner: parsed_hdr.banner,
        subscribed: parsed_hdr.subscribed,
        videos,
        playlists,
        chips: if is_playlist_kind {
            Vec::new()
        } else {
            parser::parse_filter_chips(&raw)
        },
        continuation: if is_playlist_kind {
            playlist_continuation
        } else {
            parser::extract_continuation_token(&raw)
        },
        signed_in,
    })
}

fn client_name_id(client_name: &str) -> Option<&'static str> {
    match client_name {
        "WEB" => Some("1"),
        "MWEB" => Some("2"),
        "IOS" => Some("5"),
        "TVHTML5" => Some("7"),
        "ANDROID_VR" => Some("28"),
        "WEB_EMBEDDED_PLAYER" => Some("56"),
        "WEB_REMIX" => Some("67"),
        "VISIONOS" => Some("101"),
        _ => None,
    }
}

fn sanitize_playability_reason(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_space = false;
    for ch in raw.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !out.is_empty() && !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
        if out.chars().count() >= 160 {
            break;
        }
    }
    out.trim().to_owned()
}

fn is_bot_check_reason(reason: &str) -> bool {
    let lower = reason.to_lowercase();
    lower.contains("not a bot")
        || lower.contains("не бот")
        || lower.contains("confirm you're not")
        || lower.contains("confirm you’re not")
        || lower.contains("sign in to confirm")
}

fn playability_error_priority(status: &str, reason: &str) -> u8 {
    if is_bot_check_reason(reason) {
        4
    } else if matches!(status, "LOGIN_REQUIRED" | "AGE_VERIFICATION_REQUIRED") {
        3
    } else if matches!(status, "UNPLAYABLE" | "ERROR") && !reason.is_empty() {
        2
    } else if status == "OK" || !status.is_empty() && status != "ERR" {
        1
    } else {
        0
    }
}

fn record_playability(status_slot: &mut String, reason_slot: &mut String, val: &Value) {
    let Some(new_status) = val["playabilityStatus"]["status"].as_str() else {
        return;
    };
    let new_reason = val["playabilityStatus"]["reason"]
        .as_str()
        .map(sanitize_playability_reason)
        .unwrap_or_default();
    let cur_prio = playability_error_priority(status_slot, reason_slot);
    let new_prio = playability_error_priority(new_status, &new_reason);
    if new_prio >= cur_prio && (new_prio > cur_prio || reason_slot.is_empty() || !new_reason.is_empty()) {
        *status_slot = new_status.to_owned();
        *reason_slot = new_reason;
    }
}

fn format_playability_error(status: &str, reason: &str, signed_in: bool) -> String {
    let clean = sanitize_playability_reason(reason);
    let lower = clean.to_lowercase();
    if is_bot_check_reason(&clean) {
        return "YouTube запросил проверку «что вы не бот» (часто из-за IP VPN/прокси). Смените сервер VPN или выключите его и попробуйте снова.".into();
    }
    if status == "LOGIN_REQUIRED" {
        return if signed_in {
            "YouTube требует вход или подтверждение аккаунта для этого видео. Проверьте вход в Alcyrel или смените сервер VPN.".into()
        } else {
            "YouTube требует вход в аккаунт для этого видео. Войдите через «Alcyrel Мост» и попробуйте снова.".into()
        };
    }
    if status == "AGE_VERIFICATION_REQUIRED"
        || lower.contains("age")
        || lower.contains("возраст")
        || lower.contains("18+")
    {
        return "Это видео имеет возрастное ограничение YouTube.".into();
    }
    if status == "OK" {
        return "YouTube не выдал прямой поток для этого видео — попробуйте сменить сервер VPN или повторите позже.".into();
    }
    if !clean.is_empty() {
        return format!("Это видео недоступно для воспроизведения ({clean}).");
    }
    "Это видео недоступно для воспроизведения или ограничено автором.".into()
}

async fn query_player_client(
    http: &Http,
    video_id: &str,
    client_obj: Value,
    ua: &str,
    visitor_data: Option<&str>,
    cookies: Option<&[YtStoredCookie]>,
) -> Result<Value, String> {
    let url = format!("{YT_ORIGIN}/youtubei/v1/player?prettyPrint=false");
    let mut req = http
        .post(url)
        .map_err(|_| "Некорректный адрес YouTube.")?
        .header(reqwest::header::USER_AGENT, ua)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .timeout(Duration::from_secs(14));
    if let Some(vd) = visitor_data {
        req = req.header("X-Goog-Visitor-Id", vd);
    }
    if let Some(cks) = cookies {
        let now = now_secs();
        let ck_hdr = auth::cookie_header(cks, now);
        if !ck_hdr.is_empty() {
            req = req.header(reqwest::header::COOKIE, ck_hdr);
        }
        // Keep auth and client context headers aligned with `innertube_web_post_with_headers`.
        // Note: YouTube may still return HTTP 400 when web SAPISIDHASH cookies are sent to
        // non-web clients (VISIONOS/ANDROID_VR/IOS); `resolve_stream` tracks that cleanly.
        if let Some(auth_hdr) = auth::sapisid_authorization_header(cks, YT_ORIGIN, now) {
            req = req
                .header(reqwest::header::AUTHORIZATION, auth_hdr)
                .header(reqwest::header::ORIGIN, YT_ORIGIN)
                .header("X-Origin", YT_ORIGIN)
                .header(reqwest::header::REFERER, format!("{YT_ORIGIN}/watch?v={video_id}"))
                .header("X-Goog-AuthUser", "0")
                .header("X-Youtube-Bootstrap-Logged-In", "true");
            if let Some(cid) = client_obj["clientName"].as_str().and_then(client_name_id) {
                req = req.header("X-Youtube-Client-Name", cid);
            }
            if let Some(cv) = client_obj["clientVersion"].as_str() {
                req = req.header("X-Youtube-Client-Version", cv);
            }
        }
    }
    let body = json!({
        "context": { "client": client_obj },
        "videoId": video_id,
        "contentCheckOk": true,
        "racyCheckOk": true,
    });
    let resp = req
        .json(&body)
        .send()
        .await
        .map_err(|_| "Не удалось запросить поток YouTube.".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    resp.json::<Value>()
        .await
        .map_err(|_| "Некорректный ответ плеера YouTube.".to_string())
}

#[derive(Clone, Debug)]
struct RawVideoCandidate {
    url: String,
    mime_type: String,
    quality_label: String,
    height: u32,
    fps: u32,
    content_length: Option<u64>,
    codec_rank: u8,
}

struct ExtractedFormats {
    audio_url: Option<(String, String, Option<u64>)>,
    video_url: Option<(String, String, String, Option<u64>)>,
    video_candidates: Vec<RawVideoCandidate>,
    hls_url: Option<String>,
    duration_sec: u32,
    is_live: bool,
}

fn parse_content_len(format_obj: &Value) -> Option<u64> {
    format_obj["contentLength"]
        .as_str()
        .and_then(|s| s.parse::<u64>().ok())
        .or_else(|| format_obj["contentLength"].as_u64())
        .filter(|&n| n > 0)
}

fn parse_height_from_label(label: &str) -> u32 {
    let digits: String = label.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u32>().unwrap_or(0)
}

fn video_codec_rank(mime: &str) -> u8 {
    let lower = mime.to_ascii_lowercase();
    if lower.contains("avc1") {
        0
    } else if lower.contains("vp9") || lower.contains("vp09") {
        1
    } else if lower.contains("av01") {
        2
    } else {
        3
    }
}

fn collect_video_candidate(f: &Value) -> Option<RawVideoCandidate> {
    let url = f["url"]
        .as_str()
        .filter(|u| stream_server::is_allowed_googlevideo_url(u))?;
    let mime = f["mimeType"].as_str().unwrap_or("video/mp4");
    if !mime.starts_with("video/mp4") && !mime.starts_with("video/webm") {
        return None;
    }
    let raw_height = f["height"].as_u64().unwrap_or(0) as u32;
    let label = f["qualityLabel"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| (raw_height > 0).then(|| format!("{raw_height}p")))?;
    let height = if raw_height > 0 {
        raw_height
    } else {
        parse_height_from_label(&label)
    };
    if height == 0 {
        return None;
    }
    let fps = f["fps"].as_u64().unwrap_or(30).clamp(1, 240) as u32;
    Some(RawVideoCandidate {
        url: url.to_owned(),
        mime_type: mime.to_owned(),
        quality_label: label,
        height,
        fps,
        content_length: parse_content_len(f),
        codec_rank: video_codec_rank(mime),
    })
}

fn extract_formats(player_json: &Value) -> Option<ExtractedFormats> {
    if player_json["playabilityStatus"]["status"].as_str() != Some("OK") {
        return None;
    }
    let sd = player_json.get("streamingData")?;
    let adaptive = sd["adaptiveFormats"].as_array();
    let muxed = sd["formats"].as_array();
    let duration_sec = player_json["videoDetails"]["lengthSeconds"]
        .as_str()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let is_live = player_json["videoDetails"]["isLiveContent"]
        .as_bool()
        .unwrap_or(false);

    // 1. Best seekable audio: prefer itag 140 (audio/mp4 M4A AAC), then any audio/mp4, then itag 251 (audio/webm), then muxed itag 18
    let mut audio_url: Option<(String, String, Option<u64>)> = None;
    if let Some(af) = adaptive {
        for preferred_itag in [140, 141, 139, 251, 250, 249] {
            if let Some(hit) = af.iter().find(|f| {
                f["itag"].as_i64() == Some(preferred_itag)
                    && f["url"].as_str().is_some_and(stream_server::is_allowed_googlevideo_url)
            }) {
                audio_url = Some((
                    hit["url"].as_str().unwrap().to_owned(),
                    hit["mimeType"].as_str().unwrap_or("audio/mp4").to_owned(),
                    parse_content_len(hit),
                ));
                break;
            }
        }
        if audio_url.is_none() {
            if let Some(hit) = af.iter().find(|f| {
                f["mimeType"]
                    .as_str()
                    .is_some_and(|m| m.starts_with("audio/"))
                    && f["url"].as_str().is_some_and(stream_server::is_allowed_googlevideo_url)
            }) {
                audio_url = Some((
                    hit["url"].as_str().unwrap().to_owned(),
                    hit["mimeType"].as_str().unwrap_or("audio/mp4").to_owned(),
                    parse_content_len(hit),
                ));
            }
        }
    }
    if audio_url.is_none() {
        if let Some(mf) = muxed {
            if let Some(hit) = mf
                .iter()
                .find(|f| f["url"].as_str().is_some_and(stream_server::is_allowed_googlevideo_url))
            {
                audio_url = Some((
                    hit["url"].as_str().unwrap().to_owned(),
                    hit["mimeType"].as_str().unwrap_or("video/mp4").to_owned(),
                    parse_content_len(hit),
                ));
            }
        }
    }

    // 2. Collect all distinct video quality streams (4K/1440p/1080p/720p/480p/360p/240p/144p),
    // preferring H.264 MP4 (avc1) when multiple codecs exist for the same quality label.
    let mut all_raw_videos: Vec<RawVideoCandidate> = Vec::new();
    if let Some(af) = adaptive {
        for f in af {
            if let Some(cand) = collect_video_candidate(f) {
                all_raw_videos.push(cand);
            }
        }
    }
    if let Some(mf) = muxed {
        for f in mf {
            if let Some(cand) = collect_video_candidate(f) {
                all_raw_videos.push(cand);
            }
        }
    }

    // Sort so higher height & fps come first, and better codec_rank (0 = H.264) wins ties
    all_raw_videos.sort_by(|a, b| {
        b.height
            .cmp(&a.height)
            .then_with(|| b.fps.cmp(&a.fps))
            .then_with(|| a.codec_rank.cmp(&b.codec_rank))
    });

    let mut seen_labels = HashSet::new();
    let mut video_candidates: Vec<RawVideoCandidate> = Vec::new();
    for cand in all_raw_videos {
        if seen_labels.insert(cand.quality_label.clone()) {
            video_candidates.push(cand);
        }
    }

    let auto_cap_height: u32 = if duration_sec > 1200 { 720 } else { 1080 };
    let default_cand = video_candidates
        .iter()
        .find(|c| c.height <= auto_cap_height && c.codec_rank == 0)
        .or_else(|| video_candidates.iter().find(|c| c.height <= auto_cap_height))
        .or_else(|| video_candidates.first());

    let video_url = default_cand.map(|c| {
        (
            c.url.clone(),
            c.mime_type.clone(),
            c.quality_label.clone(),
            c.content_length,
        )
    });

    let hls_url = sd["hlsManifestUrl"]
        .as_str()
        .map(str::trim)
        .filter(|u| stream_server::is_allowed_googlevideo_url(u))
        .map(str::to_owned);
    if audio_url.is_none() && hls_url.is_none() {
        return None;
    }

    Some(ExtractedFormats {
        audio_url,
        video_url,
        video_candidates,
        hls_url,
        duration_sec,
        is_live,
    })
}

#[tauri::command]
pub async fn yt_stream(
    http: State<'_, Http>,
    st: State<'_, YouTubeState>,
    video_id: String,
) -> Result<YtStreamResponse, String> {
    resolve_stream(&http, &st, &video_id).await
}

fn vision_client_json(visitor_data: Option<&str>) -> Value {
    let mut client = json!({
        "clientName": "VISIONOS",
        "clientVersion": "0.1",
        "deviceMake": "Apple",
        "deviceModel": "RealityDevice14,1",
        "osName": "visionOS",
        "osVersion": "1.3.21O771",
        "hl": "ru",
        "gl": "RU",
    });
    if let Some(v) = visitor_data {
        client["visitorData"] = Value::String(v.to_owned());
    }
    client
}

fn android_vr_client_json(visitor_data: Option<&str>) -> Value {
    let mut client = json!({
        "clientName": "ANDROID_VR",
        "clientVersion": "1.65.10",
        "deviceMake": "Oculus",
        "deviceModel": "Quest 3",
        "androidSdkVersion": 32,
        "osName": "Android",
        "osVersion": "12L",
        "hl": "ru",
        "gl": "RU",
    });
    if let Some(v) = visitor_data {
        client["visitorData"] = Value::String(v.to_owned());
    }
    client
}

fn should_fallback_to_webview(signed_in: bool, last_status: &str, last_reason: &str) -> bool {
    signed_in || last_status == "OK" || is_bot_check_reason(last_reason)
}

async fn resolve_stream(
    http: &Http,
    st: &YouTubeState,
    video_id: &str,
) -> Result<YtStreamResponse, String> {
    let vid = video_id.trim();
    if !parser::valid_video_id(vid) {
        return Err("Некорректный ID видео YouTube.".into());
    }
    let cookies = st.cookies();
    let (web_vd, vis_vd) = tokio::join!(
        async {
            if cookies.is_some() {
                None
            } else {
                ensure_visitor_data(http, st).await
            }
        },
        ensure_vision_visitor_data(http, st, false),
    );

    let vision_client = vision_client_json(vis_vd.as_deref());

    let mut ios_client = json!({
        "clientName": "IOS",
        "clientVersion": "20.10.4",
        "deviceMake": "Apple",
        "deviceModel": "iPhone16,2",
        "osName": "iPhone",
        "osVersion": "18.3.2.22D82",
        "hl": "ru",
        "gl": "RU",
    });
    if let Some(ref v) = vis_vd {
        ios_client["visitorData"] = Value::String(v.clone());
    }

    // Run VISIONOS stream extraction (with VISIONOS-minted visitorData), IOS captions lookup,
    // and WEB /next (related + chapters) in parallel.
    let next_fut = innertube_web_post(
        http,
        Some(st),
        "next",
        json!({ "videoId": vid }),
        cookies.as_deref(),
        web_vd.as_deref(),
    );
    let vision_fut = query_player_client(
        http,
        vid,
        vision_client,
        VISIONOS_UA,
        vis_vd.as_deref(),
        None,
    );
    let ios_fut = query_player_client(http, vid, ios_client, IOS_UA, vis_vd.as_deref(), None);

    let (vision_res, ios_res, next_res) = tokio::join!(vision_fut, ios_fut, next_fut);

    let mut last_status = "ERR".to_owned();
    let mut last_reason = String::new();
    let mut auth_err: Option<String> = None;
    if let Ok(ref v) = vision_res {
        record_playability(&mut last_status, &mut last_reason, v);
    }
    let mut caption_source: Option<Value> = None;

    let mut chosen: Option<(ExtractedFormats, &'static str)> = vision_res
        .as_ref()
        .ok()
        .and_then(extract_formats)
        .map(|f| (f, VISIONOS_UA));

    // When direct InnerTube is already bot-gated on a VPN/datacenter IP, skip slow doomed
    // retries (fresh visitorData / auth VISIONOS / ANDROID_VR) and fall back directly to the
    // child WebView2 player (signed-in /watch or guest /yt/embed).
    let skip_direct_retries = chosen.is_none()
        && is_bot_check_reason(&last_reason)
        && ios_res.as_ref().ok().and_then(extract_formats).is_none();

    // Fallback 1: mint a fresh VISIONOS visitorData (handles rotated/rate-limited cached token)
    if chosen.is_none() && !skip_direct_retries {
        if let Some(fresh_vd) = ensure_vision_visitor_data(http, st, true).await {
            if let Ok(fresh_vision) = query_player_client(
                http,
                vid,
                vision_client_json(Some(&fresh_vd)),
                VISIONOS_UA,
                Some(&fresh_vd),
                None,
            )
            .await
            {
                record_playability(&mut last_status, &mut last_reason, &fresh_vision);
                if let Some(f) = extract_formats(&fresh_vision) {
                    chosen = Some((f, VISIONOS_UA));
                    caption_source = Some(fresh_vision);
                }
            }
        }
    }

    // Fallback 2: age-restricted / account-only videos via authenticated VISIONOS WITHOUT anonymous visitorData.
    if chosen.is_none() && !skip_direct_retries && cookies.is_some() {
        match query_player_client(
            http,
            vid,
            vision_client_json(None),
            VISIONOS_UA,
            None,
            cookies.as_deref(),
        )
        .await
        {
            Ok(auth_vision) => {
                record_playability(&mut last_status, &mut last_reason, &auth_vision);
                if let Some(f) = extract_formats(&auth_vision) {
                    chosen = Some((f, VISIONOS_UA));
                    caption_source = Some(auth_vision);
                }
            }
            Err(e) => {
                auth_err.get_or_insert(e);
            }
        }
    }

    // Fallback 3: ANDROID_VR (Quest 3) with its own freshly minted visitorData (and auth fallback).
    if chosen.is_none() && !skip_direct_retries {
        let vr_vd = mint_client_visitor_data(http, "ANDROID_VR", "1.65.10", ANDROID_VR_UA).await;
        if let Ok(vr_res) = query_player_client(
            http,
            vid,
            android_vr_client_json(vr_vd.as_deref()),
            ANDROID_VR_UA,
            vr_vd.as_deref(),
            None,
        )
        .await
        {
            record_playability(&mut last_status, &mut last_reason, &vr_res);
            if let Some(f) = extract_formats(&vr_res) {
                chosen = Some((f, ANDROID_VR_UA));
                caption_source = Some(vr_res);
            }
        }
        if chosen.is_none() && cookies.is_some() {
            match query_player_client(
                http,
                vid,
                android_vr_client_json(None),
                ANDROID_VR_UA,
                None,
                cookies.as_deref(),
            )
            .await
            {
                Ok(auth_vr) => {
                    record_playability(&mut last_status, &mut last_reason, &auth_vr);
                    if let Some(f) = extract_formats(&auth_vr) {
                        chosen = Some((f, ANDROID_VR_UA));
                        caption_source = Some(auth_vr);
                    }
                }
                Err(e) => {
                    auth_err.get_or_insert(e);
                }
            }
        }
    }

    // Fallback 4: last-resort IOS response (useful for live HLS manifests when VISIONOS/ANDROID_VR lack them).
    if chosen.is_none() {
        if let Ok(ref ios_val) = ios_res {
            record_playability(&mut last_status, &mut last_reason, ios_val);
            if let Some(f) = extract_formats(ios_val) {
                chosen = Some((f, IOS_UA));
            }
        }
    }

    let Some((formats, stream_ua)) = chosen else {
        let signed_in = cookies.is_some();
        let reason_log = if last_reason.is_empty() {
            "none"
        } else {
            last_reason.as_str()
        };
        let auth_note = auth_err.as_deref().unwrap_or("none");
        if should_fallback_to_webview(signed_in, &last_status, &last_reason) {
            crate::journal::write(
                "youtube",
                &format!(
                    "direct formats unavailable (status={last_status}, signed_in={signed_in}, auth_err={auth_note}, reason={reason_log}); falling back to yt-player webview for {vid}"
                ),
            );
            let mut caption_tracks = vision_res
                .as_ref()
                .ok()
                .map(parser::parse_caption_tracks)
                .unwrap_or_default();
            if caption_tracks.is_empty() {
                caption_tracks = ios_res
                    .as_ref()
                    .ok()
                    .map(parser::parse_caption_tracks)
                    .unwrap_or_default();
            }
            let detail_src = vision_res.as_ref().ok().or_else(|| ios_res.as_ref().ok());
            let duration_sec = detail_src
                .and_then(|v| v["videoDetails"]["lengthSeconds"].as_str())
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(0);
            let is_live = detail_src
                .and_then(|v| v["videoDetails"]["isLiveContent"].as_bool())
                .unwrap_or(false);
            let (related, chapters) = next_res
                .ok()
                .as_ref()
                .map(parser::parse_next_response)
                .unwrap_or_default();
            return Ok(YtStreamResponse {
                audio_url: format!("yt-webview:{vid}"),
                video_url: None,
                video_quality: None,
                video_formats: Vec::new(),
                hls_url: None,
                duration_sec,
                is_live,
                chapters,
                caption_tracks,
                related,
            });
        }
        crate::journal::write(
            "youtube",
            &format!(
                "player returned no playable formats (status={last_status}, signed_in={signed_in}, auth_err={auth_note}, reason={reason_log})"
            ),
        );
        return Err(format_playability_error(&last_status, &last_reason, signed_in));
    };

    let streamer = st.streamer();
    let audio_url = if let Some((ref raw_a, ref mime_a, len_a)) = formats.audio_url {
        streamer.register(raw_a, stream_ua, mime_a, len_a)?
    } else if let Some(ref hls) = formats.hls_url {
        hls.clone()
    } else {
        return Err("Не найден аудиопоток YouTube.".into());
    };

    let mut video_formats = Vec::with_capacity(formats.video_candidates.len());
    for cand in &formats.video_candidates {
        if let Ok(registered_url) =
            streamer.register(&cand.url, stream_ua, &cand.mime_type, cand.content_length)
        {
            video_formats.push(YtVideoFormat {
                quality_label: cand.quality_label.clone(),
                height: cand.height,
                fps: cand.fps,
                url: registered_url,
            });
        }
    }

    let (video_url, video_quality) = match formats.video_url {
        Some((ref raw_v, ref mime_v, ref q, len_v)) => {
            let existing = video_formats
                .iter()
                .find(|vf| vf.quality_label == *q)
                .map(|vf| vf.url.clone());
            let reg = match existing {
                Some(u) => u,
                None => streamer.register(raw_v, stream_ua, mime_v, len_v)?,
            };
            (Some(reg), Some(q.clone()))
        }
        None => (None, None),
    };

    let mut caption_tracks = caption_source
        .as_ref()
        .map(parser::parse_caption_tracks)
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| {
            vision_res
                .as_ref()
                .ok()
                .map(parser::parse_caption_tracks)
                .unwrap_or_default()
        });
    if caption_tracks.is_empty() {
        caption_tracks = ios_res
            .ok()
            .as_ref()
            .map(parser::parse_caption_tracks)
            .unwrap_or_default();
    }

    let (related, chapters) = next_res
        .ok()
        .as_ref()
        .map(parser::parse_next_response)
        .unwrap_or_default();

    Ok(YtStreamResponse {
        audio_url,
        video_url,
        video_quality,
        video_formats,
        hls_url: formats.hls_url,
        duration_sec: formats.duration_sec,
        is_live: formats.is_live,
        chapters,
        caption_tracks,
        related,
    })
}

fn is_allowed_caption_url(raw: &str) -> bool {
    let authority_has_at = raw
        .trim()
        .split_once("://")
        .is_some_and(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or("").contains('@'));
    if authority_has_at {
        return false;
    }
    let Ok(u) = url::Url::parse(raw) else {
        return false;
    };
    if u.scheme() != "https" || u.port().is_some() || !u.username().is_empty() || u.password().is_some() {
        return false;
    }
    matches!(
        u.host_str().map(str::to_ascii_lowercase).as_deref(),
        Some("www.youtube.com" | "youtube.com")
    ) && u.path() == "/api/timedtext"
}

#[tauri::command]
pub async fn yt_captions(
    http: State<'_, Http>,
    base_url: String,
) -> Result<Vec<YtCaptionLine>, String> {
    if !is_allowed_caption_url(&base_url) {
        return Err("Недопустимый адрес субтитров YouTube.".into());
    }
    let mut u = url::Url::parse(&base_url).map_err(|_| "Некорректный URL субтитров.")?;
    u.query_pairs_mut().append_pair("fmt", "json3");
    let mut resp = http
        .client_for_url(&u)
        .get(u)
        .header(reqwest::header::USER_AGENT, IOS_UA)
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(|_| "Не удалось загрузить субтитры YouTube.".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("Субтитры недоступны (HTTP {})", resp.status().as_u16()));
    }
    const MAX_CAPTION_BYTES: usize = 5 * 1024 * 1024;
    if resp
        .content_length()
        .is_some_and(|n| n > MAX_CAPTION_BYTES as u64)
    {
        return Err("Файл субтитров слишком большой.".to_string());
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|_| "Ошибка чтения субтитров.".to_string())?
    {
        if buf.len().saturating_add(chunk.len()) > MAX_CAPTION_BYTES {
            return Err("Файл субтитров слишком большой.".to_string());
        }
        buf.extend_from_slice(&chunk);
    }
    let raw = String::from_utf8(buf).map_err(|_| "Ошибка чтения субтитров.".to_string())?;
    Ok(parser::parse_json3_captions(&raw))
}

#[tauri::command]
pub async fn yt_like(
    http: State<'_, Http>,
    st: State<'_, YouTubeState>,
    video_id: String,
    like: bool,
) -> Result<(), String> {
    let vid = video_id.trim();
    if !parser::valid_video_id(vid) {
        return Err("Некорректный ID видео.".into());
    }
    let Some(cookies) = st.cookies() else {
        return Err("Подключите аккаунт YouTube через расширение, чтобы синхронизировать лайки.".into());
    };
    let endpoint = if like { "like/like" } else { "like/removelike" };
    innertube_web_post(
        &http,
        Some(&st),
        endpoint,
        json!({ "target": { "videoId": vid } }),
        Some(&cookies),
        None,
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn yt_watch_later_edit(
    http: State<'_, Http>,
    st: State<'_, YouTubeState>,
    video_id: String,
    add: bool,
) -> Result<(), String> {
    let vid = video_id.trim();
    if !parser::valid_video_id(vid) {
        return Err("Некорректный ID видео.".into());
    }
    let Some(cookies) = st.cookies() else {
        return Err("Подключите аккаунт YouTube через расширение для синхронизации «Смотреть позже».".into());
    };
    let action = if add {
        json!({ "action": "ACTION_ADD_VIDEO", "addedVideoId": vid })
    } else {
        json!({ "action": "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", "removedVideoId": vid })
    };
    innertube_web_post(
        &http,
        Some(&st),
        "browse/edit_playlist",
        json!({
            "playlistId": "WL",
            "actions": [action]
        }),
        Some(&cookies),
        None,
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn yt_subscribe(
    http: State<'_, Http>,
    st: State<'_, YouTubeState>,
    channel_id: String,
    subscribe: bool,
) -> Result<(), String> {
    let cid = channel_id.trim();
    if !(cid.starts_with("UC") && parser::valid_playlist_or_browse_id(cid)) {
        return Err("Некорректный ID канала.".into());
    }
    let Some(cookies) = st.cookies() else {
        return Err("Войдите в аккаунт YouTube, чтобы подписываться на каналы.".into());
    };
    let (endpoint, body) = if subscribe {
        (
            "subscription/subscribe",
            json!({ "channelIds": [cid], "params": "EgIIAhgA" }),
        )
    } else {
        ("subscription/unsubscribe", json!({ "channelIds": [cid] }))
    };
    innertube_web_post(&http, Some(&st), endpoint, body, Some(&cookies), None).await?;
    Ok(())
}

#[tauri::command]
pub fn audio_stream_register(
    http: State<'_, Http>,
    st: State<'_, YouTubeState>,
    url: String,
) -> Result<String, String> {
    st.streamer()
        .register_cdn_audio(url.trim(), &http.user_agent())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caption_url_validator_allows_only_youtube_timedtext() {
        assert!(is_allowed_caption_url(
            "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en"
        ));
        assert!(!is_allowed_caption_url(
            "https://evil.example.com/api/timedtext?v=dQw4w9WgXcQ"
        ));
        assert!(!is_allowed_caption_url(
            "http://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ"
        ));
        assert!(!is_allowed_caption_url(
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        ));
        assert!(!is_allowed_caption_url(
            "https://@www.youtube.com/api/timedtext?v=dQw4w9WgXcQ"
        ));
        assert!(!is_allowed_caption_url(
            "https://:@www.youtube.com/api/timedtext?v=dQw4w9WgXcQ"
        ));
    }

    #[test]
    fn ensures_music_chip_is_first_and_selected_by_default() {
        let chips = ensure_music_and_all_chips(
            vec![
                YtChip {
                    id: "all".into(),
                    label: "Все".into(),
                    selected: true,
                    continuation: Some("tok_all".into()),
                    query_fallback: None,
                },
                YtChip {
                    id: "music".into(),
                    label: "Музыка".into(),
                    selected: false,
                    continuation: Some("tok_music".into()),
                    query_fallback: None,
                },
            ],
            "music",
        );
        assert_eq!(chips[0].id, "music");
        assert!(chips[0].selected);
        assert_eq!(chips[1].id, "all");
        assert!(!chips[1].selected);
    }

    #[test]
    fn extract_visitor_data_accepts_modern_long_tokens() {
        let long_token = "Cgt4YzF2M2I1bjdtayj8_p67BjIKCgJSVRIEGgAgWw%3D%3D".repeat(12); // 576 chars
        let html = format!(r#"<html><script>ytcfg.set({{"VISITOR_DATA":"{long_token}"}});</script></html>"#);
        assert_eq!(
            extract_visitor_data_from_html(&html).as_deref(),
            Some(long_token.as_str())
        );
    }

    #[test]
    fn extract_formats_collects_sorted_deduplicated_video_qualities() {
        let sample = json!({
            "playabilityStatus": { "status": "OK" },
            "videoDetails": { "lengthSeconds": "210", "isLiveContent": false },
            "streamingData": {
                "adaptiveFormats": [
                    {
                        "itag": 140,
                        "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"",
                        "contentLength": "3400000",
                        "url": "https://rr1---sn-test.googlevideo.com/videoplayback?itag=140"
                    },
                    {
                        "itag": 313,
                        "mimeType": "video/webm; codecs=\"vp9\"",
                        "qualityLabel": "2160p",
                        "height": 2160,
                        "fps": 30,
                        "url": "https://rr1---sn-test.googlevideo.com/videoplayback?itag=313"
                    },
                    {
                        "itag": 248,
                        "mimeType": "video/webm; codecs=\"vp9\"",
                        "qualityLabel": "1080p",
                        "height": 1080,
                        "fps": 30,
                        "url": "https://rr1---sn-test.googlevideo.com/videoplayback?itag=248"
                    },
                    {
                        "itag": 137,
                        "mimeType": "video/mp4; codecs=\"avc1.640028\"",
                        "qualityLabel": "1080p",
                        "height": 1080,
                        "fps": 30,
                        "url": "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137"
                    },
                    {
                        "itag": 136,
                        "mimeType": "video/mp4; codecs=\"avc1.4d401f\"",
                        "qualityLabel": "720p",
                        "height": 720,
                        "fps": 30,
                        "url": "https://rr1---sn-test.googlevideo.com/videoplayback?itag=136"
                    },
                    {
                        "itag": 134,
                        "mimeType": "video/mp4; codecs=\"avc1.4d401e\"",
                        "qualityLabel": "360p",
                        "height": 360,
                        "fps": 30,
                        "url": "https://rr1---sn-test.googlevideo.com/videoplayback?itag=134"
                    }
                ]
            }
        });

        let extracted = extract_formats(&sample).expect("extracted formats");
        let labels: Vec<&str> = extracted
            .video_candidates
            .iter()
            .map(|c| c.quality_label.as_str())
            .collect();
        assert_eq!(labels, vec!["2160p", "1080p", "720p", "360p"]);
        // Duplicate 1080p must prefer H.264 MP4 (itag=137) over WebM VP9 (itag=248)
        assert!(extracted.video_candidates[1].url.contains("itag=137"));
        // Default auto stream picks 1080p for standard songs
        assert_eq!(
            extracted.video_url.as_ref().map(|v| v.2.as_str()),
            Some("1080p")
        );
    }

    #[test]
    fn encodes_youtube_search_filter_protobuf_params() {
        assert_eq!(encode_search_sp_params(None, None, None, None), None);
        assert_eq!(
            encode_search_sp_params(Some("relevance"), Some("any"), Some("any"), Some("all")),
            None
        );
        assert_eq!(
            encode_search_sp_params(Some("views"), None, None, None).as_deref(),
            Some("CAM=")
        );
        assert_eq!(
            encode_search_sp_params(Some("date"), None, None, None).as_deref(),
            Some("CAI=")
        );
        assert_eq!(
            encode_search_sp_params(None, Some("today"), None, None).as_deref(),
            Some("EgIIAg==")
        );
        assert_eq!(
            encode_search_sp_params(None, None, Some("short"), None).as_deref(),
            Some("EgIYAQ==")
        );
        assert_eq!(
            encode_search_sp_params(Some("views"), Some("month"), Some("medium"), Some("video"))
                .as_deref(),
            Some("CAMSBggEEAEYAw==")
        );
    }

    #[tokio::test]
    #[ignore]
    async fn live_midstream_range_serves_audio_and_video_without_403() {
        let http = Http::new();
        let st = YouTubeState::new();
        if let Some(saved) = auth::load_cookies() {
            let gen = st.set_checking(saved.clone(), None);
            st.commit_signed_in(
                gen,
                saved,
                YtUser {
                    channel_id: None,
                    name: "Test".into(),
                    handle: None,
                    avatar: None,
                },
            );
        }

        for vid in ["fLRm0XAA8B8", "c8NYOVATg5U", "JkuUuym-2AQ", "VD0NavcRutY"] {
            let stream = resolve_stream(&http, &st, vid)
                .await
                .unwrap_or_else(|e| panic!("resolve_stream({vid}) failed: {e}"));
            let audio_u = url::Url::parse(&stream.audio_url).expect("audio url");
            for range in ["bytes=0-65535", "bytes=524288-1572863", "bytes=1572864-2097151"] {
                let resp = st
                    .streamer()
                    .serve(&http.network, "GET", audio_u.path(), Some(range), None, false)
                    .await;
                assert_eq!(
                    resp.status().as_u16(),
                    206,
                    "audio range {range} on {vid} failed with HTTP {}",
                    resp.status().as_u16()
                );
                assert!(!resp.body().is_empty(), "empty body for {vid} {range}");
            }
            if let Some(ref vurl) = stream.video_url {
                let video_u = url::Url::parse(vurl).expect("video url");
                for range in ["bytes=0-65535", "bytes=524288-1572863"] {
                    let resp = st
                        .streamer()
                        .serve(&http.network, "GET", video_u.path(), Some(range), None, false)
                        .await;
                    assert_eq!(
                        resp.status().as_u16(),
                        206,
                        "video range {range} on {vid} failed with HTTP {}",
                        resp.status().as_u16()
                    );
                }
            }
        }
    }

    #[test]
    fn client_name_id_maps_known_innertube_clients() {
        assert_eq!(client_name_id("WEB"), Some("1"));
        assert_eq!(client_name_id("MWEB"), Some("2"));
        assert_eq!(client_name_id("IOS"), Some("5"));
        assert_eq!(client_name_id("TVHTML5"), Some("7"));
        assert_eq!(client_name_id("ANDROID_VR"), Some("28"));
        assert_eq!(client_name_id("VISIONOS"), Some("101"));
        assert_eq!(client_name_id("UNKNOWN"), None);
    }

    #[test]
    fn playability_reason_sanitization_and_bot_detection() {
        assert_eq!(
            sanitize_playability_reason("  Sign in\r\nto\tconfirm\n  you’re not a bot  "),
            "Sign in to confirm you’re not a bot"
        );
        let long = "a".repeat(250);
        assert_eq!(sanitize_playability_reason(&long).chars().count(), 160);

        assert!(is_bot_check_reason("Sign in to confirm you’re not a bot"));
        assert!(is_bot_check_reason("Sign in to confirm you're not a bot"));
        assert!(is_bot_check_reason("Войдите в аккаунт, чтобы подтвердить, что вы не бот"));
        assert!(!is_bot_check_reason("Video unavailable"));
        assert!(!is_bot_check_reason(""));
    }

    #[test]
    fn record_playability_preserves_higher_priority_reason() {
        let mut status = "ERR".to_owned();
        let mut reason = String::new();

        record_playability(
            &mut status,
            &mut reason,
            &json!({
                "playabilityStatus": {
                    "status": "LOGIN_REQUIRED",
                    "reason": "Войдите в аккаунт, чтобы подтвердить, что вы не бот"
                }
            }),
        );
        assert_eq!(status, "LOGIN_REQUIRED");
        assert!(is_bot_check_reason(&reason));

        // An OK response with zero usable formats must not hide the bot-check reason.
        record_playability(
            &mut status,
            &mut reason,
            &json!({ "playabilityStatus": { "status": "OK" } }),
        );
        assert_eq!(status, "LOGIN_REQUIRED");
        assert!(is_bot_check_reason(&reason));

        // Likewise an empty UNPLAYABLE response must not overwrite it.
        record_playability(
            &mut status,
            &mut reason,
            &json!({ "playabilityStatus": { "status": "UNPLAYABLE" } }),
        );
        assert_eq!(status, "LOGIN_REQUIRED");
        assert!(is_bot_check_reason(&reason));
    }

    #[test]
    fn webview_fallback_decision_respects_auth_and_status() {
        assert!(should_fallback_to_webview(true, "LOGIN_REQUIRED", ""));
        assert!(should_fallback_to_webview(true, "UNPLAYABLE", ""));
        assert!(should_fallback_to_webview(true, "OK", ""));
        assert!(should_fallback_to_webview(false, "OK", ""));
        assert!(should_fallback_to_webview(
            false,
            "LOGIN_REQUIRED",
            "Войдите в аккаунт, чтобы подтвердить, что вы не бот"
        ));
        assert!(should_fallback_to_webview(
            false,
            "LOGIN_REQUIRED",
            "Sign in to confirm you're not a bot"
        ));
        assert!(!should_fallback_to_webview(false, "LOGIN_REQUIRED", "Private video"));
        assert!(!should_fallback_to_webview(false, "LOGIN_REQUIRED", ""));
        assert!(!should_fallback_to_webview(
            false,
            "UNPLAYABLE",
            "Видео недоступно в вашей стране"
        ));
    }

    #[test]
    fn format_playability_error_reports_accurate_cause() {
        let bot = format_playability_error(
            "LOGIN_REQUIRED",
            "Войдите в аккаунт, чтобы подтвердить, что вы не бот",
            true,
        );
        assert!(bot.contains("не бот"));
        assert!(bot.contains("VPN"));

        let login_in = format_playability_error("LOGIN_REQUIRED", "Private video", true);
        assert!(login_in.contains("подтверждение аккаунта"));

        let login_out = format_playability_error("LOGIN_REQUIRED", "Please sign in", false);
        assert!(login_out.contains("Alcyrel Мост"));

        let age = format_playability_error("AGE_VERIFICATION_REQUIRED", "Age check", false);
        assert!(age.contains("возрастное"));

        let ok_no_url = format_playability_error("OK", "", true);
        assert!(ok_no_url.contains("прямой поток"));

        let custom = format_playability_error("UNPLAYABLE", "Видео недоступно в вашей стране", false);
        assert!(custom.contains("Видео недоступно в вашей стране"));

        let empty = format_playability_error("ERR", "", false);
        assert!(empty.contains("ограничено автором"));
    }
}
