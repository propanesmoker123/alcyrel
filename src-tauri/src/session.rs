//! VK web session. A dedicated `vk-session` webview keeps the vk.ru cookies. The web token
//! is requested *inside* that page (`login.vk.ru/?act=web_token`, exactly like vk.ru does);
//! the script parks the response under a one-time key in page memory and Rust collects it
//! with `eval_with_callback` (no navigation, so the page is never disturbed). The token
//! lives only in Rust memory.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::{oneshot, Notify};
use url::Url;

pub const SESSION_LABEL: &str = "vk-session";
const IDLE_URL: &str = "https://vk.ru/robots.txt";
const IDLE_URL_COM: &str = "https://vk.com/robots.txt";
const LOGIN_URL: &str = "https://vk.ru/";
const LOGIN_URL_COM: &str = "https://vk.com/";
/// Minimum spacing between automatic mobile→desktop host redirects so a server redirect can never loop.
const MOBILE_REDIRECT_COOLDOWN: Duration = Duration::from_secs(10);
/// Covers the parked page (robots.txt) while VK's login page is still loading.
const LOADING_SCRIPT: &str = r#"document.documentElement.innerHTML = '<body style="margin:0;height:100vh;display:grid;place-items:center;background:#1c1c1e;color:#98989f;font:15px/1.4 Segoe UI,sans-serif">Открываем страницу входа VK…</body>'"#;
const WEB_APP_ID: u32 = 6287487;
/// A page reload of the same URL re-checks the session at most this often.
const PAGE_RECHECK: Duration = Duration::from_secs(4);
/// Hard floor between two web_token requests, whatever triggers them.
const REFRESH_SPACING: Duration = Duration::from_secs(2);
const POLL_BACKOFF: [Duration; 3] = [
    Duration::from_millis(50),
    Duration::from_millis(150),
    Duration::from_millis(300),
];
const REFRESH_TIMEOUT: Duration = Duration::from_secs(15);

fn poll_delay(attempt: usize) -> Duration {
    POLL_BACKOFF.get(attempt).copied().unwrap_or(POLL_BACKOFF[POLL_BACKOFF.len() - 1])
}
/// How long one script round trip into the session page may take.
const EVAL_TIMEOUT: Duration = Duration::from_secs(5);
/// Fallback lifetime when VK omits `expires` (VK's own web client treats missing/zero `expires` as unbounded).
const DEFAULT_TOKEN_TTL_SECS: i64 = 900;
/// Extra attempts after a failure that is not VK saying "unauthorized".
const TRANSIENT_RETRIES: [Duration; 3] = [Duration::from_millis(1500), Duration::from_secs(4), Duration::from_secs(10)];
/// VK still answers «try again», or is down, or the network is: the session is not gone, so the
/// app keeps trying — soon at first, then once a minute for as long as it takes (VK has been down
/// for hours) — and only VK saying «unauthorized» shows the login screen.
pub fn patience(round: usize) -> Duration {
    const FIRST: [u64; 3] = [15, 30, 30];
    Duration::from_secs(FIRST.get(round).copied().unwrap_or(60))
}
/// VK's answer that its own web client simply retries (its «too many requests» / a failed check).
const VK_TRY_AGAIN: &str = "check result failure";
/// One patient retry loop at a time: page loads must not multiply requests while VK asks to wait.
static BEING_PATIENT: AtomicBool = AtomicBool::new(false);
/// One offline startup retry loop at a time, separate from `BEING_PATIENT` so recovery into a
/// real VK page can immediately hand off to `on_page_loaded` without blocking.
static OFFLINE_RETRYING: AtomicBool = AtomicBool::new(false);
/// Monotonic generation for the visible-window login watcher (prevents TOCTOU drop on rapid reopen).
static LOGIN_WATCHER_GEN: AtomicU64 = AtomicU64::new(0);

/// Journal entry for the session flow. Never pass tokens, queries or fragments.
macro_rules! trace {
    ($($arg:tt)*) => {
        crate::journal::write("session", &format!($($arg)*))
    };
}

fn redact(url: &Url) -> String {
    format!("{}://{}", url.scheme(), url.host_str().unwrap_or("?"))
}

#[derive(Clone, Debug, PartialEq)]
pub struct WebToken {
    pub access_token: String,
    pub expires: i64,
    pub user_id: i64,
}

#[derive(Debug, PartialEq)]
pub enum SessionMsgError {
    Malformed(String),
    /// The page could not run the request (network/CORS).
    Script(String),
    /// login.vk.ru answered without a token (not logged in, captcha, …).
    Rejected(String),
    /// login.vk.ru asked to try again (VK's own client retries it): the session is still there.
    Busy(String),
}

#[derive(Deserialize)]
struct Parked {
    ok: bool,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    body: Option<serde_json::Value>,
    #[serde(default)]
    page_user_id: Option<serde_json::Value>,
}

fn parse_i64_loose(v: &serde_json::Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        return Some(n);
    }
    if let Some(n) = v.as_u64() {
        return i64::try_from(n).ok();
    }
    if let Some(n) = v.as_f64() {
        if n.is_finite() && n >= i64::MIN as f64 && n < 9_223_372_036_854_775_808.0 {
            return Some(n.trunc() as i64);
        }
        return None;
    }
    let s = v.as_str()?.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(n) = s.parse::<i64>() {
        return Some(n);
    }
    let f = s.parse::<f64>().ok()?;
    (f.is_finite() && f >= i64::MIN as f64 && f < 9_223_372_036_854_775_808.0).then_some(f.trunc() as i64)
}

fn normalize_epoch_secs(raw: i64) -> i64 {
    if raw > 1_000_000_000_000 { raw / 1000 } else { raw }
}

fn positive_uid(v: Option<&serde_json::Value>) -> Option<i64> {
    v.and_then(parse_i64_loose).filter(|&id| id > 0)
}

fn extract_expires(obj: &serde_json::Map<String, serde_json::Value>, now: i64) -> i64 {
    for key in ["expires", "expired_at"] {
        if let Some(v) = obj.get(key).and_then(parse_i64_loose).filter(|&n| n > 0) {
            return normalize_epoch_secs(v);
        }
    }
    for key in ["expires_in", "ttl"] {
        if let Some(v) = obj.get(key).and_then(parse_i64_loose).filter(|&n| n > 0) {
            return now.saturating_add(v);
        }
    }
    now.saturating_add(DEFAULT_TOKEN_TTL_SECS)
}

fn is_valid_vk_token(token: &str) -> bool {
    !token.is_empty() && token.len() <= 2048 && token.bytes().all(|b| b.is_ascii_graphic())
}

fn extract_from_obj(obj: &serde_json::Map<String, serde_json::Value>, body_uid: Option<i64>, page_uid: Option<i64>, now: i64) -> Option<WebToken> {
    let token = obj
        .get("access_token")
        .or_else(|| obj.get("token"))
        .and_then(|v| v.as_str())
        .filter(|s| is_valid_vk_token(s))?;
    let user_id = positive_uid(obj.get("user_id"))
        .or_else(|| positive_uid(obj.get("uid")))
        .or(body_uid)
        .or(page_uid)
        .unwrap_or(0);
    Some(WebToken { access_token: token.to_string(), expires: extract_expires(obj, now), user_id })
}

fn extract_from_value(v: &serde_json::Value, body_uid: Option<i64>, page_uid: Option<i64>, now: i64) -> Option<WebToken> {
    match v {
        serde_json::Value::Object(obj) => {
            extract_from_obj(obj, body_uid, page_uid, now).or_else(|| obj.get("response").and_then(|r| extract_from_value(r, body_uid, page_uid, now)))
        }
        serde_json::Value::Array(items) => {
            let mut first = None;
            for item in items {
                let Some(obj) = item.as_object() else { continue };
                let Some(tok) = extract_from_obj(obj, body_uid, None, now) else { continue };
                if page_uid.is_some() && Some(tok.user_id) == page_uid {
                    return Some(tok);
                }
                if first.is_none() {
                    first = Some(if tok.user_id > 0 { tok } else { WebToken { user_id: page_uid.unwrap_or(0), ..tok } });
                }
            }
            first
        }
        _ => None,
    }
}

/// Redacted, key-and-type-only summary of a JSON payload for journal diagnostics (never emits values).
fn describe_field(v: &serde_json::Value, depth: usize) -> String {
    match v {
        serde_json::Value::Null => "null".into(),
        serde_json::Value::Bool(_) => "bool".into(),
        serde_json::Value::Number(_) => "num".into(),
        serde_json::Value::String(s) => format!("str({})", s.len()),
        serde_json::Value::Array(a) => format!("[{}]", a.len()),
        serde_json::Value::Object(m) => {
            if depth == 0 {
                return format!("obj({})", m.len());
            }
            let fields: Vec<String> = m.iter().take(8).map(|(k, val)| format!("{k}:{}", describe_field(val, depth - 1))).collect();
            let suffix = if m.len() > 8 { ",..." } else { "" };
            let out = format!("{{{fields}{suffix}}}", fields = fields.join(","));
            out.chars().take(160).collect()
        }
    }
}

fn is_safe_error_text(s: &str) -> bool {
    let trimmed = s.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 80 {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    !lower.contains("http")
        && !lower.contains("token")
        && !lower.contains("sid")
        && !lower.contains("hash")
        && !trimmed.contains('=')
        && !trimmed.contains('&')
        && !trimmed.chars().any(char::is_control)
}

fn redacted_rejection(body: &serde_json::Value) -> String {
    for key in ["error_info", "error"] {
        if let Some(s) = body.get(key).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if is_safe_error_text(trimmed) {
                return trimmed.to_string();
            }
        }
    }
    describe_field(body, 2)
}

/// Parses what the poll script returned: `None` while the request is still in flight.
pub fn parse_poll_result(raw: &str) -> Option<Result<WebToken, SessionMsgError>> {
    parse_poll_result_at(raw, now_secs())
}

/// Deterministic variant of `parse_poll_result` taking explicit `now` (Unix seconds).
pub fn parse_poll_result_at(raw: &str, now: i64) -> Option<Result<WebToken, SessionMsgError>> {
    let raw = raw.trim();
    if raw.is_empty() || raw == "null" {
        return None;
    }
    let parked: Parked = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(e) => return Some(Err(SessionMsgError::Malformed(e.to_string()))),
    };
    if !parked.ok {
        return Some(Err(SessionMsgError::Script(parked.error.unwrap_or_default())));
    }
    let page_uid = positive_uid(parked.page_user_id.as_ref());
    let body = parked.body.unwrap_or(serde_json::Value::Null);
    if body.is_array() {
        if let Some(tok) = extract_from_value(&body, None, page_uid, now) {
            return Some(Ok(tok));
        }
        return Some(Err(SessionMsgError::Rejected(format!(
            "array response without a token ({})",
            describe_field(&body, 2)
        ))));
    }
    let body_type = body.get("type").and_then(|t| t.as_str());
    if body_type != Some("okay") {
        if body_type.is_none() && body.get("error").is_none() && body.get("error_info").is_none() {
            if let Some(tok) = body.get("response").and_then(|r| extract_from_value(r, positive_uid(body.get("user_id")), page_uid, now)) {
                return Some(Ok(tok));
            }
        }
        if body.get("error_info").and_then(|v| v.as_str()) == Some(VK_TRY_AGAIN) {
            return Some(Err(SessionMsgError::Busy(VK_TRY_AGAIN.to_string())));
        }
        return Some(Err(SessionMsgError::Rejected(redacted_rejection(&body))));
    }
    let body_uid = positive_uid(body.get("user_id"));
    for candidate in [body.get("data"), body.get("response"), Some(&body)] {
        if let Some(tok) = candidate.and_then(|v| extract_from_value(v, body_uid, page_uid, now)) {
            return Some(Ok(tok));
        }
    }
    Some(Err(SessionMsgError::Rejected(format!(
        "okay response without a token ({})",
        describe_field(&body, 2)
    ))))
}

/// Does a failed refresh mean the VK session is gone (as opposed to a transient failure)?
pub fn is_signed_out(err: &str) -> bool {
    err.starts_with("Rejected(")
}

/// Did VK ask to try again later (the session is fine)?
pub fn is_busy(err: &str) -> bool {
    err.starts_with("Busy(")
}

/// Lets only genuine page loads (Started → Finished) trigger a session check, and not more
/// than once per `PAGE_RECHECK` for the same URL. WebView2 reports a spurious "Finished"
/// without "Started" after cancelled navigations; those must never trigger anything.
#[derive(Default)]
pub struct PageLoadGate {
    started: Option<String>,
    last: Option<(String, Instant)>,
}

