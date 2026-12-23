mod rules;
mod player_login;
pub(crate) mod oauth;

use std::sync::{atomic::{AtomicBool, AtomicU32, Ordering}, Arc, Mutex};
use std::time::{Duration, Instant};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, State, Webview, WebviewUrl};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tokio::sync::oneshot;

pub const LABEL: &str = "spotify-player";
const HOME_RELOAD_COOLDOWN: Duration = Duration::from_secs(3);
const SPOTIFY_IDLE_UNLOAD: Duration = Duration::from_secs(5 * 60);
const SPOTIFY_COOKIE_URLS: &[&str] = &["https://open.spotify.com/", "https://accounts.spotify.com/"];
pub struct SpotifyState {
    enabled: AtomicBool,
    ready: AtomicBool,
    harmony_ready: AtomicBool,
    cookie_checked: AtomicBool,
    has_cookie: AtomicBool,
    applying_extension: AtomicBool,
    is_playing: AtomicBool,
    page_started: AtomicU32,
    page_finished_seq: AtomicU32,
    last_home_reload: Mutex<Option<Instant>>,
    login_window: Mutex<Option<String>>,
    idle_task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    gate: tokio::sync::Mutex<()>,
    playback_revision: AtomicU32,
    playback_dispatch: tokio::sync::Mutex<()>,
}
impl SpotifyState {
    pub fn new() -> Self {
        Self {
            enabled: AtomicBool::new(true),
            ready: AtomicBool::new(false),
            harmony_ready: AtomicBool::new(false),
            cookie_checked: AtomicBool::new(false),
            has_cookie: AtomicBool::new(false),
            applying_extension: AtomicBool::new(false),
            is_playing: AtomicBool::new(false),
            page_started: AtomicU32::new(0),
            page_finished_seq: AtomicU32::new(0),
            last_home_reload: Mutex::new(None),
            login_window: Mutex::new(None),
            idle_task: Mutex::new(None),
            gate: tokio::sync::Mutex::new(()),
            playback_revision: AtomicU32::new(0),
            playback_dispatch: tokio::sync::Mutex::new(()),
        }
    }

