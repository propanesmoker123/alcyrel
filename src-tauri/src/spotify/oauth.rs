//! Optional Spotify Web API connection in the system browser.
//! This session is independent of the Spotify Web Player's WebView profile.

use std::net::{Ipv4Addr, SocketAddrV4};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State, Webview};
use tauri_plugin_opener::OpenerExt;
use tokio::{
    net::TcpListener,
    sync::{oneshot, watch, Mutex},
    time::timeout,
};
use url::Url;

use crate::deep_link::{AuthService, DeepLinkGuard, DeepLinkState};
use crate::http::Http;
use crate::oauth_loopback::{self, CallbackOutcome, ParsedCallback};

const CALLBACK: &str = "/spotify/callback";
const EV_BROWSER_RETURNED: &str = "spotify:browser-returned";
const SIGN_IN_LIMIT: Duration = Duration::from_secs(180);
const HTTP_LIMIT: Duration = Duration::from_secs(15);
const PAGE_SIZE: u64 = 50;
const CANCELLED: &str = "Вход через браузер отменён.";
const RETRY: &str = "Spotify не ответил. Повторите попытку.";
const EXPIRED: &str = "Вход в Spotify истёк. Подключите аккаунт снова.";
const CREDENTIALS: &str = "Не удалось обновить подключение в диспетчере учётных данных Windows.";

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Collection {
    Tracks,
    Playlists,
}

impl Collection {
    fn path(&self) -> &'static str {
        match self {
            Self::Tracks => "tracks",
            Self::Playlists => "playlists",
        }
    }

    fn entity(&self) -> &'static str {
        match self {
            Self::Tracks => "track",
            Self::Playlists => "playlist",
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum BrowserRequest {
    Status,
    Connect,
    Cancel,
    Disconnect,
    Library { collection: Collection, offset: u64 },
    Open { collection: Collection, id: String },
}

fn open_spotify_url(app: &AppHandle, url: &str) -> Result<(), String> {
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| "Не удалось открыть Spotify в браузере.".into())
}

struct PendingAttempt {
    cancel: oneshot::Sender<()>,
    released: watch::Receiver<bool>,
}

#[derive(Default)]
struct SessionState {
    revision: u64,
    pending: Option<PendingAttempt>,
    releasing: Option<watch::Receiver<bool>>,
    session: Option<Session>,
    refresh_token: Option<String>,
    checked_store: bool,
    store_dirty: bool,
}

impl SessionState {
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

