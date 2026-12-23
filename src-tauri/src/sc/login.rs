//! The SoundCloud sign-in window. Its own WebView2 profile (`sc-webview`): signing out of VK
//! clears the main profile, and signing out of SoundCloud must not touch VK. Facebook and Apple
//! can open as popups of the same profile. Clicking Google inside the in-app window seamlessly
//! hands off to an isolated real Chromium browser window (because Google blocks embedded WebView2).
//! The embedded callback navigation is caught and cancelled here;
//! the code becomes the key in Rust. With the profile's session alive, a hidden window signs in
//! again by itself in about a second (silent sign-in).

use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::oneshot;
use url::Url;

use super::auth::{self, CallbackError, Pkce};
use super::client_id::Ids;
use super::{api, emit_status, shown_path, store, trace, ScPhase, ScState, ScUser, EV_LOGIN_FAILED, EV_LOGIN_GUIDANCE};
use crate::http::Http;

/// Each attempt has its own label (`sc-login-<n>`), so a closed old window never ends a new attempt.
pub const LABEL_PREFIX: &str = "sc-login-";
const POPUP_PREFIX: &str = "sc-popup-";
const WIPE_LABEL: &str = "sc-wipe";
const PROFILE_DIR: &str = "sc-webview";
const SILENT_TIMEOUT: Duration = Duration::from_secs(15);
/// How long session-only SoundCloud cookies are kept in the `sc-webview` profile.
const SESSION_COOKIE_TTL_SECS: i64 = 30 * 86_400;
const SC_SESSION_URLS: &[&str] = &[
    "https://soundcloud.com/",
    "https://secure.soundcloud.com/",
    "https://api-auth.soundcloud.com/",
];
const GENERIC_FAILURE: &str = "Не получилось войти в SoundCloud — попробуйте ещё раз";
const GOOGLE_EMAIL_HELP: &str =
    "Google блокирует кнопку входа в сторонних плеерах — впишите вашу почту @gmail.com в поле email. Если входите первый раз и пароля ещё нет, нажмите «Forgot your password?», задайте пароль по ссылке из Gmail и войдите с ним.";

const SHOW_GOOGLE_HINT_JS: &str = r#"(() => {
  try {
    const id = 'alcyrel-google-hint';
    let box = document.getElementById(id);
    if (!box) {
      box = document.createElement('div');
      box.id = id;
      box.setAttribute('role', 'status');
      box.style.cssText = 'position:fixed;bottom:10px;left:10px;right:10px;z-index:2147483647;max-width:440px;margin:0 auto;padding:9px 12px;border-radius:11px;background:rgba(24,24,29,0.96);border:1px solid rgba(255,255,255,0.14);box-shadow:0 10px 28px rgba(0,0,0,0.55);color:#f5f5f7;font:12px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;align-items:center;gap:10px;cursor:pointer;';
      const text = document.createElement('div');
      text.style.cssText = 'flex:1;min-width:0;color:rgba(235,235,245,0.88);';
      text.textContent = 'Введите свой @gmail.com в поле почты выше. Если пароля ещё нет — нажмите «Forgot your password?».';
      const close = document.createElement('button');
      close.type = 'button';
      close.setAttribute('aria-label', 'Закрыть подсказку');
      close.textContent = '×';
      close.style.cssText = 'background:transparent;border:0;color:rgba(235,235,245,0.65);font:600 17px/1 system-ui,sans-serif;padding:0 2px;cursor:pointer;flex:none;';
      box.onclick = () => box.remove();
      box.appendChild(text);
      box.appendChild(close);
      (document.body || document.documentElement).appendChild(box);
      setTimeout(() => document.getElementById(id)?.remove(), 8000);
    } else {
      box.animate?.([{ transform: 'scale(0.98)' }, { transform: 'scale(1)' }], { duration: 150 });
    }
    const focusEmail = () => {
      const input = document.querySelector('input[type="email"], input[name*="email"], input[autocomplete="username"], input[type="text"]');
      if (input instanceof HTMLElement) {
        input.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
        input.focus();
        input.addEventListener('focus', () => setTimeout(() => document.getElementById(id)?.remove(), 3500), { once: true });
        input.addEventListener('input', () => document.getElementById(id)?.remove(), { once: true });
      }
    };
    focusEmail();
    setTimeout(focusEmail, 220);
  } catch {}
})()"#;

static ATTEMPTS: AtomicU32 = AtomicU32::new(0);
static POPUPS: AtomicU32 = AtomicU32::new(0);
/// One silent sign-in at a time: two requests that both got a 401 share one.
static SILENT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// Opening a sign-in window, wiping the profile and signing out never overlap: the profile's
/// browsing data is cleared asynchronously and a window built meanwhile would race it.
pub(super) static PROFILE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub struct Pending {
    pkce: Option<Pkce>,
    ids: Ids,
    generation: u64,
    silent: bool,
    label: String,
    done: Option<oneshot::Sender<Result<(), String>>>,
}

impl Pending {
    fn take(slot: &Mutex<Option<Self>>, label: &str) -> Option<Self> {
        let mut g = slot.lock().ok()?;
        if g.as_ref().is_some_and(|p| p.label == label) { g.take() } else { None }
    }

    fn claim_callback(&mut self) -> Option<(Pkce, Ids)> {
        Some((self.pkce.take()?, self.ids.clone()))
    }

    /// Claims the active attempt only when the callback carries a matching OAuth `state` nonce.
    /// Spoofed or stale callbacks with a missing/mismatched `state` return `None` without
    /// consuming PKCE or aborting the user's open sign-in window.
    fn claim_callback_for_url(&mut self, url: &Url) -> Option<(Pkce, Ids)> {
        let nonce = &self.pkce.as_ref()?.nonce;
        if matches!(auth::code_from_callback(url, nonce), Err(CallbackError::BadState)) {
            return None;
        }
        self.claim_callback()
    }
}

struct Failure {
    message: String,
    cancelled: bool,
}

impl Failure {
    fn new(message: &str) -> Self {
        Self { message: message.to_string(), cancelled: false }
    }
}

pub(super) fn profile_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_local_data_dir().map(|d| d.join(PROFILE_DIR)).map_err(|e| e.to_string())
}

/// The popup labels of attempt `label` (`sc-login-7` → `sc-popup-7-*`).
fn popup_prefix(label: &str) -> String {
    format!("{POPUP_PREFIX}{}-", label.strip_prefix(LABEL_PREFIX).unwrap_or(label))
}

fn belongs_to_attempt(window_label: &str, attempt: &str) -> bool {
    window_label == attempt || window_label.starts_with(&popup_prefix(attempt))
}

/// Closes the window of attempt `label` and its popups only (never a newer attempt's window).
fn close_attempt(app: &AppHandle, label: &str) {
    for (l, w) in app.webview_windows() {
        if belongs_to_attempt(&l, label) {
            let _ = w.destroy();
        }
    }
}