    pub fn is_signed_in(&self) -> bool {
        self.has_cookie.load(Ordering::Relaxed)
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
            tokio::time::sleep(SPOTIFY_IDLE_UNLOAD).await;
            let st = app_clone.state::<SpotifyState>();
            if st.is_playing.load(Ordering::Acquire)
                || st.applying_extension.load(Ordering::Acquire)
                || player_login::is_open(&st)
            {
                return;
            }
            let Ok(_gate) = st.gate.try_lock() else { return };
            if st.is_playing.load(Ordering::Acquire)
                || st.applying_extension.load(Ordering::Acquire)
                || player_login::is_open(&st)
            {
                return;
            }
            if let Some(view) = app_clone.get_webview(LABEL) {
                st.ready.store(false, Ordering::Relaxed);
                st.harmony_ready.store(false, Ordering::Relaxed);
                crate::stop_webview(&view).await;
                let _ = view.close();
                crate::journal::write("spotify", "unloaded idle spotify-player webview to reclaim memory");
            }
        }));
    }

    fn record_page_load_started(&self) -> u32 {
        self.page_started.fetch_add(1, Ordering::AcqRel).wrapping_add(1)
    }

    fn record_page_load_finished(&self) -> u32 {
        let seq = self.page_started.load(Ordering::Acquire);
        self.page_finished_seq.store(seq, Ordering::Release);
        seq
    }

    fn page_started_seq(&self) -> u32 {
        self.page_started.load(Ordering::Acquire)
    }

    fn has_navigation_finished_after(&self, started_before: u32) -> bool {
        let finished = self.page_finished_seq.load(Ordering::Acquire);
        let started = self.page_started.load(Ordering::Acquire);
        finished > started_before && started == finished
    }

    fn next_playback_revision(&self) -> u32 {
        self.playback_revision.fetch_add(1, Ordering::Relaxed).wrapping_add(1)
    }

    fn is_current_playback(&self, revision: u32) -> bool {
        self.playback_revision.load(Ordering::Relaxed) == revision
    }

    fn allow_home_reload(&self, now: Instant) -> bool {
        let Ok(mut last) = self.last_home_reload.lock() else { return false };
        if let Some(prev) = *last {
            if now.saturating_duration_since(prev) < HOME_RELOAD_COOLDOWN {
                return false;
            }
        }
        *last = Some(now);
        true
    }
}
pub fn prewarm_if_active(app: AppHandle) {
    let Ok(dir) = app.path().app_data_dir() else { return };
    let is_spotify = std::fs::read_to_string(dir.join("service.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["data"].as_str().map(|s| s == "spotify"))
        .unwrap_or(false);
    if !is_spotify { return; }
    app.state::<SpotifyState>().enabled.store(true, Ordering::Relaxed);
    tauri::async_runtime::spawn(async move {
        let Ok(url) = rules::target_url("home", None) else { return };
        let st = app.state::<SpotifyState>();
        let _gate = st.gate.lock().await;
        let _ = ensure_webview(&app, &st, url);
    });
}
fn main_only(window: &Webview) -> Result<(), String> {
    if window.label() != "main" { return Err("Команда доступна только в главном окне".into()); }
    Ok(())
}
const SCRIPT_ERROR: &str = "Страница Spotify не ответила. Попробуйте обновить её.";
fn script_error(_: impl std::fmt::Display) -> String { SCRIPT_ERROR.into() }
fn flush_diag(items: Option<&Value>) {
    let Some(list) = items.and_then(|v| v.as_array()) else { return };
    for item in list.iter().filter_map(|v| v.as_str()).take(10) {
        crate::journal::write("spotify", item);
    }
}
async fn eval(view: &Webview, script: &str) -> Result<String, String> {
    let (tx, rx) = oneshot::channel();
    let slot = Mutex::new(Some(tx));
    view.eval_with_callback(script.to_owned(), move |value| {
        if let Some(tx) = slot.lock().ok().and_then(|mut s| s.take()) { let _ = tx.send(value); }
    }).map_err(script_error)?;
    tokio::time::timeout(Duration::from_secs(3), rx).await.map_err(script_error)?.map_err(script_error)
}
fn hidden_rect() -> Rect {
    Rect { position: LogicalPosition::new(-4.0, -4.0).into(), size: LogicalSize::new(2.0, 2.0).into() }
}
fn has_sp_dc(view: &Webview) -> bool {
    view.cookies_for_url("https://open.spotify.com/".parse().unwrap())
        .map(|list| list.iter().any(|c| c.name() == "sp_dc" && !c.value().is_empty()))
        .unwrap_or(false)
}
fn spotify_webview_profile(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app.path().app_local_data_dir().map_err(script_error)?.join("spotify-webview"))
}

fn ensure_webview(app: &AppHandle, st: &SpotifyState, url: url::Url) -> Result<(Webview, bool), String> {
    if let Some(view) = app.get_webview(LABEL) {
        return Ok((view, false));
    }
    let target_rect = hidden_rect();
    let profile = spotify_webview_profile(app)?;
    let page_app = app.clone();
    let init = format!("{}\nwindow.__nocturneSpotifyLab?.configure({});\n{}", include_str!("filter.js"), st.enabled.load(Ordering::Relaxed),
        "if(location.origin==='https://open.spotify.com') { window.__nocturneSpotifyDrm=null; navigator.requestMediaKeySystemAccess?.('com.widevine.alpha',[{initDataTypes:['cenc'],audioCapabilities:[{contentType:'audio/mp4; codecs=\"mp4a.40.2\"'}]}]).then(()=>{window.__nocturneSpotifyDrm=true}).catch(()=>{window.__nocturneSpotifyDrm=false}); }");
    let builder = WebviewBuilder::new(LABEL, WebviewUrl::External(url))
        .data_directory(profile)
        .initialization_script(init)
        .on_navigation(rules::allowed_navigation)
        .on_download(|_,_| false)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_page_load(move |view, payload| {
            match payload.event() {
                PageLoadEvent::Started => {
                    let st = page_app.state::<SpotifyState>();
                    st.ready.store(false, Ordering::Relaxed);
                    st.harmony_ready.store(false, Ordering::Relaxed);
                    st.record_page_load_started();
                }
                PageLoadEvent::Finished => {
                    let st = page_app.state::<SpotifyState>();
                    st.record_page_load_finished();
                    let enabled = st.enabled.load(Ordering::Relaxed);
                    let _ = view.eval(format!("window.__nocturneSpotifyLab?.configure({enabled})"));
                    // Avoid firing premature frontend refreshes while browser_login or extension
                    // handoff is still verifying or rolling back cookies; they emit spotify:page once confirmed.
                    if !page_app
                        .state::<crate::browser_login::BrowserLoginState>()
                        .is_active(crate::deep_link::AuthService::Spotify)
                        && !st.applying_extension.load(Ordering::Acquire)
                    {
                        let _ = page_app.emit_to("main", "spotify:page", ());
                    }
                }
            }
        });
    let builder = match crate::net_proxy::browser_args(app, "") {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    };
    let parent = app.get_window("main").ok_or("Главное окно закрыто")?;
    let child = parent.add_child(builder, target_rect.position, target_rect.size).map_err(script_error)?;
    let _ = child.show();
    Ok((child, true))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HiddenPageProbe {
    Ready,
    Region,
    Login,
    Loading,
}

fn parse_hidden_probe(raw: &str) -> HiddenPageProbe {
    match raw.trim().trim_matches('"') {
        "ready" => HiddenPageProbe::Ready,
        "region" => HiddenPageProbe::Region,
        "login" => HiddenPageProbe::Login,
        _ => HiddenPageProbe::Loading,
    }
}

fn should_reload_hidden_home(url: &url::Url) -> bool {
    url.scheme() != "https" || url.host_str() != Some("open.spotify.com")
}

/// Whether `spotify_status` may promote `has_sp_dc` to `account = "in"` when `filter.js` has not
/// confirmed the DOM/token yet. Only safe on the actual `open.spotify.com` player (`phase == "ready"`).
fn can_use_cookie_account_fallback(phase: Option<&str>) -> bool {
    phase == Some("ready")
}

fn is_verified_spotify_me(profile: &Value, page_account: Option<&str>) -> bool {
    let Some(id) = profile.get("id").and_then(Value::as_str).map(str::trim) else {
        return false;
    };
    if id.is_empty() {
        return false;
    }
    id != "spotify_user" || page_account == Some("in")
}

fn is_spotify_teardown_error(err: &str) -> bool {
    matches!(
        err,
        "Плеер Spotify не готов" | "Ошибка запроса Spotify (MISSING)" | "MISSING"
    )
}

fn should_retry_spotify_me_error(err: &str, reloaded_during_me: bool) -> bool {
    is_spotify_teardown_error(err)
        || (reloaded_during_me && matches!(err, "SIGNED_OUT" | SCRIPT_ERROR))
}

const HIDDEN_PROBE_SCRIPT: &str = r#"(() => {
  if (location.origin === 'https://open.spotify.com' && window.__nocturneSpotifyLab) return 'ready';
  if (location.origin === 'https://www.spotify.com' && location.pathname.includes('why-not-available')) return 'region';
  if (['https://accounts.spotify.com','https://accounts.google.com','https://appleid.apple.com','https://idmsa.apple.com','https://www.facebook.com'].includes(location.origin)) return 'login';
  return 'loading';
})()"#;

async fn hidden_ready_view(app: &AppHandle, st: &SpotifyState, allow_non_ready: bool) -> Result<Webview, String> {
    let mut did_reload = false;
    let mut started_before = st.page_started_seq();
    let view = if let Some(v) = app.get_webview(LABEL) {
        let off_home = v.url().map(|u| should_reload_hidden_home(&u)).unwrap_or(false);
        if st.ready.load(Ordering::Relaxed) && !off_home {
            return Ok(v);
        }
        if off_home {
            let _gate = st.gate.lock().await;
            // Re-check inside gate and throttle so concurrent callers never cancel each other's navigation.
            if v.url().map(|u| should_reload_hidden_home(&u)).unwrap_or(false) && st.allow_home_reload(Instant::now()) {
                st.ready.store(false, Ordering::Relaxed);
                st.harmony_ready.store(false, Ordering::Relaxed);
                let app_seq = app.clone();
                if let Ok(seq) = crate::navigate_after_seq(&v, rules::target_url("home", None)?, move || {
                    app_seq.state::<SpotifyState>().page_started_seq()
                })
                .await
                {
                    started_before = seq;
                    did_reload = true;
                }
            }
        }
        v
    } else {
        st.ready.store(false, Ordering::Relaxed);
        let _gate = st.gate.lock().await;
        ensure_webview(app, st, rules::target_url("home", None)?)?.0
    };
    let probe = tokio::time::timeout(Duration::from_secs(12), async {
        for step in 0..70 {
            if let Ok(raw) = eval(&view, HIDDEN_PROBE_SCRIPT).await {
                match parse_hidden_probe(&raw) {
                    HiddenPageProbe::Ready => {
                        st.ready.store(true, Ordering::Relaxed);
                        return HiddenPageProbe::Ready;
                    }
                    other @ (HiddenPageProbe::Region | HiddenPageProbe::Login)
                        if !did_reload || st.has_navigation_finished_after(started_before) =>
                    {
                        return other;
                    }
                    _ => {}
                }
            }
            let delay_ms = if step < 8 { 30 } else if step < 20 { 55 } else { 100 };
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        }
        HiddenPageProbe::Loading
    }).await;
    match probe {
        Ok(HiddenPageProbe::Ready) => Ok(view),
        Ok(HiddenPageProbe::Region) => {
            if allow_non_ready {
                Ok(view)
            } else {
                Err("Spotify недоступен в этом регионе — включите VPN".into())
            }
        }
        Ok(HiddenPageProbe::Login) => {
            if allow_non_ready {
                Ok(view)
            } else {
                st.has_cookie.store(false, Ordering::Relaxed);
                st.cookie_checked.store(true, Ordering::Relaxed);
                Err("SIGNED_OUT".into())
            }
        }
        _ => Err("Страница Spotify ещё загружается. Повторите через пару секунд.".into()),
    }
}