impl PageLoadGate {
    pub fn started(&mut self, url: &str) {
        self.started = Some(url.to_string());
    }

    pub fn reset(&mut self) {
        self.started = None;
        self.last = None;
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn finished(&mut self, url: &str, now: Instant) -> bool {
        self.finished_now(url, now, false)
    }

    pub fn finished_now(&mut self, url: &str, now: Instant, bypass_recheck: bool) -> bool {
        if self.started.as_deref() != Some(url) {
            return false;
        }
        self.started = None;
        if !bypass_recheck {
            if let Some((last_url, at)) = &self.last {
                if last_url == url && now.saturating_duration_since(*at) < PAGE_RECHECK {
                    return false;
                }
            }
        }
        self.last = Some((url.to_string(), now));
        true
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Pending,
    None,
    Ready,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatus {
    pub state: Phase,
    pub user_id: Option<i64>,
    pub browser: bool,
    pub browser_available: bool,
    pub user: Option<crate::vk_oauth::VkUserProfile>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct AuthToken {
    pub access_token: String,
    pub is_browser: bool,
}

struct SessionInner {
    token: Option<WebToken>,
    browser_grant: Option<crate::vk_oauth::BrowserGrant>,
    browser_user: Option<crate::vk_oauth::VkUserProfile>,
    browser_restoring: bool,
    cookie_handoff: bool,
    phase: Phase,
    epoch: u64,
    logging_out: bool,
    last_mobile_redirect: Option<Instant>,
}

pub struct SessionState {
    inner: Mutex<SessionInner>,
    pub(crate) browser: crate::vk_oauth::BrowserSession,
    gate: Mutex<PageLoadGate>,
    page_started: AtomicU64,
    page_finished_seq: AtomicU64,
    last_refresh: tokio::sync::Mutex<Option<Instant>>,
    interaction: tokio::sync::Mutex<()>,
    idle_task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    cancel_patient: Arc<Notify>,
    cancel_offline: Arc<Notify>,
}

const VK_SESSION_IDLE_UNLOAD: Duration = Duration::from_secs(90);

impl SessionState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(SessionInner {
                token: None,
                browser_grant: None,
                browser_user: None,
                browser_restoring: false,
                cookie_handoff: false,
                phase: Phase::Pending,
                epoch: 0,
                logging_out: false,
                last_mobile_redirect: None,
            }),
            browser: crate::vk_oauth::BrowserSession::new(),
            gate: Mutex::new(PageLoadGate::default()),
            page_started: AtomicU64::new(0),
            page_finished_seq: AtomicU64::new(0),
            last_refresh: tokio::sync::Mutex::new(None),
            interaction: tokio::sync::Mutex::new(()),
            idle_task: Mutex::new(None),
            cancel_patient: Arc::new(Notify::new()),
            cancel_offline: Arc::new(Notify::new()),
        }
    }

    pub(crate) fn cancel_idle_unload(&self) {
        if let Some(task) = self.idle_task.lock().unwrap_or_else(|e| e.into_inner()).take() {
            task.abort();
        }
    }

    pub(crate) fn arm_idle_unload(&self, app: &AppHandle) {
        let mut slot = self.idle_task.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = slot.take() {
            prev.abort();
        }
        let app_clone = app.clone();
        *slot = Some(tauri::async_runtime::spawn(async move {
            tokio::time::sleep(VK_SESSION_IDLE_UNLOAD).await;
            let st = app_clone.state::<SessionState>();
            let Ok(_interaction) = st.interaction.try_lock() else { return };
            let can_unload = {
                let Ok(g) = st.inner.lock() else { return };
                !g.cookie_handoff
                    && !g.logging_out
                    && g.phase != Phase::Pending
                    && (g.browser_grant.is_some()
                        || g.phase == Phase::None
                        || g.token
                            .as_ref()
                            .is_some_and(|t| t.expires - now_secs() > 180))
            };
            if !can_unload {
                return;
            }
            if let Some(w) = app_clone.get_webview_window(SESSION_LABEL) {
                if w.is_visible().unwrap_or(false) {
                    return;
                }
                let _ = w.destroy();
                trace!("unloaded idle vk-session webview to reclaim memory");
            }
        }));
    }

    pub(crate) fn record_page_load_started(&self) -> u64 {
        self.page_started.fetch_add(1, Ordering::AcqRel).wrapping_add(1)
    }

    pub(crate) fn record_page_load_finished(&self) -> u64 {
        let seq = self.page_started.load(Ordering::Acquire);
        self.page_finished_seq.store(seq, Ordering::Release);
        seq
    }

    pub(crate) fn page_started_seq(&self) -> u64 {
        self.page_started.load(Ordering::Acquire)
    }

    pub(crate) fn has_navigation_finished_after(&self, started_before: u64) -> bool {
        let finished = self.page_finished_seq.load(Ordering::Acquire);
        let started = self.page_started.load(Ordering::Acquire);
        finished > started_before && started == finished
    }

    pub(crate) async fn interaction_lock(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.interaction.lock().await
    }

    fn valid_web_token(&self, margin_secs: i64) -> Option<WebToken> {
        let g = self.inner.lock().ok()?;
        let t = g.token.as_ref()?;
        (t.expires - now_secs() > margin_secs).then(|| t.clone())
    }

    fn valid_token(&self, margin_secs: i64) -> Option<String> {
        self.valid_web_token(margin_secs).map(|t| t.access_token)
    }

    pub(crate) fn valid_browser_token(&self, margin_secs: i64) -> Option<String> {
        let g = self.inner.lock().ok()?;
        let grant = g.browser_grant.as_ref()?;
        (grant.expires - now_secs() > margin_secs).then(|| grant.access_token.clone())
    }

    pub(crate) fn browser_grant(&self) -> Option<crate::vk_oauth::BrowserGrant> {
        self.inner.lock().ok()?.browser_grant.clone()
    }

    pub(crate) fn has_browser_grant(&self) -> bool {
        self.inner.lock().map(|g| g.browser_grant.is_some()).unwrap_or(false)
    }

    pub(crate) fn is_browser_restoring(&self) -> bool {
        self.inner.lock().map(|g| g.browser_restoring).unwrap_or(false)
    }

    fn is_browser_managed(&self) -> bool {
        self.browser.active()
            || self
                .inner
                .lock()
                .map(|g| g.browser_restoring || g.browser_grant.is_some() || g.cookie_handoff)
                .unwrap_or(false)
    }

    fn cached_user_id(&self) -> Option<i64> {
        self.inner.lock().ok()?.token.as_ref().map(|t| t.user_id).filter(|&id| id > 0)
    }

    pub fn invalidate_if_matches(&self, failed_token: &str) {
        if let Ok(mut g) = self.inner.lock() {
            if g.token.as_ref().is_some_and(|t| t.access_token == failed_token) {
                g.token = None;
            }
            if let Some(grant) = g.browser_grant.as_mut() {
                if grant.access_token == failed_token {
                    grant.expires = 0;
                }
            }
        }
    }

    pub(crate) fn epoch(&self) -> u64 {
        self.inner.lock().map(|g| g.epoch).unwrap_or(0)
    }

    fn cancel_background_retries(&self) {
        self.cancel_patient.notify_waiters();
        self.cancel_offline.notify_waiters();
    }

    fn begin_logout(&self) -> u64 {
        let _ = self.browser.cancel();
        let epoch = if let Ok(mut g) = self.inner.lock() {
            g.token = None;
            g.browser_grant = None;
            g.browser_user = None;
            g.browser_restoring = false;
            g.cookie_handoff = false;
            g.phase = Phase::None;
            g.epoch = g.epoch.wrapping_add(1);
            g.logging_out = true;
            g.last_mobile_redirect = None;
            g.epoch
        } else {
            0
        };
        self.cancel_background_retries();
        epoch
    }

    fn begin_cookie_handoff(&self) -> u64 {
        let epoch = if let Ok(mut g) = self.inner.lock() {
            g.logging_out = false;
            g.browser_restoring = false;
            g.cookie_handoff = true;
            g.last_mobile_redirect = None;
            g.epoch = g.epoch.wrapping_add(1);
            g.epoch
        } else {
            0
        };
        self.reset_gate();
        self.cancel_background_retries();
        epoch
    }

    fn end_cookie_handoff(&self, expected_epoch: u64) {
        if let Ok(mut g) = self.inner.lock() {
            if g.epoch == expected_epoch {
                g.cookie_handoff = false;
            }
        }
    }

    pub(crate) fn abort_cookie_handoff(&self) -> bool {
        let aborted = if let Ok(mut g) = self.inner.lock() {
            if g.cookie_handoff {
                g.cookie_handoff = false;
                g.epoch = g.epoch.wrapping_add(1);
                true
            } else {
                false
            }
        } else {
            false
        };
        if aborted {
            self.cancel_background_retries();
        }
        aborted
    }

    pub(crate) fn begin_browser_restore(&self) -> u64 {
        let epoch = if let Ok(mut g) = self.inner.lock() {
            g.browser_restoring = true;
            g.phase = Phase::Pending;
            g.epoch = g.epoch.wrapping_add(1);
            g.epoch
        } else {
            0
        };
        self.cancel_background_retries();
        epoch
    }

    pub(crate) fn finish_browser_restore_failed(&self, expected_epoch: u64) -> bool {
        let changed = if let Ok(mut g) = self.inner.lock() {
            if g.epoch == expected_epoch {
                g.browser_restoring = false;
                g.browser_grant = None;
                g.browser_user = None;
                g.phase = Phase::None;
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            self.cancel_background_retries();
        }
        changed
    }

    pub(crate) fn begin_browser_login(&self) -> u64 {
        let epoch = if let Ok(mut g) = self.inner.lock() {
            g.logging_out = false;
            g.browser_restoring = false;
            g.epoch = g.epoch.wrapping_add(1);
            g.epoch
        } else {
            0
        };
        self.cancel_background_retries();
        epoch
    }

    pub(crate) fn finish_browser_login_aborted(&self, expected_epoch: u64) -> bool {
        let changed = if let Ok(mut g) = self.inner.lock() {
            if g.epoch == expected_epoch && g.phase == Phase::Pending {
                g.phase = Phase::None;
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            self.cancel_background_retries();
        }
        changed
    }

    pub(crate) fn commit_browser_if_epoch(
        &self,
        expected_epoch: u64,
        grant: crate::vk_oauth::BrowserGrant,
        user: crate::vk_oauth::VkUserProfile,
    ) -> bool {
        let committed = if let Ok(mut g) = self.inner.lock() {
            if g.epoch != expected_epoch {
                return false;
            }
            g.token = None;
            g.browser_grant = Some(grant);
            g.browser_user = Some(user);
            g.browser_restoring = false;
            g.phase = Phase::Ready;
            g.logging_out = false;
            g.epoch = g.epoch.wrapping_add(1);
            true
        } else {
            false
        };
        if committed {
            self.cancel_background_retries();
        }
        committed
    }

    #[cfg(test)]
    pub(crate) fn commit_browser(
        &self,
        grant: crate::vk_oauth::BrowserGrant,
        user: crate::vk_oauth::VkUserProfile,
    ) {
        let epoch = self.epoch();
        let _ = self.commit_browser_if_epoch(epoch, grant, user);
    }

    pub(crate) fn renew_browser_if_epoch(
        &self,
        expected_epoch: u64,
        grant: crate::vk_oauth::BrowserGrant,
    ) -> bool {
        if let Ok(mut g) = self.inner.lock() {
            if g.epoch == expected_epoch && g.browser_grant.is_some() {
                g.browser_grant = Some(grant);
                return true;
            }
        }
        false
    }

    /// Starts an interactive login attempt: clears any pending logout, bumps epoch so stale
    /// background checks or an in-flight logout sleep cannot interfere, and cancels retries.
    fn begin_login(&self) -> u64 {
        let epoch = if let Ok(mut g) = self.inner.lock() {
            g.logging_out = false;
            g.browser_restoring = false;
            g.cookie_handoff = false;
            g.epoch = g.epoch.wrapping_add(1);
            g.last_mobile_redirect = None;
            g.epoch
        } else {
            0
        };
        self.reset_gate();
        self.cancel_background_retries();
        epoch
    }

    fn is_logout_still_active(&self, logout_epoch: u64) -> bool {
        self.inner
            .lock()
            .map(|g| g.epoch == logout_epoch && g.logging_out)
            .unwrap_or(false)
    }

    fn cancel_login(&self) -> bool {
        let signed_out = {
            let Ok(mut g) = self.inner.lock() else { return false };
            if g.logging_out {
                return false;
            }
            g.epoch = g.epoch.wrapping_add(1);
            if g.phase != Phase::Ready {
                g.phase = Phase::None;
            }
            g.phase == Phase::None
        };
        self.cancel_background_retries();
        signed_out
    }

    fn clear_logging_out(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.logging_out = false;
        }
    }

    fn is_logging_out(&self) -> bool {
        self.inner.lock().map(|g| g.logging_out).unwrap_or(false)
    }

    fn allow_mobile_redirect(&self, now: Instant) -> bool {
        let Ok(mut g) = self.inner.lock() else { return false };
        if let Some(prev) = g.last_mobile_redirect {
            if now.saturating_duration_since(prev) < MOBILE_REDIRECT_COOLDOWN {
                return false;
            }
        }
        g.last_mobile_redirect = Some(now);
        true
    }

    pub(crate) fn set_signed_out_if_epoch(&self, expected_epoch: u64) -> bool {
        let changed = if let Ok(mut g) = self.inner.lock() {
            if g.epoch == expected_epoch {
                g.token = None;
                g.browser_grant = None;
                g.browser_user = None;
                g.browser_restoring = false;
                g.cookie_handoff = false;
                g.phase = Phase::None;
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            self.cancel_background_retries();
        }
        changed
    }

    /// Atomically stores a token and marks the session `Ready` if `epoch` has not changed.
    /// Returns `Some(was_ready)` when stored, or `None` if discarded due to a concurrent logout.
    fn store_token_if_epoch(&self, expected_epoch: u64, tok: WebToken) -> Option<bool> {
        let res = {
            let mut g = self.inner.lock().ok()?;
            if g.epoch != expected_epoch {
                return None;
            }
            let was_ready = g.phase == Phase::Ready;
            g.token = Some(tok);
            g.browser_grant = None;
            g.browser_user = None;
            g.browser_restoring = false;
            g.cookie_handoff = false;
            g.phase = Phase::Ready;
            g.logging_out = false;
            Some(was_ready)
        };
        if res.is_some() {
            self.cancel_background_retries();
        }
        res
    }

    fn reset_gate(&self) {
        if let Ok(mut gate) = self.gate.lock() {
            gate.reset();
        }
    }

    pub fn status(&self) -> SessionStatus {
        let browser_available = self.browser.is_available();
        match self.inner.lock() {
            Ok(g) => SessionStatus {
                state: g.phase,
                user_id: g
                    .browser_grant
                    .as_ref()
                    .map(|grant| grant.user_id)
                    .or_else(|| g.token.as_ref().map(|t| t.user_id)),
                browser: g.browser_grant.is_some(),
                browser_available,
                user: g.browser_user.clone(),
            },
            Err(_) => SessionStatus {
                state: Phase::None,
                user_id: None,
                browser: false,
                browser_available,
                user: None,
            },
        }
    }
}

fn now_secs() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// Starts the token request in the page and parks the answer under `nonce`.
fn token_script(nonce: &str) -> String {
    format!(
        r#"(() => {{
  const box = (window.__nocturne = window.__nocturne || {{}});
  setTimeout(() => {{ try {{ delete window.__nocturne['{nonce}']; }} catch {{}} }}, 20000);
  const num = (v) => {{
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  }};
  const expSecs = (obj) => {{
    let e = num(obj && (obj.expired_at ?? obj.expires));
    if (e > 1e12) e = Math.trunc(e / 1000);
    return e;
  }};
  const readStorage = () => {{
    for (const act of ['web_token', 'video.getWebToken']) {{
      try {{
        const raw = window.localStorage && localStorage.getItem('{app}:' + act + ':login:auth');
        if (!raw) continue;
        const d = JSON.parse(raw);
        if (d && typeof d === 'object') return d;
      }} catch {{}}
    }}
    return null;
  }};
  const fresh = (obj) => {{
    if (!obj || obj.is_anonym || typeof obj.access_token !== 'string' || !obj.access_token) return null;
    const exp = expSecs(obj);
    if (exp > 0 && exp * 1000 - Date.now() <= 90000) return null;
    return {{ access_token: obj.access_token, exp }};
  }};
  const pickToken = (v) => {{
    if (!v || typeof v !== 'object') return '';
    if (Array.isArray(v)) return v.map(pickToken).find(Boolean) || '';
    if (typeof v.access_token === 'string' && v.access_token) return v.access_token;
    if (typeof v.token === 'string' && v.token) return v.token;
    if (v.data) return pickToken(v.data);
    if (v.response) return pickToken(v.response);
    return '';
  }};
  const vkPage = window.vk;
  const saved = readStorage();
  const pageUserId = num(vkPage && vkPage.id) || num(saved && saved.user_id);
  // vk.ru now hands its own pages their web token (window.vk.webToken); take it when this page has a fresh one
  const own = fresh(vkPage && vkPage.webToken);
  if (own && own.exp > 0) {{
    box['{nonce}'] = {{
      ok: true,
      from: 'page',
      page_user_id: pageUserId || undefined,
      body: {{ type: 'okay', data: {{ access_token: own.access_token, expires: own.exp, user_id: pageUserId }} }}
    }};
    return true;
  }}
  const loginOrigin = window.location && window.location.hostname === 'vk.com'
    ? 'https://login.vk.com'
    : 'https://login.vk.ru';
  fetch(loginOrigin + '/?act=web_token', {{
    method: 'POST', credentials: 'include',
    headers: {{ 'Content-Type': 'application/x-www-form-urlencoded' }},
    body: 'version=1&app_id={app}'
  }})
    .then((r) => r.json())
    .then((body) => {{
      // If login.vk.ru replies "okay" with no token, reuse a valid token VK already placed on the page/origin
      if (body && !Array.isArray(body) && body.type === 'okay' && !pickToken(body)) {{
        const fallback = own || fresh(saved);
        if (fallback) {{
          const uid = own ? pageUserId : (num(saved && saved.user_id) || pageUserId);
          box['{nonce}'] = {{
            ok: true,
            from: own ? 'page' : 'storage',
            page_user_id: pageUserId || undefined,
            body: {{ type: 'okay', data: {{ access_token: fallback.access_token, expires: fallback.exp || null, user_id: uid }} }}
          }};
          return;
        }}
      }}
      box['{nonce}'] = {{ ok: true, page_user_id: pageUserId || undefined, body }};
    }})
    .catch((e) => {{ box['{nonce}'] = {{ ok: false, error: String(e) }}; }});
  return true;
}})()"#,
        app = WEB_APP_ID,
        nonce = nonce
    )
}