    fn cancel(&mut self) -> Option<watch::Receiver<bool>> {
        if let Some(attempt) = self.pending.take() {
            self.revision = self.revision.wrapping_add(1);
            self.releasing = Some(attempt.released.clone());
            let _ = attempt.cancel.send(());
            return Some(attempt.released);
        }
        self.active_releasing()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum RedirectMode {
    Loopback { port: Option<u16>, path: String },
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
                if url.host_str() != Some("127.0.0.1") || url.port() == Some(0) {
                    return None;
                }
                let path = url.path();
                if !path.starts_with('/') || path.contains("..") {
                    return None;
                }
                Some(Self::Loopback {
                    port: url.port(),
                    path: path.to_string(),
                })
            }
            "nocturne" => {
                if url.host_str().is_some_and(|h| h.eq_ignore_ascii_case("auth"))
                    && url.path() == "/spotify/callback"
                    && url.port().is_none()
                {
                    Some(Self::DeepLink(AuthService::Spotify.callback_url()))
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    fn default_loopback() -> Self {
        Self::Loopback {
            port: None,
            path: CALLBACK.to_string(),
        }
    }
}

pub(crate) struct BrowserSession {
    client_id: Option<String>,
    redirect: RedirectMode,
    state: Mutex<SessionState>,
}

impl BrowserSession {
    pub(crate) fn new() -> Self {
        let client_id = std::env::var("NOCTURNE_SPOTIFY_CLIENT_ID")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .or_else(|| option_env!("NOCTURNE_SPOTIFY_CLIENT_ID").map(str::to_owned))
            .map(|value| value.trim().to_owned())
            .filter(|value| valid_id(value, 32));
        let redirect = std::env::var("NOCTURNE_SPOTIFY_REDIRECT_URI")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .or_else(|| option_env!("NOCTURNE_SPOTIFY_REDIRECT_URI").map(str::to_owned))
            .and_then(|value| RedirectMode::parse(&value))
            .unwrap_or_else(RedirectMode::default_loopback);
        Self {
            client_id,
            redirect,
            state: Mutex::new(SessionState::default()),
        }
    }
}

struct Session {
    access_token: String,
    expires_at: Instant,
    name: String,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: u64,
}

enum TokenFailure {
    Expired,
    Other(&'static str),
}

impl TokenFailure {
    fn message(self) -> &'static str {
        match self {
            Self::Expired => EXPIRED,
            Self::Other(message) => message,
        }
    }
}

fn valid_id(id: &str, length: usize) -> bool {
    id.len() == length && id.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn random_value() -> Result<String, String> {
    let mut value = [0; 32];
    getrandom::fill(&mut value).map_err(|_| "Не удалось начать вход в Spotify.")?;
    Ok(URL_SAFE_NO_PAD.encode(value))
}

fn authorize_url(client_id: &str, redirect: &str, state: &str, verifier: &str) -> Url {
    let mut url = Url::parse("https://accounts.spotify.com/authorize").expect("fixed URL");
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect)
        .append_pair(
            "scope",
            "user-library-read playlist-read-private playlist-read-collaborative",
        )
        .append_pair("state", state)
        .append_pair("code_challenge_method", "S256")
        .append_pair("code_challenge", &challenge);
    url
}

fn parse_callback_url(
    url: &Url,
    expected_state: &str,
) -> Option<ParsedCallback<Result<String, &'static str>>> {
    if expected_state.is_empty() {
        return None;
    }
    let (mut state, mut code, mut denied) = (None, None, None);
    for (key, value) in url.query_pairs() {
        let field = match key.as_ref() {
            "state" => &mut state,
            "code" => &mut code,
            "error" => &mut denied,
            _ => continue,
        };
        if field.replace(value.into_owned()).is_some() {
            return None;
        }
    }
    if state.as_deref() != Some(expected_state) {
        return None;
    }
    match (code, denied) {
        (Some(code), None)
            if !code.is_empty()
                && code.len() <= 2048
                && code.bytes().all(|b| b.is_ascii_graphic()) =>
        {
            Some(ParsedCallback {
                value: Ok(code),
                outcome: CallbackOutcome::Success,
            })
        }
        (None, Some(err))
            if (1..=256).contains(&err.len()) && err.bytes().all(|b| b.is_ascii_graphic()) =>
        {
            Some(ParsedCallback {
                value: Err("В Spotify не подтверждён доступ к медиатеке."),
                outcome: if err == "access_denied" {
                    CallbackOutcome::Cancelled
                } else {
                    CallbackOutcome::Failed
                },
            })
        }
        _ => None,
    }
}

pub(crate) fn is_valid_callback(url: &Url, expected_state: &str) -> bool {
    parse_callback_url(url, expected_state).is_some()
}

fn callback_with_path(
    head: &str,
    address: &str,
    path: &str,
    expected_state: &str,
) -> Option<ParsedCallback<Result<String, &'static str>>> {
    let url = oauth_loopback::callback_url(head, address, path)?;
    parse_callback_url(&url, expected_state)
}

#[cfg_attr(not(test), allow(dead_code))]
fn callback(
    head: &str,
    address: &str,
    expected_state: &str,
) -> Option<Result<String, &'static str>> {
    callback_with_path(head, address, CALLBACK, expected_state).map(|parsed| parsed.value)
}

async fn receive_code_at(
    listener: TcpListener,
    path: &str,
    state: &str,
) -> std::io::Result<Result<String, &'static str>> {
    oauth_loopback::receive(
        listener,
        AuthService::Spotify,
        |head, address| callback_with_path(head, address, path, state),
        "Этот адрес используется для входа через Spotify в Alcyrel.",
    )
    .await
}

#[cfg_attr(not(test), allow(dead_code))]
async fn receive_code(
    listener: TcpListener,
    state: &str,
) -> std::io::Result<Result<String, &'static str>> {
    receive_code_at(listener, CALLBACK, state).await
}