async fn run_lab_job(view: &Webview, spec: Value) -> Result<Value, String> {
    let key = uuid::Uuid::new_v4().simple().to_string();
    let key_json = serde_json::to_string(&key).unwrap();
    let kind = spec["kind"].as_str().unwrap_or("unknown");
    let target = spec["path"].as_str().and_then(|p| p.split('?').next()).unwrap_or("");
    let started = eval(view, &format!("window.__nocturneSpotifyLab?.startJob({key_json}, {spec}) ?? false")).await?;
    if started != "true" { return Err("Плеер Spotify не готов".into()); }
    let drop_job = || {
        let _ = view.eval(format!("window.__nocturneSpotifyLab?.dropJob?.({key_json})"));
    };
    for step in 0..120 {
        let raw = match eval(view, &format!("window.__nocturneSpotifyLab?.pollJob({key_json}) ?? {{done:true,ok:false,error:'MISSING'}}")).await {
            Ok(r) => r,
            Err(e) => { drop_job(); return Err(e); }
        };
        let poll: Value = match serde_json::from_str(&raw) {
            Ok(p) => p,
            Err(e) => { drop_job(); return Err(script_error(e)); }
        };
        if poll["done"].as_bool() == Some(true) {
            if poll["ok"].as_bool() == Some(true) { return Ok(poll["data"].clone()); }
            let code = poll["error"].as_str().unwrap_or("ERROR");
            crate::journal::write("spotify", &format!("lab {kind} {target} failed: {code}"));
            return Err(match code {
                "SIGNED_OUT" | "HTTP_401" => "SIGNED_OUT".into(),
                "HTTP_429" => "Spotify временно ограничил запросы (HTTP_429). Подождите пару секунд и повторите.".into(),
                _ => format!("Ошибка запроса Spotify ({code})"),
            });
        }
        let delay_ms = if step < 12 { 15 } else if step < 25 { 35 } else if step < 40 { 65 } else { 100 };
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    }
    drop_job();
    crate::journal::write("spotify", &format!("lab {kind} {target} timed out"));
    Err("Превышено время ожидания ответа от Spotify".into())
}

#[tauri::command]
pub async fn spotify_filter(app: AppHandle, window: Webview, enabled: bool, st: State<'_, SpotifyState>) -> Result<(), String> {
    main_only(&window)?;
    st.enabled.store(enabled,Ordering::Relaxed);
    if let Some(view) = app.get_webview(LABEL) {
        view.eval(format!("window.__nocturneSpotifyLab?.configure({enabled})")).map_err(script_error)?;
    }
    Ok(())
}
#[tauri::command]
pub async fn spotify_control(app: AppHandle, window: Webview, action: String, value: Option<f64>, st: State<'_, SpotifyState>) -> Result<bool,String> {
    main_only(&window)?;
    if !rules::control_allowed(&action, value) { return Err("Неизвестное действие Spotify".into()); }
    match action.as_str() {
        "play" | "next" | "previous" => {
            st.is_playing.store(true, Ordering::Release);
            st.cancel_idle_unload();
        }
        "toggle" => {
            st.cancel_idle_unload();
        }
        "pause" => {
            st.is_playing.store(false, Ordering::Release);
            st.arm_idle_unload(&app);
        }
        _ => {
            if !st.is_playing.load(Ordering::Acquire) {
                st.arm_idle_unload(&app);
            }
        }
    }
    let _dispatch = if matches!(action.as_str(), "pause" | "play" | "toggle" | "next" | "previous" | "reload") {
        let revision = st.next_playback_revision();
        let lock = st.playback_dispatch.lock().await;
        if !st.is_current_playback(revision) { return Ok(false); }
        Some(lock)
    } else {
        None
    };
    let Some(view) = app.get_webview(LABEL) else { return Ok(false) };
    if action == "reload" {
        st.ready.store(false, Ordering::Relaxed);
        st.harmony_ready.store(false, Ordering::Relaxed);
        view.reload().map_err(script_error)?;
        return Ok(true);
    }
    let value = value.map_or_else(|| "null".to_owned(), |value| value.to_string());
    let raw = eval(&view,&format!("window.__nocturneSpotifyLab?.control({}, {value}) ?? false", serde_json::to_string(&action).unwrap())).await?;
    Ok(raw == "true")
}

fn sanitize_fallback_embed(raw: Option<&Value>) -> Value {
    let Some(obj) = raw.and_then(Value::as_object) else { return Value::Null };
    let Some(entity) = obj.get("entity").and_then(Value::as_str).filter(|e| matches!(*e, "playlist" | "album" | "artist" | "track")) else {
        return Value::Null;
    };
    let Some(id) = obj.get("id").and_then(Value::as_str).filter(|id| rules::valid_spotify_id(id)) else {
        return Value::Null;
    };
    json!({ "entity": entity, "id": id })
}