/// Returns the parked answer (and forgets it) or null while it is not there yet.
fn poll_script(nonce: &str) -> String {
    format!(
        r#"(() => {{
  const box = window.__nocturne;
  const r = box && box['{nonce}'];
  if (!r) return null;
  delete box['{nonce}'];
  return r;
}})()"#,
        nonce = nonce
    )
}

fn cleanup_script(nonce: &str) -> String {
    format!(
        r#"(() => {{ try {{ if (window.__nocturne) delete window.__nocturne['{nonce}']; }} catch {{}} }})()"#,
        nonce = nonce
    )
}

pub fn ensure_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(w) = app.get_webview_window(SESSION_LABEL) {
        return Ok(w);
    }
    create_window(app)
}

/// Creates the hidden session window. Called once from setup or lazily on demand.
pub fn create_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let load_app = app.clone();
    let builder = WebviewWindowBuilder::new(app, SESSION_LABEL, WebviewUrl::External(IDLE_URL.parse().expect("idle url")));
    // Only isolate VK into its own proxy WebView2 profile when VK proxy is actually enabled,
    // so enabling custom proxy for Spotify/SoundCloud/YouTube (VK=off) preserves the user's VK login.
    let builder = match crate::net_proxy::vk_browser_args(app) {
        Some(args) => builder
            .data_directory(app.path().app_local_data_dir()?.join("vk-proxy-webview"))
            .additional_browser_args(&args),
        None => builder,
    };
    builder
        .title("Вход в VK — Alcyrel")
        .inner_size(480.0, 760.0)
        .resizable(true)
        .visible(false)
        .center()
        .on_navigation(is_vk_allowed_navigation)
        .on_download(|_, _| false)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_page_load(move |window, payload| {
            let url = payload.url();
            trace!("page load {:?} {}", payload.event(), redact(url));
            let st = load_app.state::<SessionState>();
            match payload.event() {
                PageLoadEvent::Started => {
                    st.record_page_load_started();
                    if let Ok(mut gate) = st.gate.lock() {
                        gate.started(url.as_str());
                    }
                }
                PageLoadEvent::Finished => {
                    st.record_page_load_finished();
                    let Ok(mut gate) = st.gate.lock() else { return };
                    let visible = window.is_visible().unwrap_or(false);
                    if gate.finished_now(url.as_str(), Instant::now(), visible) {
                        drop(gate);
                        on_page_loaded(&load_app, &window, url);
                    }
                }
            }
        })
        .build()
}

fn is_vk_page(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port_or_known_default() == Some(443)
        && matches!(url.host_str(), Some("vk.ru" | "vk.com"))
}

fn is_vk_allowed_navigation(url: &Url) -> bool {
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
    let Some(host) = url.host_str() else {
        return false;
    };
    host == "vk.ru"
        || host.ends_with(".vk.ru")
        || host == "vk.com"
        || host.ends_with(".vk.com")
}

fn clear_idle_storage(w: &WebviewWindow) {
    if w.url().ok().is_some_and(|u| is_idle_url(&u)) {
        let _ = w.eval("try { window.localStorage.clear(); window.sessionStorage.clear(); } catch {}");
    }
}

fn is_vk_storage_clearable(url: &Url) -> bool {
    is_vk_allowed_navigation(url) && url.as_str() != "about:blank"
}

fn clear_vk_web_storage(w: &WebviewWindow) {
    if w.url().ok().is_some_and(|u| is_vk_storage_clearable(&u)) {
        let _ = w.eval("try { window.localStorage.clear(); window.sessionStorage.clear(); } catch {}");
    }
}

fn is_idle_url(url: &Url) -> bool {
    is_vk_page(url) && url.path() == "/robots.txt"
}

fn idle_url_for(url: Option<&Url>) -> &'static str {
    if url.and_then(|u| u.host_str()) == Some("vk.com") {
        IDLE_URL_COM
    } else {
        IDLE_URL
    }
}

/// Mobile hosts (`m.vk.ru` / `m.vk.com`) cannot send credentialed requests to desktop `login.vk.*`
/// origins cleanly; map them to their matching desktop host without fighting VK's geo-redirect
/// between `vk.ru` and `vk.com`.
fn desktop_redirect_for_mobile(url: &Url, visible: bool) -> Option<&'static str> {
    if url.scheme() != "https" {
        return None;
    }
    match url.host_str() {
        Some("m.vk.ru") => Some(if visible { LOGIN_URL } else { IDLE_URL }),
        Some("m.vk.com") => Some(if visible { LOGIN_URL_COM } else { IDLE_URL_COM }),
        _ => None,
    }
}

fn is_vk_auth_path(url: &Url) -> bool {
    let p = url.path();
    p.starts_with("/login") || p.starts_with("/join") || p.starts_with("/restore") || p.starts_with("/auth")
}

fn is_webview_error_url(url: &Url) -> bool {
    matches!(url.scheme(), "chrome-error" | "edge")
        || (url.scheme() == "about" && url.path().starts_with("neterror"))
}

async fn finish_visible_login_window(app: &AppHandle, epoch: u64) {
    let st = app.state::<SessionState>();
    let _interaction = st.interaction.lock().await;
    if st.epoch() != epoch {
        return;
    }
    if let Some(w) = app.get_webview_window(SESSION_LABEL) {
        let was_visible = w.is_visible().unwrap_or(false);
        if was_visible {
            trace!("signed in, closing the login window");
        }
        let _ = w.hide();
        let cur = w.url().ok();
        if !cur.as_ref().is_some_and(is_idle_url) {
            let idle = idle_url_for(cur.as_ref());
            let _ = w.navigate(idle.parse().expect("idle url"));
        }
        if was_visible {
            crate::tray::show_main(app);
        }
    }
}

