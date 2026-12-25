//! VK API client: `POST https://api.vk.ru/method/<m>?v=5.289&client_id=6287487` with the
//! web-session token. Global ≤3 rps limiter, one token refresh on auth errors, backoff on
//! rate errors. Errors reach JS as a tagged `VkError`.

use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager, State};

use crate::http::Http;
use crate::session;

pub const API_BASE: &str = "https://api.vk.ru/method/";
pub const API_VERSION: &str = "5.289";
pub const CLIENT_ID: &str = "6287487";
pub const MIN_INTERVAL: Duration = Duration::from_millis(340);

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum VkError {
    #[serde(rename_all = "camelCase")]
    Vk { code: i64, message: String, captcha_sid: Option<String>, captcha_img: Option<String>, redirect_uri: Option<String> },
    Auth { message: String },
    Network { message: String },
    Invalid { message: String },
}

#[derive(Debug, PartialEq)]
pub enum ErrorAction {
    RefreshAndRetry,
    Backoff,
    Fail,
}

pub fn classify(code: i64) -> ErrorAction {
    match code {
        5 | 1116 | 1117 => ErrorAction::RefreshAndRetry,
        6 | 10 => ErrorAction::Backoff,
        _ => ErrorAction::Fail,
    }
}

#[derive(Debug, PartialEq)]
pub enum Decision {
    Retry { refresh: bool, delay: Duration },
    GiveUp,
}

/// Per-call retry bookkeeping: at most one token refresh and three backoffs.
#[derive(Default)]
pub struct RetryPolicy {
    refreshed: bool,
    backoffs: u32,
}

impl RetryPolicy {
    pub fn on_error(&mut self, code: i64) -> Decision {
        match classify(code) {
            ErrorAction::RefreshAndRetry if !self.refreshed => {
                self.refreshed = true;
                Decision::Retry { refresh: true, delay: Duration::ZERO }
            }
            ErrorAction::Backoff if self.backoffs < 3 => {
                self.backoffs += 1;
                Decision::Retry { refresh: false, delay: Duration::from_millis(400 * u64::from(self.backoffs)) }
            }
            _ => Decision::GiveUp,
        }
    }
}

/// How long to wait before the next request may start.
pub fn wait_before(last: Option<Instant>, now: Instant, interval: Duration) -> Duration {
    match last {
        None => Duration::ZERO,
        Some(l) => (l + interval).saturating_duration_since(now),
    }
}

const ALLOWED_VK_METHODS: &[&str] = &[
    "users.get",
    "friends.get",
    "messages.send",
    "catalog.getAudio",
    "catalog.getSection",
    "audio.get",
    "audio.getById",
    "audio.add",
    "audio.delete",
    "audio.restore",
    "audio.search",
    "audio.getStreamMixAudios",
    "audio.getRecommendations",
    "audio.getAudiosByArtist",
    "audio.getLyrics",
    "audio.setBroadcast",
    "audio.getPlaylists",
    "audio.getPlaylistById",
    "audio.createPlaylist",
    "audio.editPlaylist",
    "audio.deletePlaylist",
    "audio.followPlaylist",
    "audio.addToPlaylist",
    "audio.removeFromPlaylist",
    "audio.searchPlaylists",
    "audio.searchAlbums",
];

pub fn valid_method(method: &str) -> bool {
    ALLOWED_VK_METHODS.contains(&method)
}

fn valid_audio_attachment(raw: &str) -> bool {
    let Some(rest) = raw.strip_prefix("audio") else { return false };
    let mut parts = rest.split('_');
    let (Some(owner), Some(id), access, extra) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    if extra.is_some() {
        return false;
    }
    let owner_ok = owner.parse::<i64>().is_ok();
    let id_ok = id.parse::<u64>().is_ok_and(|n| n > 0);
    let access_ok = access.is_none_or(|a| !a.is_empty() && a.len() <= 64 && a.bytes().all(|b| b.is_ascii_alphanumeric()));
    owner_ok && id_ok && access_ok
}

