//! VK ID OAuth 2.1 (PKCE) authorization in the system default browser.
//! Opens `https://id.vk.ru/authorize` in the user's default browser and returns back to Alcyrel
//! via a loopback callback (redirecting to `nocturne://auth/return?service=vk`) or directly via
//! `nocturne://auth/vk/callback`. Tokens stay native; refresh credentials live in Windows Credential Manager.

use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;
use tokio::{
    net::TcpListener,
    sync::{oneshot, watch},
    time::timeout,
};
use url::Url;

use crate::deep_link::{AuthService, DeepLinkGuard, DeepLinkState};
use crate::http::Http;
use crate::oauth_loopback::{self, CallbackOutcome, ParsedCallback};
use crate::session::{Phase, SessionState, SessionStatus};

pub const EV_BROWSER_RETURNED: &str = "session:browser-returned";
const DEFAULT_REDIRECT_URI: &str = "http://127.0.0.1:8765/vk/callback";
const DEFAULT_SCOPE: &str = "vkid.personal_info";
const AUTHORIZE_URL: &str = "https://id.vk.ru/authorize";
const TOKEN_URL: &str = "https://id.vk.ru/oauth2/auth";
const USER_INFO_URL: &str = "https://id.vk.ru/oauth2/user_info";
const LOGOUT_URL: &str = "https://id.vk.ru/oauth2/logout";
const SIGN_IN_LIMIT: Duration = Duration::from_secs(300);
const HTTP_LIMIT: Duration = Duration::from_secs(16);
const DEFAULT_TTL_SECS: i64 = 3600;
const RETRY: &str = "VK ID не ответил. Попробуйте ещё раз.";
const PROFILE_ERROR: &str = "Не удалось подтвердить профиль VK. Попробуйте ещё раз.";
const SAVE_ERROR: &str = "Не удалось сохранить вход VK в диспетчере учётных данных Windows.";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum RedirectMode {
    Loopback {
        port: Option<u16>,
        path: String,
    },
    DeepLink(String),
}