pub fn login_window_closed(app: &AppHandle) {
    LOGIN_WATCHER_GEN.fetch_add(1, Ordering::SeqCst);
    let signed_out = app.state::<SessionState>().cancel_login();
    if let Some(w) = app.get_webview_window(SESSION_LABEL) {
        let _ = w.hide();
        let current = w.url().ok();
        if !current.as_ref().is_some_and(is_idle_url) {
            let _ = w.navigate(idle_url_for(current.as_ref()).parse().expect("idle url"));
        }
    }
    if signed_out {
        let _ = app.emit_to("main", "session:logged-out", ());
    }
    let _ = app.emit_to("main", "session:login-closed", ());
}

fn spawn_offline_retry(app: &AppHandle, start_epoch: u64) {
    if OFFLINE_RETRYING.swap(true, Ordering::SeqCst) {
        return;
    }
    let cancel = Arc::clone(&app.state::<SessionState>().cancel_offline);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = app.emit_to("main", "session:busy", true);
        let mut round = 0;
        loop {
            let st = app.state::<SessionState>();
            if st.epoch() != start_epoch || st.status().state != Phase::Pending {
                break;
            }
            let Some(w) = app.get_webview_window(SESSION_LABEL) else { break };
            if w.is_visible().unwrap_or(false) {
                break;
            }
            let wait = patience(round);
            if round < 3 || round % 10 == 0 {
                trace!("VK page unreachable at startup, retrying in {}s", wait.as_secs());
            }
            let notified = cancel.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if st.epoch() != start_epoch || st.status().state != Phase::Pending {
                break;
            }
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = &mut notified => {
                    trace!("offline startup retry cancelled");
                    break;
                }
            }
            if st.epoch() != start_epoch || st.status().state != Phase::Pending {
                break;
            }
            let Some(w) = app.get_webview_window(SESSION_LABEL) else { break };
            if w.is_visible().unwrap_or(false) {
                break;
            }
            st.reset_gate();
            let _ = w.navigate(IDLE_URL.parse().expect("idle url"));
            round += 1;
        }
        OFFLINE_RETRYING.store(false, Ordering::SeqCst);
        if !BEING_PATIENT.load(Ordering::SeqCst) {
            let _ = app.emit_to("main", "session:busy", false);
        }
    });
}

/// Lightweight zero-network probe run while the visible VK login window is open:
/// returns `true` only when the page itself shows signs of a completed SPA/QR sign-in
/// (avoiding repeated `login.vk.ru/?act=web_token` hits while the user is still typing).
fn login_probe_script() -> String {
    format!(
        r#"(() => {{
  try {{
    const v = window.vk;
    if (v && Number(v.id) > 0) return true;
    const wt = v && v.webToken;
    if (wt && !wt.is_anonym && typeof wt.access_token === 'string' && wt.access_token) return true;
    for (const act of ['web_token', 'video.getWebToken']) {{
      const raw = window.localStorage && localStorage.getItem('{app}:' + act + ':login:auth');
      if (!raw) continue;
      const d = JSON.parse(raw);
      if (d && !d.is_anonym && typeof d.access_token === 'string' && d.access_token) return true;
    }}
  }} catch {{}}
  return false;
}})()"#,
        app = WEB_APP_ID
    )
}

fn spawn_login_watcher(app: &AppHandle, start_epoch: u64) {
    let my_gen = LOGIN_WATCHER_GEN.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut last_url: Option<String> = None;
        let mut cooldown_until = Instant::now();
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            if LOGIN_WATCHER_GEN.load(Ordering::SeqCst) != my_gen {
                break;
            }
            let Some(w) = app.get_webview_window(SESSION_LABEL) else { break };
            if !w.is_visible().unwrap_or(false) {
                break;
            }
            let st = app.state::<SessionState>();
            if st.epoch() != start_epoch || st.is_logging_out() {
                break;
            }
            if st.valid_token(120).is_some() {
                finish_visible_login_window(&app, start_epoch).await;
                break;
            }
            let Ok(url) = w.url() else { continue };
            if let Some(target) = desktop_redirect_for_mobile(&url, true) {
                if !is_vk_auth_path(&url) && st.allow_mobile_redirect(Instant::now()) {
                    trace!("VK login watcher: redirecting {}", redact(&url));
                    last_url = None;
                    let _ = w.navigate(target.parse().expect("desktop vk url"));
                    continue;
                }
            }
            if !is_vk_page(&url) || is_vk_auth_path(&url) {
                last_url = None;
                continue;
            }
            let url_str = url.as_str().to_string();
            let spa_app_route = url.path() != "/" && !is_idle_url(&url) && last_url.as_deref() != Some(url_str.as_str());
            last_url = Some(url_str);
            let probe_hit = eval_value(&w, login_probe_script())
                .await
                .map(|raw| raw.trim() == "true")
                .unwrap_or(false);
            if LOGIN_WATCHER_GEN.load(Ordering::SeqCst) != my_gen || st.epoch() != start_epoch || st.is_logging_out() {
                break;
            }
            if (!probe_hit && !spa_app_route) || Instant::now() < cooldown_until {
                continue;
            }
            if refresh(&app, start_epoch).await.is_ok() {
                if LOGIN_WATCHER_GEN.load(Ordering::SeqCst) == my_gen && st.epoch() == start_epoch {
                    finish_visible_login_window(&app, start_epoch).await;
                }
                break;
            }
            cooldown_until = Instant::now() + Duration::from_secs(8);
        }
    });
}

fn on_page_loaded(app: &AppHandle, window: &WebviewWindow, url: &Url) {
    let st = app.state::<SessionState>();
    let visible = window.is_visible().unwrap_or(false);
    if !visible && st.is_browser_managed() {
        return;
    }
    // If VK lands on mobile m.vk.ru / m.vk.com after OAuth/2FA, return to its matching desktop host
    // (throttled so a server redirect can never loop). Both vk.ru and vk.com are supported directly.
    if let Some(target) = desktop_redirect_for_mobile(url, visible) {
        if !is_vk_auth_path(url) && !st.is_logging_out() && st.allow_mobile_redirect(Instant::now()) {
            trace!("redirecting {} for VK session check", redact(url));
            let _ = window.navigate(target.parse().expect("vk target url"));
            return;
        }
    }
    if is_webview_error_url(url) && !visible && st.status().state == Phase::Pending {
        spawn_offline_retry(app, st.epoch());
        return;
    }
    if !is_vk_page(url) || is_vk_auth_path(url) {
        return;
    }
    // Reached a real VK page: cancel any offline startup loop so on_page_loaded owns retries cleanly.
    st.cancel_offline.notify_waiters();
    if st.is_logging_out() {
        if is_idle_url(url) {
            st.clear_logging_out();
            trace!("ignoring idle page load after logout");
        }
        return;
    }
    if !visible && st.status().state == Phase::None {
        return;
    }
    if st.valid_token(120).is_some() && is_idle_url(url) {
        return;
    }
    let start_epoch = st.epoch();
    let cancel = Arc::clone(&st.cancel_patient);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut result = refresh_with_retries(&app, start_epoch, &cancel).await;
        // VK keeps asking to try again, or the network is down: the session is not gone, so keep
        // trying for a while (one such loop at a time) instead of showing the login screen
        let should_be_patient = matches!(&result, Err(e) if !is_signed_out(e) && e != "session window missing" && e != "session changed")
            && app.state::<SessionState>().epoch() == start_epoch
            && app.state::<SessionState>().status().state != Phase::None
            && app.get_webview_window(SESSION_LABEL).is_some();
        if should_be_patient && !BEING_PATIENT.swap(true, Ordering::SeqCst) {
            let mut round = 0;
            while let Err(e) = &result {
                let st = app.state::<SessionState>();
                if is_signed_out(e)
                    || e == "session window missing"
                    || e == "session changed"
                    || st.epoch() != start_epoch
                    || st.status().state == Phase::None
                    || st.valid_token(120).is_some()
                    || app.get_webview_window(SESSION_LABEL).is_none()
                {
                    break;
                }
                let wait = patience(round);
                // the journal hears about it now and then, not every minute of a long VK outage
                if round < 3 || round % 10 == 0 {
                    let why = if is_busy(e) { "VK asked to try again" } else { "VK not ready" };
                    trace!("no token yet ({why}), trying again in {}s", wait.as_secs());
                }
                let _ = app.emit_to("main", "session:busy", true);
                let notified = cancel.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if st.epoch() != start_epoch || st.status().state == Phase::None {
                    break;
                }
                tokio::select! {
                    _ = tokio::time::sleep(wait) => {}
                    _ = &mut notified => {
                        trace!("patient retry cancelled");
                        break;
                    }
                }
                if st.epoch() != start_epoch
                    || st.status().state == Phase::None
                    || app.get_webview_window(SESSION_LABEL).is_none()
                {
                    break;
                }
                round += 1;
                // one request a round: when VK means «too many requests», a burst would keep it so
                result = refresh(&app, start_epoch).await;
            }
            BEING_PATIENT.store(false, Ordering::SeqCst);
            let _ = app.emit_to("main", "session:busy", false);
        }
        let st = app.state::<SessionState>();
        if st.epoch() != start_epoch {
            return;
        }
        // another check got the token meanwhile
        let result = match result {
            Err(_) if st.valid_token(120).is_some() => Ok(()),
            r => r.map(|_| ()),
        };
        let still_hidden = !app.get_webview_window(SESSION_LABEL).and_then(|w| w.is_visible().ok()).unwrap_or(visible);
        match result {
            Ok(_) => {
                finish_visible_login_window(&app, start_epoch).await;
                st.arm_idle_unload(&app);
            }
            Err(e) if still_hidden && is_signed_out(&e) => {
                trace!("no VK session, showing the login screen");
                if st.set_signed_out_if_epoch(start_epoch) {
                    let _ = app.emit_to("main", "session:logged-out", ());
                }
                st.arm_idle_unload(&app);
            }
            // a patient loop is already waiting for VK: this check leaves it to that one
            Err(_) if still_hidden => trace!("still waiting for VK"),
            Err(_) => trace!("VK login window: not signed in yet"),
        }
    });
}

async fn eval_value(window: &WebviewWindow, script: String) -> Result<String, String> {
    let (tx, rx) = oneshot::channel::<String>();
    let slot = Mutex::new(Some(tx));
    window
        .eval_with_callback(script, move |raw| {
            if let Some(tx) = slot.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(raw);
            }
        })
        .map_err(|e| e.to_string())?;
    tokio::time::timeout(EVAL_TIMEOUT, rx).await.map_err(|_| "eval timeout".to_string())?.map_err(|_| "eval dropped".to_string())
}

/// Requests a fresh web token through the session page. Serialized and spaced out so a
/// misbehaving trigger can never hammer login.vk.ru.
/// A refresh, and a few more tries after a failure that is not VK saying "unauthorized" (a busy
/// WebView can miss the eval deadline at app start; VK sometimes asks to try again).
async fn refresh_with_retries(app: &AppHandle, start_epoch: u64, cancel: &Notify) -> Result<WebToken, String> {
    let mut result = refresh(app, start_epoch).await;
    for delay in TRANSIENT_RETRIES {
        match &result {
            Err(e) if !is_signed_out(e) && e != "session window missing" && e != "session changed" => {
                let st = app.state::<SessionState>();
                let notified = cancel.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if st.epoch() != start_epoch {
                    return Err("session changed".to_string());
                }
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    _ = &mut notified => return Err("session changed".to_string()),
                }
                if st.epoch() != start_epoch {
                    return Err("session changed".to_string());
                }
                result = refresh(app, start_epoch).await;
            }
            _ => break,
        }
    }
    result
}

async fn resolve_user_id(app: &AppHandle, access_token: &str) -> Result<Option<i64>, String> {
    let http = app.state::<crate::http::Http>();
    let resp = match tokio::time::timeout(Duration::from_secs(5), crate::vk::send(&http, "users.get", &[], access_token)).await {
        Ok(Ok(v)) => v,
        _ => return Ok(None),
    };
    if let Some(code) = resp.get("error").and_then(|e| e.get("error_code")).and_then(parse_i64_loose) {
        if matches!(code, 5 | 1116 | 1117) {
            return Err(format!("{:?}", SessionMsgError::Rejected(format!("users.get error {code}"))));
        }
        return Ok(None);
    }
    Ok(resp
        .get("response")
        .and_then(|r| r.as_array())
        .and_then(|a| a.first())
        .and_then(|u| u.get("id"))
        .and_then(parse_i64_loose)
        .filter(|&id| id > 0))
}