async fn tokens(
    http: &Http,
    form: &[(&str, &str)],
) -> Result<TokenResponse, TokenFailure> {
    let response = http
        .post("https://accounts.spotify.com/api/token")
        .map_err(|_| TokenFailure::Other(RETRY))?
        .form(form)
        .timeout(HTTP_LIMIT)
        .send()
        .await
        .map_err(|_| TokenFailure::Other(RETRY))?;
    if !response.status().is_success() {
        if response.status() == reqwest::StatusCode::BAD_REQUEST {
            let body: Value = response.json().await.unwrap_or_default();
            if body["error"] == "invalid_grant" {
                return Err(TokenFailure::Expired);
            }
        }
        return Err(TokenFailure::Other(
            "Spotify отклонил подключение. Проверьте настройки приложения Spotify.",
        ));
    }
    let result: TokenResponse = response
        .json()
        .await
        .map_err(|_| TokenFailure::Other(RETRY))?;
    if result.access_token.is_empty() || result.expires_in == 0 {
        return Err(TokenFailure::Other(RETRY));
    }
    Ok(result)
}

async fn api(http: &Http, url: &str, token: &str) -> Result<Value, String> {
    let response = http
        .get(url)
        .map_err(|_| RETRY)?
        .bearer_auth(token)
        .timeout(HTTP_LIMIT)
        .send()
        .await
        .map_err(|_| RETRY)?;
    match response.status().as_u16() {
        200 => response.json().await.map_err(|_| RETRY.to_owned()),
        401 => Err(EXPIRED.into()),
        403 => Err("Spotify не дал доступ к аккаунту. Для приложения в режиме разработки добавьте этот аккаунт в список пользователей.".into()),
        429 => Err("Spotify временно ограничил запросы. Повторите позже.".into()),
        _ => Err(RETRY.into()),
    }
}

async fn session_from_token(
    http: &Http,
    response: TokenResponse,
) -> Result<Session, String> {
    let profile = api(
        http,
        "https://api.spotify.com/v1/me",
        &response.access_token,
    )
    .await?;
    let identifier = profile["account_id"]
        .as_str()
        .or_else(|| profile["id"].as_str());
    if identifier.is_none_or(str::is_empty) {
        return Err("Spotify не подтвердил аккаунт.".into());
    }
    let name = profile["display_name"]
        .as_str()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or("Spotify");
    Ok(Session {
        access_token: response.access_token,
        expires_at: Instant::now()
            + Duration::from_secs(response.expires_in.saturating_sub(30).min(3600)),
        name: name.chars().take(200).collect(),
    })
}

async fn sign_in(
    app: &AppHandle,
    http: &Http,
    client_id: &str,
    redirect_mode: &RedirectMode,
) -> Result<(Session, String), String> {
    let state = random_value()?;
    let verifier = random_value()?;
    let (redirect, reply) = match redirect_mode {
        RedirectMode::Loopback { port, path } => {
            let bind_addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port.unwrap_or(0));
            let listener = TcpListener::bind(bind_addr).await.map_err(|error| {
                if error.kind() == std::io::ErrorKind::AddrInUse {
                    format!(
                        "Порт {} занят. Освободите его и повторите вход в Spotify.",
                        bind_addr.port()
                    )
                } else {
                    "Не удалось открыть локальный адрес для ответа Spotify.".into()
                }
            })?;
            let address = listener.local_addr().map_err(|_| RETRY)?.to_string();
            let redirect = format!("http://{address}{path}");
            let url = authorize_url(client_id, &redirect, &state, &verifier);
            app.opener()
                .open_url(url.as_str(), None::<&str>)
                .map_err(|_| "Не удалось открыть браузер.")?;
            let reply = receive_code_at(listener, path, &state)
                .await
                .map_err(|_| "Не удалось принять ответ Spotify.")?;
            (redirect, reply)
        }
        RedirectMode::DeepLink(redirect) => {
            let (id, rx) = app
                .state::<DeepLinkState>()
                .arm(AuthService::Spotify, state.clone());
            let _guard = DeepLinkGuard::new(app, AuthService::Spotify, id);
            let url = authorize_url(client_id, redirect, &state, &verifier);
            app.opener()
                .open_url(url.as_str(), None::<&str>)
                .map_err(|_| "Не удалось открыть браузер.")?;
            let callback_url = rx
                .await
                .map_err(|_| "Ожидание возврата из браузера было прервано.")?;
            let reply = parse_callback_url(&callback_url, &state)
                .map(|parsed| parsed.value)
                .ok_or("Spotify вернул некорректный ответ авторизации.")?;
            (redirect.clone(), reply)
        }
    };
    crate::tray::show_main(app);
    crate::deep_link::emit_returned(app, AuthService::Spotify);
    let code = reply?;
    let _ = app.emit_to("main", EV_BROWSER_RETURNED, ());
    let mut result = tokens(
        http,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", client_id),
            ("code", &code),
            ("redirect_uri", &redirect),
            ("code_verifier", &verifier),
        ],
    )
    .await
    .map_err(TokenFailure::message)?;
    let refresh = result
        .refresh_token
        .take()
        .filter(|value| !value.is_empty())
        .ok_or(RETRY)?;
    Ok((session_from_token(http, result).await?, refresh))
}