fn close_windows(app: &AppHandle) {
    for (label, w) in app.webview_windows() {
        if label.starts_with(LABEL_PREFIX) || label.starts_with(POPUP_PREFIX) {
            let _ = w.destroy();
        }
    }
}

fn safe_url(url: &Url) -> String {
    if url.scheme() == "about" {
        return format!("about:{}", url.path());
    }
    match url.host_str() {
        Some(host) if !host.is_empty() => format!("{}://{host}{}", url.scheme(), shown_path(url.path())),
        _ => format!("{}:{}", url.scheme(), shown_path(url.path())),
    }
}

fn title_issue(title: &str) -> Option<&'static str> {
    let t = title.to_ascii_lowercase();
    for (needle, label) in [
        ("disallowed_useragent", "disallowed_useragent"),
        ("access blocked", "access_blocked"),
        ("access denied", "access_denied"),
        ("just a moment", "challenge"),
        ("attention required", "challenge"),
        ("403", "http_403"),
        ("400", "http_400"),
        ("404", "http_404"),
        ("500", "http_500"),
        ("502", "http_502"),
        ("503", "http_503"),
        ("can't reach this page", "network_unreachable"),
        ("cannot connect", "network_unreachable"),
        ("err_", "webview_error"),
    ] {
        if t.contains(needle) {
            return Some(label);
        }
    }
    None
}

fn is_google_login(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some("accounts.google.com")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

/// Google blocks both embedded WebView2 and CDP-debugged browser windows (`signin/rejected`).
/// Keep the SoundCloud sign-in window alive, close any empty popup opened for Google, focus the
/// email input, and show an inline banner explaining how to sign in with the same `@gmail.com`.
fn handle_google_navigation(
    app: &AppHandle,
    url: &Url,
    silent: bool,
    attempt: &str,
    source_window: Option<&str>,
) -> bool {
    if !is_google_login(url) {
        return false;
    }
    if !silent {
        let app = app.clone();
        let attempt = attempt.to_string();
        let popup_to_close = source_window
            .filter(|w| *w != attempt)
            .map(str::to_owned);
        tauri::async_runtime::spawn(async move {
            if let Some(popup_label) = popup_to_close {
                if let Some(popup) = app.get_webview_window(&popup_label) {
                    let _ = popup.destroy();
                }
            }
            let _ = app.emit_to(
                "main",
                EV_LOGIN_GUIDANCE,
                json!({ "message": GOOGLE_EMAIL_HELP }),
            );
            if let Some(window) = app.get_webview_window(&attempt) {
                let _ = window.unminimize();
                let _ = window.set_focus();
                let _ = window.eval(SHOW_GOOGLE_HINT_JS);
            }
        });
    }
    true
}

fn is_sc_allowed_navigation(url: &Url) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port_or_known_default() != Some(443)
    {
        return false;
    }
    let Some(host) = url.host_str() else { return false };
    host == "soundcloud.com"
        || host.ends_with(".soundcloud.com")
        || matches!(
            host,
            "appleid.apple.com"
                | "idmsa.apple.com"
                | "appleid.cdn-apple.com"
                | "facebook.com"
                | "www.facebook.com"
                | "m.facebook.com"
                | "web.facebook.com"
                | "mbasic.facebook.com"
                | "geo.captcha-delivery.com"
                | "ct.captcha-delivery.com"
                | "datadome.co"
                | "arkoselabs.com"
                | "funcaptcha.com"
        )
        || host.ends_with(".datadome.co")
        || host.ends_with(".arkoselabs.com")
        || host.ends_with(".funcaptcha.com")
}

fn handle_nav(
    app: &AppHandle,
    scope: &str,
    url: &Url,
    silent: bool,
    attempt: &str,
    source_window: &str,
) -> bool {
    if handle_google_navigation(app, url, silent, attempt, Some(source_window)) {
        return false;
    }
    if auth::is_callback(url) {
        trace!("{scope} callback ({})", auth::callback_kind(url));
        let app = app.clone();
        let u = url.clone();
        let attempt = attempt.to_string();
        tauri::async_runtime::spawn(async move { finish(&app, u, &attempt).await });
        return false;
    }
    let allow = is_sc_allowed_navigation(url);
    if allow {
        if !silent && url.scheme() != "about" {
            trace!("{scope} nav -> {}", safe_url(url));
        }
    } else {
        trace!("{scope} nav blocked: {}", safe_url(url));
    }
    allow
}