async fn refresh(app: &AppHandle, start_epoch: u64) -> Result<WebToken, String> {
    let st = app.state::<SessionState>();
    let mut last = st.last_refresh.lock().await;
    if st.epoch() != start_epoch {
        return Err("session changed".to_string());
    }
    if let Some(tok) = st.valid_web_token(90) {
        return Ok(tok);
    }
    let wait = crate::vk::wait_before(*last, Instant::now(), REFRESH_SPACING);
    if !wait.is_zero() {
        tokio::time::sleep(wait).await;
        if st.epoch() != start_epoch {
            return Err("session changed".to_string());
        }
    }
    *last = Some(Instant::now());

    st.cancel_idle_unload();
    let (window, created) = if let Some(w) = app.get_webview_window(SESSION_LABEL) {
        (w, false)
    } else {
        let before = st.page_started_seq();
        let w = create_window(app).map_err(|_| "session window missing".to_string())?;
        let deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < deadline && !st.has_navigation_finished_after(before) {
            if st.epoch() != start_epoch {
                return Err("session changed".to_string());
            }
            tokio::time::sleep(Duration::from_millis(60)).await;
        }
        (w, true)
    };
    let _ = created;
    let current_url = window.url().map_err(|_| "session window url unavailable".to_string())?;
    if !is_vk_page(&current_url) {
        return Err("session window off vk origin".to_string());
    }
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let res = match eval_value(&window, token_script(&nonce)).await {
        Err(e) => Err(e),
        Ok(_) => {
            let deadline = Instant::now() + REFRESH_TIMEOUT;
            let mut attempt = 0usize;
            loop {
                tokio::time::sleep(poll_delay(attempt)).await;
                attempt = attempt.saturating_add(1);
                if st.epoch() != start_epoch {
                    let _ = window.eval(cleanup_script(&nonce));
                    break Err("session changed".to_string());
                }
                if Instant::now() > deadline {
                    let _ = window.eval(cleanup_script(&nonce));
                    break Err("timeout".to_string());
                }
                let raw = match eval_value(&window, poll_script(&nonce)).await {
                    Ok(raw) => raw,
                    Err(e) => {
                        let _ = window.eval(cleanup_script(&nonce));
                        break Err(e);
                    }
                };
                if let Some(r) = parse_poll_result(&raw) {
                    break r.map_err(|e| format!("{e:?}"));
                }
            }
        }
    };

    let res = match res {
        Ok(mut tok) if tok.user_id <= 0 => {
            if st.epoch() != start_epoch {
                Err("session changed".to_string())
            } else if let Some(id) = st.cached_user_id() {
                tok.user_id = id;
                Ok(tok)
            } else {
                match resolve_user_id(app, &tok.access_token).await {
                    Ok(Some(id)) => {
                        tok.user_id = id;
                        Ok(tok)
                    }
                    Ok(None) => Ok(tok),
                    Err(e) => Err(e),
                }
            }
        }
        other => other,
    };

    match res {
        Ok(tok) => {
            let _interaction = st.interaction.lock().await;
            let stored = st.store_token_if_epoch(start_epoch, tok.clone());
            drop(last);
            match stored {
                Some(was_ready) => {
                    trace!("token ok (expires in {}s)", tok.expires - now_secs());
                    if !was_ready {
                        let _ = app.emit_to("main", "session:ready", serde_json::json!({ "userId": tok.user_id }));
                    }
                    st.arm_idle_unload(app);
                    Ok(tok)
                }
                None => {
                    trace!("token discarded: session epoch changed");
                    Err("session changed".to_string())
                }
            }
        }
        Err(e) => {
            drop(last);
            // Log only the local category. Never include a provider payload.
            let reason = if is_signed_out(&e) {
                "rejected"
            } else if is_busy(&e) {
                "busy"
            } else {
                "unavailable"
            };
            trace!("VK session check: {reason}");
            Err(e)
        }
    }
}

/// Returns a token valid for at least 90 more seconds, refreshing if needed.
pub async fn get_auth_token(app: &AppHandle) -> Result<AuthToken, String> {
    let st = app.state::<SessionState>();
    if st.has_browser_grant() {
        if let Some(access_token) = st.valid_browser_token(90) {
            return Ok(AuthToken { access_token, is_browser: true });
        }
        let start_epoch = st.epoch();
        let access_token = crate::vk_oauth::refresh_active(app, start_epoch).await?;
        return Ok(AuthToken { access_token, is_browser: true });
    }
    if let Some(access_token) = st.valid_token(90) {
        return Ok(AuthToken { access_token, is_browser: false });
    }
    if st.status().state == Phase::None {
        return Err("not logged in".to_string());
    }
    let start_epoch = st.epoch();
    match refresh(app, start_epoch).await {
        Ok(t) => Ok(AuthToken { access_token: t.access_token, is_browser: false }),
        Err(e) => {
            if is_signed_out(&e) && st.set_signed_out_if_epoch(start_epoch) {
                let _ = app.emit_to("main", "session:logged-out", ());
            }
            Err(e)
        }
    }
}

#[tauri::command]
pub fn session_status(st: tauri::State<'_, SessionState>) -> SessionStatus {
    st.status()
}

#[tauri::command]
pub async fn session_login(app: AppHandle) -> Result<(), String> {
    trace!("login requested");
    let st = app.state::<SessionState>();
    let _interaction = st.interaction.lock().await;
    if st.browser.active()
        || st.is_browser_restoring()
        || app
            .state::<crate::browser_login::BrowserLoginState>()
            .is_active(crate::deep_link::AuthService::Vk)
    {
        return Err("Завершите текущий вход VK.".into());
    }
    st.cancel_idle_unload();
    let w = ensure_window(&app).map_err(|_| "session window missing".to_string())?;
    if w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(false) {
        let _ = w.unminimize();
        return w.set_focus().map_err(|e| e.to_string());
    }
    if let Some(grant) = st.browser_grant() {
        let user = st.status().user;
        let _ = app.emit_to(
            "main",
            "session:ready",
            serde_json::json!({ "userId": grant.user_id, "browser": true, "user": user }),
        );
        return Ok(());
    }
    if let Some(token) = st.valid_web_token(0) {
        let _ = app.emit_to("main", "session:ready", serde_json::json!({ "userId": token.user_id }));
        return Ok(());
    }
    crate::vk_oauth::clear_credential();
    let login_epoch = st.begin_login();
    let _ = w.eval(LOADING_SCRIPT);
    w.center().ok();
    w.show().map_err(|e| e.to_string())?;
    if let Err(error) = w.navigate(LOGIN_URL.parse().expect("login url")) {
        let _ = w.hide();
        return Err(error.to_string());
    }
    w.set_focus().ok();
    spawn_login_watcher(&app, login_epoch);
    Ok(())
}

fn vk_cookie_idle_targets(
    cookies: &[crate::session_cookies::SessionCookie],
) -> (&'static str, Option<&'static str>) {
    let is_auth = |name: &str| matches!(name, "remixnsid" | "remixsid" | "p");
    let has_ru = cookies
        .iter()
        .any(|c| c.domain.ends_with("vk.ru") && is_auth(c.cookie.name()));
    let has_com = cookies
        .iter()
        .any(|c| c.domain.ends_with("vk.com") && is_auth(c.cookie.name()));
    match (has_ru, has_com) {
        (true, true) => (IDLE_URL, Some(IDLE_URL_COM)),
        (false, true) => (IDLE_URL_COM, None),
        _ => (IDLE_URL, None),
    }
}

async fn wait_vk_idle_complete(w: &WebviewWindow, st: &SessionState, epoch: u64, started_before: u64) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline && st.epoch() == epoch {
        let ready = st.has_navigation_finished_after(started_before)
            && w.url().ok().as_ref().is_some_and(is_idle_url)
            && eval_value(w, "document.readyState === 'complete'".into())
                .await
                .is_ok_and(|v| v.trim() == "true")
            && st.has_navigation_finished_after(started_before);
        if ready {
            break;
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
}

struct CookieHandoffGuard<'a>(&'a SessionState, u64);

impl Drop for CookieHandoffGuard<'_> {
    fn drop(&mut self) {
        self.0.end_cookie_handoff(self.1);
    }
}

const VK_COOKIE_DOMAINS: &[&str] = &["vk.ru", "vk.com", "vk.me"];

pub(crate) async fn login_via_browser(app: &AppHandle) -> Result<SessionStatus, String> {
    let st = app.state::<SessionState>();
    {
        let _interaction = st.interaction.lock().await;
        if st.status().state == Phase::Ready {
            return Ok(st.status());
        }
        if st.browser.active()
            || st.is_browser_restoring()
            || app
                .state::<crate::browser_login::BrowserLoginState>()
                .is_active(crate::deep_link::AuthService::Vk)
        {
            return Err("Завершите текущий вход VK.".into());
        }
        if app
            .get_webview_window(SESSION_LABEL)
            .is_some_and(|w| w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(false))
        {
            return Err("Завершите текущий вход VK.".into());
        }
    }

    let wrote_cookies = Arc::new(AtomicBool::new(false));
    let wrote_cookies_inner = Arc::clone(&wrote_cookies);
    let app_inner = app.clone();
    let authenticated = crate::browser_login::run_service_login(
        app,
        crate::deep_link::AuthService::Vk,
        move |validated| {
            let app = app_inner.clone();
            let wrote_cookies = Arc::clone(&wrote_cookies_inner);
            async move {
                use crate::browser_login::{BrowserLoginState, HandoffOutcome};
                if !app
                    .state::<BrowserLoginState>()
                    .is_active(crate::deep_link::AuthService::Vk)
                {
                    return HandoffOutcome::Failed("Вход VK отменён.".into());
                }
                let _ = app.emit_to("main", crate::vk_oauth::EV_BROWSER_RETURNED, true);
                let st = app.state::<SessionState>();
                let (target_idle, fallback_idle) = vk_cookie_idle_targets(&validated.cookies);

                let (epoch, started_before, _handoff_guard) = {
                    let _interaction = st.interaction.lock().await;
                    if !app
                        .state::<BrowserLoginState>()
                        .is_active(crate::deep_link::AuthService::Vk)
                    {
                        return HandoffOutcome::Failed("Вход VK отменён.".into());
                    }
                    crate::vk_oauth::clear_credential();
                    st.cancel_idle_unload();
                    let epoch = st.begin_cookie_handoff();
                    let handoff_guard = CookieHandoffGuard(&st, epoch);
                    wrote_cookies.store(true, Ordering::Release);
                    let Ok(w) = ensure_window(&app) else {
                        return HandoffOutcome::Failed("Не удалось открыть сессию VK.".into());
                    };
                    let _ = w.hide();
                    crate::stop_webview(w.as_ref()).await;
                    // Delete only VK cookies (never ClearBrowsingDataAll, which would wipe main's
                    // shared WebView2 localStorage caches for SoundCloud, Spotify, and Lyrics).
                    let _ = crate::session_cookies::clear_for_domains(
                        w.as_ref(),
                        VK_COOKIE_DOMAINS,
                        "Не удалось очистить прежние cookies VK.",
                    )
                    .await;
                    if let Err(err) = crate::session_cookies::write(
                        w.as_ref(),
                        validated.cookies,
                        "Не удалось передать вход VK в плеер.",
                    )
                    .await
                    {
                        return HandoffOutcome::Failed(err);
                    }
                    let app_seq = app.clone();
                    let started_before = match crate::navigate_after_seq(
                        w.as_ref(),
                        target_idle.parse().expect("idle url"),
                        move || app_seq.state::<SessionState>().page_started_seq(),
                    )
                    .await
                    {
                        Ok(seq) => seq,
                        Err(_) => {
                            return HandoffOutcome::Failed(
                                "VK не ответил при проверке входа. Попробуйте ещё раз.".into(),
                            );
                        }
                    };
                    (epoch, started_before, handoff_guard)
                };

                if let Some(w) = app.get_webview_window(SESSION_LABEL) {
                    wait_vk_idle_complete(&w, &st, epoch, started_before).await;
                    clear_idle_storage(&w);
                }

                let mut res = refresh(&app, epoch).await;
                if matches!(&res, Err(e) if !is_signed_out(e) && e != "session changed") {
                    tokio::time::sleep(Duration::from_millis(600)).await;
                    res = refresh(&app, epoch).await;
                }
                if matches!(&res, Err(e) if is_signed_out(e)) {
                    if let (Some(alt_idle), Some(w)) =
                        (fallback_idle, app.get_webview_window(SESSION_LABEL))
                    {
                        st.reset_gate();
                        let app_seq = app.clone();
                        if let Ok(alt_started) = crate::navigate_after_seq(
                            w.as_ref(),
                            alt_idle.parse().expect("alt idle url"),
                            move || app_seq.state::<SessionState>().page_started_seq(),
                        )
                        .await
                        {
                            wait_vk_idle_complete(&w, &st, epoch, alt_started).await;
                            clear_idle_storage(&w);
                            res = refresh(&app, epoch).await;
                        }
                    }
                }
                drop(_handoff_guard);

                match res {
                    Ok(_) => HandoffOutcome::Authenticated,
                    Err(e) if is_signed_out(&e) => {
                        let _ = app.emit_to("main", crate::vk_oauth::EV_BROWSER_RETURNED, false);
                        HandoffOutcome::NeedLogin
                    }
                    Err(e) if e == "session changed" => {
                        HandoffOutcome::Failed("Вход VK отменён.".into())
                    }
                    Err(_) => HandoffOutcome::Failed(
                        "VK не ответил при проверке входа. Попробуйте ещё раз.".into(),
                    ),
                }
            }
        },
    )
    .await;

    if !matches!(authenticated, Ok(true)) && wrote_cookies.load(Ordering::Acquire) {
        let _interaction = st.interaction.lock().await;
        if st.status().state != Phase::Ready {
            if let Some(w) = app.get_webview_window(SESSION_LABEL) {
                crate::stop_webview(w.as_ref()).await;
                let _ = crate::session_cookies::clear_for_domains(
                    w.as_ref(),
                    VK_COOKIE_DOMAINS,
                    "Не удалось очистить прежние cookies VK.",
                )
                .await;
                clear_idle_storage(&w);
                let _ = w.navigate(IDLE_URL.parse().expect("idle url"));
            }
            if st.finish_browser_login_aborted(st.epoch()) {
                let _ = app.emit_to("main", "session:logged-out", ());
            }
        }
    }

    match authenticated {
        Ok(_) => Ok(st.status()),
        Err(err) => Err(err),
    }
}

