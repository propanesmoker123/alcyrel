//! SoundCloud authorization for a registered Alcyrel client. The browser sends a code back
//! to the running app, which exchanges it through the Alcyrel relay. Tokens stay native.

use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;
use tokio::{
    net::TcpListener,
    sync::{oneshot, watch},
    time::timeout,
};
use url::Url;

use super::{
    api::ScError, auth, emit_status, login::PROFILE, store, ScPhase, ScState, ScStatus, ScUser,
    EV_BROWSER_RETURNED,
};
use crate::{
    deep_link::{AuthService, DeepLinkGuard, DeepLinkState},
    http::Http,
    oauth_loopback::{self, CallbackOutcome, ParsedCallback},
};

const DEFAULT_REDIRECT_URI: &str = "http://127.0.0.1:8766/soundcloud/callback";
#[cfg_attr(not(test), allow(dead_code))]
const CALLBACK_PATH: &str = "/soundcloud/callback";
const SIGN_IN_LIMIT: Duration = Duration::from_secs(300);
pub(super) const HTTP_LIMIT: Duration = Duration::from_secs(16);
const RETRY: &str = "Сервис входа SoundCloud не ответил. Попробуйте ещё раз.";
const PROFILE_ERROR: &str = "Не удалось подтвердить профиль SoundCloud. Попробуйте ещё раз.";
const SAVE_ERROR: &str = "Не удалось сохранить вход в диспетчере учётных данных Windows.";

#[derive(Clone, Debug, PartialEq, Eq)]
enum RedirectMode {
    Loopback { port: u16, path: String },
    DeepLink(String),
}

impl RedirectMode {
    fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > 512 {
            return None;
        }
        let url = Url::parse(trimmed).ok()?;
        if !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return None;
        }
        match url.scheme() {
            "http" => {
                if url.host_str() != Some("127.0.0.1") {
                    return None;
                }
                let port = url.port().filter(|&p| p > 0)?;
                let path = url.path();
                if !path.starts_with('/') || path.contains("..") {
                    return None;
                }
                Some(Self::Loopback {
                    port,
                    path: path.to_string(),
                })
            }
            "nocturne" => {
                if url.host_str().is_some_and(|h| h.eq_ignore_ascii_case("auth"))
                    && url.port().is_none()
                    && matches!(url.path(), "/sc/callback" | "/soundcloud/callback")
                {
                    Some(Self::DeepLink(format!("nocturne://auth{}", url.path())))
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    fn redirect_uri(&self) -> String {
        match self {
            Self::Loopback { port, path } => format!("http://127.0.0.1:{port}{path}"),
            Self::DeepLink(uri) => uri.clone(),
        }
    }
}

struct Config {
    client_id: String,
    endpoint: Url,
    redirect: RedirectMode,
    credential_prefix: String,
}

impl Config {
    fn read() -> Option<Self> {
        if !cfg!(windows) {
            return None;
        }
        let client_id = std::env::var("NOCTURNE_SOUNDCLOUD_CLIENT_ID")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| option_env!("NOCTURNE_SOUNDCLOUD_CLIENT_ID").map(str::to_owned))?;
        let client_id = client_id.trim();
        if client_id.is_empty()
            || !client_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        {
            return None;
        }
        let endpoint = std::env::var("NOCTURNE_SOUNDCLOUD_OAUTH_ENDPOINT")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| option_env!("NOCTURNE_SOUNDCLOUD_OAUTH_ENDPOINT").map(str::to_owned))?;
        let endpoint = Url::parse(endpoint.trim()).ok()?;
        if endpoint.scheme() != "https"
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
            || endpoint.host().is_none()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
        {
            return None;
        }
        let redirect_raw = std::env::var("NOCTURNE_SOUNDCLOUD_REDIRECT_URI")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| option_env!("NOCTURNE_SOUNDCLOUD_REDIRECT_URI").map(str::to_owned));
        let redirect = RedirectMode::parse(redirect_raw.as_deref().unwrap_or(DEFAULT_REDIRECT_URI))?;
        let credential_prefix =
            URL_SAFE_NO_PAD.encode(Sha256::digest(format!("{client_id}\0{endpoint}")));
        Some(Self {
            client_id: client_id.into(),
            endpoint,
            redirect,
            credential_prefix: format!("{credential_prefix}."),
        })
    }

    fn save(&self, grant: &Grant) -> Result<(), String> {
        store::save_browser(&format!(
            "{}{receipt}",
            self.credential_prefix,
            receipt = grant.receipt
        ))
        .map_err(|_| SAVE_ERROR.into())
    }
}