pub fn validate_method_params(method: &str, params: &Map<String, Value>) -> Result<(), String> {
    if method == "messages.send" {
        for key in params.keys() {
            if !matches!(key.as_str(), "peer_id" | "attachment" | "random_id" | "captcha_sid" | "captcha_key") {
                return Err(format!("disallowed parameter for messages.send: {key}"));
            }
        }
        let att = params
            .get("attachment")
            .and_then(Value::as_str)
            .ok_or_else(|| "messages.send requires an audio attachment".to_string())?;
        if !valid_audio_attachment(att) {
            return Err("messages.send only permits audio attachments".to_string());
        }
    }
    Ok(())
}

const RESERVED_PARAMS: &[&str] = &["access_token", "v", "client_id"];

fn is_reserved_param(key: &str) -> bool {
    RESERVED_PARAMS.iter().any(|r| r.eq_ignore_ascii_case(key))
}

/// JSON params → form pairs (strings verbatim, numbers, bools as 1/0, arrays comma-joined, null
/// and reserved auth/API keys skipped).
pub fn params_to_form(params: &Map<String, Value>) -> Vec<(String, String)> {
    params
        .iter()
        .filter_map(|(k, v)| {
            if is_reserved_param(k) {
                return None;
            }
            let s = match v {
                Value::Null => return None,
                Value::String(s) => s.clone(),
                Value::Bool(b) => if *b { "1" } else { "0" }.to_string(),
                Value::Number(n) => n.to_string(),
                Value::Array(items) => items
                    .iter()
                    .map(|x| match x {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    })
                    .collect::<Vec<_>>()
                    .join(","),
                Value::Object(_) => v.to_string(),
            };
            Some((k.clone(), s))
        })
        .collect()
}

pub enum ApiOutcome {
    Ok(Value),
    Err { code: i64, message: String, captcha_sid: Option<String>, captcha_img: Option<String>, redirect_uri: Option<String> },
}

pub fn parse_api_response(mut body: Value) -> ApiOutcome {
    if let Some(r) = body.as_object_mut().and_then(|m| m.remove("response")) {
        return ApiOutcome::Ok(r);
    }
    if let Some(e) = body.get("error") {
        let text = |k: &str| e.get(k).and_then(|v| v.as_str()).map(String::from);
        let any = |k: &str| e.get(k).map(|v| v.as_str().map(String::from).unwrap_or_else(|| v.to_string()));
        return ApiOutcome::Err {
            code: e.get("error_code").and_then(|v| v.as_i64()).unwrap_or(-1),
            message: text("error_msg").unwrap_or_default(),
            captcha_sid: any("captcha_sid"),
            captcha_img: text("captcha_img"),
            redirect_uri: text("redirect_uri"),
        };
    }
    ApiOutcome::Err { code: -1, message: "unexpected response".to_string(), captcha_sid: None, captcha_img: None, redirect_uri: None }
}

pub struct Limiter {
    last: tokio::sync::Mutex<Option<Instant>>,
}

impl Limiter {
    pub fn new() -> Self {
        Self { last: tokio::sync::Mutex::new(None) }
    }

    async fn turn(&self) {
        let mut last = self.last.lock().await;
        let wait = wait_before(*last, Instant::now(), MIN_INTERVAL);
        if !wait.is_zero() {
            tokio::time::sleep(wait).await;
        }
        *last = Some(Instant::now());
    }
}

pub(crate) async fn send(http: &Http, method: &str, form: &[(String, String)], token: &str) -> Result<Value, VkError> {
    send_auth(http, method, form, token, false).await
}