/// Opens the sign-in page for a new attempt (hidden for a silent one). The receiver hears how it ended.
fn open(app: &AppHandle, silent: bool) -> Result<(String, oneshot::Receiver<Result<(), String>>), String> {
    close_windows(app);
    let st = app.state::<ScState>();
    let ids = st.ids();
    let pkce = auth::new_pkce();
    let page: Url = auth::auth_url(&ids.client_id, &ids.app_id, &st.device_id(), &pkce).parse().map_err(|_| "bad sign-in address".to_string())?;
    let page_summary = safe_url(&page);
    let dir = profile_dir(app)?;
    let label = format!("{LABEL_PREFIX}{}", ATTEMPTS.fetch_add(1, Ordering::Relaxed));
    let (tx, rx) = oneshot::channel();
    if let Ok(mut g) = st.pending.lock() {
        *g = Some(Pending { pkce: Some(pkce), ids, generation: st.generation(), silent, label: label.clone(), done: Some(tx) });
    }
    let nav_app = app.clone();
    let nav_label = label.clone();
    let nav_source = label.clone();
    let load_silent = silent;
    let title_silent = silent;
    let popup_app = app.clone();
    let popup_dir = dir.clone();
    let popup_parent = label.clone();
    let popup_label_prefix = popup_prefix(&label);
    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(page));
    let build_res = crate::net_proxy::service_window(app, builder)
        .title("Вход в SoundCloud — Alcyrel")
        .inner_size(480.0, 760.0)
        .center()
        .visible(!silent)
        .data_directory(dir)
        .initialization_script(auth::INIT_SCRIPT)
        .on_navigation(move |url| handle_nav(&nav_app, "sign-in", url, silent, &nav_label, &nav_source))
        .on_download(|_, _| false)
        .on_page_load(move |_window, payload| {
            if !load_silent {
                trace!("sign-in page {:?}: {}", payload.event(), safe_url(payload.url()));
            }
        })
        .on_document_title_changed(move |_window, title| {
            if !title_silent {
                if let Some(issue) = title_issue(&title) {
                    trace!("sign-in title issue: {issue}");
                }
            }
        })
        .on_new_window(move |url, features| {
            if handle_google_navigation(&popup_app, &url, silent, &popup_parent, None) {
                return NewWindowResponse::Deny;
            }
            let requested = safe_url(&url);
            if silent {
                trace!("silent sign-in denied popup: {requested}");
                return NewWindowResponse::Deny;
            }
            if url.as_str() != "about:blank" && !is_sc_allowed_navigation(&url) {
                trace!("sign-in popup denied (disallowed host): {requested}");
                return NewWindowResponse::Deny;
            }
            if popup_app.webview_windows().keys().filter(|l| l.starts_with(POPUP_PREFIX)).count() >= 3 {
                trace!("popup limit reached, denied: {requested}");
                return NewWindowResponse::Deny;
            }
            let n = POPUPS.fetch_add(1, Ordering::Relaxed);
            let child_label = format!("{popup_label_prefix}{n}");
            trace!("popup #{n} requested: {requested}");
            let blank: Url = "about:blank".parse().expect("about:blank");
            let popup_nav_app = popup_app.clone();
            let popup_attempt = popup_parent.clone();
            let popup_source = child_label.clone();
            let nested_app = popup_app.clone();
            let nested_attempt = popup_parent.clone();
            let nested_source = child_label.clone();
            let scope = format!("popup #{n}");
            let nav_scope = scope.clone();
            let load_scope = scope.clone();
            let title_scope = scope.clone();
            let builder = WebviewWindowBuilder::new(&popup_app, child_label, WebviewUrl::External(blank));
            match crate::net_proxy::service_window(&popup_app, builder)
                .window_features(features)
                .data_directory(popup_dir.clone())
                .initialization_script(auth::POPUP_INIT_SCRIPT)
                .title("Вход — SoundCloud (Alcyrel)")
                .on_navigation(move |nav_url| handle_nav(&popup_nav_app, &nav_scope, nav_url, false, &popup_attempt, &popup_source))
                .on_download(|_, _| false)
                .on_page_load(move |_window, payload| {
                    trace!("{load_scope} page {:?}: {}", payload.event(), safe_url(payload.url()));
                })
                .on_document_title_changed(move |_window, title| {
                    if let Some(issue) = title_issue(&title) {
                        trace!("{title_scope} title issue: {issue}");
                    }
                })
                .on_new_window(move |nested, _| {
                    if !handle_google_navigation(&nested_app, &nested, false, &nested_attempt, Some(&nested_source)) {
                        trace!("popup #{n} nested popup denied: {}", safe_url(&nested));
                    }
                    NewWindowResponse::Deny
                })
                .build()
            {
                Ok(window) => {
                    trace!("{scope} created");
                    window.on_window_event(move |event| {
                        if matches!(event, WindowEvent::Destroyed) {
                            trace!("popup #{n} closed");
                        }
                    });
                    NewWindowResponse::Create { window }
                }
                Err(_) => {
                    trace!("{scope} build failed");
                    NewWindowResponse::Deny
                }
            }
        })
        .build();
    if let Err(e) = build_res {
        Pending::take(&st.pending, &label);
        let msg = e.to_string();
        trace!("sign-in window build failed");
        return Err(msg);
    }
    trace!("{} sign-in window opened ({page_summary})", if silent { "silent" } else { "visible" });
    Ok((label, rx))
}

async fn finish(app: &AppHandle, url: Url, attempt: &str) {
    let st = app.state::<ScState>();
    let Some((pkce, ids)) = st.pending.lock().ok().and_then(|mut g| {
        g.as_mut().filter(|p| p.label == attempt)?.claim_callback_for_url(&url)
    }) else {
        trace!("callback ignored (inactive or mismatched state)");
        return;
    };
    let exchanged = exchange(app, &pkce, &ids, &url).await;
    let _profile = PROFILE.lock().await;
    let Some(mut p) = Pending::take(&st.pending, attempt) else { return };
    let result = exchanged.and_then(|(token, refresh_token, user)| {
        let generation = if p.silent { p.generation } else { st.generation() };
        let user = if p.silent { user.or_else(|| st.status().user) } else { user };
        let missing = user.is_none();
        if st.commit_signed_in_if_gen(generation, token.clone(), user, !p.silent).is_none() {
            return Err(Failure { message: String::new(), cancelled: true });
        }
        if store::save_token(&token).is_err() {
            trace!("could not save SoundCloud sign-in state");
        }
        if let Some(rt) = refresh_token {
            let _ = store::save_refresh_token(&rt);
        }
        if !p.silent {
            store::clear_browser();
        }
        emit_status(app);
        if missing {
            super::repair_profile(app);
        }
        Ok(())
    });
    match &result {
        Ok(()) => trace!("signed in"),
        Err(f) if f.cancelled => trace!("sign-in cancelled"),
        Err(_) => trace!("sign-in failed"),
    }
    if let Err(f) = &result {
        if !p.silent {
            let _ = app.emit_to("main", EV_LOGIN_FAILED, json!({ "message": f.message, "cancelled": f.cancelled }));
        }
    }
    if result.is_ok() {
        // Keep the SoundCloud web session alive across restarts so silent renewal keeps working.
        if let Some(window) = app.get_webview_window(&p.label) {
            crate::session_cookies::promote_session_cookies_for_urls(
                window.as_ref(),
                SC_SESSION_URLS,
                SESSION_COOKIE_TTL_SECS,
            )
            .await;
        }
    }
    if let Some(tx) = p.done.take() {
        let _ = tx.send(result.as_ref().map(|_| ()).map_err(|f| f.message.clone()));
    }
    close_attempt(app, &p.label);
    if result.is_ok() && !p.silent {
        crate::tray::show_main(app);
    }
}

async fn exchange(app: &AppHandle, pkce: &Pkce, ids: &Ids, url: &Url) -> Result<(String, Option<String>, Option<ScUser>), Failure> {
    let code = match auth::code_from_callback(url, &pkce.nonce) {
        Ok(c) => c,
        Err(CallbackError::Cancelled) => return Err(Failure { message: String::new(), cancelled: true }),
        Err(_) => {
            trace!("callback refused");
            return Err(Failure::new(GENERIC_FAILURE));
        }
    };
    let st = app.state::<ScState>();
    let http = app.state::<Http>();
    let resp = http
        .post(auth::TOKEN_URL)
        .map_err(|_| Failure::new(api::UNREACHABLE))?
        .timeout(Duration::from_secs(12))
        .header(reqwest::header::USER_AGENT, http.user_agent())
        .header(reqwest::header::ORIGIN, "https://soundcloud.com")
        .header(reqwest::header::REFERER, "https://soundcloud.com/")
        .form(&auth::token_form(&code, &pkce.verifier, &ids.client_id))
        .send()
        .await
        .map_err(|e| {
            trace!("sign-in: SoundCloud token request failed (timeout={}, connect={})", e.is_timeout(), e.is_connect());
            Failure::new(api::UNREACHABLE)
        })?;
    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        trace!("sign-in token exchange HTTP {code}");
        if matches!(code, 400 | 401 | 403) {
            st.invalidate_ids_verified();
            let _ = tokio::time::timeout(Duration::from_secs(4), api::rediscover(app, &ids.client_id)).await;
        }
        return Err(Failure::new(GENERIC_FAILURE));
    }
    let body: Value = resp.json().await.map_err(|_| {
        trace!("sign-in token response was not valid JSON");
        Failure::new(GENERIC_FAILURE)
    })?;
    let token = auth::token_from(&body).ok_or_else(|| {
        trace!("sign-in token response missing access_token");
        Failure::new(GENERIC_FAILURE)
    })?;
    let refresh_token = auth::refresh_token_from(&body);
    let user = tokio::time::timeout(Duration::from_secs(5), api::me_with(&http, ids, &token))
        .await.ok().and_then(Result::ok);
    Ok((token, refresh_token, user))
}