#[derive(Clone)]
pub(super) struct Grant {
    pub(super) access_token: String,
    receipt: String,
    expires_at: Instant,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenReply {
    access_token: String,
    receipt: String,
    expires_in: u64,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Exchange<'a> {
    Code { code: &'a str, verifier: &'a str },
    Refresh { receipt: &'a str },
}

enum ExchangeError {
    Expired,
    Unreachable,
}

async fn exchange(
    http: &Http,
    config: &Config,
    body: Exchange<'_>,
) -> Result<Grant, ExchangeError> {
    let started = Instant::now();
    let resp = http
        .client_for_url(&config.endpoint)
        .post(config.endpoint.clone())
        .timeout(HTTP_LIMIT)
        .json(&body)
        .send()
        .await
        .map_err(|_| ExchangeError::Unreachable)?;
    if resp.status() == StatusCode::UNAUTHORIZED || resp.status() == StatusCode::BAD_REQUEST {
        return Err(ExchangeError::Expired);
    }
    let reply = resp
        .error_for_status()
        .map_err(|_| ExchangeError::Unreachable)?
        .json::<TokenReply>()
        .await
        .map_err(|_| ExchangeError::Unreachable)?;
    if reply.access_token.is_empty()
        || !reply.access_token.bytes().all(|b| b.is_ascii_graphic())
        || reply.receipt.is_empty()
        || reply.receipt.len() > 1200
        || !reply
            .receipt
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        || !(1..=86_400).contains(&reply.expires_in)
    {
        return Err(ExchangeError::Unreachable);
    }
    Ok(Grant {
        access_token: reply.access_token,
        receipt: reply.receipt,
        expires_at: started + Duration::from_secs(reply.expires_in),
    })
}

fn authorize_url_with_redirect(client_id: &str, redirect_uri: &str, pkce: &auth::Pkce) -> Url {
    let mut url = Url::parse("https://secure.soundcloud.com/authorize")
        .expect("SoundCloud authorization URL");
    url.query_pairs_mut().extend_pairs([
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("response_type", "code"),
        ("code_challenge", &pkce.challenge),
        ("code_challenge_method", "S256"),
        ("state", &pkce.nonce),
    ]);
    url
}

#[cfg_attr(not(test), allow(dead_code))]
fn authorize_url(client_id: &str, pkce: &auth::Pkce) -> Url {
    authorize_url_with_redirect(client_id, DEFAULT_REDIRECT_URI, pkce)
}

enum Callback {
    Code(String),
    Denied,
    Failed,
}

fn callback_outcome(cb: &Callback) -> CallbackOutcome {
    match cb {
        Callback::Code(_) => CallbackOutcome::Success,
        Callback::Denied => CallbackOutcome::Cancelled,
        Callback::Failed => CallbackOutcome::Failed,
    }
}

fn parse_callback(url: &Url, expected_state: &str) -> Option<Callback> {
    if expected_state.is_empty() {
        return None;
    }
    let unique = |name| {
        let mut values = url
            .query_pairs()
            .filter(|(key, _)| key == name)
            .map(|(_, value)| value);
        let first = values.next();
        if values.next().is_some() {
            None
        } else {
            Some(first)
        }
    };
    if unique("state")?? != expected_state {
        return None;
    }
    match (unique("code")?, unique("error")?) {
        (Some(code), None)
            if (1..=2048).contains(&code.len()) && code.bytes().all(|b| b.is_ascii_graphic()) =>
        {
            Some(Callback::Code(code.into_owned()))
        }
        (None, Some(code)) if code == "access_denied" => Some(Callback::Denied),
        (None, Some(err))
            if (1..=256).contains(&err.len()) && err.bytes().all(|b| b.is_ascii_graphic()) =>
        {
            Some(Callback::Failed)
        }
        _ => None,
    }
}

pub(crate) fn is_valid_callback(url: &Url, expected_state: &str) -> bool {
    parse_callback(url, expected_state).is_some()
}

enum TransportWaiter {
    Loopback {
        listener: TcpListener,
        path: String,
    },
    DeepLink {
        rx: oneshot::Receiver<Url>,
    },
}

async fn receive_callback_at(
    listener: TcpListener,
    path: &str,
    state: &str,
) -> Result<Callback, &'static str> {
    oauth_loopback::receive(
        listener,
        AuthService::SoundCloud,
        |head, address| {
            let parsed = parse_callback(&oauth_loopback::callback_url(head, address, path)?, state)?;
            let outcome = callback_outcome(&parsed);
            Some(ParsedCallback {
                value: parsed,
                outcome,
            })
        },
        "Этот адрес используется для входа в SoundCloud через Alcyrel.",
    )
    .await
    .map_err(|_| "Не удалось принять ответ SoundCloud на локальном адресе.")
}

#[cfg_attr(not(test), allow(dead_code))]
async fn receive_callback(listener: TcpListener, state: &str) -> Result<Callback, &'static str> {
    receive_callback_at(listener, CALLBACK_PATH, state).await
}