#[cfg(windows)]
fn credential(client_id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new("Nocturne", &format!("spotify-browser-{client_id}"))
        .map_err(|_| CREDENTIALS.into())
}

#[cfg(windows)]
fn read_refresh(client_id: &str) -> Result<Option<String>, String> {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    match credential(client_id)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err(CREDENTIALS.into()),
    }
}

#[cfg(windows)]
fn store_refresh(client_id: &str, refresh_token: &str) -> Result<(), String> {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    credential(client_id)?
        .set_password(refresh_token)
        .map_err(|_| CREDENTIALS.into())
}

#[cfg(windows)]
fn delete_refresh(client_id: &str) -> Result<(), String> {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    match credential(client_id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err(CREDENTIALS.into()),
    }
}

#[cfg(not(windows))]
fn read_refresh(_client_id: &str) -> Result<Option<String>, String> {
    Ok(None)
}
#[cfg(not(windows))]
fn store_refresh(_client_id: &str, _refresh_token: &str) -> Result<(), String> {
    Ok(())
}
#[cfg(not(windows))]
fn delete_refresh(_client_id: &str) -> Result<(), String> {
    Ok(())
}

async fn ensure_session(
    state: &mut SessionState,
    http: &Http,
    client_id: &str,
) -> Result<(), String> {
    if !state.checked_store {
        state.refresh_token = read_refresh(client_id)?;
        state.checked_store = true;
    }
    persist_refresh(state, client_id)?;
    if state
        .session
        .as_ref()
        .is_some_and(|session| session.expires_at > Instant::now())
    {
        return Ok(());
    }
    let Some(refresh) = state.refresh_token.as_deref() else {
        return Ok(());
    };
    let response = tokens(
        http,
        &[
            ("grant_type", "refresh_token"),
            ("client_id", client_id),
            ("refresh_token", refresh),
        ],
    )
    .await;
    match response {
        Ok(mut response) => {
            if let Some(updated) = response
                .refresh_token
                .take()
                .filter(|new| !new.is_empty() && new != refresh)
            {
                state.refresh_token = Some(updated);
                state.store_dirty = true;
                persist_refresh(state, client_id)?;
            }
            state.session = Some(session_from_token(http, response).await?);
        }
        Err(TokenFailure::Expired) => {
            state.session = None;
            state.refresh_token = None;
            state.store_dirty = true;
            persist_refresh(state, client_id)?;
        }
        Err(other) => return Err(other.message().into()),
    }
    Ok(())
}

fn persist_refresh(state: &mut SessionState, client_id: &str) -> Result<(), String> {
    if state.store_dirty {
        match state.refresh_token.as_deref() {
            Some(token) => store_refresh(client_id, token)?,
            None => delete_refresh(client_id)?,
        }
        state.store_dirty = false;
    }
    Ok(())
}

fn status(available: bool, state: &SessionState) -> Value {
    let user = state
        .session
        .as_ref()
        .filter(|session| session.expires_at > Instant::now())
        .map(|session| json!({"name": session.name}));
    json!({"available": available, "user": user})
}