async fn login_via_browser(app: &AppHandle, st: &SpotifyState) -> Result<bool, String> {
    if player_login::is_open(st)
        || app
            .state::<crate::browser_login::BrowserLoginState>()
            .is_active(crate::deep_link::AuthService::Spotify)
    {
        return Err("Завершите текущий вход Spotify.".into());
    }

    let wrote_cookies = Arc::new(AtomicBool::new(false));
    st.cancel_idle_unload();
    let wrote_cookies_inner = Arc::clone(&wrote_cookies);
    let app_inner = app.clone();
    let authenticated = crate::browser_login::run_service_login(
        app,
        crate::deep_link::AuthService::Spotify,
        move |validated| {
            let app = app_inner.clone();
            let wrote_cookies = Arc::clone(&wrote_cookies_inner);
            async move {
                use crate::browser_login::{BrowserLoginState, HandoffOutcome};
                if !app
                    .state::<BrowserLoginState>()
                    .is_active(crate::deep_link::AuthService::Spotify)
                {
                    return HandoffOutcome::Failed("Вход Spotify отменён.".into());
                }
                let _ = app.emit_to("main", "spotify:browser-returned", true);
                let st = app.state::<SpotifyState>();
                let home_url = match rules::target_url("home", None) {
                    Ok(u) => u,
                    Err(err) => return HandoffOutcome::Failed(err),
                };

                let (view, started_before) = {
                    let _gate = st.gate.lock().await;
                    if !app
                        .state::<BrowserLoginState>()
                        .is_active(crate::deep_link::AuthService::Spotify)
                    {
                        return HandoffOutcome::Failed("Вход Spotify отменён.".into());
                    }
                    let (view, _) = match ensure_webview(&app, &st, home_url.clone()) {
                        Ok(v) => v,
                        Err(err) => return HandoffOutcome::Failed(err),
                    };
                    wrote_cookies.store(true, Ordering::Release);
                    crate::stop_webview(&view).await;
                    let _ = crate::clear_webview_profile(&view).await;
                    if let Err(err) = crate::session_cookies::write(
                        &view,
                        validated.cookies,
                        "Не удалось передать вход в плеер Spotify.",
                    )
                    .await
                    {
                        return HandoffOutcome::Failed(err);
                    }
                    st.ready.store(false, Ordering::Relaxed);
                    st.harmony_ready.store(false, Ordering::Relaxed);
                    st.cookie_checked.store(false, Ordering::Relaxed);
                    st.has_cookie.store(false, Ordering::Relaxed);
                    let app_seq = app.clone();
                    let started_before = match crate::navigate_after_seq(&view, home_url, move || {
                        app_seq.state::<SpotifyState>().page_started_seq()
                    })
                    .await
                    .map_err(script_error)
                    {
                        Ok(seq) => seq,
                        Err(err) => return HandoffOutcome::Failed(err),
                    };
                    (view, started_before)
                };

                let mut retried = false;
                loop {
                    if retried {
                        st.ready.store(false, Ordering::Relaxed);
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        if !app
                            .state::<BrowserLoginState>()
                            .is_active(crate::deep_link::AuthService::Spotify)
                        {
                            return HandoffOutcome::Failed("Вход Spotify отменён.".into());
                        }
                    }

                    let probe = tokio::time::timeout(Duration::from_secs(20), async {
                        for step in 0..130 {
                            if !app
                                .state::<BrowserLoginState>()
                                .is_active(crate::deep_link::AuthService::Spotify)
                            {
                                return HiddenPageProbe::Loading;
                            }
                            if st.has_navigation_finished_after(started_before) {
                                if let Ok(raw) = eval(&view, HIDDEN_PROBE_SCRIPT).await {
                                    if st.has_navigation_finished_after(started_before) {
                                        match parse_hidden_probe(&raw) {
                                            HiddenPageProbe::Ready => {
                                                st.ready.store(true, Ordering::Relaxed);
                                                return HiddenPageProbe::Ready;
                                            }
                                            other @ (HiddenPageProbe::Region | HiddenPageProbe::Login) => {
                                                return other;
                                            }
                                            HiddenPageProbe::Loading => {}
                                        }
                                    }
                                }
                            }
                            let delay_ms = if step < 10 { 40 } else if step < 25 { 80 } else { 150 };
                            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                        }
                        HiddenPageProbe::Loading
                    })
                    .await;

                    if !app
                        .state::<BrowserLoginState>()
                        .is_active(crate::deep_link::AuthService::Spotify)
                    {
                        return HandoffOutcome::Failed("Вход Spotify отменён.".into());
                    }

                    match probe {
                        Ok(HiddenPageProbe::Region) => {
                            return HandoffOutcome::Failed(
                                "Spotify недоступен в этом регионе — включите VPN".into(),
                            );
                        }
                        Ok(HiddenPageProbe::Login) => {
                            st.has_cookie.store(false, Ordering::Relaxed);
                            st.cookie_checked.store(true, Ordering::Relaxed);
                            let _ = app.emit_to("main", "spotify:browser-returned", false);
                            return HandoffOutcome::NeedLogin;
                        }
                        Ok(HiddenPageProbe::Ready) => {}
                        _ => {
                            return HandoffOutcome::Failed(
                                "Страница Spotify не успела загрузиться. Проверьте сеть или VPN и повторите."
                                    .into(),
                            );
                        }
                    }

                    let nav_before_me = st.page_started_seq();
                    let me_res = run_lab_job(
                        &view,
                        json!({ "kind": "api", "method": "GET", "path": "/me?fresh=1", "fallbackEmbed": Value::Null }),
                    )
                    .await;
                    let reloaded_during_me = st.page_started_seq() != nav_before_me;

                    match me_res {
                        Ok(profile) => {
                            let page_account_raw = eval(&view, "window.__nocturneSpotifyLab?.account() ?? null")
                                .await
                                .unwrap_or_default();
                            let page_account: Option<String> = serde_json::from_str(&page_account_raw).ok();
                            if !app
                                .state::<BrowserLoginState>()
                                .is_active(crate::deep_link::AuthService::Spotify)
                            {
                                return HandoffOutcome::Failed("Вход Spotify отменён.".into());
                            }
                            if is_verified_spotify_me(&profile, page_account.as_deref()) {
                                st.has_cookie.store(true, Ordering::Relaxed);
                                st.cookie_checked.store(true, Ordering::Relaxed);
                                return HandoffOutcome::Authenticated;
                            } else if !retried && st.page_started_seq() != nav_before_me {
                                crate::journal::write(
                                    "spotify",
                                    "browser login /me verification interrupted by page reload, retrying once",
                                );
                                retried = true;
                                continue;
                            } else {
                                st.has_cookie.store(false, Ordering::Relaxed);
                                st.cookie_checked.store(true, Ordering::Relaxed);
                                let _ = app.emit_to("main", "spotify:browser-returned", false);
                                return HandoffOutcome::NeedLogin;
                            }
                        }
                        Err(e) if !retried && should_retry_spotify_me_error(&e, reloaded_during_me) => {
                            crate::journal::write(
                                "spotify",
                                &format!("browser login /me interrupted by page reload ({e}), retrying once"),
                            );
                            retried = true;
                            continue;
                        }
                        Err(e) if e == "SIGNED_OUT" => {
                            st.has_cookie.store(false, Ordering::Relaxed);
                            st.cookie_checked.store(true, Ordering::Relaxed);
                            let _ = app.emit_to("main", "spotify:browser-returned", false);
                            return HandoffOutcome::NeedLogin;
                        }
                        Err(other) => return HandoffOutcome::Failed(other),
                    }
                }
            }
        },
    )
    .await;

    match authenticated {
        Ok(true) => {
            let _ = app.emit_to("main", "spotify:page", ());
            Ok(true)
        }
        other => {
            if wrote_cookies.load(Ordering::Acquire) {
                let _gate = st.gate.lock().await;
                st.ready.store(false, Ordering::Relaxed);
                st.harmony_ready.store(false, Ordering::Relaxed);
                st.cookie_checked.store(false, Ordering::Relaxed);
                st.has_cookie.store(false, Ordering::Relaxed);
                if let Some(view) = app.get_webview(LABEL) {
                    crate::stop_webview(&view).await;
                    let _ = crate::clear_webview_profile(&view).await;
                    if let Ok(home_url) = rules::target_url("home", None) {
                        let _ = view.navigate(home_url);
                    }
                }
            }
            other
        }
    }
}