async fn receive_transport(waiter: TransportWaiter, state: &str) -> Result<Callback, &'static str> {
    match waiter {
        TransportWaiter::Loopback { listener, path } => {
            receive_callback_at(listener, &path, state).await
        }
        TransportWaiter::DeepLink { rx } => {
            let url = rx
                .await
                .map_err(|_| "Ожидание возврата из браузера было прервано.")?;
            parse_callback(&url, state)
                .ok_or("SoundCloud вернул некорректный ответ авторизации.")
        }
    }
}

struct Pending {
    state: String,
    cancel: oneshot::Sender<()>,
    released: watch::Receiver<bool>,
}

#[derive(Default)]
struct BrowserInner {
    pending: Option<Pending>,
    releasing: Option<watch::Receiver<bool>>,
}

impl BrowserInner {
    fn active_releasing(&mut self) -> Option<watch::Receiver<bool>> {
        match self.releasing.as_ref() {
            Some(rx) if !*rx.borrow() => Some(rx.clone()),
            Some(_) => {
                self.releasing = None;
                None
            }
            None => None,
        }
    }
}

pub(super) struct BrowserSession {
    config: Option<Config>,
    inner: Mutex<BrowserInner>,
    pub(super) refresh: tokio::sync::Mutex<()>,
}

impl BrowserSession {
    pub(super) fn new() -> Self {
        Self {
            config: Config::read(),
            inner: Mutex::new(BrowserInner::default()),
            refresh: tokio::sync::Mutex::new(()),
        }
    }

    fn inner(&self) -> MutexGuard<'_, BrowserInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn set_pending(&self, attempt: Pending) {
        self.inner().pending = Some(attempt);
    }

    fn is_current(&self, state: &str) -> bool {
        self.inner()
            .pending
            .as_ref()
            .is_some_and(|attempt| attempt.state == state)
    }

    fn take_if_current(&self, state: &str) -> bool {
        let mut inner = self.inner();
        if inner
            .pending
            .as_ref()
            .is_some_and(|attempt| attempt.state == state)
        {
            inner.pending.take();
            true
        } else {
            false
        }
    }

    fn active_releasing(&self) -> Option<watch::Receiver<bool>> {
        self.inner().active_releasing()
    }

    pub(super) fn active(&self) -> bool {
        self.inner().pending.is_some()
    }

    pub(super) fn is_available(&self) -> bool {
        cfg!(windows) || self.config.is_some()
    }

    pub(super) fn cancel(&self) -> Option<watch::Receiver<bool>> {
        let mut inner = self.inner();
        if let Some(attempt) = inner.pending.take() {
            let released = attempt.released;
            inner.releasing = Some(released.clone());
            drop(inner);
            let _ = attempt.cancel.send(());
            return Some(released);
        }
        inner.active_releasing()
    }

    pub(super) async fn cancel_and_wait(&self) {
        if let Some(rx) = self.cancel() {
            oauth_loopback::wait_released(rx).await;
            let _ = self.active_releasing();
        }
    }
}