pub(crate) async fn send_auth(
    http: &Http,
    method: &str,
    form: &[(String, String)],
    token: &str,
    is_browser: bool,
) -> Result<Value, VkError> {
    let url = if is_browser {
        format!("{API_BASE}{method}?v={API_VERSION}")
    } else {
        format!("{API_BASE}{method}?v={API_VERSION}&client_id={CLIENT_ID}")
    };
    let mut body: Vec<(&str, &str)> = form
        .iter()
        .filter(|(k, _)| !is_reserved_param(k))
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let mut req = http
        .post(url)
        .map_err(|e| VkError::Network { message: e.without_url().to_string() })?
        .header(reqwest::header::USER_AGENT, http.user_agent());
    if is_browser {
        req = req.bearer_auth(token);
    } else {
        body.push(("access_token", token));
        req = req
            .header(reqwest::header::ORIGIN, "https://vk.ru")
            .header(reqwest::header::REFERER, "https://vk.ru/");
    }
    let resp = req
        .form(&body)
        .send()
        .await
        .map_err(|e| VkError::Network { message: e.without_url().to_string() })?;
    if !resp.status().is_success() {
        return Err(VkError::Network { message: format!("HTTP {}", resp.status().as_u16()) });
    }
    resp.json::<Value>().await.map_err(|e| VkError::Network { message: e.without_url().to_string() })
}