pub(crate) async fn apply_extension_cookies(
    app: &AppHandle,
    cookies: Vec<crate::session_cookies::SessionCookie>,
) -> Result<bool, String> {
    let st = app.state::<SessionState>();
    let (target_idle, fallback_idle) = vk_cookie_idle_targets(&cookies);
    let (epoch, started_before, handoff_guard) = {
        let _interaction = st.interaction.lock().await;
        crate::vk_oauth::clear_credential();
        st.cancel_idle_unload();
        let epoch = st.begin_cookie_handoff();
        let handoff_guard = CookieHandoffGuard(&st, epoch);
        let Ok(w) = ensure_window(app) else {
            return Err("Не удалось открыть сессию VK.".into());
        };
        let _ = w.hide();
        crate::stop_webview(w.as_ref()).await;
        let _ = crate::session_cookies::clear_for_domains(
            w.as_ref(),
            VK_COOKIE_DOMAINS,
            "Не удалось очистить прежние cookies VK.",
        )
        .await;
        crate::session_cookies::write(
            w.as_ref(),
            cookies,
            "Не удалось передать вход VK в плеер.",
        )
        .await?;
        let app_seq = app.clone();
        let started_before = crate::navigate_after_seq(
            w.as_ref(),
            target_idle.parse().expect("idle url"),
            move || app_seq.state::<SessionState>().page_started_seq(),
        )
        .await
        .map_err(|_| "VK не ответил при проверке входа.".to_string())?;
        (epoch, started_before, handoff_guard)
    };

    if let Some(w) = app.get_webview_window(SESSION_LABEL) {
        wait_vk_idle_complete(&w, &st, epoch, started_before).await;
        clear_idle_storage(&w);
    }

    let mut res = refresh(app, epoch).await;
    if matches!(&res, Err(e) if !is_signed_out(e) && e != "session changed") {
        tokio::time::sleep(Duration::from_millis(600)).await;
        res = refresh(app, epoch).await;
    }
    if matches!(&res, Err(e) if is_signed_out(e)) {
        if let (Some(alt_idle), Some(w)) = (fallback_idle, app.get_webview_window(SESSION_LABEL)) {
            st.reset_gate();
            let app_seq = app.clone();
            if let Ok(alt_started) = crate::navigate_after_seq(
                w.as_ref(),
                alt_idle.parse().expect("alt idle url"),
                move || app_seq.state::<SessionState>().page_started_seq(),
            )
            .await
            {
                wait_vk_idle_complete(&w, &st, epoch, alt_started).await;
                clear_idle_storage(&w);
                res = refresh(app, epoch).await;
            }
        }
    }
    drop(handoff_guard);

    match res {
        Ok(tok) => {
            let _ = app.emit_to(
                "main",
                "session:ready",
                serde_json::json!({ "userId": tok.user_id }),
            );
            Ok(true)
        }
        Err(e) if is_signed_out(&e) => {
            let _interaction = st.interaction.lock().await;
            if st.status().state != Phase::Ready {
                if let Some(w) = app.get_webview_window(SESSION_LABEL) {
                    crate::stop_webview(w.as_ref()).await;
                    let _ = crate::session_cookies::clear_for_domains(
                        w.as_ref(),
                        VK_COOKIE_DOMAINS,
                        "Не удалось очистить прежние cookies VK.",
                    )
                    .await;
                    let _ = w.navigate(IDLE_URL.parse().expect("idle url"));
                }
                if st.finish_browser_login_aborted(st.epoch()) {
                    let _ = app.emit_to("main", "session:logged-out", ());
                }
            }
            Ok(false)
        }
        Err(_) => Err("VK не ответил при проверке входа. Попробуйте ещё раз.".into()),
    }
}