#[tauri::command]
pub(crate) async fn sc_browser_login(app: AppHandle) -> Result<ScStatus, String> {
    let st = app.state::<ScState>();
    let Some(config) = st.browser.config.as_ref() else {
        return super::login::login_via_browser(&app).await;
    };
    let pkce = auth::new_pkce();
    let (cancel, cancelled) = oneshot::channel();
    let (waiter, deep_link_guard, release_guard) = loop {
        let _profile = PROFILE.lock().await;
        if st.status().state != ScPhase::SignedOut
            || st.browser.active()
            || st
                .pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_some()
        {
            return Err("Завершите текущий вход SoundCloud.".into());
        }
        if let Some(rx) = st.browser.active_releasing() {
            drop(_profile);
            oauth_loopback::wait_released(rx).await;
            let _ = st.browser.active_releasing();
            continue;
        }

        let (waiter, deep_link_guard) = match &config.redirect {
            RedirectMode::Loopback { port, path } => {
                let bind_addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, *port);
                let listener = TcpListener::bind(bind_addr).await.map_err(|error| {
                    if error.kind() == std::io::ErrorKind::AddrInUse {
                        format!(
                            "Порт {port} занят. Освободите его и повторите вход в SoundCloud."
                        )
                    } else {
                        "Не удалось открыть локальный адрес для ответа SoundCloud.".into()
                    }
                })?;
                (
                    TransportWaiter::Loopback {
                        listener,
                        path: path.clone(),
                    },
                    None,
                )
            }
            RedirectMode::DeepLink(_) => {
                let (id, rx) = app
                    .state::<DeepLinkState>()
                    .arm(AuthService::SoundCloud, pkce.nonce.clone());
                let guard = DeepLinkGuard::new(&app, AuthService::SoundCloud, id);
                (TransportWaiter::DeepLink { rx }, Some(guard))
            }
        };
        let redirect_uri = config.redirect.redirect_uri();
        if app
            .opener()
            .open_url(
                authorize_url_with_redirect(&config.client_id, &redirect_uri, &pkce).as_str(),
                None::<&str>,
            )
            .is_err()
        {
            return Err("Не удалось открыть системный браузер.".into());
        }
        let (release_guard, released) = oauth_loopback::release_channel();
        st.browser.set_pending(Pending {
            state: pkce.nonce.clone(),
            cancel,
            released,
        });
        break (waiter, deep_link_guard, release_guard);
    };

    let flow = async {
        let response = receive_transport(waiter, &pkce.nonce).await?;
        crate::tray::show_main(&app);
        crate::deep_link::emit_returned(&app, AuthService::SoundCloud);
        let code = match response {
            Callback::Code(code) => code,
            Callback::Denied => return Ok(st.status()),
            Callback::Failed => {
                return Err("SoundCloud не подтвердил вход. Попробуйте ещё раз.".into())
            }
        };
        let _ = app.emit_to("main", EV_BROWSER_RETURNED, ());
        let grant = exchange(
            &app.state::<Http>(),
            config,
            Exchange::Code {
                code: &code,
                verifier: &pkce.verifier,
            },
        )
        .await
        .map_err(|error| match error {
            ExchangeError::Expired => "Код входа SoundCloud истёк. Начните вход заново.",
            ExchangeError::Unreachable => RETRY,
        })?;
        let user = profile(&app, &grant).await.map_err(|_| PROFILE_ERROR)?;
        let _profile = PROFILE.lock().await;
        if st.browser.is_current(&pkce.nonce) {
            config.save(&grant)?;
            if st.browser.take_if_current(&pkce.nonce) {
                store::clear_token();
                st.commit_browser(grant, user);
                emit_status(&app);
            } else {
                store::clear_browser();
            }
        }
        Ok(st.status())
    };

    let _release = release_guard;
    let result = {
        let _deep_link_guard = deep_link_guard;
        tokio::select! {
            biased;
            _ = cancelled => Ok(st.status()),
            result = timeout(SIGN_IN_LIMIT, flow) => result.unwrap_or_else(|_| Err("Время входа через браузер истекло. Попробуйте ещё раз.".into())),
        }
    };
    let _ = st.browser.take_if_current(&pkce.nonce);
    drop(_release);
    result
}

#[tauri::command]
pub(crate) async fn sc_browser_cancel(app: AppHandle) {
    app.state::<crate::browser_login::BrowserLoginState>()
        .cancel_and_wait(AuthService::SoundCloud)
        .await;
    app.state::<ScState>().browser.cancel_and_wait().await;
}

async fn profile(app: &AppHandle, grant: &Grant) -> Result<ScUser, ScError> {
    let raw = super::public_api::send(
        &app.state::<Http>(),
        Method::GET,
        "/me",
        &grant.access_token,
    )
    .await?;
    super::api::user_from_me(&raw)
        .filter(|u| u.id > 0 && !u.name.trim().is_empty())
        .ok_or_else(|| ScError::Invalid {
            message: "no profile".into(),
        })
}