fn valid_sc_secret_value(raw: &str) -> Option<String> {
    let cleaned = raw.trim().trim_matches('"');
    ((1..=2048).contains(&cleaned.len())
        && cleaned != "DELETED"
        && cleaned.bytes().all(|b| b.is_ascii_graphic()))
    .then(|| cleaned.to_owned())
}

fn parse_sc_set_cookie_tokens(headers: &reqwest::header::HeaderMap) -> (Option<String>, Option<String>) {
    let mut oauth_token = None;
    let mut refresh_token = None;
    for val in headers.get_all(reqwest::header::SET_COOKIE) {
        let Ok(raw) = val.to_str() else { continue };
        let Some(first) = raw.split(';').next() else { continue };
        let Some((name, value)) = first.split_once('=') else { continue };
        match name.trim() {
            "oauth_token" => {
                if let Some(v) = valid_sc_secret_value(value) {
                    oauth_token = Some(v);
                }
            }
            "oauth_refresh_token" => {
                if let Some(v) = valid_sc_secret_value(value) {
                    refresh_token = Some(v);
                }
            }
            _ => {}
        }
    }
    (oauth_token, refresh_token)
}

fn sc_site_cookie_header(cookies: &[crate::session_cookies::SessionCookie]) -> String {
    cookies
        .iter()
        .filter(|c| {
            matches!(
                c.domain.as_str(),
                ".soundcloud.com" | "soundcloud.com" | "www.soundcloud.com"
            )
        })
        .map(|c| format!("{}={}", c.cookie.name(), c.cookie.value()))
        .collect::<Vec<_>>()
        .join("; ")
}

/// Calls SoundCloud's own first-party SSR token refresh proxy endpoints (`/-/refresh-token`,
/// `/api/refresh-token`) using the browser's `soundcloud.com` cookies (including the `HttpOnly`
/// `oauth_refresh_token` cookie), extracting the fresh `oauth_token` & rotated `oauth_refresh_token`.
async fn refresh_via_site_proxy(
    http: &Http,
    cookies: &[crate::session_cookies::SessionCookie],
) -> Option<(String, Option<String>)> {
    let ck_hdr = sc_site_cookie_header(cookies);
    if ck_hdr.is_empty() {
        return None;
    }
    for url in [
        "https://soundcloud.com/-/refresh-token",
        "https://soundcloud.com/api/refresh-token",
    ] {
        let Ok(resp) = http
            .post(url)
            .ok()?
            .timeout(Duration::from_secs(8))
            .header(reqwest::header::USER_AGENT, http.user_agent())
            .header(reqwest::header::ORIGIN, "https://soundcloud.com")
            .header(reqwest::header::REFERER, "https://soundcloud.com/")
            .header(reqwest::header::ACCEPT, "application/json, text/plain, */*")
            .header(reqwest::header::COOKIE, &ck_hdr)
            .send()
            .await
        else {
            continue;
        };
        let status = resp.status();
        let (set_oauth, set_refresh) = parse_sc_set_cookie_tokens(resp.headers());
        let body = if status.is_success() {
            resp.json::<Value>().await.ok()
        } else {
            None
        };
        let access = set_oauth.or_else(|| body.as_ref().and_then(auth::token_from));
        let next_rt = set_refresh.or_else(|| body.as_ref().and_then(auth::refresh_token_from));
        if let Some(token) = access {
            return Some((token, next_rt));
        }
    }
    None
}

enum RefreshTokenOutcome {
    Refreshed {
        access_token: String,
        refresh_token: Option<String>,
    },
    Rejected,
    Transient,
}

async fn exchange_refresh_token(
    app: &AppHandle,
    refresh_token: &str,
    preferred_client_id: Option<&str>,
) -> RefreshTokenOutcome {
    let st = app.state::<ScState>();
    let http = app.state::<Http>();

    let mut candidates: Vec<String> = Vec::with_capacity(3);
    if let Some(cid) = preferred_client_id.filter(|s| !s.is_empty()) {
        candidates.push(cid.to_owned());
    }
    let current = st.ids().client_id;
    if !candidates.iter().any(|c| c == &current) {
        candidates.push(current);
    }

    let mut saw_rejected = false;
    let mut saw_network = false;
    let mut tried_rediscover = false;
    let mut idx = 0usize;

    while idx < candidates.len() {
        let cid = candidates[idx].clone();
        idx += 1;

        let Ok(request) = http.post(auth::TOKEN_URL) else {
            return RefreshTokenOutcome::Transient;
        };
        let resp = request
            .timeout(Duration::from_secs(10))
            .header(reqwest::header::USER_AGENT, http.user_agent())
            .header(reqwest::header::ORIGIN, "https://soundcloud.com")
            .header(reqwest::header::REFERER, "https://soundcloud.com/")
            .form(&auth::refresh_form(refresh_token, &cid))
            .send()
            .await;

        let Ok(resp) = resp else {
            saw_network = true;
            continue;
        };
        if resp.status().is_success() {
            let Ok(body) = resp.json::<Value>().await else {
                saw_network = true;
                continue;
            };
            if let Some(access_token) = auth::token_from(&body) {
                return RefreshTokenOutcome::Refreshed {
                    access_token,
                    refresh_token: auth::refresh_token_from(&body),
                };
            }
            continue;
        }
        let status = resp.status().as_u16();
        if matches!(status, 400 | 401 | 403) {
            if matches!(status, 400 | 401) {
                saw_rejected = true;
            }
            if !tried_rediscover {
                tried_rediscover = true;
                if api::force_rediscover(app, &cid).await {
                    let fresh = st.ids().client_id;
                    if !candidates.iter().any(|c| c == &fresh) {
                        candidates.push(fresh);
                    }
                }
            }
        } else {
            saw_network = true;
        }
    }

    if saw_rejected && !saw_network {
        RefreshTokenOutcome::Rejected
    } else {
        RefreshTokenOutcome::Transient
    }
}