pub(crate) async fn apply_extension_cookies(
    app: &AppHandle,
    cookies: Vec<crate::session_cookies::SessionCookie>,
) -> Result<Option<String>, String> {
    struct ApplyingGuard<'a>(&'a SpotifyState);
    impl Drop for ApplyingGuard<'_> {
        fn drop(&mut self) {
            self.0.applying_extension.store(false, Ordering::Release);
        }
    }

    let st = app.state::<SpotifyState>();
    st.cancel_idle_unload();
    st.applying_extension.store(true, Ordering::Release);
    let _applying = ApplyingGuard(&st);

    let home_url = rules::target_url("home", None)?;
    let (view, started_before, had_prev_session, prev_cookies) = {
        let _gate = st.gate.lock().await;
        let (view, _) = ensure_webview(app, &st, home_url.clone())?;
        let had_prev_session = st.has_cookie.load(Ordering::Relaxed) || has_sp_dc(&view);
        let prev_cookies = if had_prev_session {
            crate::session_cookies::read_for_urls(&view, SPOTIFY_COOKIE_URLS)
        } else {
            Vec::new()
        };
        crate::stop_webview(&view).await;
        let _ = crate::clear_webview_profile(&view).await;
        if let Err(err) = crate::session_cookies::write(
            &view,
            cookies,
            "Не удалось передать вход в плеер Spotify.",
        )
        .await
        {
            if had_prev_session && !prev_cookies.is_empty() {
                let _ = crate::session_cookies::write(
                    &view,
                    prev_cookies,
                    "Не удалось восстановить сессию Spotify.",
                )
                .await;
                let _ = view.navigate(home_url);
            }
            return Err(err);
        }
        st.ready.store(false, Ordering::Relaxed);
        st.harmony_ready.store(false, Ordering::Relaxed);
        st.cookie_checked.store(false, Ordering::Relaxed);
        st.has_cookie.store(false, Ordering::Relaxed);
        let app_seq = app.clone();
        let started_before = crate::navigate_after_seq(&view, home_url, move || {
            app_seq.state::<SpotifyState>().page_started_seq()
        })
        .await
        .map_err(script_error)?;
        (view, started_before, had_prev_session, prev_cookies)
    };

    let mut retried = false;
    let outcome: Result<Option<String>, String> = loop {
        if retried {
            st.ready.store(false, Ordering::Relaxed);
            tokio::time::sleep(Duration::from_millis(220)).await;
        }

        let probe = tokio::time::timeout(Duration::from_secs(20), async {
            for step in 0..130 {
                if st.has_navigation_finished_after(started_before) {
                    if let Ok(raw) = eval(&view, HIDDEN_PROBE_SCRIPT).await {
                        if st.has_navigation_finished_after(started_before) {
                            match parse_hidden_probe(&raw) {
                                HiddenPageProbe::Ready => {
                                    st.ready.store(true, Ordering::Relaxed);
                                    return HiddenPageProbe::Ready;
                                }
                                other @ (HiddenPageProbe::Region | HiddenPageProbe::Login) => {
                                    return other;
                                }
                                HiddenPageProbe::Loading => {}
                            }
                        }
                    }
                }
                let delay_ms = if step < 10 { 40 } else if step < 25 { 80 } else { 150 };
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            HiddenPageProbe::Loading
        })
        .await;

        match probe {
            Ok(HiddenPageProbe::Region) => {
                break Err("Spotify недоступен в этом регионе — включите VPN.".into());
            }
            Ok(HiddenPageProbe::Login) => {
                st.has_cookie.store(false, Ordering::Relaxed);
                st.cookie_checked.store(true, Ordering::Relaxed);
                break Ok(None);
            }
            Ok(HiddenPageProbe::Ready) => {}
            _ => {
                break Err(
                    "Страница Spotify не успела загрузиться. Проверьте сеть или VPN и повторите."
                        .into(),
                );
            }
        }

        let nav_before_me = st.page_started_seq();
        let me_res = run_lab_job(
            &view,
            json!({ "kind": "api", "method": "GET", "path": "/me?fresh=1", "fallbackEmbed": Value::Null }),
        )
        .await;
        let reloaded_during_me = st.page_started_seq() != nav_before_me;

        match me_res {
            Ok(profile) => {
                let page_account_raw =
                    eval(&view, "window.__nocturneSpotifyLab?.account() ?? null")
                        .await
                        .unwrap_or_default();
                let page_account: Option<String> = serde_json::from_str(&page_account_raw).ok();
                if is_verified_spotify_me(&profile, page_account.as_deref()) {
                    st.has_cookie.store(true, Ordering::Relaxed);
                    st.cookie_checked.store(true, Ordering::Relaxed);
                    let name = profile["display_name"]
                        .as_str()
                        .or_else(|| profile["id"].as_str())
                        .unwrap_or("Spotify")
                        .to_owned();
                    break Ok(Some(name));
                } else if !retried && st.page_started_seq() != nav_before_me {
                    crate::journal::write(
                        "spotify",
                        "extension bridge /me verification interrupted by page reload, retrying once",
                    );
                    retried = true;
                    continue;
                } else {
                    st.has_cookie.store(false, Ordering::Relaxed);
                    st.cookie_checked.store(true, Ordering::Relaxed);
                    break Ok(None);
                }
            }
            Err(e) if !retried && should_retry_spotify_me_error(&e, reloaded_during_me) => {
                crate::journal::write(
                    "spotify",
                    &format!("extension bridge /me interrupted by page reload ({e}), retrying once"),
                );
                retried = true;
                continue;
            }
            Err(e) if e == "SIGNED_OUT" => {
                st.has_cookie.store(false, Ordering::Relaxed);
                st.cookie_checked.store(true, Ordering::Relaxed);
                break Ok(None);
            }
            Err(other) => break Err(other),
        }
    };

    drop(_applying);
    match outcome {
        Ok(Some(name)) => {
            crate::journal::write("spotify", "connected Spotify account via Alcyrel bridge");
            let _ = app.emit_to("main", "spotify:page", ());
            Ok(Some(name))
        }
        other => {
            let _gate = st.gate.lock().await;
            st.ready.store(false, Ordering::Relaxed);
            st.harmony_ready.store(false, Ordering::Relaxed);
            crate::stop_webview(&view).await;
            let _ = crate::clear_webview_profile(&view).await;
            if had_prev_session && !prev_cookies.is_empty() {
                let restored = crate::session_cookies::write(
                    &view,
                    prev_cookies,
                    "Не удалось восстановить сессию Spotify.",
                )
                .await
                .is_ok();
                st.cookie_checked.store(restored, Ordering::Relaxed);
                st.has_cookie.store(restored, Ordering::Relaxed);
                crate::journal::write(
                    "spotify",
                    "extension bridge handoff failed; preserved previous Spotify session cookies",
                );
            } else {
                st.cookie_checked.store(false, Ordering::Relaxed);
                st.has_cookie.store(false, Ordering::Relaxed);
            }
            if let Ok(url) = rules::target_url("home", None) {
                let _ = view.navigate(url);
            }
            other
        }
    }
}