impl RedirectMode {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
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
                let path = url.path();
                if !path.starts_with('/') || path.contains("..") {
                    return None;
                }
                if url.port() == Some(0) {
                    return None;
                }
                Some(Self::Loopback {
                    port: url.port(),
                    path: path.to_string(),
                })
            }
            "nocturne" => {
                if url.host_str().is_some_and(|h| h.eq_ignore_ascii_case("auth"))
                    && url.path() == "/vk/callback"
                    && url.port().is_none()
                {
                    Some(Self::DeepLink(AuthService::Vk.callback_url()))
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    fn canonical_key(&self) -> String {
        match self {
            Self::Loopback {
                port: Some(port),
                path,
            } => format!("http://127.0.0.1:{port}{path}"),
            Self::Loopback { port: None, path } => format!("http://127.0.0.1{path}"),
            Self::DeepLink(uri) => uri.clone(),
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Config {
    pub(crate) client_id: String,
    pub(crate) redirect: RedirectMode,
    pub(crate) scope: String,
    credential_prefix: String,
}

impl Config {
    fn from_parts(client_id: &str, redirect_uri: Option<&str>, scope: Option<&str>) -> Option<Self> {
        let client_id = client_id.trim();
        if client_id.is_empty()
            || client_id.len() > 20
            || !client_id.bytes().all(|b| b.is_ascii_digit())
            || client_id.bytes().all(|b| b == b'0')
        {
            return None;
        }
        let redirect = RedirectMode::parse(redirect_uri.unwrap_or(DEFAULT_REDIRECT_URI))?;
        let scope = scope
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_SCOPE);
        if scope.len() > 512 || !scope.bytes().all(|b| (0x20..=0x7E).contains(&b)) {
            return None;
        }
        let credential_prefix = URL_SAFE_NO_PAD
            .encode(Sha256::digest(format!("{client_id}\0{}", redirect.canonical_key())));
        Some(Self {
            client_id: client_id.into(),
            redirect,
            scope: scope.into(),
            credential_prefix: format!("{credential_prefix}."),
        })
    }

    pub(crate) fn read() -> Option<Self> {
        if !cfg!(windows) {
            return None;
        }
        let client_id = std::env::var("NOCTURNE_VK_CLIENT_ID")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| option_env!("NOCTURNE_VK_CLIENT_ID").map(str::to_owned))?;
        let redirect = std::env::var("NOCTURNE_VK_REDIRECT_URI")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| option_env!("NOCTURNE_VK_REDIRECT_URI").map(str::to_owned));
        let scope = std::env::var("NOCTURNE_VK_SCOPE")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| option_env!("NOCTURNE_VK_SCOPE").map(str::to_owned));
        Self::from_parts(&client_id, redirect.as_deref(), scope.as_deref())
    }

    fn save(&self, grant: &BrowserGrant) -> Result<(), String> {
        let Some(refresh_token) = grant.refresh_token.as_deref() else {
            clear_credential();
            return Ok(());
        };
        let encoded = encode_stored(&self.credential_prefix, refresh_token, &grant.device_id)?;
        save_credential(&encoded).map_err(|_| SAVE_ERROR.into())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VkUserProfile {
    pub id: i64,
    pub name: String,
    pub photo: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct BrowserGrant {
    pub(crate) access_token: String,
    pub(crate) refresh_token: Option<String>,
    pub(crate) device_id: String,
    pub(crate) expires: i64,
    pub(crate) user_id: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCredential {
    refresh_token: String,
    device_id: String,
}

fn encode_stored(prefix: &str, refresh_token: &str, device_id: &str) -> Result<String, String> {
    let payload = serde_json::to_string(&StoredCredential {
        refresh_token: refresh_token.into(),
        device_id: device_id.into(),
    })
    .map_err(|_| SAVE_ERROR.to_string())?;
    Ok(format!("{prefix}{payload}"))
}

fn decode_stored(prefix: &str, raw: &str) -> Option<StoredCredential> {
    let body = raw.strip_prefix(prefix)?;
    let parsed: StoredCredential = serde_json::from_str(body).ok()?;
    if parsed.refresh_token.is_empty()
        || parsed.device_id.is_empty()
        || !parsed.refresh_token.bytes().all(|b| b.is_ascii_graphic())
        || !parsed.device_id.bytes().all(|b| b.is_ascii_graphic())
    {
        return None;
    }
    Some(parsed)
}

#[cfg(windows)]
fn keyring_entry() -> Result<keyring::Entry, keyring::Error> {
    keyring::Entry::new("Nocturne", "vk-oauth")
}

#[cfg(windows)]
fn load_credential() -> Option<String> {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    keyring_entry()
        .ok()?
        .get_password()
        .ok()
        .filter(|s| !s.is_empty())
}

#[cfg(windows)]
fn save_credential(value: &str) -> Result<(), String> {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    keyring_entry()
        .and_then(|e| e.set_password(value))
        .map_err(|e| e.to_string())
}

#[cfg(windows)]
pub(crate) fn clear_credential() {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Ok(entry) = keyring_entry() {
        let _ = entry.delete_credential();
    }
}

#[cfg(not(windows))]
fn load_credential() -> Option<String> {
    None
}

#[cfg(not(windows))]
fn save_credential(_value: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
pub(crate) fn clear_credential() {}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn random_value() -> Result<String, String> {
    let mut buf = [0u8; 32];
    getrandom::fill(&mut buf).map_err(|_| "Не удалось начать вход через VK ID.")?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

pub(crate) fn authorize_url(
    client_id: &str,
    redirect_uri: &str,
    scope: &str,
    state: &str,
    verifier: &str,
) -> Url {
    let mut url = Url::parse(AUTHORIZE_URL).expect("fixed VK ID authorize URL");
    let challenge = pkce_challenge(verifier);
    url.query_pairs_mut().extend_pairs([
        ("response_type", "code"),
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("state", state),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", "S256"),
        ("scope", scope),
    ]);
    url
}

#[derive(Debug, PartialEq, Eq)]
enum Callback {
    Code { code: String, device_id: String },
    Denied,
    Failed,
}

fn parse_callback(url: &Url, expected_state: &str) -> Option<Callback> {
    if expected_state.is_empty() {
        return None;
    }
    let unique = |name: &str| {
        let mut values = url
            .query_pairs()
            .filter(|(k, _)| k == name)
            .map(|(_, v)| v);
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
    match (unique("code")?, unique("device_id")?, unique("error")?) {
        (Some(code), Some(device_id), None)
            if (1..=2048).contains(&code.len())
                && code.bytes().all(|b| b.is_ascii_graphic())
                && (1..=256).contains(&device_id.len())
                && device_id.bytes().all(|b| b.is_ascii_graphic()) =>
        {
            Some(Callback::Code {
                code: code.into_owned(),
                device_id: device_id.into_owned(),
            })
        }
        (None, _, Some(err)) if err == "access_denied" => Some(Callback::Denied),
        (None, _, Some(err))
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

fn parse_i64_value(v: Option<&Value>) -> Option<i64> {
    let v = v?;
    if let Some(n) = v.as_i64() {
        return Some(n);
    }
    if let Some(n) = v.as_u64() {
        return i64::try_from(n).ok();
    }
    v.as_str()?.trim().parse::<i64>().ok()
}

fn parse_token_reply(
    body: &Value,
    expected_state: &str,
    device_id: &str,
    now: i64,
) -> Option<BrowserGrant> {
    if let Some(returned_state) = body.get("state").and_then(Value::as_str) {
        if returned_state != expected_state {
            return None;
        }
    }
    let access_token = body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 8192 && s.bytes().all(|b| b.is_ascii_graphic()))?;
    let refresh_token = body
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 8192 && s.bytes().all(|b| b.is_ascii_graphic()))
        .map(str::to_owned);
    let expires_in = parse_i64_value(body.get("expires_in"))
        .filter(|&n| (1..=31_536_000).contains(&n))
        .unwrap_or(DEFAULT_TTL_SECS);
    let user_id = parse_i64_value(body.get("user_id"))
        .filter(|&id| id > 0)
        .unwrap_or(0);
    Some(BrowserGrant {
        access_token: access_token.to_owned(),
        refresh_token,
        device_id: device_id.to_owned(),
        expires: now.saturating_add(expires_in),
        user_id,
    })
}

fn parse_user_info(body: &Value) -> Option<VkUserProfile> {
    let user = body.get("user").unwrap_or(body);
    let id = parse_i64_value(
        user.get("user_id")
            .or_else(|| user.get("id"))
            .or_else(|| user.get("sub")),
    )
    .filter(|&id| id > 0)?;
    let first = user
        .get("first_name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    let last = user
        .get("last_name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    let full = format!("{first} {last}").trim().to_owned();
    let name = if full.is_empty() {
        format!("id{id}")
    } else {
        full.chars().take(200).collect()
    };
    let photo = user
        .get("avatar")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| s.starts_with("https://") && s.len() <= 2048)
        .map(str::to_owned);
    Some(VkUserProfile { id, name, photo })
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ExchangeError {
    Expired,
    Unreachable,
}

fn classify_oauth_error(status: StatusCode, body: &Value) -> ExchangeError {
    let err = body.get("error").and_then(Value::as_str);
    if matches!(
        err,
        Some("slow_down" | "temporarily_unavailable" | "server_error")
    ) {
        return ExchangeError::Unreachable;
    }
    if matches!(
        err,
        Some(
            "invalid_grant"
                | "invalid_token"
                | "unauthorized_client"
                | "invalid_client"
                | "access_denied"
        )
    ) || status == StatusCode::UNAUTHORIZED
    {
        return ExchangeError::Expired;
    }
    ExchangeError::Unreachable
}

async fn exchange_code(
    http: &Http,
    config: &Config,
    code: &str,
    verifier: &str,
    device_id: &str,
    redirect_uri: &str,
    state: &str,
) -> Result<BrowserGrant, ExchangeError> {
    let resp = http
        .post(TOKEN_URL)
        .map_err(|_| ExchangeError::Unreachable)?
        .timeout(HTTP_LIMIT)
        .form(&[
            ("grant_type", "authorization_code"),
            ("client_id", config.client_id.as_str()),
            ("code", code),
            ("code_verifier", verifier),
            ("device_id", device_id),
            ("redirect_uri", redirect_uri),
            ("state", state),
        ])
        .send()
        .await
        .map_err(|_| ExchangeError::Unreachable)?;
    let status = resp.status();
    let body: Value = resp
        .json()
        .await
        .map_err(|_| ExchangeError::Unreachable)?;
    if !status.is_success() || body.get("error").is_some() {
        return Err(classify_oauth_error(status, &body));
    }
    parse_token_reply(&body, state, device_id, now_secs()).ok_or(ExchangeError::Unreachable)
}

pub(crate) async fn refresh_grant(
    http: &Http,
    config: &Config,
    refresh_token: &str,
    device_id: &str,
) -> Result<BrowserGrant, ExchangeError> {
    let state = random_value().map_err(|_| ExchangeError::Unreachable)?;
    let resp = http
        .post(TOKEN_URL)
        .map_err(|_| ExchangeError::Unreachable)?
        .timeout(HTTP_LIMIT)
        .form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
            ("client_id", config.client_id.as_str()),
            ("device_id", device_id),
            ("state", state.as_str()),
        ])
        .send()
        .await
        .map_err(|_| ExchangeError::Unreachable)?;
    let status = resp.status();
    let body: Value = resp
        .json()
        .await
        .map_err(|_| ExchangeError::Unreachable)?;
    if !status.is_success() || body.get("error").is_some() {
        return Err(classify_oauth_error(status, &body));
    }
    let mut grant =
        parse_token_reply(&body, &state, device_id, now_secs()).ok_or(ExchangeError::Unreachable)?;
    if grant.refresh_token.is_none() {
        grant.refresh_token = Some(refresh_token.to_owned());
    }
    Ok(grant)
}

async fn fetch_user_info(
    http: &Http,
    config: &Config,
    access_token: &str,
) -> Result<VkUserProfile, ExchangeError> {
    let resp = http
        .post(USER_INFO_URL)
        .map_err(|_| ExchangeError::Unreachable)?
        .timeout(HTTP_LIMIT)
        .form(&[
            ("client_id", config.client_id.as_str()),
            ("access_token", access_token),
        ])
        .send()
        .await
        .map_err(|_| ExchangeError::Unreachable)?;
    let status = resp.status();
    let body: Value = resp
        .json()
        .await
        .map_err(|_| ExchangeError::Unreachable)?;
    if !status.is_success() || body.get("error").is_some() {
        return Err(classify_oauth_error(status, &body));
    }
    parse_user_info(&body).ok_or(ExchangeError::Unreachable)
}

pub(crate) async fn revoke(http: &Http, config: &Config, access_token: &str) {
    let Ok(request) = http.post(LOGOUT_URL) else { return };
    let _ = request
        .timeout(Duration::from_secs(6))
        .form(&[
            ("client_id", config.client_id.as_str()),
            ("access_token", access_token),
        ])
        .send()
        .await;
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

pub(crate) struct BrowserSession {
    pub(crate) config: Option<Config>,
    inner: Mutex<BrowserInner>,
    pub(crate) refresh_lock: tokio::sync::Mutex<()>,
}

impl BrowserSession {
    pub(crate) fn new() -> Self {
        Self {
            config: Config::read(),
            inner: Mutex::new(BrowserInner::default()),
            refresh_lock: tokio::sync::Mutex::new(()),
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

    pub(crate) fn active(&self) -> bool {
        self.inner().pending.is_some()
    }

    pub(crate) fn is_available(&self) -> bool {
        cfg!(windows) || self.config.is_some()
    }

    pub(crate) async fn wait_for_release(&self) {
        if let Some(rx) = self.active_releasing() {
            oauth_loopback::wait_released(rx).await;
            let _ = self.active_releasing();
        }
    }

    pub(crate) fn cancel(&self) -> Option<watch::Receiver<bool>> {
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

    pub(crate) async fn cancel_and_wait(&self) {
        if let Some(rx) = self.cancel() {
            oauth_loopback::wait_released(rx).await;
            let _ = self.active_releasing();
        }
    }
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

fn callback_outcome(cb: &Callback) -> CallbackOutcome {
    match cb {
        Callback::Code { .. } => CallbackOutcome::Success,
        Callback::Denied => CallbackOutcome::Cancelled,
        Callback::Failed => CallbackOutcome::Failed,
    }
}

async fn receive_callback(
    waiter: TransportWaiter,
    expected_state: &str,
) -> Result<Callback, &'static str> {
    match waiter {
        TransportWaiter::Loopback { listener, path } => oauth_loopback::receive(
            listener,
            AuthService::Vk,
            |head, address| {
                let parsed = parse_callback(
                    &oauth_loopback::callback_url(head, address, &path)?,
                    expected_state,
                )?;
                let outcome = callback_outcome(&parsed);
                Some(ParsedCallback {
                    value: parsed,
                    outcome,
                })
            },
            "Этот адрес используется для входа в VK через Alcyrel.",
        )
        .await
        .map_err(|_| "Не удалось принять ответ VK ID на локальном адресе."),
        TransportWaiter::DeepLink { rx } => {
            let url = rx
                .await
                .map_err(|_| "Ожидание возврата из браузера было прервано.")?;
            parse_callback(&url, expected_state)
                .ok_or("VK ID вернул некорректный ответ авторизации.")
        }
    }
}

#[tauri::command]
pub async fn session_browser_login(app: AppHandle) -> Result<SessionStatus, String> {
    let st = app.state::<SessionState>();
    let Some(config) = st.browser.config.clone() else {
        return crate::session::login_via_browser(&app).await;
    };
    let state = random_value()?;
    let verifier = random_value()?;
    let (cancel, cancelled) = oneshot::channel();

    let (redirect_uri, waiter, deep_link_guard, release_guard, start_epoch) = loop {
        let _interaction = st.interaction_lock().await;
        if st.status().state == Phase::Ready {
            return Ok(st.status());
        }
        if st.browser.active() || st.is_browser_restoring() {
            return Err("Завершите текущий вход VK.".into());
        }
        if app
            .get_webview_window(crate::session::SESSION_LABEL)
            .is_some_and(|w| w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(false))
        {
            return Err("Завершите текущий вход VK.".into());
        }
        if let Some(rx) = st.browser.active_releasing() {
            drop(_interaction);
            oauth_loopback::wait_released(rx).await;
            let _ = st.browser.active_releasing();
            continue;
        }

        let (redirect_uri, waiter, deep_link_guard) = match &config.redirect {
            RedirectMode::Loopback { port, path } => {
                let bind_addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port.unwrap_or(0));
                let listener = TcpListener::bind(bind_addr).await.map_err(|err| {
                    if err.kind() == std::io::ErrorKind::AddrInUse {
                        format!(
                            "Порт {} занят. Освободите его и повторите вход в VK.",
                            bind_addr.port()
                        )
                    } else {
                        "Не удалось открыть локальный адрес для ответа VK ID.".into()
                    }
                })?;
                let actual = listener
                    .local_addr()
                    .map_err(|_| "Не удалось определить локальный адрес для ответа VK ID.")?;
                let uri = format!("http://{actual}{path}");
                (
                    uri,
                    TransportWaiter::Loopback {
                        listener,
                        path: path.clone(),
                    },
                    None,
                )
            }
            RedirectMode::DeepLink(uri) => {
                let (id, rx) = app
                    .state::<DeepLinkState>()
                    .arm(AuthService::Vk, state.clone());
                let guard = DeepLinkGuard::new(&app, AuthService::Vk, id);
                (uri.clone(), TransportWaiter::DeepLink { rx }, Some(guard))
            }
        };

        let url = authorize_url(
            &config.client_id,
            &redirect_uri,
            &config.scope,
            &state,
            &verifier,
        );
        if app.opener().open_url(url.as_str(), None::<&str>).is_err() {
            return Err("Не удалось открыть системный браузер.".into());
        }
        let start_epoch = st.begin_browser_login();
        let (release_guard, released) = oauth_loopback::release_channel();
        st.browser.set_pending(Pending {
            state: state.clone(),
            cancel,
            released,
        });
        break (redirect_uri, waiter, deep_link_guard, release_guard, start_epoch);
    };

    let flow = async {
        let reply = receive_callback(waiter, &state).await?;
        crate::tray::show_main(&app);
        crate::deep_link::emit_returned(&app, AuthService::Vk);
        let (code, device_id) = match reply {
            Callback::Code { code, device_id } => (code, device_id),
            Callback::Denied => return Ok(st.status()),
            Callback::Failed => {
                return Err("VK ID не подтвердил вход. Попробуйте ещё раз.".into())
            }
        };
        let _ = app.emit_to("main", EV_BROWSER_RETURNED, ());
        let http = app.state::<Http>();
        let mut grant = exchange_code(
            &http,
            &config,
            &code,
            &verifier,
            &device_id,
            &redirect_uri,
            &state,
        )
        .await
        .map_err(|err| match err {
            ExchangeError::Expired => "Код входа VK ID истёк. Начните вход заново.",
            ExchangeError::Unreachable => RETRY,
        })?;
        let profile = fetch_user_info(&http, &config, &grant.access_token)
            .await
            .map_err(|_| PROFILE_ERROR)?;
        if grant.user_id <= 0 {
            grant.user_id = profile.id;
        }
        let _interaction = st.interaction_lock().await;
        if st.epoch() == start_epoch && st.browser.is_current(&state) {
            config.save(&grant)?;
            if st.epoch() == start_epoch && st.browser.take_if_current(&state) {
                if st.commit_browser_if_epoch(start_epoch, grant, profile.clone()) {
                    let _ = app.emit_to(
                        "main",
                        "session:ready",
                        json!({
                            "userId": profile.id,
                            "browser": true,
                            "user": profile,
                        }),
                    );
                }
            } else {
                clear_credential();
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
            res = timeout(SIGN_IN_LIMIT, flow) => res.unwrap_or_else(|_| Err("Время входа через браузер истекло. Попробуйте ещё раз.".into())),
        }
    };
    let _ = st.browser.take_if_current(&state);
    let result = if st.finish_browser_login_aborted(start_epoch) {
        let _ = app.emit_to("main", "session:logged-out", ());
        result.map(|_| st.status())
    } else {
        result
    };
    drop(_release);
    result
}

#[tauri::command]
pub async fn session_browser_cancel(app: AppHandle) {
    app.state::<SessionState>().abort_cookie_handoff();
    app.state::<crate::browser_login::BrowserLoginState>()
        .cancel_and_wait(AuthService::Vk)
        .await;
    app.state::<SessionState>().browser.cancel_and_wait().await;
}

/// Restores a previously saved VK ID browser OAuth session at startup without blocking window creation.
pub(crate) fn restore(app: &AppHandle) -> bool {
    let st = app.state::<SessionState>();
    let Some(config) = st.browser.config.clone() else {
        return false;
    };
    let Some(raw) = load_credential() else {
        return false;
    };
    let Some(stored) = decode_stored(&config.credential_prefix, &raw) else {
        return false;
    };
    let epoch = st.begin_browser_restore();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let st = app.state::<SessionState>();
        let _lock = st.browser.refresh_lock.lock().await;
        if st.epoch() != epoch {
            return;
        }
        let http = app.state::<Http>();
        let result = match refresh_grant(&http, &config, &stored.refresh_token, &stored.device_id)
            .await
        {
            Ok(mut grant) => {
                // Save rotated refresh token even if user_info fails transiently.
                let _ = config.save(&grant);
                match fetch_user_info(&http, &config, &grant.access_token).await {
                    Ok(profile) => {
                        if grant.user_id <= 0 {
                            grant.user_id = profile.id;
                        }
                        Ok((grant, profile))
                    }
                    Err(err) => Err(err),
                }
            }
            Err(err) => Err(err),
        };
        let _interaction = st.interaction_lock().await;
        if st.epoch() != epoch {
            return;
        }
        match result {
            Ok((grant, profile)) => {
                if st.commit_browser_if_epoch(epoch, grant, profile.clone()) {
                    let _ = app.emit_to(
                        "main",
                        "session:ready",
                        json!({
                            "userId": profile.id,
                            "browser": true,
                            "user": profile,
                        }),
                    );
                }
            }
            Err(err) => {
                if matches!(err, ExchangeError::Expired) {
                    clear_credential();
                }
                if st.finish_browser_restore_failed(epoch) {
                    let _ = app.emit_to("main", "session:logged-out", ());
                }
            }
        }
    });
    true
}

/// Refreshes an active VK browser OAuth access token when expired or rejected by VK API.
pub(crate) async fn refresh_active(app: &AppHandle, start_epoch: u64) -> Result<String, String> {
    let st = app.state::<SessionState>();
    let _lock = st.browser.refresh_lock.lock().await;
    if st.epoch() != start_epoch {
        return Err("session changed".into());
    }
    if let Some(tok) = st.valid_browser_token(90) {
        return Ok(tok);
    }
    let config = st
        .browser
        .config
        .clone()
        .ok_or_else(|| "not logged in".to_string())?;
    let current = st
        .browser_grant()
        .ok_or_else(|| "not logged in".to_string())?;
    let Some(refresh_token) = current.refresh_token.as_deref() else {
        clear_credential();
        let _interaction = st.interaction_lock().await;
        if st.set_signed_out_if_epoch(start_epoch) {
            let _ = app.emit_to("main", "session:logged-out", ());
        }
        return Err("Rejected(\"no refresh token\")".into());
    };
    let http = app.state::<Http>();
    match refresh_grant(&http, &config, refresh_token, &current.device_id).await {
        Ok(mut next) => {
            if next.user_id <= 0 {
                next.user_id = current.user_id;
            }
            let access = next.access_token.clone();
            let _ = config.save(&next);
            let _interaction = st.interaction_lock().await;
            if st.renew_browser_if_epoch(start_epoch, next) {
                Ok(access)
            } else {
                Err("session changed".into())
            }
        }
        Err(ExchangeError::Expired) => {
            clear_credential();
            let _interaction = st.interaction_lock().await;
            if st.set_signed_out_if_epoch(start_epoch) {
                let _ = app.emit_to("main", "session:logged-out", ());
            }
            Err("Rejected(\"vk browser session expired\")".into())
        }
        Err(ExchangeError::Unreachable) => Err(RETRY.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    #[test]
    fn config_validates_client_id_redirect_and_scope() {
        let default = Config::from_parts("51234567", None, None).unwrap();
        assert_eq!(default.client_id, "51234567");
        assert_eq!(
            default.redirect,
            RedirectMode::Loopback {
                port: Some(8765),
                path: "/vk/callback".into()
            }
        );
        assert_eq!(default.scope, DEFAULT_SCOPE);

        let dynamic =
            Config::from_parts("51234567", Some("http://127.0.0.1/vk/callback"), Some("vkid.personal_info friends"))
                .unwrap();
        assert_eq!(
            dynamic.redirect,
            RedirectMode::Loopback {
                port: None,
                path: "/vk/callback".into()
            }
        );
        assert_eq!(dynamic.scope, "vkid.personal_info friends");

        let deep =
            Config::from_parts("51234567", Some("nocturne://auth/vk/callback"), None).unwrap();
        assert_eq!(
            deep.redirect,
            RedirectMode::DeepLink("nocturne://auth/vk/callback".into())
        );
        let deep_upper =
            Config::from_parts("51234567", Some("NOCTURNE://AUTH/vk/callback"), None).unwrap();
        assert_eq!(
            deep_upper.redirect,
            RedirectMode::DeepLink("nocturne://auth/vk/callback".into())
        );

        for bad_id in ["", "0000", "abc", "123 456", &"9".repeat(21)] {
            assert!(Config::from_parts(bad_id, None, None).is_none(), "{bad_id}");
        }
        for bad_redirect in [
            "http://localhost:8765/vk/callback",
            "https://127.0.0.1:8765/vk/callback",
            "http://evil.test/vk/callback",
            "http://127.0.0.1:0/vk/callback",
            "http://127.0.0.1:8765/vk/callback?x=1",
            "http://127.0.0.1:8765/vk/callback#frag",
            "nocturne://auth/spotify/callback",
            "nocturne://evil/vk/callback",
        ] {
            assert!(
                Config::from_parts("51234567", Some(bad_redirect), None).is_none(),
                "{bad_redirect}"
            );
        }
    }

    #[test]
    fn authorize_url_uses_pkce_s256_and_never_exposes_verifier() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let url = authorize_url(
            "51234567",
            "http://127.0.0.1:8765/vk/callback",
            "vkid.personal_info",
            "state-123",
            verifier,
        );
        assert_eq!(url.host_str(), Some("id.vk.ru"));
        assert_eq!(url.path(), "/authorize");
        let q: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(q["response_type"], "code");
        assert_eq!(q["client_id"], "51234567");
        assert_eq!(q["redirect_uri"], "http://127.0.0.1:8765/vk/callback");
        assert_eq!(q["state"], "state-123");
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(
            q["code_challenge"],
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(q["scope"], "vkid.personal_info");
        assert!(!url.as_str().contains(verifier));
    }

    #[test]
    fn callback_requires_exact_state_code_and_device_id() {
        let ok = Url::parse(
            "http://127.0.0.1:8765/vk/callback?code=vk2.code&device_id=dev-1&state=ours",
        )
        .unwrap();
        assert_eq!(
            parse_callback(&ok, "ours"),
            Some(Callback::Code {
                code: "vk2.code".into(),
                device_id: "dev-1".into(),
            })
        );

        let denied = Url::parse(
            "http://127.0.0.1:8765/vk/callback?error=access_denied&state=ours",
        )
        .unwrap();
        assert_eq!(parse_callback(&denied, "ours"), Some(Callback::Denied));

        let failed = Url::parse(
            "http://127.0.0.1:8765/vk/callback?error=server_error&state=ours",
        )
        .unwrap();
        assert_eq!(parse_callback(&failed, "ours"), Some(Callback::Failed));

        for invalid in [
            "http://127.0.0.1:8765/vk/callback?code=c&device_id=d&state=wrong",
            "http://127.0.0.1:8765/vk/callback?code=c&state=ours",
            "http://127.0.0.1:8765/vk/callback?device_id=d&state=ours",
            "http://127.0.0.1:8765/vk/callback?code=c&device_id=d&state=ours&state=ours",
            "http://127.0.0.1:8765/vk/callback?code=c&code=c2&device_id=d&state=ours",
            "http://127.0.0.1:8765/vk/callback?code=c&device_id=d&error=denied&state=ours",
            "http://127.0.0.1:8765/vk/callback?error=&state=ours",
            "http://127.0.0.1:8765/vk/callback?error=%20&state=ours",
            "http://127.0.0.1:8765/vk/callback?error=bad%0aerr&state=ours",
            &format!("http://127.0.0.1:8765/vk/callback?error={}&state=ours", "e".repeat(257)),
        ] {
            assert_eq!(
                parse_callback(&Url::parse(invalid).unwrap(), "ours"),
                None,
                "{invalid}"
            );
        }
        assert_eq!(
            parse_callback(
                &Url::parse("http://127.0.0.1:8765/vk/callback?code=c&device_id=d&state=").unwrap(),
                ""
            ),
            None
        );
    }

    #[test]
    fn token_and_user_info_parsers_validate_shapes_and_state() {
        let now = 1_800_000_000;
        let reply = json!({
            "access_token": "vk2.a.token",
            "refresh_token": "vkr1.refresh",
            "expires_in": 3600,
            "user_id": 42,
            "state": "expected-state"
        });
        let grant = parse_token_reply(&reply, "expected-state", "dev-1", now).unwrap();
        assert_eq!(grant.access_token, "vk2.a.token");
        assert_eq!(grant.refresh_token.as_deref(), Some("vkr1.refresh"));
        assert_eq!(grant.device_id, "dev-1");
        assert_eq!(grant.expires, now + 3600);
        assert_eq!(grant.user_id, 42);

        // State mismatch must be rejected.
        assert!(parse_token_reply(&reply, "other-state", "dev-1", now).is_none());
        // Empty access_token must be rejected.
        assert!(parse_token_reply(&json!({ "access_token": "" }), "s", "dev-1", now).is_none());

        let info = json!({
            "user": {
                "user_id": "42",
                "first_name": "Иван",
                "last_name": "Петров",
                "avatar": "https://sun9-1.userapi.com/avatar.jpg"
            }
        });
        assert_eq!(
            parse_user_info(&info),
            Some(VkUserProfile {
                id: 42,
                name: "Иван Петров".into(),
                photo: Some("https://sun9-1.userapi.com/avatar.jpg".into()),
            })
        );
        // Non-https avatar is ignored cleanly.
        let http_avatar = json!({
            "user": {
                "user_id": 99,
                "first_name": "Аня",
                "avatar": "http://insecure.example/a.jpg"
            }
        });
        assert_eq!(
            parse_user_info(&http_avatar),
            Some(VkUserProfile {
                id: 99,
                name: "Аня".into(),
                photo: None,
            })
        );
        // OIDC `sub` fallback works cleanly when user_id/id are absent.
        let sub_only = json!({ "sub": "707", "first_name": "Олег" });
        assert_eq!(
            parse_user_info(&sub_only),
            Some(VkUserProfile {
                id: 707,
                name: "Олег".into(),
                photo: None,
            })
        );
    }

    #[test]
    fn oauth_error_classification_preserves_credentials_on_transient_errors() {
        assert_eq!(
            classify_oauth_error(StatusCode::BAD_REQUEST, &json!({ "error": "slow_down" })),
            ExchangeError::Unreachable
        );
        assert_eq!(
            classify_oauth_error(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "temporarily_unavailable" })
            ),
            ExchangeError::Unreachable
        );
        assert_eq!(
            classify_oauth_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &json!({ "error": "server_error" })
            ),
            ExchangeError::Unreachable
        );
        assert_eq!(
            classify_oauth_error(StatusCode::BAD_REQUEST, &json!({ "error": "invalid_grant" })),
            ExchangeError::Expired
        );
        assert_eq!(
            classify_oauth_error(StatusCode::OK, &json!({ "error": "invalid_token" })),
            ExchangeError::Expired
        );
        assert_eq!(
            classify_oauth_error(StatusCode::UNAUTHORIZED, &json!({})),
            ExchangeError::Expired
        );
    }

    #[test]
    fn stored_credentials_are_scoped_by_config_prefix() {
        let c1 = Config::from_parts("100", None, None).unwrap();
        let c2 = Config::from_parts("200", None, None).unwrap();
        let raw = encode_stored(&c1.credential_prefix, "vkr1.abc", "dev-1").unwrap();
        let decoded = decode_stored(&c1.credential_prefix, &raw).unwrap();
        assert_eq!(decoded.refresh_token, "vkr1.abc");
        assert_eq!(decoded.device_id, "dev-1");
        assert!(decode_stored(&c2.credential_prefix, &raw).is_none());
    }

    #[tokio::test]
    async fn loopback_callback_redirects_to_nocturne_vk_and_hides_code() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(receive_callback(
            TransportWaiter::Loopback {
                listener,
                path: "/vk/callback".into(),
            },
            "ours",
        ));

        let mut stream = TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "GET /vk/callback?code=vk2.secret&device_id=dev-9&state=ours HTTP/1.1\r\nHost: {addr}\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();

        assert!(response.starts_with("HTTP/1.1 200 OK"));
        assert!(response.contains("nocturne://auth/return?service=vk"));
        assert!(response.contains("Вход в VK завершён"));
        assert!(!response.contains("vk2.secret"));
        assert!(!response.contains("dev-9"));
        assert_eq!(
            server.await.unwrap().unwrap(),
            Callback::Code {
                code: "vk2.secret".into(),
                device_id: "dev-9".into(),
            }
        );

        // Denied callback renders cancelled wording (not "завершён") and still redirects back.
        let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let server2 = tokio::spawn(receive_callback(
            TransportWaiter::Loopback {
                listener: listener2,
                path: "/vk/callback".into(),
            },
            "ours",
        ));
        let mut stream2 = TcpStream::connect(addr2).await.unwrap();
        let req2 = format!(
            "GET /vk/callback?error=access_denied&state=ours HTTP/1.1\r\nHost: {addr2}\r\n\r\n"
        );
        stream2.write_all(req2.as_bytes()).await.unwrap();
        let mut resp2 = String::new();
        stream2.read_to_string(&mut resp2).await.unwrap();
        assert!(resp2.starts_with("HTTP/1.1 200 OK"));
        assert!(resp2.contains("Вход в VK отменён"));
        assert!(!resp2.contains("Вход в VK завершён"));
        assert!(resp2.contains("nocturne://auth/return?service=vk"));
        assert_eq!(server2.await.unwrap().unwrap(), Callback::Denied);
    }

    #[tokio::test]
    async fn cancel_and_wait_releases_fixed_port_listener_before_rebind() {
        let session = std::sync::Arc::new(SessionState::new());
        let start_epoch = session.begin_browser_login();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (cancel_tx, cancelled) = oneshot::channel();
        let (release_guard, released) = oauth_loopback::release_channel();
        session.browser.set_pending(Pending {
            state: "attempt-1".into(),
            cancel: cancel_tx,
            released,
        });

        let waiter_task = tokio::spawn({
            let session = std::sync::Arc::clone(&session);
            async move {
                let _release = release_guard;
                let waiter = TransportWaiter::Loopback {
                    listener,
                    path: "/vk/callback".into(),
                };
                tokio::select! {
                    biased;
                    _ = cancelled => {}
                    _ = receive_callback(waiter, "attempt-1") => {}
                }
                let _ = session.browser.take_if_current("attempt-1");
                let _ = session.finish_browser_login_aborted(start_epoch);
                drop(_release);
            }
        });

        // Hold an active idle browser preconnect socket open when cancel happens.
        let _idle_client = TcpStream::connect(addr).await.unwrap();
        tokio::task::yield_now().await;
        // Cancelling must not return until the listener has been dropped and abort cleanup
        // has finished, so an immediate retry on the same fixed port never fails with AddrInUse.
        timeout(Duration::from_secs(1), session.browser.cancel_and_wait())
            .await
            .expect("cancel_and_wait must complete promptly");
        assert_eq!(session.status().state, Phase::None);
        assert!(!session.browser.active());
        assert!(session.browser.active_releasing().is_none());
        let rebound = TcpListener::bind(addr)
            .await
            .expect("same fixed port must be immediately rebindable after cancel_and_wait");
        drop(rebound);
        waiter_task.await.unwrap();
    }

    #[tokio::test]
    async fn browser_session_cancel_transitions_atomically_and_blocks_late_commit() {
        let session = BrowserSession::new();
        let (cancel_tx, _cancelled) = oneshot::channel();
        let (release_guard, released) = oauth_loopback::release_channel();
        session.set_pending(Pending {
            state: "attempt-atomic".into(),
            cancel: cancel_tx,
            released,
        });
        assert!(session.is_current("attempt-atomic"));
        assert!(session.active_releasing().is_none());

        // Cancelling atomically moves pending -> releasing and blocks late take_if_current commits.
        let wait_rx = session.cancel().expect("cancel returns release receiver");
        assert!(!session.active());
        assert!(!session.is_current("attempt-atomic"));
        assert!(!session.take_if_current("attempt-atomic"));
        assert!(session.active_releasing().is_some());

        drop(release_guard);
        oauth_loopback::wait_released(wait_rx).await;
        assert!(session.active_releasing().is_none());
    }
}