/// Fast OAuth 2.1 token renewal without opening a WebView2 window:
/// tries direct `grant_type=refresh_token` first, then SoundCloud's first-party cookie refresh proxy.
async fn try_refresh_with_saved_token(app: &AppHandle, failed: &str) -> bool {
    let saved_rt = store::load_refresh_token();
    let saved_cookies = store::load_cookies();
    if saved_rt.is_none() && saved_cookies.is_none() {
        return false;
    }
    let st = app.state::<ScState>();
    let http = app.state::<Http>();

    let generation = {
        let _prof = PROFILE.lock().await;
        if after_wait(st.token().as_deref(), failed) != Waited::Try {
            return st.token().as_deref().is_some_and(|t| t != failed);
        }
        st.generation()
    };

    let jwt_cid = auth::jwt_client_id(failed);
    let mut refreshed: Option<(String, Option<String>)> = None;

    if let Some(ref rt) = saved_rt {
        match exchange_refresh_token(app, rt, jwt_cid.as_deref()).await {
            RefreshTokenOutcome::Refreshed {
                access_token,
                refresh_token,
            } => {
                refreshed = Some((access_token, refresh_token));
            }
            RefreshTokenOutcome::Rejected => {
                store::clear_refresh_token();
            }
            RefreshTokenOutcome::Transient => {}
        }
    }

    if refreshed.is_none() {
        if let Some(ref cks) = saved_cookies {
            refreshed = refresh_via_site_proxy(&http, cks).await;
        }
    }

    let Some((new_token, next_rt)) = refreshed else {
        return false;
    };
    let ids = st.ids();
    let existing_user = st.status().user;
    let user = match existing_user {
        Some(u) => Some(u),
        None => tokio::time::timeout(Duration::from_secs(5), api::me_with(&http, &ids, &new_token))
            .await
            .ok()
            .and_then(Result::ok),
    };

    let _prof = PROFILE.lock().await;
    if st
        .commit_signed_in_if_gen(generation, new_token.clone(), user, false)
        .is_none()
    {
        return st.token().as_deref().is_some_and(|t| t != failed);
    }
    let _ = store::save_token(&new_token);
    if let Some(rotated_rt) = next_rt {
        let _ = store::save_refresh_token(&rotated_rt);
    }
    emit_status(app);
    trace!("renewed SoundCloud key via refresh_token");
    true
}

/// What a silent sign-in that waited for the one before it finds.
#[derive(Debug, PartialEq)]
enum Waited {
    /// the person signed out meanwhile: never sign back in behind their back
    SignedOut,
    /// another request's silent sign-in already got a new key
    Renewed,
    Try,
}

fn after_wait(current: Option<&str>, failed: &str) -> Waited {
    match current {
        None => Waited::SignedOut,
        Some(t) if t != failed => Waited::Renewed,
        _ => Waited::Try,
    }
}

/// Signs in again without the person, from `refresh_token` or the profile's session, when the key `failed` stopped working.
pub async fn silent(app: &AppHandle, failed: &str) -> Result<(), String> {
    let st = app.state::<ScState>();
    let _one = SILENT.lock().await;
    if try_refresh_with_saved_token(app, failed).await {
        return Ok(());
    }
    let (label, rx) = {
        let _prof = PROFILE.lock().await;
        match after_wait(st.token().as_deref(), failed) {
            Waited::SignedOut => return Err("signed out".to_string()),
            Waited::Renewed => return Ok(()),
            Waited::Try => {}
        }
        if st.pending.lock().map(|g| g.as_ref().is_some_and(|p| !p.silent)).unwrap_or(false) {
            return Err("sign-in in progress".to_string());
        }
        if let Some(saved_cookies) = store::load_cookies() {
            let _ = seed_profile_cookies_without_wipe(app, saved_cookies).await;
        }
        open(app, true)?
    };
    match tokio::time::timeout(SILENT_TIMEOUT, rx).await {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => Err("sign-in dropped".to_string()),
        Err(_) => {
            if Pending::take(&st.pending, &label).is_some() {
                close_attempt(app, &label);
            }
            trace!("silent sign-in: no session");
            Err("timeout".to_string())
        }
    }
}

/// The window of the attempt `label` went away (the person closed it): that attempt is over.
pub fn closed(app: &AppHandle, label: &str) {
    let st = app.state::<ScState>();
    if let Some(mut p) = Pending::take(&st.pending, label) {
        trace!("sign-in window closed");
        if !p.silent {
            let _ = app.emit_to("main", EV_LOGIN_FAILED, json!({ "message": "", "cancelled": true }));
        }
        if let Some(tx) = p.done.take() {
            let _ = tx.send(Err("closed".to_string()));
        }
    }
    close_attempt(app, label);
}

/// Async on purpose: a sync command runs on the main thread, and building a webview window there
/// deadlocks on Windows (the window stays white and the app stops answering).
#[tauri::command]
pub async fn sc_login(app: AppHandle) -> Result<(), String> {
    let _prof = PROFILE.lock().await;
    let st = app.state::<ScState>();
    if st.browser.active()
        || st.browser_restoring()
        || app
            .state::<crate::browser_login::BrowserLoginState>()
            .is_active(crate::deep_link::AuthService::SoundCloud)
    {
        return Err("Завершите текущий вход SoundCloud.".into());
    }
    if st.status().state == ScPhase::SignedIn {
        emit_status(&app);
        return Ok(());
    }
    let active = st.pending.lock().ok().and_then(|g| {
        g.as_ref().filter(|p| !p.silent).map(|p| p.label.clone())
    });
    if let Some(label) = active {
        let windows = app.webview_windows();
        let popup = windows.iter().find(|(key, window)| *key != &label && belongs_to_attempt(key, &label) && window.is_visible().unwrap_or(false));
        if let Some(window) = popup.map(|(_, w)| w).or_else(|| windows.get(&label)) {
            let _ = window.unminimize();
            return window.set_focus().map_err(|e| e.to_string());
        }
    }
    api::ensure_fresh_ids(&app).await;
    if st.status().state == ScPhase::SignedIn {
        emit_status(&app);
        return Ok(());
    }
    open(&app, false).map(|_| ())
}

/// Invalidating credentials is serialized with both interactive sign-in and background renewal.
pub(super) async fn expire_token(app: &AppHandle, failed: &str) -> bool {
    let _prof = PROFILE.lock().await;
    if !app.state::<ScState>().sign_out_if_token(failed) {
        return false;
    }
    store::clear_token();
    store::clear_refresh_token();
    store::clear_cookies();
    emit_status(app);
    true
}