#[tauri::command]
pub async fn vk_api(app: AppHandle, window: tauri::Webview, http: State<'_, Http>, limiter: State<'_, Limiter>, method: String, params: Map<String, Value>) -> Result<Value, VkError> {
    if window.label() != "main" {
        return Err(VkError::Invalid { message: "main window only".into() });
    }
    if !valid_method(&method) {
        return Err(VkError::Invalid { message: format!("disallowed method: {method}") });
    }
    if let Err(message) = validate_method_params(&method, &params) {
        return Err(VkError::Invalid { message });
    }
    let form = params_to_form(&params);
    let mut policy = RetryPolicy::default();
    loop {
        let auth = session::get_auth_token(&app).await.map_err(|message| {
            crate::journal::write("vk", &format!("{method}: auth failed: {message}"));
            VkError::Auth { message }
        })?;
        limiter.turn().await;
        let raw = send_auth(&http, &method, &form, &auth.access_token, auth.is_browser)
            .await
            .inspect_err(|e| crate::journal::write("vk", &format!("{method}: {e:?}")))?;
        match parse_api_response(raw) {
            ApiOutcome::Ok(v) => return Ok(v),
            ApiOutcome::Err { code, message, captcha_sid, captcha_img, redirect_uri } => match policy.on_error(code) {
                Decision::Retry { refresh, delay } => {
                    crate::journal::write("vk", &format!("{method}: error {code}, retrying"));
                    if refresh {
                        app.state::<session::SessionState>().invalidate_if_matches(&auth.access_token);
                    }
                    tokio::time::sleep(delay).await;
                }
                Decision::GiveUp => {
                    let mut flags = String::new();
                    if captcha_sid.is_some() {
                        flags.push_str(" captcha=true");
                    }
                    if redirect_uri.is_some() {
                        flags.push_str(" redirect=true");
                    }
                    crate::journal::write("vk", &format!("{method}: error {code}{flags}: {message}"));
                    if classify(code) == ErrorAction::RefreshAndRetry {
                        app.state::<session::SessionState>().invalidate_if_matches(&auth.access_token);
                        return Err(VkError::Auth { message });
                    }
                    return Err(VkError::Vk { code, message, captcha_sid, captcha_img, redirect_uri });
                }
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn classifies_error_codes() {
        assert_eq!(classify(5), ErrorAction::RefreshAndRetry);
        assert_eq!(classify(1117), ErrorAction::RefreshAndRetry);
        assert_eq!(classify(6), ErrorAction::Backoff);
        assert_eq!(classify(10), ErrorAction::Backoff);
        assert_eq!(classify(14), ErrorAction::Fail);
        assert_eq!(classify(201), ErrorAction::Fail);
    }

    #[test]
    fn refreshes_the_token_only_once() {
        let mut p = RetryPolicy::default();
        assert_eq!(p.on_error(5), Decision::Retry { refresh: true, delay: Duration::ZERO });
        assert_eq!(p.on_error(5), Decision::GiveUp);
    }

    #[test]
    fn backs_off_three_times_with_growing_delay() {
        let mut p = RetryPolicy::default();
        assert_eq!(p.on_error(6), Decision::Retry { refresh: false, delay: Duration::from_millis(400) });
        assert_eq!(p.on_error(6), Decision::Retry { refresh: false, delay: Duration::from_millis(800) });
        assert_eq!(p.on_error(6), Decision::Retry { refresh: false, delay: Duration::from_millis(1200) });
        assert_eq!(p.on_error(6), Decision::GiveUp);
    }

    #[test]
    fn gives_up_immediately_on_captcha() {
        assert_eq!(RetryPolicy::default().on_error(14), Decision::GiveUp);
    }

    #[test]
    fn limiter_waits_out_the_interval() {
        let now = Instant::now();
        assert_eq!(wait_before(None, now, MIN_INTERVAL), Duration::ZERO);
        assert_eq!(wait_before(Some(now), now + Duration::from_millis(100), MIN_INTERVAL), Duration::from_millis(240));
        assert_eq!(wait_before(Some(now), now + Duration::from_millis(500), MIN_INTERVAL), Duration::ZERO);
    }

    #[test]
    fn validates_method_names() {
        assert!(valid_method("audio.get"));
        assert!(valid_method("audio.getRecommendations"));
        assert!(valid_method("catalog.getSection"));
        assert!(valid_method("messages.send"));
        assert!(!valid_method("execute"));
        assert!(!valid_method("wall.post"));
        assert!(!valid_method("friends.delete"));
        assert!(!valid_method("account.ban"));
        assert!(!valid_method("audio.get/../x"));
        assert!(!valid_method("audio"));
        assert!(!valid_method("audio.get?x=1"));
        assert!(!valid_method(""));
    }

    #[test]
    fn messages_send_only_allows_audio_attachments() {
        let ok = json!({ "peer_id": 123, "attachment": "audio-2000123_456789_abc123", "random_id": 1 });
        assert!(validate_method_params("messages.send", ok.as_object().unwrap()).is_ok());

        let with_text = json!({ "peer_id": 123, "attachment": "audio1_2", "message": "phishing link", "random_id": 1 });
        assert!(validate_method_params("messages.send", with_text.as_object().unwrap()).is_err());

        let non_audio = json!({ "peer_id": 123, "attachment": "photo1_2", "random_id": 1 });
        assert!(validate_method_params("messages.send", non_audio.as_object().unwrap()).is_err());

        let no_attachment = json!({ "peer_id": 123, "random_id": 1 });
        assert!(validate_method_params("messages.send", no_attachment.as_object().unwrap()).is_err());
    }

    #[test]
    fn converts_params_to_form() {
        let p = json!({
            "owner_id": -5,
            "q": "кино",
            "need": true,
            "skip": null,
            "ids": ["1_2", "3_4"],
            "f": 0.5,
            "access_token": "spoofed",
            "v": "5.000",
            "client_id": "999",
            "ACCESS_TOKEN": "spoofed2"
        });
        let mut form = params_to_form(p.as_object().unwrap());
        form.sort();
        assert_eq!(
            form,
            vec![
                ("f".to_string(), "0.5".to_string()),
                ("ids".to_string(), "1_2,3_4".to_string()),
                ("need".to_string(), "1".to_string()),
                ("owner_id".to_string(), "-5".to_string()),
                ("q".to_string(), "кино".to_string()),
            ]
        );
    }

    #[test]
    fn parses_success_and_error_envelopes() {
        assert!(matches!(parse_api_response(json!({"response": {"count": 1}})), ApiOutcome::Ok(v) if v["count"] == 1));
        match parse_api_response(json!({"error": {"error_code": 14, "error_msg": "Captcha needed", "captcha_sid": "s", "captcha_img": "https://img"}})) {
            ApiOutcome::Err { code, message, captcha_sid, captcha_img, .. } => {
                assert_eq!(code, 14);
                assert_eq!(message, "Captcha needed");
                assert_eq!(captcha_sid.as_deref(), Some("s"));
                assert_eq!(captcha_img.as_deref(), Some("https://img"));
            }
            _ => panic!("expected error"),
        }
        assert!(matches!(parse_api_response(json!({"weird": 1})), ApiOutcome::Err { code: -1, .. }));
    }
}