#[tauri::command]
pub async fn spotify_status(app: AppHandle, window: Webview, request: Option<Value>, st: State<'_,SpotifyState>) -> Result<Value,String> {
    main_only(&window)?;
    if let Some(req) = request {
        st.cancel_idle_unload();
        let kind = req["kind"].as_str().unwrap_or_default();
        if kind == "login_start" {
            if app
                .state::<crate::browser_login::BrowserLoginState>()
                .is_active(crate::deep_link::AuthService::Spotify)
            {
                return Err("Завершите текущий вход Spotify.".into());
            }
            let _gate = st.gate.lock().await;
            player_login::open(&app, &st)?;
            return Ok(json!({ "loginOpen": player_login::is_open(&st) }));
        }
        if kind == "browser_login" {
            let authenticated = login_via_browser(&app, &st).await?;
            return Ok(json!({ "authenticated": authenticated }));
        }
        if kind == "browser_cancel" {
            app.state::<crate::browser_login::BrowserLoginState>()
                .cancel_and_wait(crate::deep_link::AuthService::Spotify)
                .await;
            return Ok(json!({ "ok": true }));
        }
        // Start commands may spend seconds waiting for WebView2. A newer command or pause takes precedence.
        let play_revision = matches!(kind, "play" | "logout").then(|| st.next_playback_revision());
        if kind == "volume" {
            let Some(view) = app.get_webview(LABEL) else { return Ok(json!({ "ok": false })) };
            let vol = req["volume"].as_f64().unwrap_or(0.8).clamp(0.0, 1.0);
            let muted = req["muted"].as_bool().unwrap_or(false);
            view.eval(format!("window.__nocturneSpotifyLab?.setVolume({vol}, {muted})")).map_err(script_error)?;
            return Ok(json!({ "ok": true }));
        }
        if kind == "warm" {
            let Some(view) = app.get_webview(LABEL) else { return Ok(json!({ "ok": false })) };
            let id_arg = match req.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                Some(id) if rules::valid_spotify_id(id) => serde_json::to_string(id).unwrap(),
                Some(_) => return Err("Некорректный ID трека Spotify".into()),
                None => "null".to_owned(),
            };
            let _ = view.eval(format!("window.__nocturneSpotifyLab?.warmNextTrack?.({id_arg})"));
            return Ok(json!({ "ok": true }));
        }
        if kind == "logout" {
            app.state::<crate::browser_login::BrowserLoginState>()
                .cancel_and_wait(crate::deep_link::AuthService::Spotify)
                .await;
            let _gate = st.gate.lock().await;
            let _dispatch = st.playback_dispatch.lock().await;
            player_login::close(&app, &st)?;
            st.ready.store(false, Ordering::Relaxed);
            st.harmony_ready.store(false, Ordering::Relaxed);
            st.cookie_checked.store(false, Ordering::Relaxed);
            st.has_cookie.store(false, Ordering::Relaxed);
            st.is_playing.store(false, Ordering::Release);
            let home_url = rules::target_url("home", None)?;
            let (view, _) = ensure_webview(&app, &st, home_url.clone())?;
            crate::clear_webview_profile(&view).await.map_err(|_| "Не удалось очистить сессию Spotify. Повторите выход.")?;
            view.navigate(home_url).map_err(script_error)?;
            crate::browser_login::clear_saved_profiles(&app).await;
            st.arm_idle_unload(&app);
            return Ok(json!({ "ok": true }));
        }
        let view = hidden_ready_view(&app, &st, kind == "init").await?;
        if kind != "init" {
            let result = match kind {
                "play" => {
                    let revision = play_revision.ok_or("Missing playback revision")?;
                    if !st.is_current_playback(revision) { return Ok(json!({ "ok": false })); }
                    let id = req["id"].as_str().filter(|id| rules::valid_spotify_id(id)).ok_or("Некорректный ID трека Spotify")?;
                    let start_at = req["startAt"].as_f64().unwrap_or(0.0).clamp(0.0, 86_400.0);
                    let vol_arg = req["volume"].as_f64().map(|v| v.clamp(0.0, 1.0).to_string()).unwrap_or_else(|| "null".into());
                    let muted_arg = req["muted"].as_bool().map(|m| m.to_string()).unwrap_or_else(|| "null".into());
                    let context_uri = req["contextUri"].as_str().map(str::trim).filter(|s| rules::valid_context_uri(s));
                    let album_id = req["albumId"].as_str().map(str::trim).filter(|s| rules::valid_spotify_id(s));
                    let track_uid = req["trackUid"].as_str().map(str::trim).filter(|s| rules::valid_track_uid(s));
                    let prefer_context = req["preferContext"].as_bool().unwrap_or(false);
                    let context_arg = json!({
                        "contextUri": context_uri,
                        "albumId": album_id,
                        "trackUid": track_uid,
                        "preferContext": prefer_context,
                    });
                    if !st.harmony_ready.load(Ordering::Relaxed) {
                        let _ = tokio::time::timeout(Duration::from_secs(3), async {
                            for _ in 0..12 {
                                if !st.is_current_playback(revision) { break; }
                                let ready = eval(&view, "(() => { const s = window.__nocturneSpotifyLab?.stats(); return Boolean(s && (s.hasHarmony || s.hasApi)) || window.__nocturneSpotifyLab?.account() === 'out'; })()").await.unwrap_or_default();
                                if ready == "true" { break; }
                                tokio::time::sleep(Duration::from_millis(100)).await;
                            }
                        }).await;
                    }
                    let _dispatch = st.playback_dispatch.lock().await;
                    if !st.is_current_playback(revision) { return Ok(json!({ "ok": false })); }
                    let raw = eval(
                        &view,
                        &format!(
                            "(() => {{ const ok = window.__nocturneSpotifyLab?.playTrack({}, {start_at}, {vol_arg}, {muted_arg}, {}) ?? false; const st = window.__nocturneSpotifyLab?.stats() ?? {{}}; const diag = window.__nocturneSpotifyLab?.takeDiagnostics?.() ?? []; return {{ ok, drm: window.__nocturneSpotifyDrm ?? null, hasHarmony: Boolean(st.hasHarmony || st.hasApi), err: st.lastPlayError || '', method: st.lastPlayMethod || '', diag }}; }})()",
                            serde_json::to_string(id).unwrap(),
                            serde_json::to_string(&context_arg).unwrap()
                        ),
                    ).await?;
                    let res: Value = serde_json::from_str(&raw).map_err(script_error)?;
                    let ok = res["ok"].as_bool() == Some(true);
                    if res["hasHarmony"].as_bool() == Some(true) {
                        st.harmony_ready.store(true, Ordering::Relaxed);
                    }
                    flush_diag(res.get("diag"));
                    if res["drm"].as_bool() == Some(false) {
                        crate::journal::write("spotify", "play requested while Widevine DRM unavailable");
                    }
                    if !ok {
                        crate::journal::write("spotify", "playTrack rejected");
                    } else {
                        st.is_playing.store(true, Ordering::Release);
                        st.cancel_idle_unload();
                        if res["hasHarmony"].as_bool() == Some(false) {
                            crate::journal::write("spotify", &format!("play requested without Harmony handle (method={})", res["method"].as_str().unwrap_or("")));
                        } else if let Some(err) = res["err"].as_str().filter(|s| !s.is_empty()) {
                            crate::journal::write("spotify", &format!("play notice: {err}"));
                        }
                    }
                    Ok(json!({ "ok": ok }))
                }
                "waveform" => {
                    let id = req["id"].as_str().filter(|id| rules::valid_spotify_id(id)).ok_or("Некорректный ID трека Spotify")?;
                    run_lab_job(&view, json!({ "kind": "waveform", "id": id })).await
                }
                "embed" => {
                    let entity = req["entity"].as_str().filter(|e| matches!(*e, "playlist" | "album" | "artist" | "track")).ok_or("Неизвестный тип объекта Spotify")?;
                    let id = req["id"].as_str().filter(|id| rules::valid_spotify_id(id)).ok_or("Некорректный ID Spotify")?;
                    run_lab_job(&view, json!({ "kind": "embed", "entity": entity, "id": id })).await
                }
                "api" => {
                    let method = req["method"].as_str().unwrap_or("GET");
                    let path = req["path"].as_str().filter(|p| rules::valid_api_path(method, p)).ok_or("Недопустимый запрос к API Spotify")?;
                    let fallback = sanitize_fallback_embed(req.get("fallbackEmbed"));
                    run_lab_job(&view, json!({ "kind": "api", "method": method, "path": path, "fallbackEmbed": fallback })).await
                }
                _ => Err("Неизвестный запрос к Spotify".into()),
            };
            if matches!(&result, Err(e) if e == "SIGNED_OUT") {
                st.has_cookie.store(false, Ordering::Relaxed);
                st.cookie_checked.store(true, Ordering::Relaxed);
            }
            if kind != "play" && !st.is_playing.load(Ordering::Acquire) {
                st.arm_idle_unload(&app);
            }
            return result;
        }
    }
    let Some(view) = app.get_webview(LABEL) else { return Ok(json!({"open":false,"enabled":st.enabled.load(Ordering::Relaxed),"loginOpen":player_login::is_open(&st)})) };
    let raw = eval(&view, r#"(() => {
      const origin=location.origin;
      const phase=origin==='https://www.spotify.com' && location.pathname.includes('why-not-available')?'region':origin==='https://open.spotify.com'?'ready':['https://accounts.spotify.com','https://accounts.google.com','https://appleid.apple.com','https://idmsa.apple.com','https://www.facebook.com'].includes(origin)?'login':'loading';
      const diag=window.__nocturneSpotifyLab?.takeDiagnostics?.()??[];
      return {open:true,phase,title:document.title.slice(0,160),drm:window.__nocturneSpotifyDrm??null,playing:window.__nocturneSpotifyLab?.playing()??null,nowPlaying:window.__nocturneSpotifyLab?.nowPlaying()??null,account:window.__nocturneSpotifyLab?.account()??null,diag,...(window.__nocturneSpotifyLab?.stats()??{})};
    })()"#).await?;
    let mut status: Value = serde_json::from_str(&raw).map_err(script_error)?;
    if !status.is_object() {
        return Err(script_error("invalid status payload"));
    }
    let diag = status.as_object_mut().and_then(|o| o.remove("diag"));
    flush_diag(diag.as_ref());
    if status["phase"].as_str() == Some("ready") {
        st.ready.store(true, Ordering::Relaxed);
    }
    let playing_now = status["playing"].as_bool().unwrap_or(false);
    st.is_playing.store(playing_now, Ordering::Release);
    if playing_now {
        st.cancel_idle_unload();
    } else {
        st.arm_idle_unload(&app);
    }
    match status["account"].as_str() {
        Some("in") => {
            st.has_cookie.store(true, Ordering::Relaxed);
            st.cookie_checked.store(true, Ordering::Relaxed);
            status["accountSource"] = json!("page");
        }
        Some("out") => {
            // Explicit "out" from the page (login button or anonymous token): never overwrite with stale cached has_cookie.
            st.has_cookie.store(false, Ordering::Relaxed);
            st.cookie_checked.store(true, Ordering::Relaxed);
            status["accountSource"] = json!("page");
        }
        _ if can_use_cookie_account_fallback(status["phase"].as_str()) => {
            let has_cookie = if !st.cookie_checked.swap(true, Ordering::Relaxed) {
                let c = has_sp_dc(&view);
                st.has_cookie.store(c, Ordering::Relaxed);
                c
            } else {
                st.has_cookie.load(Ordering::Relaxed)
            };
            if has_cookie {
                status["account"] = json!("in");
                status["accountSource"] = json!("cookie");
            }
        }
        _ => {}
    }
    status["loginOpen"] = json!(player_login::is_open(&st));
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_fallback_embed_strictly() {
        let valid = json!({ "entity": "playlist", "id": "37i9dQZF1DXcBWIGoYBM5M", "extra": "dropped" });
        assert_eq!(
            sanitize_fallback_embed(Some(&valid)),
            json!({ "entity": "playlist", "id": "37i9dQZF1DXcBWIGoYBM5M" })
        );
        for invalid in [
            json!(null),
            json!("playlist"),
            json!({ "entity": "evil", "id": "37i9dQZF1DXcBWIGoYBM5M" }),
            json!({ "entity": "playlist", "id": "../bad" }),
        ] {
            assert_eq!(sanitize_fallback_embed(Some(&invalid)), Value::Null);
        }
    }

    #[test]
    fn hidden_home_reloads_when_stuck_on_region_login_or_error_pages() {
        for off in [
            "https://www.spotify.com/int/why-not-available/",
            "https://accounts.spotify.com/login",
            "chrome-error://chromewebdata/",
            "about:blank",
        ] {
            assert!(should_reload_hidden_home(&url::Url::parse(off).unwrap()), "{off}");
        }
        for ok in [
            "https://open.spotify.com/",
            "https://open.spotify.com/collection/tracks",
        ] {
            assert!(!should_reload_hidden_home(&url::Url::parse(ok).unwrap()), "{ok}");
        }
    }

    #[test]
    fn hidden_probe_and_cookie_fallback_handle_region_and_login_safely() {
        assert_eq!(parse_hidden_probe("\"ready\""), HiddenPageProbe::Ready);
        assert_eq!(parse_hidden_probe("\"region\""), HiddenPageProbe::Region);
        assert_eq!(parse_hidden_probe("\"login\""), HiddenPageProbe::Login);
        assert_eq!(parse_hidden_probe("\"loading\""), HiddenPageProbe::Loading);
        assert_eq!(parse_hidden_probe("null"), HiddenPageProbe::Loading);

        assert!(can_use_cookie_account_fallback(Some("ready")));
        assert!(!can_use_cookie_account_fallback(Some("login")));
        assert!(!can_use_cookie_account_fallback(Some("region")));
        assert!(!can_use_cookie_account_fallback(Some("loading")));
        assert!(!can_use_cookie_account_fallback(None));
    }

    #[test]
    fn home_reload_cooldown_throttles_concurrent_off_home_navigations() {
        let st = SpotifyState::new();
        let t0 = Instant::now();
        assert!(st.allow_home_reload(t0));
        assert!(!st.allow_home_reload(t0 + Duration::from_millis(500)));
        assert!(st.allow_home_reload(t0 + HOME_RELOAD_COOLDOWN));
    }

    #[test]
    fn verified_spotify_me_accepts_real_user_and_rejects_unconfirmed_placeholder() {
        assert!(is_verified_spotify_me(&json!({ "id": "alex_music_99", "display_name": "Alex" }), None));
        assert!(is_verified_spotify_me(&json!({ "id": "spotify_user" }), Some("in")));
        assert!(!is_verified_spotify_me(&json!({ "id": "spotify_user" }), None));
        assert!(!is_verified_spotify_me(&json!({ "id": "spotify_user" }), Some("out")));
        assert!(!is_verified_spotify_me(&json!({ "id": "   " }), Some("in")));
        assert!(!is_verified_spotify_me(&json!({}), Some("in")));
    }

    #[test]
    fn page_load_sequence_ignores_stale_in_flight_finish_and_waits_for_redirect() {
        let st = SpotifyState::new();
        assert_eq!(st.page_started_seq(), 0);
        assert!(!st.has_navigation_finished_after(0));

        // Spurious Finished before any Started must not satisfy the wait.
        st.record_page_load_finished();
        assert!(!st.has_navigation_finished_after(0));

        // Earlier unauthenticated navigation is already in flight when cookies are written.
        st.record_page_load_started();
        let started_before = st.page_started_seq();
        assert_eq!(started_before, 1);

        // Stale navigation finishes right after started_before is snapshotted.
        st.record_page_load_finished();
        assert!(!st.has_navigation_finished_after(started_before));

        // Post-cookie navigation starts and then finishes.
        st.record_page_load_started();
        assert!(!st.has_navigation_finished_after(started_before));
        st.record_page_load_finished();
        assert!(st.has_navigation_finished_after(started_before));

        // A subsequent redirect in flight pauses readiness until that redirect also finishes.
        st.record_page_load_started();
        assert!(!st.has_navigation_finished_after(started_before));
        st.record_page_load_finished();
        assert!(st.has_navigation_finished_after(started_before));
    }

    #[test]
    fn spotify_teardown_error_matches_only_page_reload_failures() {
        assert!(is_spotify_teardown_error("Плеер Spotify не готов"));
        assert!(is_spotify_teardown_error("Ошибка запроса Spotify (MISSING)"));
        assert!(is_spotify_teardown_error("MISSING"));
        assert!(should_retry_spotify_me_error("Плеер Spotify не готов", false));
        assert!(should_retry_spotify_me_error("Ошибка запроса Spotify (MISSING)", false));
        assert!(should_retry_spotify_me_error("MISSING", false));
        // When a page reload occurred mid-/me, eval teardown and stale SIGNED_OUT retry once.
        assert!(should_retry_spotify_me_error(SCRIPT_ERROR, true));
        assert!(should_retry_spotify_me_error("SIGNED_OUT", true));
        // Without a reload, hung evals, SIGNED_OUT, HTTP errors, and timeouts must NOT retry.
        assert!(!should_retry_spotify_me_error(SCRIPT_ERROR, false));
        assert!(!should_retry_spotify_me_error("SIGNED_OUT", false));
        for other in [
            "",
            "Ошибка запроса Spotify (HTTP_500)",
            "Ошибка запроса Spotify (MISSING_TRACK_IDS)",
            "Spotify временно ограничил запросы (HTTP_429). Подождите пару секунд и повторите.",
            "Превышено время ожидания ответа от Spotify",
        ] {
            assert!(!is_spotify_teardown_error(other), "should not match: {other}");
            assert!(!should_retry_spotify_me_error(other, false), "should not retry: {other}");
            assert!(!should_retry_spotify_me_error(other, true), "should not retry even on reload: {other}");
        }
    }
}