pub(super) async fn login_via_browser(app: &AppHandle) -> Result<super::ScStatus, String> {
    let st = app.state::<ScState>();
    {
        let _prof = PROFILE.lock().await;
        if st.status().state == ScPhase::SignedIn {
            return Ok(st.status());
        }
        if st.browser.active()
            || st.browser_restoring()
            || st
                .pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_some()
            || app
                .state::<crate::browser_login::BrowserLoginState>()
                .is_active(crate::deep_link::AuthService::SoundCloud)
        {
            return Err("Завершите текущий вход SoundCloud.".into());
        }
    }

    let wrote_cookies = Arc::new(AtomicBool::new(false));
    let wrote_cookies_inner = Arc::clone(&wrote_cookies);
    let app_inner = app.clone();
    let authenticated = crate::browser_login::run_service_login(
        app,
        crate::deep_link::AuthService::SoundCloud,
        move |validated| {
            let app = app_inner.clone();
            let wrote_cookies = Arc::clone(&wrote_cookies_inner);
            async move {
                use crate::browser_login::{BrowserLoginState, HandoffOutcome};
                if !app
                    .state::<BrowserLoginState>()
                    .is_active(crate::deep_link::AuthService::SoundCloud)
                {
                    return HandoffOutcome::Failed("Вход SoundCloud отменён.".into());
                }
                let Some(token) = validated.sc_oauth_token else {
                    let _ = app.emit_to("main", super::EV_BROWSER_RETURNED, false);
                    return HandoffOutcome::NeedLogin;
                };
                let _ = app.emit_to("main", super::EV_BROWSER_RETURNED, true);

                api::ensure_fresh_ids(&app).await;
                if !app
                    .state::<BrowserLoginState>()
                    .is_active(crate::deep_link::AuthService::SoundCloud)
                {
                    return HandoffOutcome::Failed("Вход SoundCloud отменён.".into());
                }

                let st = app.state::<ScState>();
                let http = app.state::<Http>();
                let ids = st.ids();
                let mut me_res = api::me_with(&http, &ids, &token).await;
                if matches!(me_res, Err(api::ScError::Http { status: 401 | 403 }))
                    && api::rediscover(&app, &ids.client_id).await
                {
                    me_res = api::me_with(&http, &st.ids(), &token).await;
                }

                let user = match me_res {
                    Ok(u) if u.id > 0 => u,
                    Ok(_) | Err(api::ScError::Http { status: 401 | 403 }) => {
                        let _ = app.emit_to("main", super::EV_BROWSER_RETURNED, false);
                        return HandoffOutcome::NeedLogin;
                    }
                    Err(api::ScError::Network { .. }) => {
                        return HandoffOutcome::Failed(api::UNREACHABLE.into())
                    }
                    Err(_) => {
                        return HandoffOutcome::Failed(
                            "Не удалось подтвердить профиль SoundCloud. Попробуйте ещё раз.".into(),
                        )
                    }
                };

                let _prof = PROFILE.lock().await;
                if !app
                    .state::<BrowserLoginState>()
                    .is_active(crate::deep_link::AuthService::SoundCloud)
                    || st.status().state == ScPhase::SignedIn
                {
                    return HandoffOutcome::Failed("Вход SoundCloud отменён.".into());
                }

                super::web::close(&app);
                wrote_cookies.store(true, Ordering::Release);
                let _ = write_profile_cookies(&app, validated.cookies).await;

                // Re-check after awaiting WebView2 cookie write so a concurrent cancel cannot commit.
                if !app
                    .state::<BrowserLoginState>()
                    .is_active(crate::deep_link::AuthService::SoundCloud)
                    || st.status().state == ScPhase::SignedIn
                {
                    return HandoffOutcome::Failed("Вход SoundCloud отменён.".into());
                }

                let generation = st.generation();
                if st
                    .commit_signed_in_if_gen(generation, token.clone(), Some(user), true)
                    .is_none()
                {
                    return HandoffOutcome::Failed("Вход SoundCloud отменён.".into());
                }
                st.mark_ids_verified();
                if store::save_token(&token).is_err() {
                    trace!("could not save SoundCloud sign-in state");
                }
                if let Some(ref rt) = validated.sc_refresh_token {
                    let _ = store::save_refresh_token(rt);
                }
                store::clear_browser();
                emit_status(&app);
                HandoffOutcome::Authenticated
            }
        },
    )
    .await;

    if !matches!(authenticated, Ok(true)) && wrote_cookies.load(Ordering::Acquire) {
        let _prof = PROFILE.lock().await;
        if st.status().state != ScPhase::SignedIn {
            let _ = wipe_profile(app).await;
        }
    }

    authenticated?;
    Ok(st.status())
}

async fn commit_extension_token(
    app: &AppHandle,
    st: &ScState,
    token: &str,
    refresh_token: Option<&str>,
    user: ScUser,
    cookies: Vec<crate::session_cookies::SessionCookie>,
    _label: &str,
) -> Result<Option<ScUser>, String> {
    let _prof = PROFILE.lock().await;
    super::web::close(app);
    let _ = write_profile_cookies(app, cookies).await;
    let generation = st.generation();
    if st
        .commit_signed_in_if_gen(generation, token.to_owned(), Some(user.clone()), true)
        .is_none()
    {
        return Err("Вход SoundCloud был прерван параллельным действием.".into());
    }
    st.mark_ids_verified();
    if store::save_token(token).is_err() {
        trace!("could not save SoundCloud sign-in state");
    }
    if let Some(rt) = refresh_token {
        let _ = store::save_refresh_token(rt);
    }
    store::clear_browser();
    emit_status(app);
    trace!("connected SoundCloud account via Alcyrel bridge");
    Ok(Some(user))
}