fn library_page(data: &Value, collection: &Collection, offset: u64) -> Result<Value, String> {
    let entries = data["items"].as_array().ok_or(RETRY)?;
    let items: Vec<Value> = entries
        .iter()
        .filter_map(|entry| {
            let item = match collection {
                Collection::Tracks => &entry["track"],
                Collection::Playlists => entry,
            };
            let id = item["id"].as_str().filter(|id| valid_id(id, 22))?;
            let name = item["name"]
                .as_str()
                .filter(|name| !name.trim().is_empty())?;
            let description = match collection {
                Collection::Tracks => item["artists"].as_array().map(|artists| {
                    artists
                        .iter()
                        .take(5)
                        .filter_map(|artist| artist["name"].as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                }),
                Collection::Playlists => item["owner"]["display_name"].as_str().map(str::to_owned),
            };
            Some(json!({
                "id": id,
                "name": name.chars().take(300).collect::<String>(),
                "description": description.map(|value| value.chars().take(300).collect::<String>())
            }))
        })
        .collect();
    let end = offset + entries.len() as u64;
    let next_offset = (!entries.is_empty() && data["next"].is_string()).then_some(end);
    Ok(json!({"items": items, "nextOffset": next_offset}))
}

#[tauri::command]
pub(crate) async fn spotify_browser(
    app: AppHandle,
    window: Webview,
    browser: State<'_, BrowserSession>,
    http: State<'_, Http>,
    request: BrowserRequest,
) -> Result<Value, String> {
    super::main_only(&window)?;
    let mut state = browser.state.lock().await;
    let Some(client_id) = browser.client_id.as_deref() else {
        return match request {
            BrowserRequest::Status => Ok(status(false, &state)),
            _ => Err("Для подключения через браузер нужен Client ID приложения Spotify.".into()),
        };
    };
    match request {
        BrowserRequest::Status => {
            let result = ensure_session(&mut state, &http, client_id).await;
            let mut reply = status(true, &state);
            if let Err(error) = result {
                reply["error"] = json!(error);
            }
            Ok(reply)
        }
        BrowserRequest::Connect => {
            loop {
                if state.pending.is_some() {
                    return Err("Вход уже открыт в браузере.".into());
                }
                if let Some(rx) = state.active_releasing() {
                    drop(state);
                    oauth_loopback::wait_released(rx).await;
                    state = browser.state.lock().await;
                    continue;
                }
                break;
            }
            let (sender, cancel) = oneshot::channel();
            let (release_guard, released) = oauth_loopback::release_channel();
            state.revision = state.revision.wrapping_add(1);
            let revision = state.revision;
            state.pending = Some(PendingAttempt {
                cancel: sender,
                released,
            });
            drop(state);
            let _release = release_guard;
            let result = tokio::select! {
                biased;
                _ = cancel => Err(CANCELLED.into()),
                result = timeout(SIGN_IN_LIMIT, sign_in(&app, &http, client_id, &browser.redirect)) =>
                    result.unwrap_or_else(|_| Err("Время входа в Spotify истекло. Попробуйте снова.".into())),
            };
            drop(_release);
            let mut state = browser.state.lock().await;
            if state.revision != revision {
                return Err(CANCELLED.into());
            }
            state.pending.take();
            let (session, refresh) = result?;
            store_refresh(client_id, &refresh)?;
            state.session = Some(session);
            state.refresh_token = Some(refresh);
            state.checked_store = true;
            state.store_dirty = false;
            Ok(status(true, &state))
        }
        BrowserRequest::Cancel => {
            let released = state.cancel();
            drop(state);
            if let Some(rx) = released {
                oauth_loopback::wait_released(rx).await;
            }
            let mut state = browser.state.lock().await;
            let _ = state.active_releasing();
            Ok(status(true, &state))
        }
        BrowserRequest::Disconnect => {
            let released = state.cancel();
            state.revision = state.revision.wrapping_add(1);
            state.session = None;
            state.refresh_token = None;
            state.checked_store = true;
            state.store_dirty = true;
            let persist = persist_refresh(&mut state, client_id);
            drop(state);
            if let Some(rx) = released {
                oauth_loopback::wait_released(rx).await;
            }
            persist?;
            let mut state = browser.state.lock().await;
            let _ = state.active_releasing();
            Ok(status(true, &state))
        }
        BrowserRequest::Library { collection, offset } => {
            if offset > 100_000 {
                return Err("Достигнут предел списка Spotify.".into());
            }
            let url = format!(
                "https://api.spotify.com/v1/me/{}?limit={PAGE_SIZE}&offset={offset}",
                collection.path()
            );
            let revision = state.revision;
            for retry in [false, true] {
                ensure_session(&mut state, &http, client_id).await?;
                let access = state.session.as_ref().ok_or(EXPIRED)?.access_token.clone();
                drop(state);
                let result = api(&http, &url, &access).await;
                state = browser.state.lock().await;
                if state.revision != revision || state.session.is_none() {
                    return Err(EXPIRED.into());
                }
                match result {
                    Ok(data) => return library_page(&data, &collection, offset),
                    Err(error) if error == EXPIRED => {
                        if let Some(session) = state
                            .session
                            .as_mut()
                            .filter(|session| session.access_token == access)
                        {
                            session.expires_at = Instant::now();
                        }
                        if retry {
                            return Err(error);
                        }
                    }
                    Err(error) => return Err(error),
                }
            }
            Err(EXPIRED.into())
        }
        BrowserRequest::Open { collection, id } => {
            if !valid_id(&id, 22) {
                return Err("Некорректная ссылка Spotify.".into());
            }
            let url = format!("https://open.spotify.com/{}/{id}", collection.entity());
            open_spotify_url(&app, &url)?;
            Ok(Value::Null)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    fn get(target: &str, host: &str) -> String {
        format!("GET {target} HTTP/1.1\r\nHost: {host}\r\n")
    }

    #[test]
    fn uses_pkce_in_the_default_browser_without_forcing_reauthentication() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let redirect = "http://127.0.0.1:1234/spotify/callback";
        let url = authorize_url("registered-client", redirect, "test-state", verifier);
        let query: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(url.host_str(), Some("accounts.spotify.com"));
        assert_eq!(query["response_type"], "code");
        assert_eq!(query["redirect_uri"], redirect);
        assert_eq!(query["state"], "test-state");
        assert_eq!(query["code_challenge_method"], "S256");
        assert_eq!(
            query["code_challenge"],
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert!(!query.contains_key("show_dialog"));
        assert!(!query.contains_key("code_verifier"));
    }

    #[test]
    fn callback_requires_the_listener_address_path_and_unique_state() {
        let host = "127.0.0.1:3000";
        let valid = "/spotify/callback?state=ours&code=encoded%2Bcode";
        assert_eq!(
            callback(&get(valid, host), host, "ours"),
            Some(Ok("encoded+code".into()))
        );
        assert!(matches!(
            callback(
                &get("/spotify/callback?state=ours&error=access_denied", host),
                host,
                "ours"
            ),
            Some(Err(_))
        ));
        for target in [
            "/spotify/callback?state=wrong&code=value",
            "/spotify/callback?state=ours&state=ours&code=value",
            "/spotify/callback?state=ours&code=value&code=other",
            "/spotify/callback?state=ours&code=value&error=denied",
            "/spotify/callback?state=ours&code=",
            "/spotify/callback?state=ours&error=",
            "/spotify/callback?state=ours&error=%20",
            "/spotify/callback?state=ours&error=bad%0aerr",
            &format!("/spotify/callback?state=ours&error={}", "e".repeat(257)),
            "/spotify/callback?state=ours&code=bad%20space",
            "/other?state=ours&code=value",
            "https://127.0.0.1:3000/spotify/callback?state=ours&code=value",
        ] {
            assert!(
                callback(&get(target, host), host, "ours").is_none(),
                "{target}"
            );
        }
        assert!(callback(&get("/spotify/callback?state=&code=value", host), host, "").is_none());
        assert!(callback(&get(valid, "foreign.test"), host, "ours").is_none());
    }

    #[tokio::test]
    async fn failed_callback_leaves_the_pending_loopback_login_available() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let server = tokio::spawn(receive_code(listener, "ours"));
        for (state, expected_status) in [("unexpected", "400"), ("ours", "200")] {
            let mut stream = TcpStream::connect(&addr).await.unwrap();
            let request = get(
                &format!("/spotify/callback?state={state}&code=synthetic-code"),
                &addr,
            );
            stream
                .write_all(format!("{request}\r\n").as_bytes())
                .await
                .unwrap();
            let mut response = String::new();
            stream.read_to_string(&mut response).await.unwrap();
            assert!(response.starts_with(&format!("HTTP/1.1 {expected_status}")));
            assert!(!response.contains("synthetic-code"));
            if expected_status == "200" {
                assert!(response.contains("nocturne://auth/return?service=spotify"));
            }
        }
        assert_eq!(server.await.unwrap().unwrap(), Ok("synthetic-code".into()));
    }

    #[test]
    fn redirect_mode_accepts_loopback_and_spotify_deep_link_only() {
        assert_eq!(
            RedirectMode::parse("http://127.0.0.1/spotify/callback"),
            Some(RedirectMode::Loopback {
                port: None,
                path: "/spotify/callback".into()
            })
        );
        assert_eq!(
            RedirectMode::parse("http://127.0.0.1:8767/spotify/callback"),
            Some(RedirectMode::Loopback {
                port: Some(8767),
                path: "/spotify/callback".into()
            })
        );
        assert_eq!(
            RedirectMode::parse("nocturne://auth/spotify/callback"),
            Some(RedirectMode::DeepLink("nocturne://auth/spotify/callback".into()))
        );
        assert_eq!(
            RedirectMode::parse("NOCTURNE://AUTH/spotify/callback"),
            Some(RedirectMode::DeepLink("nocturne://auth/spotify/callback".into()))
        );
        for invalid in [
            "http://localhost:8767/spotify/callback",
            "https://127.0.0.1/spotify/callback",
            "nocturne://auth/vk/callback",
            "http://127.0.0.1:0/spotify/callback",
        ] {
            assert_eq!(RedirectMode::parse(invalid), None, "{invalid}");
        }
    }

    #[tokio::test]
    async fn cancellation_invalidates_the_current_attempt_once() {
        let mut state = SessionState::default();
        let (sender, cancel) = oneshot::channel();
        let (release_guard, released) = oauth_loopback::release_channel();
        state.pending = Some(PendingAttempt {
            cancel: sender,
            released,
        });
        let wait_rx = state.cancel().expect("first cancel returns release handle");
        assert!(cancel.await.is_ok());
        // A concurrent second cancel while not yet released keeps revision unchanged and returns the same handle.
        assert!(state.cancel().is_some());
        assert_eq!(state.revision, 1);
        assert!(state.pending.is_none());
        drop(release_guard);
        oauth_loopback::wait_released(wait_rx).await;
        assert!(state.cancel().is_none());
    }

    #[tokio::test]
    async fn cancelling_fixed_port_login_waits_for_listener_drop_before_rebind() {
        let state = std::sync::Arc::new(Mutex::new(SessionState::default()));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (sender, cancel) = oneshot::channel();
        let (release_guard, released) = oauth_loopback::release_channel();
        {
            let mut guard = state.lock().await;
            guard.revision = 1;
            guard.pending = Some(PendingAttempt {
                cancel: sender,
                released,
            });
        }

        let login_task = tokio::spawn(async move {
            let _release = release_guard;
            tokio::select! {
                biased;
                _ = cancel => {}
                _ = receive_code(listener, "ours") => {}
            }
            drop(_release);
        });

        let _idle_client = TcpStream::connect(addr).await.unwrap();
        tokio::task::yield_now().await;
        let released = {
            let mut guard = state.lock().await;
            guard.cancel()
        };
        if let Some(rx) = released {
            timeout(Duration::from_secs(1), oauth_loopback::wait_released(rx))
                .await
                .expect("wait_released must complete promptly");
        }
        let rebound = TcpListener::bind(addr)
            .await
            .expect("same fixed port must be immediately rebindable after cancel");
        drop(rebound);
        login_task.await.unwrap();
    }

    #[test]
    fn library_keeps_pagination_when_unavailable_tracks_are_omitted() {
        let data = json!({
            "items": [{"track": null}, {"track": {
                "id": "1111111111111111111111", "name": "Midsummer", "artists": [{"name": "Demo Artist"}]
            }}],
            "next": "https://api.spotify.com/v1/me/tracks?offset=12"
        });
        assert_eq!(
            library_page(&data, &Collection::Tracks, 10).unwrap(),
            json!({
                "items": [{"id": "1111111111111111111111", "name": "Midsummer", "description": "Demo Artist"}],
                "nextOffset": 12
            })
        );
        assert_eq!(
            library_page(
                &json!({"items": [], "next": null}),
                &Collection::Playlists,
                0
            )
            .unwrap(),
            json!({
                "items": [], "nextOffset": null
            })
        );
    }
}