#[tauri::command]
pub async fn session_logout(app: AppHandle) -> Result<(), String> {
    trace!("signing out and clearing VK cookies");
    app.state::<crate::browser_login::BrowserLoginState>()
        .cancel_and_wait(crate::deep_link::AuthService::Vk)
        .await;
    let st = app.state::<SessionState>();
    st.cancel_idle_unload();
    let _interaction = st.interaction.lock().await;
    let prev_browser = st.browser_grant().map(|grant| grant.access_token);
    let browser_config = st.browser.config.clone();
    let logout_epoch = st.begin_logout();
    st.browser.wait_for_release().await;
    crate::vk_oauth::clear_credential();
    LOGIN_WATCHER_GEN.fetch_add(1, Ordering::SeqCst);
    st.reset_gate();
    if let (Some(config), Some(access_token)) = (browser_config, prev_browser.as_deref()) {
        crate::vk_oauth::revoke(&app.state::<crate::http::Http>(), &config, access_token).await;
    }
    let session_win = app.get_webview_window(SESSION_LABEL).or_else(|| {
        if prev_browser.is_none() {
            ensure_window(&app).ok()
        } else {
            None
        }
    });
    let result = if let Some(w) = session_win {
        let _ = w.hide();
        crate::stop_webview(w.as_ref()).await;
        clear_vk_web_storage(&w);
        // Delete only VK cookies (never ClearBrowsingDataAll, which would wipe main's
        // shared WebView2 localStorage caches for SoundCloud, Spotify, and Lyrics).
        let cleared = crate::session_cookies::clear_for_domains(
            w.as_ref(),
            VK_COOKIE_DOMAINS,
            "Не удалось очистить cookies VK.",
        )
        .await;
        let _ = w.navigate(IDLE_URL.parse().expect("idle url"));
        st.arm_idle_unload(&app);
        cleared
    } else {
        Ok(())
    };
    if st.is_logout_still_active(logout_epoch) {
        st.clear_logging_out();
        let _ = app.emit_to("main", "session:logged-out", ());
    }
    crate::browser_login::clear_saved_profiles(&app).await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_while_nothing_is_parked() {
        assert_eq!(parse_poll_result("null"), None);
        assert_eq!(parse_poll_result(""), None);
    }

    #[test]
    fn parses_an_okay_token_response() {
        let raw = r#"{"ok":true,"body":{"type":"okay","data":{"access_token":"tok","expires":1791268053,"user_id":42,"logout_hash":"h"}}}"#;
        assert_eq!(parse_poll_result(raw), Some(Ok(WebToken { access_token: "tok".into(), expires: 1791268053, user_id: 42 })));
    }

    #[test]
    fn maps_error_bodies_to_rejected() {
        let raw = r#"{"ok":true,"body":{"type":"error","error_info":"unauthorized"}}"#;
        assert!(matches!(parse_poll_result(raw), Some(Err(SessionMsgError::Rejected(_)))));
    }

    #[test]
    fn maps_script_failures() {
        let raw = r#"{"ok":false,"error":"TypeError: Failed to fetch"}"#;
        assert_eq!(parse_poll_result(raw), Some(Err(SessionMsgError::Script("TypeError: Failed to fetch".into()))));
    }

    #[test]
    fn reports_malformed_payloads() {
        assert!(matches!(parse_poll_result("{broken"), Some(Err(SessionMsgError::Malformed(_)))));
    }

    #[test]
    fn okay_without_token_is_rejected_with_shape() {
        let raw = r#"{"ok":true,"body":{"type":"okay","data":{"user_id":42}}}"#;
        let err = parse_poll_result(raw).unwrap().unwrap_err();
        let SessionMsgError::Rejected(msg) = err else { panic!("expected Rejected, got {err:?}") };
        assert!(msg.starts_with("okay response without a token"), "msg={msg}");
        assert!(msg.contains("user_id:num") && !msg.contains("42"), "shape must redact values: {msg}");
    }

    #[test]
    fn parses_okay_with_missing_or_null_expires_and_missing_user_id() {
        let now = 1_794_790_000;
        let raw = r#"{"ok":true,"body":{"type":"okay","data":{"access_token":"tok","expires":null}},"page_user_id":77}"#;
        assert_eq!(
            parse_poll_result_at(raw, now),
            Some(Ok(WebToken { access_token: "tok".into(), expires: now + DEFAULT_TOKEN_TTL_SECS, user_id: 77 }))
        );

        let no_exp_or_uid = r#"{"ok":true,"body":{"type":"okay","data":{"access_token":"tok"}}}"#;
        assert_eq!(
            parse_poll_result_at(no_exp_or_uid, now),
            Some(Ok(WebToken { access_token: "tok".into(), expires: now + DEFAULT_TOKEN_TTL_SECS, user_id: 0 }))
        );
    }

    #[test]
    fn parses_string_float_and_alternate_vk_fields() {
        let now = 1_794_790_000;
        let str_nums = r#"{"ok":true,"body":{"type":"okay","data":{"access_token":"tok","expires":"1794791234","user_id":"42"}}}"#;
        assert_eq!(
            parse_poll_result_at(str_nums, now),
            Some(Ok(WebToken { access_token: "tok".into(), expires: 1794791234, user_id: 42 }))
        );

        let float_and_alt = r#"{"ok":true,"body":{"type":"okay","data":{"token":"tok","expired_at":1794791234000.0,"uid":42.0}}}"#;
        assert_eq!(
            parse_poll_result_at(float_and_alt, now),
            Some(Ok(WebToken { access_token: "tok".into(), expires: 1794791234, user_id: 42 }))
        );

        let ttl_shape = r#"{"ok":true,"body":{"type":"okay","data":{"access_token":"tok","expires_in":1200,"user_id":42}}}"#;
        assert_eq!(
            parse_poll_result_at(ttl_shape, now),
            Some(Ok(WebToken { access_token: "tok".into(), expires: now + 1200, user_id: 42 }))
        );
    }

    #[test]
    fn parses_array_wrapped_and_top_level_array_responses() {
        let now = 1_794_790_000;
        let data_arr = r#"{"ok":true,"body":{"type":"okay","data":[{"access_token":"t1","expires":1794791000,"user_id":11},{"access_token":"t2","expires":1794792000,"user_id":22}]},"page_user_id":22}"#;
        assert_eq!(
            parse_poll_result_at(data_arr, now),
            Some(Ok(WebToken { access_token: "t2".into(), expires: 1794792000, user_id: 22 }))
        );

        let top_arr = r#"{"ok":true,"body":[{"access_token":"t1","expires":1794791000,"user_id":11}]}"#;
        assert_eq!(
            parse_poll_result_at(top_arr, now),
            Some(Ok(WebToken { access_token: "t1".into(), expires: 1794791000, user_id: 11 }))
        );

        let top_level_okay = r#"{"ok":true,"body":{"type":"okay","access_token":"t1","expires":1794791000,"user_id":11}}"#;
        assert_eq!(
            parse_poll_result_at(top_level_okay, now),
            Some(Ok(WebToken { access_token: "t1".into(), expires: 1794791000, user_id: 11 }))
        );

        let api_gw = r#"{"ok":true,"body":{"response":{"token":"t1","ttl":600,"user_id":11}}}"#;
        assert_eq!(
            parse_poll_result_at(api_gw, now),
            Some(Ok(WebToken { access_token: "t1".into(), expires: now + 600, user_id: 11 }))
        );
    }

    #[test]
    fn okay_with_empty_token_redacts_secrets_and_is_signed_out() {
        let raw = r#"{"ok":true,"body":{"type":"okay","data":{"access_token":"","secret":"do_not_leak"}}}"#;
        let err = parse_poll_result(raw).unwrap().unwrap_err();
        let dbg = format!("{err:?}");
        assert!(is_signed_out(&dbg));
        assert!(!dbg.contains("do_not_leak"), "redacted shape leaked secret: {dbg}");
        assert!(dbg.contains("access_token:str(0)"), "missing empty-string shape: {dbg}");
    }

    #[test]
    fn vk_asking_to_try_again_is_busy_not_signed_out() {
        // VK's own web client retries this one (it is its «too many requests» / failed check)
        let raw = r#"{"ok":true,"body":{"type":"error","error_info":"check result failure"}}"#;
        let r = parse_poll_result(raw);
        assert_eq!(r, Some(Err(SessionMsgError::Busy("check result failure".into()))));
        assert!(!is_signed_out(&format!("{:?}", SessionMsgError::Busy("check result failure".into()))));
        assert!(is_busy(&format!("{:?}", SessionMsgError::Busy("check result failure".into()))));
        assert!(!is_busy("timeout"));
    }

    #[test]
    fn a_token_the_page_already_holds_is_taken_as_it_is() {
        // vk.ru now hands its own pages a web token (window.vk.webToken); the script parks it like an answer
        let raw = r#"{"ok":true,"body":{"type":"okay","data":{"access_token":"tok","expires":1791268053,"user_id":42}},"from":"page"}"#;
        assert_eq!(parse_poll_result(raw), Some(Ok(WebToken { access_token: "tok".into(), expires: 1791268053, user_id: 42 })));
    }

    #[test]
    fn patience_is_soon_at_first_then_once_a_minute_for_good() {
        let waits: Vec<u64> = (0..6).map(|r| patience(r).as_secs()).collect();
        assert_eq!(waits, vec![15, 30, 30, 60, 60, 60]);
        assert_eq!(patience(500).as_secs(), 60);
    }

    #[test]
    fn rejected_refresh_means_signed_out() {
        assert!(is_signed_out(&format!("{:?}", SessionMsgError::Rejected("\"unauthorized\"".into()))));
    }

    #[test]
    fn transient_failures_do_not_sign_out() {
        assert!(!is_signed_out("timeout"));
        assert!(!is_signed_out(&format!("{:?}", SessionMsgError::Script("TypeError: Failed to fetch".into()))));
        assert!(!is_signed_out("eval timeout"));
    }

    #[test]
    fn gate_ignores_finished_without_started() {
        let mut g = PageLoadGate::default();
        assert!(!g.finished("https://vk.ru/robots.txt", Instant::now()));
    }

    #[test]
    fn gate_allows_a_genuine_load_once() {
        let mut g = PageLoadGate::default();
        let t0 = Instant::now();
        g.started("https://vk.ru/robots.txt");
        assert!(g.finished("https://vk.ru/robots.txt", t0));
        // WebView2's spurious Finished after a cancelled navigation:
        assert!(!g.finished("https://vk.ru/robots.txt", t0 + Duration::from_millis(50)));
    }

    #[test]
    fn gate_rate_limits_reloads_of_the_same_url() {
        let mut g = PageLoadGate::default();
        let t0 = Instant::now();
        g.started("https://vk.ru/feed");
        assert!(g.finished("https://vk.ru/feed", t0));
        g.started("https://vk.ru/feed");
        assert!(!g.finished("https://vk.ru/feed", t0 + Duration::from_secs(1)));
        g.started("https://vk.ru/feed");
        assert!(g.finished("https://vk.ru/feed", t0 + Duration::from_secs(5)));
    }

    #[test]
    fn gate_lets_a_different_url_through_immediately() {
        let mut g = PageLoadGate::default();
        let t0 = Instant::now();
        g.started("https://vk.ru/");
        assert!(g.finished("https://vk.ru/", t0));
        g.started("https://vk.ru/feed");
        assert!(g.finished("https://vk.ru/feed", t0 + Duration::from_millis(300)));
    }

    #[test]
    fn rejected_error_payloads_redact_urls_tokens_and_secrets() {
        let with_url = r#"{"ok":true,"body":{"type":"error","error_info":"https://vk.ru/auth?sid=secret123&hash=deadbeef"}}"#;
        let SessionMsgError::Rejected(msg) = parse_poll_result(with_url).unwrap().unwrap_err() else { panic!("expected Rejected") };
        assert!(!msg.contains("secret123") && !msg.contains("deadbeef") && !msg.contains("https://"), "leaked URL/params: {msg}");

        let with_token = r#"{"ok":true,"body":{"type":"error","error_info":"bad access_token vk1.a.SECRET_VALUE"}}"#;
        let SessionMsgError::Rejected(msg) = parse_poll_result(with_token).unwrap().unwrap_err() else { panic!("expected Rejected") };
        assert!(!msg.contains("SECRET_VALUE"), "leaked token: {msg}");

        let nested_obj = r#"{"ok":true,"body":{"type":"error","error":{"redirect_uri":"https://evil","secret":"s3cr3t"}}}"#;
        let SessionMsgError::Rejected(msg) = parse_poll_result(nested_obj).unwrap().unwrap_err() else { panic!("expected Rejected") };
        assert!(!msg.contains("s3cr3t") && !msg.contains("https://evil"), "leaked nested object: {msg}");

        let raw_body = r#"{"ok":true,"body":{"type":"other","access_token":"vk1.a.NEVER"}}"#;
        let SessionMsgError::Rejected(msg) = parse_poll_result(raw_body).unwrap().unwrap_err() else { panic!("expected Rejected") };
        assert!(!msg.contains("NEVER"), "leaked raw body: {msg}");

        let safe = r#"{"ok":true,"body":{"type":"error","error_info":"unauthorized"}}"#;
        assert_eq!(parse_poll_result(safe), Some(Err(SessionMsgError::Rejected("unauthorized".into()))));
    }

    #[test]
    fn session_state_epoch_invalidation_and_backoff() {
        let st = SessionState::new();
        let future = now_secs() + 3600;
        let e0 = st.epoch();
        let tok1 = WebToken { access_token: "tok_old".into(), expires: future, user_id: 10 };
        assert_eq!(st.store_token_if_epoch(e0, tok1), Some(false));
        assert_eq!(st.status().state, Phase::Ready);
        assert_eq!(st.status().user_id, Some(10));

        // Stale invalidation with non-matching token must not evict current token.
        st.invalidate_if_matches("tok_other");
        assert_eq!(st.valid_token(90).as_deref(), Some("tok_old"));

        // Matching invalidation clears only the matching token.
        st.invalidate_if_matches("tok_old");
        assert_eq!(st.valid_token(90), None);

        // Logout increments epoch and discards an in-flight refresh from the old epoch.
        let tok2 = WebToken { access_token: "tok_stale".into(), expires: future, user_id: 10 };
        st.begin_logout();
        assert!(st.is_logging_out());
        assert_eq!(st.status().state, Phase::None);
        assert_eq!(st.store_token_if_epoch(e0, tok2), None);
        assert_eq!(st.status().state, Phase::None);
        assert_eq!(st.valid_token(90), None);

        st.clear_logging_out();
        assert!(!st.is_logging_out());

        assert_eq!(poll_delay(0), Duration::from_millis(50));
        assert_eq!(poll_delay(1), Duration::from_millis(150));
        assert_eq!(poll_delay(2), Duration::from_millis(300));
        assert_eq!(poll_delay(10), Duration::from_millis(300));
        assert!(token_script("abc123").contains("delete window.__nocturne['abc123']"));
    }

    #[test]
    fn gate_reset_and_visible_bypass_handle_login_reloads_cleanly() {
        let mut g = PageLoadGate::default();
        let t0 = Instant::now();
        g.started("https://vk.ru/");
        assert!(g.finished_now("https://vk.ru/", t0, false));
        // Hidden reload within PAGE_RECHECK is throttled.
        g.started("https://vk.ru/");
        assert!(!g.finished_now("https://vk.ru/", t0 + Duration::from_secs(1), false));
        // Visible login window bypasses PAGE_RECHECK so login completion is never suppressed.
        g.started("https://vk.ru/");
        assert!(g.finished_now("https://vk.ru/", t0 + Duration::from_secs(1), true));
        // Spurious Finished without Started is still rejected even when visible.
        assert!(!g.finished_now("https://vk.ru/", t0 + Duration::from_secs(2), true));
        // Reset clears prior history.
        g.reset();
        g.started("https://vk.ru/");
        assert!(g.finished_now("https://vk.ru/", t0 + Duration::from_secs(2), false));
    }

    #[test]
    fn vk_url_helpers_support_both_vk_ru_and_vk_com_and_redirect_only_mobile() {
        assert!(is_vk_page(&Url::parse("https://vk.ru/feed").unwrap()));
        assert!(is_vk_page(&Url::parse("https://vk.com/feed").unwrap()));
        assert!(!is_vk_page(&Url::parse("https://m.vk.ru/audio").unwrap()));
        assert!(!is_vk_page(&Url::parse("https://vk.com.evil.test/").unwrap()));
        for ok in [
            "https://vk.ru/",
            "https://vk.com/feed",
            "https://www.vk.ru/",
            "https://id.vk.ru/auth",
            "https://id.vk.com/auth",
            "https://m.id.vk.ru/auth",
            "https://sso.vk.ru/login",
            "https://login.vk.ru/?act=web_token",
            "https://oauth.vk.com/authorize",
            "https://m.vk.ru/audio",
            "about:blank",
        ] {
            assert!(is_vk_allowed_navigation(&Url::parse(ok).unwrap()), "{ok}");
        }
        for bad in [
            "https://evil.example/login",
            "https://evilvk.ru/",
            "https://evilvk.com/",
            "https://vk.ru.evil.example/",
            "http://vk.ru/",
            "https://vk.ru:8443/",
            "https://user@vk.ru/",
            "javascript:alert(1)",
        ] {
            assert!(!is_vk_allowed_navigation(&Url::parse(bad).unwrap()), "{bad}");
        }
        assert!(is_valid_vk_token("vk1.a.valid_Token-123"));
        assert!(!is_valid_vk_token(""));
        assert!(!is_valid_vk_token("bad token with space"));
        assert!(!is_valid_vk_token("bad\ntoken"));
        assert!(!is_valid_vk_token(&"a".repeat(2049)));

        assert!(is_idle_url(&Url::parse(IDLE_URL).unwrap()));
        assert!(is_idle_url(&Url::parse(IDLE_URL_COM).unwrap()));
        assert!(!is_idle_url(&Url::parse("https://vk.com/feed").unwrap()));
        assert_eq!(idle_url_for(Some(&Url::parse("https://vk.com/feed").unwrap())), IDLE_URL_COM);
        assert_eq!(idle_url_for(Some(&Url::parse("https://vk.ru/feed").unwrap())), IDLE_URL);

        // Desktop vk.com must NOT redirect back to vk.ru (prevents infinite geo-redirect loop).
        assert_eq!(desktop_redirect_for_mobile(&Url::parse("https://vk.com/feed").unwrap(), true), None);
        assert_eq!(desktop_redirect_for_mobile(&Url::parse("https://vk.ru/feed").unwrap(), false), None);
        assert_eq!(desktop_redirect_for_mobile(&Url::parse("https://m.vk.ru/audio").unwrap(), true), Some(LOGIN_URL));
        assert_eq!(desktop_redirect_for_mobile(&Url::parse("https://m.vk.ru/audio").unwrap(), false), Some(IDLE_URL));
        assert_eq!(desktop_redirect_for_mobile(&Url::parse("https://m.vk.com/").unwrap(), true), Some(LOGIN_URL_COM));
        assert_eq!(desktop_redirect_for_mobile(&Url::parse("https://m.vk.com/").unwrap(), false), Some(IDLE_URL_COM));
        assert_eq!(desktop_redirect_for_mobile(&Url::parse("http://m.vk.com/").unwrap(), true), None);

        for auth in ["https://vk.ru/login", "https://vk.ru/join?from=x", "https://vk.com/restore", "https://vk.com/auth"] {
            assert!(is_vk_auth_path(&Url::parse(auth).unwrap()), "{auth}");
        }
        assert!(!is_vk_auth_path(&Url::parse("https://vk.ru/feed").unwrap()));

        assert!(is_webview_error_url(&Url::parse("chrome-error://chromewebdata/").unwrap()));
        assert!(is_webview_error_url(&Url::parse("about:neterror").unwrap()));
        assert!(!is_webview_error_url(&Url::parse("https://vk.ru/robots.txt").unwrap()));

        let script = token_script("n1");
        assert!(script.contains("https://login.vk.com"));
        assert!(script.contains("https://login.vk.ru"));

        let probe = login_probe_script();
        assert!(probe.contains(&WEB_APP_ID.to_string()));
        assert!(probe.contains("is_anonym"));
    }

    #[test]
    fn begin_login_supersedes_logout_and_mobile_redirect_is_throttled() {
        let st = SessionState::new();
        let logout_epoch = st.begin_logout();
        assert!(st.is_logout_still_active(logout_epoch));

        // User clicks login while session_logout is still sleeping: logout must stand down.
        let login_epoch = st.begin_login();
        assert_ne!(login_epoch, logout_epoch);
        assert!(!st.is_logout_still_active(logout_epoch));
        assert!(!st.is_logging_out());

        // Mobile redirect guard prevents rapid server-side redirect loops.
        let t0 = Instant::now();
        assert!(st.allow_mobile_redirect(t0));
        assert!(!st.allow_mobile_redirect(t0 + Duration::from_secs(2)));
        assert!(st.allow_mobile_redirect(t0 + MOBILE_REDIRECT_COOLDOWN));
    }

    #[test]
    fn closing_login_discards_its_in_flight_refresh_but_keeps_a_confirmed_session() {
        let state = SessionState::new();
        let first_attempt = state.begin_login();
        let token = || WebToken { access_token: "fixture".to_string(), expires: now_secs() + 300, user_id: 42 };

        assert!(state.cancel_login());
        assert_eq!(state.status().state, Phase::None);
        assert_eq!(state.store_token_if_epoch(first_attempt, token()), None);

        let second_attempt = state.begin_login();
        assert_eq!(state.store_token_if_epoch(second_attempt, token()), Some(false));
        assert!(!state.cancel_login());
        assert_eq!(state.status().state, Phase::Ready);
        assert_eq!(state.status().user_id, Some(42));
    }

    #[tokio::test]
    async fn state_transitions_wake_patient_and_offline_waiters() {
        let st = SessionState::new();
        let e0 = st.epoch();

        let p1 = st.cancel_patient.notified();
        let o1 = st.cancel_offline.notified();
        tokio::pin!(p1);
        tokio::pin!(o1);
        p1.as_mut().enable();
        o1.as_mut().enable();

        let tok = WebToken { access_token: "t".into(), expires: now_secs() + 600, user_id: 7 };
        assert_eq!(st.store_token_if_epoch(e0, tok), Some(false));
        tokio::time::timeout(Duration::from_millis(50), p1).await.expect("store_token must wake patient loop");
        tokio::time::timeout(Duration::from_millis(50), o1).await.expect("store_token must wake offline loop");

        let p2 = st.cancel_patient.notified();
        let o2 = st.cancel_offline.notified();
        tokio::pin!(p2);
        tokio::pin!(o2);
        p2.as_mut().enable();
        o2.as_mut().enable();

        assert!(st.set_signed_out_if_epoch(e0));
        tokio::time::timeout(Duration::from_millis(50), p2).await.expect("set_signed_out must wake patient loop");
        tokio::time::timeout(Duration::from_millis(50), o2).await.expect("set_signed_out must wake offline loop");
    }

    #[test]
    fn browser_grant_invalidation_keeps_refresh_token_and_logout_clears_it() {
        let st = SessionState::new();
        let grant = crate::vk_oauth::BrowserGrant {
            access_token: "vk2.access".into(),
            refresh_token: Some("vkr1.refresh".into()),
            device_id: "dev-1".into(),
            expires: now_secs() + 3600,
            user_id: 77,
        };
        let user = crate::vk_oauth::VkUserProfile {
            id: 77,
            name: "Иван".into(),
            photo: None,
        };
        st.commit_browser(grant, user.clone());
        let status = st.status();
        assert_eq!(status.state, Phase::Ready);
        assert_eq!(status.user_id, Some(77));
        assert!(status.browser);
        assert_eq!(status.user, Some(user));
        assert_eq!(st.valid_browser_token(90).as_deref(), Some("vk2.access"));

        // Invalidating the access token expires it for immediate refresh while keeping refresh_token.
        st.invalidate_if_matches("vk2.access");
        assert_eq!(st.valid_browser_token(90), None);
        assert_eq!(
            st.browser_grant().and_then(|g| g.refresh_token).as_deref(),
            Some("vkr1.refresh")
        );

        // Logout clears browser grant completely.
        st.begin_logout();
        assert_eq!(st.status().state, Phase::None);
        assert!(!st.status().browser);
        assert!(st.browser_grant().is_none());
    }

    #[test]
    fn browser_login_supersedes_pending_startup_and_aborting_exits_pending_cleanly() {
        let st = SessionState::new();
        let startup_epoch = st.epoch();
        assert_eq!(st.status().state, Phase::Pending);

        // Starting browser OAuth bumps epoch so a stale WebView2 refresh cannot race it.
        let browser_epoch = st.begin_browser_login();
        assert_ne!(browser_epoch, startup_epoch);
        let stale_web = WebToken { access_token: "web".into(), expires: now_secs() + 600, user_id: 1 };
        assert_eq!(st.store_token_if_epoch(startup_epoch, stale_web), None);

        // Aborting/cancelling browser OAuth from Pending moves to None (never stuck Pending).
        assert!(st.finish_browser_login_aborted(browser_epoch));
        assert_eq!(st.status().state, Phase::None);
        assert!(!st.finish_browser_login_aborted(browser_epoch));

        // A stale browser commit after logout/new attempt is rejected.
        let attempt_epoch = st.begin_browser_login();
        st.begin_logout();
        let grant = crate::vk_oauth::BrowserGrant {
            access_token: "vk2.late".into(),
            refresh_token: Some("vkr1.late".into()),
            device_id: "dev-late".into(),
            expires: now_secs() + 3600,
            user_id: 88,
        };
        let user = crate::vk_oauth::VkUserProfile {
            id: 88,
            name: "Late".into(),
            photo: None,
        };
        assert!(!st.commit_browser_if_epoch(attempt_epoch, grant, user));
        assert_eq!(st.status().state, Phase::None);
    }

    #[test]
    fn cookie_handoff_tracks_page_loads_isolates_background_loads_and_cleans_up_on_abort() {
        let st = SessionState::new();
        assert_eq!(st.page_started_seq(), 0);
        assert_eq!(st.record_page_load_started(), 1);
        assert_eq!(st.record_page_load_finished(), 1);
        assert!(st.has_navigation_finished_after(0));

        let handoff_epoch = st.begin_cookie_handoff();
        assert!(st.is_browser_managed());
        st.end_cookie_handoff(handoff_epoch);
        assert!(!st.is_browser_managed());
        assert!(st.finish_browser_login_aborted(handoff_epoch));
        assert_eq!(st.status().state, Phase::None);

        // Cancelling mid-handoff bumps epoch via abort_cookie_handoff so an in-flight refresh
        // cannot commit Phase::Ready after cancel.
        let active_epoch = st.begin_cookie_handoff();
        assert!(st.is_browser_managed());
        assert!(st.abort_cookie_handoff());
        assert!(!st.is_browser_managed());
        assert!(!st.abort_cookie_handoff());
        let late_tok = WebToken {
            access_token: "vk1.late".into(),
            expires: now_secs() + 3600,
            user_id: 99,
        };
        assert_eq!(st.store_token_if_epoch(active_epoch, late_tok), None);
        assert_eq!(st.status().state, Phase::None);
    }

    #[test]
    fn vk_cookie_idle_targets_selects_authenticated_tld_and_ignores_anonymous_remixlang() {
        let mk = |name: &str, domain: &str| crate::session_cookies::SessionCookie {
            cookie: cookie::Cookie::new(name.to_owned(), "v".to_owned()),
            domain: domain.to_owned(),
        };
        // VPN user: anonymous remixlang on .vk.ru + real remixnsid on .vk.com -> must pick vk.com!
        let vpn_cookies = vec![mk("remixlang", ".vk.ru"), mk("remixnsid", ".vk.com")];
        assert_eq!(vk_cookie_idle_targets(&vpn_cookies), (IDLE_URL_COM, None));

        // Both vk.ru and vk.com have auth cookies -> primary vk.ru with vk.com fallback.
        let both = vec![mk("remixnsid", ".vk.ru"), mk("p", "login.vk.com")];
        assert_eq!(vk_cookie_idle_targets(&both), (IDLE_URL, Some(IDLE_URL_COM)));

        // Standard vk.ru auth only -> vk.ru without fallback.
        let ru_only = vec![mk("remixnsid", ".vk.ru")];
        assert_eq!(vk_cookie_idle_targets(&ru_only), (IDLE_URL, None));
    }

    #[test]
    fn page_load_sequence_rejects_stale_startup_finish_and_in_flight_redirects() {
        let st = SessionState::new();
        assert_eq!(st.page_started_seq(), 0);
        assert!(!st.has_navigation_finished_after(0));

        // Spurious Finished without Started must not count.
        st.record_page_load_finished();
        assert!(!st.has_navigation_finished_after(0));

        // Slow startup load started before cookie handoff.
        assert_eq!(st.record_page_load_started(), 1);
        let started_before = st.page_started_seq();
        assert_eq!(started_before, 1);

        // Startup load finishes right after w.navigate(target_idle) is called.
        assert_eq!(st.record_page_load_finished(), 1);
        assert!(!st.has_navigation_finished_after(started_before));

        // Post-cookie navigation starts and completes.
        assert_eq!(st.record_page_load_started(), 2);
        assert!(!st.has_navigation_finished_after(started_before));
        assert_eq!(st.record_page_load_finished(), 2);
        assert!(st.has_navigation_finished_after(started_before));

        // Follow-up redirect in flight blocks until finished.
        assert_eq!(st.record_page_load_started(), 3);
        assert!(!st.has_navigation_finished_after(started_before));
        assert_eq!(st.record_page_load_finished(), 3);
        assert!(st.has_navigation_finished_after(started_before));
    }

    #[test]
    fn vk_logout_cleanup_scopes_cookies_and_storage_strictly_to_vk_origins() {
        for raw in [
            "https://vk.ru/",
            "https://login.vk.ru/",
            "https://id.vk.ru/",
            "https://m.vk.ru/",
            "https://oauth.vk.ru/",
            "https://vk.com/",
            "https://login.vk.com/",
            "https://id.vk.com/",
            "https://m.vk.com/",
            "https://oauth.vk.com/",
        ] {
            let parsed = Url::parse(raw).expect("valid VK cookie url");
            assert!(is_vk_storage_clearable(&parsed), "expected VK origin: {raw}");
        }
        assert!(crate::session_cookies::cookie_domain_matches("api.vk.com", VK_COOKIE_DOMAINS));
        assert!(crate::session_cookies::cookie_domain_matches("api.vk.ru", VK_COOKIE_DOMAINS));
        assert!(crate::session_cookies::cookie_domain_matches("vk.me", VK_COOKIE_DOMAINS));
        assert!(!crate::session_cookies::cookie_domain_matches("open.spotify.com", VK_COOKIE_DOMAINS));
        assert!(!crate::session_cookies::cookie_domain_matches("tauri.localhost", VK_COOKIE_DOMAINS));
        for foreign in [
            "about:blank",
            "http://tauri.localhost/",
            "tauri://localhost/",
            "https://open.spotify.com/",
            "https://soundcloud.com/",
            "https://www.youtube.com/",
        ] {
            let parsed = Url::parse(foreign).expect("valid url");
            assert!(!is_vk_storage_clearable(&parsed), "must never clear foreign origin: {foreign}");
        }
        // Guard against regressions back to ClearBrowsingDataAll on the shared main WebView2 profile.
        let src = include_str!("session.rs");
        let logout_fn = src
            .split("pub async fn session_logout")
            .nth(1)
            .and_then(|s| s.split("#[cfg(test)]").next())
            .expect("session_logout body");
        assert!(
            !logout_fn.contains("clear_webview_profile"),
            "session_logout must clear only VK cookies/storage, never ClearBrowsingDataAll"
        );
        assert!(
            logout_fn.contains("clear_for_domains"),
            "session_logout must wipe cookies across all VK subdomains via clear_for_domains"
        );
    }
}