pub(crate) async fn apply_extension_cookies(
    app: &AppHandle,
    validated: crate::browser_login::ValidatedCookies,
) -> Result<Option<ScUser>, String> {
    api::ensure_fresh_ids(app).await;
    let st = app.state::<ScState>();
    let http = app.state::<Http>();

    let has_oauth = validated.sc_oauth_token.is_some();
    let has_refresh = validated.sc_refresh_token.is_some();
    let has_api_auth = validated
        .cookies
        .iter()
        .any(|c| c.domain.ends_with("api-auth.soundcloud.com"));
    trace!(
        "bridge sc: cookies={} has_oauth={has_oauth} has_refresh={has_refresh} has_api_auth={has_api_auth}",
        validated.cookies.len()
    );

    if let Some(token) = validated.sc_oauth_token.as_deref() {
        let ids = st.ids();
        let mut me_res = api::me_with(&http, &ids, token).await;
        if matches!(me_res, Err(api::ScError::Http { status: 401 | 403 }))
            && api::force_rediscover(app, &ids.client_id).await
        {
            me_res = api::me_with(&http, &st.ids(), token).await;
        }
        match me_res {
            Ok(user) if user.id > 0 => {
                return commit_extension_token(
                    app,
                    &st,
                    token,
                    validated.sc_refresh_token.as_deref(),
                    user,
                    validated.cookies,
                    "oauth_token",
                )
                .await;
            }
            Err(api::ScError::Network { .. }) => return Err(api::UNREACHABLE.into()),
            Err(api::ScError::Http { status }) if matches!(status, 401 | 403) => {
                trace!("bridge sc: browser oauth_token rejected (HTTP {status}), trying refresh");
            }
            Ok(_) => {
                trace!("bridge sc: browser oauth_token returned empty profile, trying refresh");
            }
            Err(_) => {
                return Err("Не удалось подтвердить профиль SoundCloud. Попробуйте ещё раз.".into())
            }
        }
    }

    // Step 2: Refresh an expired browser `oauth_token` using `oauth_refresh_token` or SoundCloud's
    // own `/-/refresh-token` cookie proxy — works even with older Chrome Web Store extension versions.
    let jwt_cid = validated
        .sc_oauth_token
        .as_deref()
        .and_then(auth::jwt_client_id);
    let mut refreshed: Option<(String, Option<String>)> = None;
    if let Some(ref rt) = validated.sc_refresh_token {
        if let RefreshTokenOutcome::Refreshed {
            access_token,
            refresh_token,
        } = exchange_refresh_token(app, rt, jwt_cid.as_deref()).await
        {
            refreshed = Some((access_token, refresh_token.or_else(|| Some(rt.clone()))));
        }
    }
    if refreshed.is_none() {
        refreshed = refresh_via_site_proxy(&http, &validated.cookies).await;
    }
    if let Some((new_token, next_rt)) = refreshed {
        let ids = st.ids();
        let mut me_res = api::me_with(&http, &ids, &new_token).await;
        if matches!(me_res, Err(api::ScError::Http { status: 401 | 403 }))
            && api::force_rediscover(app, &ids.client_id).await
        {
            me_res = api::me_with(&http, &st.ids(), &new_token).await;
        }
        if let Ok(user) = me_res {
            if user.id > 0 {
                let final_rt = next_rt.or(validated.sc_refresh_token);
                return commit_extension_token(
                    app,
                    &st,
                    &new_token,
                    final_rt.as_deref(),
                    user,
                    validated.cookies,
                    "refresh",
                )
                .await;
            }
        }
    }

    if !validated
        .cookies
        .iter()
        .any(|c| c.domain.ends_with("soundcloud.com"))
    {
        return Ok(None);
    }

    let _one = SILENT.lock().await;
    let (label, rx) = {
        let _prof = PROFILE.lock().await;
        if st
            .pending
            .lock()
            .map(|g| g.as_ref().is_some_and(|p| !p.silent))
            .unwrap_or(false)
        {
            return Err("Завершите текущий вход SoundCloud.".into());
        }
        super::web::close(app);
        write_profile_cookies(app, validated.cookies).await?;
        open(app, true)?
    };

    match tokio::time::timeout(Duration::from_secs(12), rx).await {
        Ok(Ok(Ok(()))) => {
            store::clear_browser();
            emit_status(app);
            trace!("connected SoundCloud account via Alcyrel bridge (web-auth)");
            let user = st.status().user.unwrap_or(ScUser {
                id: 1,
                name: "SoundCloud".into(),
                avatar: None,
                permalink: None,
            });
            Ok(Some(user))
        }
        _ => {
            if Pending::take(&st.pending, &label).is_some() {
                close_attempt(app, &label);
            }
            let _prof = PROFILE.lock().await;
            if st.status().state != ScPhase::SignedIn {
                let _ = wipe_profile(app).await;
            }
            if has_oauth || has_refresh {
                Err("Сессия SoundCloud в браузере устарела — обновите вкладку soundcloud.com и нажмите «Войти в Alcyrel» ещё раз.".into())
            } else {
                Ok(None)
            }
        }
    }
}

#[tauri::command]
pub async fn sc_logout(app: AppHandle) -> Result<(), String> {
    trace!("signing out");
    app.state::<crate::browser_login::BrowserLoginState>()
        .cancel_and_wait(crate::deep_link::AuthService::SoundCloud)
        .await;
    let st = app.state::<ScState>();
    let _refresh = st.browser.refresh.lock().await;
    let _prof = PROFILE.lock().await;
    st.browser.cancel_and_wait().await;
    let browser_grant = st.browser_grant();
    if let Ok(mut g) = st.pending.lock() {
        g.take();
    }
    st.set_signed_out();
    store::clear_token();
    store::clear_refresh_token();
    store::clear_cookies();
    store::clear_browser();
    close_windows(&app);
    super::web::close(&app);
    emit_status(&app);
    if let Some((grant, _)) = browser_grant {
        let res = super::oauth::disconnect(&app, grant).await;
        crate::browser_login::clear_saved_profiles(&app).await;
        return res;
    }
    let res = wipe_profile(&app).await;
    crate::browser_login::clear_saved_profiles(&app).await;
    res
}

struct DestroyWindowOnDrop(tauri::WebviewWindow);

impl Drop for DestroyWindowOnDrop {
    fn drop(&mut self) {
        let _ = self.0.destroy();
    }
}

fn next_wipe_label() -> String {
    format!("{WIPE_LABEL}-{}", ATTEMPTS.fetch_add(1, Ordering::Relaxed))
}

fn open_profile_helper_window(app: &AppHandle) -> Result<DestroyWindowOnDrop, String> {
    let label = next_wipe_label();
    let builder = WebviewWindowBuilder::new(
        app,
        &label,
        WebviewUrl::External("about:blank".parse().expect("about:blank")),
    );
    let w = crate::net_proxy::service_window(app, builder)
    .visible(false)
    .data_directory(profile_dir(app)?)
    .on_navigation(|url| url.as_str() == "about:blank")
    .on_download(|_, _| false)
    .on_new_window(|_, _| NewWindowResponse::Deny)
    .build()
    .map_err(|e| e.to_string())?;
    Ok(DestroyWindowOnDrop(w))
}

/// Forgets the sign-in profile's cookies (only that profile: VK keeps its own).
async fn wipe_profile(app: &AppHandle) -> Result<(), String> {
    let guard = open_profile_helper_window(app)?;
    crate::clear_webview_profile(guard.0.as_ref()).await
}

async fn seed_profile_cookies_without_wipe(
    app: &AppHandle,
    cookies: Vec<crate::session_cookies::SessionCookie>,
) -> Result<(), String> {
    let guard = open_profile_helper_window(app)?;
    let res = crate::session_cookies::write_with_default_ttl(
        guard.0.as_ref(),
        cookies,
        Some(SESSION_COOKIE_TTL_SECS),
        "Не удалось передать сессию SoundCloud в плеер.",
    )
    .await;
    tokio::time::sleep(Duration::from_millis(220)).await;
    res
}