pub(super) fn restore(app: &AppHandle) -> bool {
    let st = app.state::<ScState>();
    let Some(config) = &st.browser.config else {
        return false;
    };
    let Some(saved) = store::load_browser() else {
        return false;
    };
    let Some(receipt) = saved.strip_prefix(&config.credential_prefix) else {
        return false;
    };
    let receipt = receipt.to_string();
    let generation = st.begin_browser_restore();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let st = app.state::<ScState>();
        let config = st
            .browser
            .config
            .as_ref()
            .expect("configured browser login");
        let _refresh = st.browser.refresh.lock().await;
        if st.generation() != generation {
            return;
        }
        let result = exchange(
            &app.state::<Http>(),
            config,
            Exchange::Refresh { receipt: &receipt },
        )
        .await;
        // Save a rotated receipt even if fetching the profile fails on this launch.
        let result = match result {
            Ok(grant) => {
                let _ = config.save(&grant);
                profile(&app, &grant)
                    .await
                    .map(|user| (grant, user))
                    .map_err(|error| match error {
                        ScError::Http { status: 401 } => ExchangeError::Expired,
                        _ => ExchangeError::Unreachable,
                    })
            }
            Err(error) => Err(error),
        };
        let _profile = PROFILE.lock().await;
        if st.generation() != generation {
            return;
        }
        match result {
            Ok((grant, user)) => st.commit_browser(grant, user),
            Err(error) => {
                if matches!(error, ExchangeError::Expired) {
                    store::clear_browser();
                }
                st.set_signed_out();
            }
        }
        emit_status(&app);
    });
    true
}

pub(super) async fn access(
    app: &AppHandle,
    generation: u64,
    failed: Option<&str>,
) -> Result<String, ScError> {
    let st = app.state::<ScState>();
    let current = || {
        st.browser_grant()
            .filter(|(_, revision)| *revision == generation)
            .map(|(grant, _)| grant)
            .ok_or(ScError::SignedOut)
    };
    let needs_refresh = |grant: &Grant| match failed {
        Some(token) => token == grant.access_token,
        None => grant.expires_at <= Instant::now() + Duration::from_secs(15),
    };
    let grant = current()?;
    if !needs_refresh(&grant) {
        return Ok(grant.access_token);
    }
    let _refresh = st.browser.refresh.lock().await;
    let grant = current()?;
    if !needs_refresh(&grant) {
        return Ok(grant.access_token);
    }

    let config = st.browser.config.as_ref().ok_or(ScError::SignedOut)?;
    let result = exchange(
        &app.state::<Http>(),
        config,
        Exchange::Refresh {
            receipt: &grant.receipt,
        },
    )
    .await;
    let _profile = PROFILE.lock().await;
    current()?;
    match result {
        Ok(next) => {
            let access_token = next.access_token.clone();
            let _ = config.save(&next);
            st.renew_browser(next);
            Ok(access_token)
        }
        Err(ExchangeError::Expired) => {
            store::clear_browser();
            st.set_signed_out();
            emit_status(app);
            Err(ScError::SignedOut)
        }
        Err(ExchangeError::Unreachable) => Err(ScError::Network {
            message: RETRY.into(),
        }),
    }
}

pub(super) async fn disconnect(app: &AppHandle, grant: Grant) -> Result<(), String> {
    let http = app.state::<Http>();
    let url = Url::parse("https://api.soundcloud.com/disconnect").map_err(|_| RETRY)?;
    let send = |token: &str| {
        http.client_for_url(&url)
            .post(url.clone())
            .timeout(HTTP_LIMIT)
            .header(reqwest::header::AUTHORIZATION, format!("OAuth {token}"))
            .send()
    };
    let result = send(&grant.access_token).await;
    if result
        .as_ref()
        .is_ok_and(|reply| reply.status().is_success())
    {
        return Ok(());
    }
    if result
        .as_ref()
        .is_ok_and(|reply| reply.status() == StatusCode::UNAUTHORIZED)
    {
        if let Some(config) = &app.state::<ScState>().browser.config {
            match exchange(
                &http,
                config,
                Exchange::Refresh {
                    receipt: &grant.receipt,
                },
            )
            .await
            {
                Err(ExchangeError::Expired) => return Ok(()),
                Ok(next)
                    if send(&next.access_token)
                        .await
                        .is_ok_and(|reply| reply.status().is_success()) =>
                {
                    return Ok(())
                }
                _ => {}
            }
        }
    }
    Err("В Alcyrel выполнен выход. SoundCloud не подтвердил отзыв доступа.".into())
}

#[cfg(test)]
mod tests;