async fn write_profile_cookies(
    app: &AppHandle,
    cookies: Vec<crate::session_cookies::SessionCookie>,
) -> Result<(), String> {
    store::save_cookies(&cookies);
    let guard = open_profile_helper_window(app)?;
    let _ = crate::clear_webview_profile(guard.0.as_ref()).await;
    // Browser session cookies (no expiry) would vanish when WebView2 restarts, which made the silent
    // re-auth after an expired `oauth_token` fail and signed the user out. Persist them for 30 days.
    let res = crate::session_cookies::write_with_default_ttl(
        guard.0.as_ref(),
        cookies,
        Some(SESSION_COOKIE_TTL_SECS),
        "Не удалось передать сессию SoundCloud в плеер.",
    )
    .await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_silent_sign_in_queued_after_sign_out_gives_up() {
        assert_eq!(after_wait(None, "k"), Waited::SignedOut);
    }

    #[test]
    fn a_silent_sign_in_queued_behind_one_that_worked_takes_its_key() {
        assert_eq!(after_wait(Some("k2"), "k"), Waited::Renewed);
    }

    #[test]
    fn a_silent_sign_in_with_the_failed_key_still_there_tries() {
        assert_eq!(after_wait(Some("k"), "k"), Waited::Try);
    }

    #[test]
    fn safe_url_strips_query_fragment_and_numeric_ids() {
        let oauth = Url::parse("https://accounts.google.com/o/oauth2/v2/auth/123456?client_id=secret&login_hint=user@example.com#frag").unwrap();
        assert_eq!(safe_url(&oauth), "https://accounts.google.com/o/oauth2/v2/auth/{n}");
        let blank = Url::parse("about:blank").unwrap();
        assert_eq!(safe_url(&blank), "about:blank");
    }

    #[test]
    fn google_navigation_accepts_only_the_exact_https_sign_in_host() {
        for url in [
            "https://accounts.google.com/o/oauth2/v2/auth?state=fixture",
            "https://accounts.google.com/gsi/select?client_id=fixture",
            "https://accounts.google.com/v3/signin/identifier",
        ] {
            assert!(is_google_login(&Url::parse(url).unwrap()), "{url}");
        }
        for url in [
            "http://accounts.google.com/signin",
            "https://accounts.google.com.example.test/signin",
            "https://accounts.google.com%2eexample.test/signin",
            "https://accounts.google.com@example.test/signin",
            "https://accounts.google.com./signin",
            "https://accounts.google.com:8443/signin",
            "https://someone@accounts.google.com/signin",
            "https://secure.soundcloud.com/web-auth",
            "https://soundcloud.com/signin/callback",
            "about:blank",
        ] {
            assert!(!is_google_login(&Url::parse(url).unwrap()), "{url}");
        }
    }

    #[test]
    fn title_issue_flags_safe_error_markers_without_user_data() {
        assert_eq!(title_issue("403 Forbidden"), Some("http_403"));
        assert_eq!(title_issue("Error 403 (disallowed_useragent)"), Some("disallowed_useragent"));
        assert_eq!(title_issue("Just a moment..."), Some("challenge"));
        assert_eq!(title_issue("Sign in - Google Accounts — user@gmail.com"), None);
    }

    #[test]
    fn attempt_window_ownership_isolates_popups_per_login_attempt() {
        assert_eq!(popup_prefix("sc-login-3"), "sc-popup-3-");
        assert!(belongs_to_attempt("sc-login-3", "sc-login-3"));
        assert!(belongs_to_attempt("sc-popup-3-0", "sc-login-3"));
        assert!(!belongs_to_attempt("sc-login-4", "sc-login-3"));
        assert!(!belongs_to_attempt("sc-popup-4-0", "sc-login-3"));
    }

    #[test]
    fn claimed_callback_can_be_cancelled_and_old_attempt_cannot_remove_new_one() {
        let ids = super::super::client_id::fallback();
        let pkce = auth::new_pkce();
        let nonce = pkce.nonce.clone();
        let slot = Mutex::new(Some(Pending {
            pkce: Some(pkce), ids: ids.clone(), generation: 0,
            silent: false, label: "sc-login-4".to_string(), done: None,
        }));
        assert!(Pending::take(&slot, "sc-login-3").is_none());
        {
            let mut active = slot.lock().unwrap();
            let attempt = active.as_mut().unwrap();
            let (claimed, active_ids) = attempt.claim_callback().unwrap();
            assert_eq!(claimed.nonce, nonce);
            assert_eq!(active_ids, ids);
            assert!(attempt.claim_callback().is_none());
        }
        assert!(Pending::take(&slot, "sc-login-4").is_some());
        assert!(Pending::take(&slot, "sc-login-4").is_none());
    }

    #[test]
    fn wipe_window_labels_are_unique_and_never_match_login_or_popup_prefixes() {
        let first = next_wipe_label();
        let second = next_wipe_label();
        assert_ne!(first, second);
        for label in [&first, &second] {
            assert!(label.starts_with(&format!("{WIPE_LABEL}-")), "label={label}");
            assert!(!label.starts_with(LABEL_PREFIX), "label={label}");
            assert!(!label.starts_with(POPUP_PREFIX), "label={label}");
            assert!(!belongs_to_attempt(label, "sc-login-0"), "label={label}");
        }
    }

    #[test]
    fn parse_sc_set_cookie_tokens_extracts_oauth_and_refresh_tokens() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.append(
            reqwest::header::SET_COOKIE,
            "oauth_token=\"2-999-fresh-token\"; Path=/; Domain=.soundcloud.com; Secure; SameSite=Lax"
                .parse()
                .unwrap(),
        );
        headers.append(
            reqwest::header::SET_COOKIE,
            "oauth_refresh_token=rt-fresh-999; Path=/; Domain=.soundcloud.com; HttpOnly; Secure"
                .parse()
                .unwrap(),
        );
        headers.append(
            reqwest::header::SET_COOKIE,
            "other_cookie=ignored; Path=/".parse().unwrap(),
        );
        let (access, refresh) = parse_sc_set_cookie_tokens(&headers);
        assert_eq!(access.as_deref(), Some("2-999-fresh-token"));
        assert_eq!(refresh.as_deref(), Some("rt-fresh-999"));
    }

    #[test]
    fn sc_navigation_allowlist_permits_soundcloud_idps_and_blocks_third_parties() {
        for ok in [
            "https://soundcloud.com/signin",
            "https://secure.soundcloud.com/web-auth",
            "https://appleid.apple.com/auth/authorize",
            "https://www.facebook.com/v20.0/dialog/oauth",
            "https://geo.captcha-delivery.com/captcha/",
            "about:blank",
        ] {
            assert!(is_sc_allowed_navigation(&Url::parse(ok).unwrap()), "{ok}");
        }
        for bad in [
            "https://evil.example/login",
            "https://soundcloud.com.evil.example/",
            "http://soundcloud.com/",
            "https://soundcloud.com:8443/",
            "https://user@soundcloud.com/",
            "javascript:alert(1)",
        ] {
            assert!(!is_sc_allowed_navigation(&Url::parse(bad).unwrap()), "{bad}");
        }
    }

    #[test]
    fn callback_with_bad_or_missing_state_does_not_abort_active_pending_attempt() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let pkce = auth::new_pkce();
        let valid_state = STANDARD.encode(
            serde_json::json!({ "client_id": "cid", "nonce": pkce.nonce }).to_string(),
        );
        let mut pending = Pending {
            pkce: Some(pkce),
            ids: Ids { client_id: "cid".into(), app_id: "aid".into() },
            generation: 1,
            silent: false,
            label: "sc-login-1".into(),
            done: None,
        };
        let spoofed = Url::parse("https://soundcloud.com/signin/callback?error=cancelled").unwrap();
        assert!(pending.claim_callback_for_url(&spoofed).is_none());
        assert!(pending.pkce.is_some(), "spoofed callback must not consume PKCE");

        let valid = Url::parse(&format!(
            "https://soundcloud.com/signin/callback?error=cancelled&state={}",
            urlencoding::encode(&valid_state)
        ))
        .unwrap();
        assert!(pending.claim_callback_for_url(&valid).is_some());
        assert!(pending.pkce.is_none());
    }
}
