//! Custom `nocturne://` URI scheme registration and deep-link routing for browser OAuth returns.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;
use url::Url;

pub const SCHEME: &str = "nocturne";
pub const EV_AUTH_RETURNED: &str = "auth:returned";
pub const EV_APP_LINK: &str = "deep:link";
const MAX_URL_LEN: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum AuthService {
    Vk,
    SoundCloud,
    Spotify,
    YouTube,
}

impl AuthService {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Vk => "vk",
            Self::SoundCloud => "sc",
            Self::Spotify => "spotify",
            Self::YouTube => "youtube",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Vk => "VK",
            Self::SoundCloud => "SoundCloud",
            Self::Spotify => "Spotify",
            Self::YouTube => "YouTube",
        }
    }

    pub fn from_name(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "vk" => Some(Self::Vk),
            "sc" | "soundcloud" => Some(Self::SoundCloud),
            "spotify" => Some(Self::Spotify),
            "youtube" | "yt" => Some(Self::YouTube),
            _ => None,
        }
    }

    pub fn return_url(self) -> String {
        format!("{SCHEME}://auth/return?service={}", self.as_str())
    }

    pub fn callback_url(self) -> String {
        format!("{SCHEME}://auth/{}/callback", self.as_str())
    }
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AppDeepLink {
    Album { code: String },
    Link { code: String },
    Together { code: String },
}

#[derive(Debug, PartialEq)]
pub enum DeepLink {
    AuthReturn { service: Option<AuthService> },
    AuthCallback { service: AuthService, url: Url },
    App(AppDeepLink),
}

fn extract_clean_code(url: &Url) -> Option<String> {
    let pairs: Vec<(String, String)> = url
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if pairs.len() != 1 || pairs[0].0 != "code" {
        return None;
    }
    let code = pairs[0].1.trim();
    if code.len() < 8
        || code.len() > 64
        || !code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return None;
    }
    Some(code.to_string())
}

pub fn parse_url(raw: &str) -> Option<DeepLink> {
    if raw.chars().any(char::is_control) {
        return None;
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_URL_LEN {
        return None;
    }
    let url = Url::parse(trimmed).ok()?;
    if url.scheme() != SCHEME
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    let path = url.path().strip_suffix('/').unwrap_or(url.path());
    match host.as_str() {
        "auth" => match path {
            "/return" => {
                let service = url
                    .query_pairs()
                    .find(|(k, _)| k == "service")
                    .and_then(|(_, v)| AuthService::from_name(&v));
                Some(DeepLink::AuthReturn { service })
            }
            "/vk/callback" => Some(DeepLink::AuthCallback {
                service: AuthService::Vk,
                url,
            }),
            "/sc/callback" | "/soundcloud/callback" => Some(DeepLink::AuthCallback {
                service: AuthService::SoundCloud,
                url,
            }),
            "/spotify/callback" => Some(DeepLink::AuthCallback {
                service: AuthService::Spotify,
                url,
            }),
            _ => None,
        },
        "album" if path.is_empty() => extract_clean_code(&url).map(|code| DeepLink::App(AppDeepLink::Album { code })),
        "link" if path.is_empty() => extract_clean_code(&url).map(|code| DeepLink::App(AppDeepLink::Link { code })),
        "together" if path.is_empty() => extract_clean_code(&url).map(|code| DeepLink::App(AppDeepLink::Together { code })),
        _ => None,
    }
}

pub fn find_in_args(args: &[String]) -> Option<DeepLink> {
    args.iter().find_map(|arg| parse_url(arg))
}

fn is_valid_callback(service: AuthService, url: &Url, expected_state: &str) -> bool {
    match service {
        AuthService::Vk => crate::vk_oauth::is_valid_callback(url, expected_state),
        AuthService::SoundCloud => crate::sc::oauth::is_valid_callback(url, expected_state),
        AuthService::Spotify => crate::spotify::oauth::is_valid_callback(url, expected_state),
        AuthService::YouTube => false,
    }
}

#[derive(Default)]
struct ReturnBuffer {
    ready: bool,
    pending: Option<AuthService>,
}

#[derive(Default)]
struct AppLinkBuffer {
    ready: bool,
    pending: Option<AppDeepLink>,
}

struct Waiter {
    id: u64,
    expected_state: String,
    tx: oneshot::Sender<Url>,
}

pub struct DeepLinkGuard<'a> {
    app: &'a AppHandle,
    service: AuthService,
    id: u64,
}

impl<'a> DeepLinkGuard<'a> {
    pub fn new(app: &'a AppHandle, service: AuthService, id: u64) -> Self {
        Self { app, service, id }
    }
}

impl Drop for DeepLinkGuard<'_> {
    fn drop(&mut self) {
        self.app
            .state::<DeepLinkState>()
            .clear(self.service, self.id);
    }
}

pub struct DeepLinkState {
    next_id: AtomicU64,
    waiters: Mutex<HashMap<AuthService, Waiter>>,
    return_buf: Mutex<ReturnBuffer>,
    app_link_buf: Mutex<AppLinkBuffer>,
}

impl DeepLinkState {
    pub fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            waiters: Mutex::new(HashMap::new()),
            return_buf: Mutex::new(ReturnBuffer::default()),
            app_link_buf: Mutex::new(AppLinkBuffer::default()),
        }
    }

    pub fn arm(&self, service: AuthService, expected_state: String) -> (u64, oneshot::Receiver<Url>) {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        let mut waiters = self.waiters.lock().unwrap_or_else(|e| e.into_inner());
        waiters.insert(
            service,
            Waiter {
                id,
                expected_state,
                tx,
            },
        );
        (id, rx)
    }

    pub fn clear(&self, service: AuthService, id: u64) {
        let mut waiters = self.waiters.lock().unwrap_or_else(|e| e.into_inner());
        if waiters.get(&service).is_some_and(|w| w.id == id) {
            waiters.remove(&service);
        }
    }

    /// Delivers a callback URL only when an active attempt for `service` accepts the full
    /// service-specific callback payload (matching unique `state`, required provider fields,
    /// and valid non-conflicting `code` or `error`). Stale, foreign, or malformed callbacks
    /// leave the active waiter armed.
    pub fn deliver(&self, service: AuthService, url: Url) -> bool {
        let waiter = {
            let mut waiters = self.waiters.lock().unwrap_or_else(|e| e.into_inner());
            let matches = waiters
                .get(&service)
                .is_some_and(|w| is_valid_callback(service, &url, &w.expected_state));
            if !matches {
                return false;
            }
            waiters.remove(&service)
        };
        waiter.is_some_and(|w| w.tx.send(url).is_ok())
    }

    /// Buffers a cold-launch `auth:returned` target until the main window registers its listener,
    /// or returns `true` when the listener is already ready for immediate event emission.
    pub fn queue_or_emit_return(&self, service: Option<AuthService>) -> bool {
        let mut buf = self.return_buf.lock().unwrap_or_else(|e| e.into_inner());
        if buf.ready {
            true
        } else {
            if let Some(svc) = service {
                buf.pending = Some(svc);
            }
            false
        }
    }

    /// Marks the main window's `auth:returned` listener as ready and drains any cold-launch return.
    pub fn take_pending_return(&self) -> Option<AuthService> {
        let mut buf = self.return_buf.lock().unwrap_or_else(|e| e.into_inner());
        buf.ready = true;
        buf.pending.take()
    }

    pub fn queue_or_emit_app_link(&self, link: AppDeepLink) -> Option<AppDeepLink> {
        let mut buf = self.app_link_buf.lock().unwrap_or_else(|e| e.into_inner());
        if buf.ready {
            Some(link)
        } else {
            buf.pending = Some(link);
            None
        }
    }

    pub fn take_pending_app_link(&self) -> Option<AppDeepLink> {
        let mut buf = self.app_link_buf.lock().unwrap_or_else(|e| e.into_inner());
        buf.ready = true;
        buf.pending.take()
    }
}

/// Formats an executable path for the Windows Registry command value, removing any verbatim `\\?\`
/// prefix and rejecting paths that would break quoting.
pub(crate) fn format_registry_command(exe: &Path) -> Option<(String, String)> {
    let raw = exe.to_string_lossy();
    let cleaned = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_owned()
    } else {
        raw.into_owned()
    };
    if cleaned.is_empty()
        || cleaned.contains('"')
        || cleaned.contains('\0')
        || cleaned.chars().any(char::is_control)
    {
        return None;
    }
    Some((
        format!("\"{cleaned}\" \"%1\""),
        format!("\"{cleaned}\",0"),
    ))
}

#[cfg(windows)]
fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
pub(crate) unsafe fn set_reg_sz(
    subkey: &str,
    value_name: Option<&str>,
    data: &str,
) -> Result<(), String> {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    let subkey_w = to_wide(subkey);
    let mut hkey: HKEY = std::ptr::null_mut();
    let status = RegCreateKeyExW(
        HKEY_CURRENT_USER,
        subkey_w.as_ptr(),
        0,
        std::ptr::null(),
        REG_OPTION_NON_VOLATILE,
        KEY_WRITE,
        std::ptr::null(),
        &mut hkey,
        std::ptr::null_mut(),
    );
    if status != 0 {
        return Err(format!("RegCreateKeyExW({subkey}) failed: {status}"));
    }
    let name_w = value_name.map(to_wide);
    let data_w = to_wide(data);
    let byte_len = (data_w.len() * std::mem::size_of::<u16>()) as u32;
    let write_status = RegSetValueExW(
        hkey,
        name_w.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
        0,
        REG_SZ,
        data_w.as_ptr().cast(),
        byte_len,
    );
    RegCloseKey(hkey);
    if write_status != 0 {
        return Err(format!("RegSetValueExW({subkey}) failed: {write_status}"));
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) fn register_protocol_at(base: &str, exe: &Path) -> Result<(), String> {
    let (command, icon) =
        format_registry_command(exe).ok_or_else(|| "invalid executable path".to_string())?;
    unsafe {
        set_reg_sz(base, None, "URL:Alcyrel Protocol")?;
        set_reg_sz(base, Some("URL Protocol"), "")?;
        set_reg_sz(&format!(r"{base}\DefaultIcon"), None, &icon)?;
        set_reg_sz(&format!(r"{base}\shell\open\command"), None, &command)?;
    }
    Ok(())
}

/// Registers `nocturne://` in `HKCU\Software\Classes\nocturne` so system browsers can return
/// directly to Alcyrel without administrator privileges.
#[cfg(windows)]
pub fn register_protocol() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("current_exe failed: {e}"))?;
    let base = format!(r"Software\Classes\{SCHEME}");
    register_protocol_at(&base, &exe)
}

#[cfg(not(windows))]
pub fn register_protocol() -> Result<(), String> {
    Ok(())
}

fn emit_return_event(app: &AppHandle, service: Option<AuthService>) {
    if app.state::<DeepLinkState>().queue_or_emit_return(service) {
        let _ = app.emit_to(
            "main",
            EV_AUTH_RETURNED,
            json!({ "service": service.map(AuthService::as_str) }),
        );
    }
}

pub fn emit_returned(app: &AppHandle, service: AuthService) {
    emit_return_event(app, Some(service));
}

#[tauri::command]
pub fn deep_link_take_return(
    window: tauri::Webview,
    state: tauri::State<'_, DeepLinkState>,
) -> Option<&'static str> {
    if window.label() != "main" {
        return None;
    }
    state.take_pending_return().map(AuthService::as_str)
}

#[tauri::command]
pub fn deep_link_take_app_link(
    window: tauri::Webview,
    state: tauri::State<'_, DeepLinkState>,
) -> Option<AppDeepLink> {
    if window.label() != "main" {
        return None;
    }
    state.take_pending_app_link()
}

/// Handles arguments passed to a second instance (or cold launch) via `nocturne://` links.
/// Always brings the main window to the foreground.
pub fn handle_args(app: &AppHandle, args: &[String]) {
    crate::tray::show_main(app);
    let Some(link) = find_in_args(args) else {
        return;
    };
    match link {
        DeepLink::AuthReturn { service } => {
            crate::journal::write(
                "auth",
                &format!(
                    "deep link return ({})",
                    service.map_or("any", AuthService::as_str)
                ),
            );
            emit_return_event(app, service);
        }
        DeepLink::AuthCallback { service, url } => {
            crate::journal::write(
                "auth",
                &format!("deep link callback ({})", service.as_str()),
            );
            let delivered = app.state::<DeepLinkState>().deliver(service, url);
            if delivered {
                emit_returned(app, service);
            } else {
                crate::journal::write(
                    "auth",
                    &format!(
                        "deep link callback ignored: no matching {} attempt",
                        service.as_str()
                    ),
                );
            }
        }
        DeepLink::App(app_link) => {
            let kind = match &app_link {
                AppDeepLink::Album { .. } => "album",
                AppDeepLink::Link { .. } => "link",
                AppDeepLink::Together { .. } => "together",
            };
            crate::journal::write("app", &format!("deep link app ({kind})"));
            if let Some(to_emit) = app.state::<DeepLinkState>().queue_or_emit_app_link(app_link) {
                let _ = app.emit_to("main", EV_APP_LINK, to_emit);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_return_and_callback_deep_links_strictly() {
        assert_eq!(
            parse_url("nocturne://auth/return?service=vk"),
            Some(DeepLink::AuthReturn {
                service: Some(AuthService::Vk)
            })
        );
        assert_eq!(
            parse_url("nocturne://auth/return/?service=vk"),
            Some(DeepLink::AuthReturn {
                service: Some(AuthService::Vk)
            })
        );
        assert_eq!(
            parse_url("nocturne://auth/return?service=soundcloud"),
            Some(DeepLink::AuthReturn {
                service: Some(AuthService::SoundCloud)
            })
        );
        assert_eq!(
            parse_url("nocturne://auth/return?service=spotify"),
            Some(DeepLink::AuthReturn {
                service: Some(AuthService::Spotify)
            })
        );
        assert_eq!(
            parse_url("nocturne://auth/return"),
            Some(DeepLink::AuthReturn { service: None })
        );
        assert_eq!(
            parse_url("nocturne://AUTH/return?service=vk"),
            Some(DeepLink::AuthReturn {
                service: Some(AuthService::Vk)
            })
        );
        assert_eq!(
            parse_url("NOCTURNE://AuTh/return?service=spotify"),
            Some(DeepLink::AuthReturn {
                service: Some(AuthService::Spotify)
            })
        );

        match parse_url("nocturne://auth/vk/callback?code=abc&state=xyz&device_id=d1") {
            Some(DeepLink::AuthCallback { service, url }) => {
                assert_eq!(service, AuthService::Vk);
                assert_eq!(url.path(), "/vk/callback");
            }
            other => panic!("expected vk callback, got {other:?}"),
        }
        assert!(matches!(
            parse_url("NOCTURNE://Auth/vk/callback?code=abc&state=xyz&device_id=d1"),
            Some(DeepLink::AuthCallback {
                service: AuthService::Vk,
                ..
            })
        ));
        assert!(matches!(
            parse_url("nocturne://auth/vk/callback/?code=abc&state=xyz&device_id=d1"),
            Some(DeepLink::AuthCallback {
                service: AuthService::Vk,
                ..
            })
        ));
        assert!(matches!(
            parse_url("nocturne://auth/spotify/callback?code=1&state=2"),
            Some(DeepLink::AuthCallback {
                service: AuthService::Spotify,
                ..
            })
        ));
        assert!(matches!(
            parse_url("nocturne://auth/sc/callback?code=1&state=2"),
            Some(DeepLink::AuthCallback {
                service: AuthService::SoundCloud,
                ..
            })
        ));

        for invalid in [
            "",
            "https://auth/return?service=vk",
            "nocturne://other/return",
            "nocturne://auth/evil",
            "nocturne://auth/return//",
            "nocturne://user@auth/return",
            "nocturne://auth:8080/return",
            "nocturne://auth/return#frag",
            "nocturne://auth/return?service=vk\r\n",
            &format!("nocturne://auth/vk/callback?code={}", "a".repeat(MAX_URL_LEN)),
        ] {
            assert_eq!(parse_url(invalid), None, "{invalid}");
        }
    }

    #[test]
    fn finds_deep_link_among_command_line_arguments() {
        let args = vec![
            r"C:\Program Files\Alcyrel\alcyrel.exe".to_string(),
            "--some-flag".to_string(),
            "nocturne://auth/return?service=spotify".to_string(),
        ];
        assert_eq!(
            find_in_args(&args),
            Some(DeepLink::AuthReturn {
                service: Some(AuthService::Spotify)
            })
        );
    }

    #[tokio::test]
    async fn waiter_handoff_isolates_attempts_ignores_stale_states_and_supports_clear() {
        let state = DeepLinkState::new();
        let (id1, rx1) = state.arm(AuthService::Vk, "s1".into());
        let (id2, rx2) = state.arm(AuthService::Vk, "s2".into());
        // Clearing an obsolete attempt must not remove the newer waiter.
        state.clear(AuthService::Vk, id1);
        assert!(rx1.await.is_err());

        // Stale, duplicate, malformed, or incomplete callbacks must NOT consume the active waiter.
        for ignored in [
            "nocturne://auth/vk/callback?code=old&device_id=d1&state=s1",
            "nocturne://auth/vk/callback?code=c&device_id=d2&state=s2&state=s2",
            "nocturne://auth/vk/callback?state=s2",
            "nocturne://auth/vk/callback?code=&device_id=d2&state=s2",
            "nocturne://auth/vk/callback?code=c&state=s2",
            "nocturne://auth/vk/callback?code=c&device_id=&state=s2",
            "nocturne://auth/vk/callback?code=c&code=c2&device_id=d2&state=s2",
            "nocturne://auth/vk/callback?code=c&device_id=d1&device_id=d2&state=s2",
            "nocturne://auth/vk/callback?code=c&device_id=d2&error=access_denied&state=s2",
            "nocturne://auth/vk/callback?error=&state=s2",
            "nocturne://auth/vk/callback?error=%20&state=s2",
            "nocturne://auth/vk/callback?error=bad%0aerr&state=s2",
            "nocturne://auth/vk/callback?error=e1&error=e2&state=s2",
        ] {
            assert!(
                !state.deliver(AuthService::Vk, Url::parse(ignored).unwrap()),
                "must ignore {ignored}"
            );
        }

        let url = Url::parse("nocturne://auth/vk/callback?code=c&device_id=d2&state=s2").unwrap();
        assert!(state.deliver(AuthService::Vk, url.clone()));
        assert_eq!(rx2.await.unwrap(), url);
        // Delivering when no waiter is armed returns false.
        assert!(!state.deliver(AuthService::Vk, url));

        // Valid VK denial does not require device_id and still delivers cleanly.
        let (_vk_deny_id, vk_deny_rx) = state.arm(AuthService::Vk, "vk-deny".into());
        let deny_url =
            Url::parse("nocturne://auth/vk/callback?error=access_denied&state=vk-deny").unwrap();
        assert!(state.deliver(AuthService::Vk, deny_url.clone()));
        assert_eq!(vk_deny_rx.await.unwrap(), deny_url);

        // SoundCloud & Spotify waiters also ignore malformed callbacks with matching state.
        let (_sc_id, sc_rx) = state.arm(AuthService::SoundCloud, "sc-state".into());
        for ignored in [
            "nocturne://auth/sc/callback?code=a&code=b&state=sc-state",
            "nocturne://auth/sc/callback?code=a&error=access_denied&state=sc-state",
            "nocturne://auth/sc/callback?error=&state=sc-state",
            "nocturne://auth/sc/callback?error=%20&state=sc-state",
            "nocturne://auth/sc/callback?error=bad%0aerr&state=sc-state",
        ] {
            assert!(
                !state.deliver(AuthService::SoundCloud, Url::parse(ignored).unwrap()),
                "must ignore {ignored}"
            );
        }
        let sc_url = Url::parse("nocturne://auth/sc/callback?code=sc-ok&state=sc-state").unwrap();
        assert!(state.deliver(AuthService::SoundCloud, sc_url.clone()));
        assert_eq!(sc_rx.await.unwrap(), sc_url);

        let (_sp_id, sp_rx) = state.arm(AuthService::Spotify, "sp-state".into());
        for ignored in [
            "nocturne://auth/spotify/callback?code=a&code=b&state=sp-state",
            "nocturne://auth/spotify/callback?code=a&error=access_denied&state=sp-state",
            "nocturne://auth/spotify/callback?error=&state=sp-state",
            "nocturne://auth/spotify/callback?error=%20&state=sp-state",
            "nocturne://auth/spotify/callback?error=bad%0aerr&state=sp-state",
            "nocturne://auth/spotify/callback?code=bad%20space&state=sp-state",
        ] {
            assert!(
                !state.deliver(AuthService::Spotify, Url::parse(ignored).unwrap()),
                "must ignore {ignored}"
            );
        }
        let sp_url =
            Url::parse("nocturne://auth/spotify/callback?code=sp-ok&state=sp-state").unwrap();
        assert!(state.deliver(AuthService::Spotify, sp_url.clone()));
        assert_eq!(sp_rx.await.unwrap(), sp_url);

        let (id3, rx3) = state.arm(AuthService::Spotify, "s3".into());
        state.clear(AuthService::Spotify, id3);
        assert!(rx3.await.is_err());
        let _ = id2;
    }

    #[test]
    fn cold_launch_auth_return_is_buffered_until_listener_takes_it_then_emits_live() {
        let state = DeepLinkState::new();
        // Before frontend mounts, returns are buffered instead of emitted into the void.
        assert!(!state.queue_or_emit_return(Some(AuthService::Spotify)));
        // A generic return without a service must not clobber a known buffered service.
        assert!(!state.queue_or_emit_return(None));
        // A newer concrete return supersedes an older buffered one.
        assert!(!state.queue_or_emit_return(Some(AuthService::SoundCloud)));

        assert_eq!(state.take_pending_return(), Some(AuthService::SoundCloud));
        assert_eq!(state.take_pending_return(), None);

        // Once the listener has registered, subsequent returns emit live and are not buffered.
        assert!(state.queue_or_emit_return(Some(AuthService::Vk)));
        assert!(state.queue_or_emit_return(None));
        assert_eq!(state.take_pending_return(), None);
    }

    #[test]
    fn registry_command_formats_clean_paths_and_rejects_unsafe_ones() {
        assert_eq!(
            format_registry_command(Path::new(r"\\?\C:\Users\dev\alcyrel.exe")),
            Some((
                r#""C:\Users\dev\alcyrel.exe" "%1""#.to_string(),
                r#""C:\Users\dev\alcyrel.exe",0"#.to_string(),
            ))
        );
        assert_eq!(
            format_registry_command(Path::new(r"\\?\UNC\server\share\alcyrel.exe")),
            Some((
                r#""\\server\share\alcyrel.exe" "%1""#.to_string(),
                r#""\\server\share\alcyrel.exe",0"#.to_string(),
            ))
        );
        assert_eq!(format_registry_command(Path::new("")), None);
        assert_eq!(format_registry_command(Path::new(r#"C:\bad"path\app.exe"#)), None);
    }

    #[cfg(windows)]
    #[test]
    fn windows_registry_protocol_registration_round_trips_unicode_paths_and_cleans_up() {
        use windows_sys::Win32::System::Registry::{
            RegDeleteTreeW, RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ,
        };

        unsafe fn read_reg_sz(subkey: &str, value_name: Option<&str>) -> String {
            let subkey_w = to_wide(subkey);
            let name_w = value_name.map(to_wide);
            let mut byte_len: u32 = 0;
            let st1 = RegGetValueW(
                HKEY_CURRENT_USER,
                subkey_w.as_ptr(),
                name_w.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut byte_len,
            );
            assert_eq!(st1, 0, "RegGetValueW size query failed for {subkey}");
            let mut buf = vec![0u16; (byte_len as usize).div_ceil(2)];
            let st2 = RegGetValueW(
                HKEY_CURRENT_USER,
                subkey_w.as_ptr(),
                name_w.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buf.as_mut_ptr().cast(),
                &mut byte_len,
            );
            assert_eq!(st2, 0, "RegGetValueW read failed for {subkey}");
            let nul = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            String::from_utf16(&buf[..nul]).unwrap()
        }

        let base = format!(r"Software\Classes\nocturne-test-{}", uuid::Uuid::new_v4().simple());
        struct Cleanup(String);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let w = to_wide(&self.0);
                unsafe {
                    let _ = RegDeleteTreeW(HKEY_CURRENT_USER, w.as_ptr());
                }
            }
        }
        let _cleanup = Cleanup(base.clone());

        let fake_exe = Path::new(r"\\?\C:\Users\Тест User\Alcyrel\alcyrel.exe");
        register_protocol_at(&base, fake_exe).expect("register_protocol_at must succeed");

        unsafe {
            assert_eq!(read_reg_sz(&base, None), "URL:Alcyrel Protocol");
            assert_eq!(read_reg_sz(&base, Some("URL Protocol")), "");
            assert_eq!(
                read_reg_sz(&format!(r"{base}\DefaultIcon"), None),
                r#""C:\Users\Тест User\Alcyrel\alcyrel.exe",0"#
            );
            assert_eq!(
                read_reg_sz(&format!(r"{base}\shell\open\command"), None),
                r#""C:\Users\Тест User\Alcyrel\alcyrel.exe" "%1""#
            );
        }
    }

    #[test]
    fn parses_album_and_device_link_deep_links_strictly() {
        assert_eq!(
            parse_url("nocturne://album?code=K7QM-2XFD-9WRA-HT4C"),
            Some(DeepLink::App(AppDeepLink::Album {
                code: "K7QM-2XFD-9WRA-HT4C".into()
            }))
        );
        assert_eq!(
            parse_url("nocturne://album/?code=K7QM2XFD9WRAHT4C"),
            Some(DeepLink::App(AppDeepLink::Album {
                code: "K7QM2XFD9WRAHT4C".into()
            }))
        );
        assert_eq!(
            parse_url("nocturne://link?code=K7QM-2XFD-9WRA-HT4C"),
            Some(DeepLink::App(AppDeepLink::Link {
                code: "K7QM-2XFD-9WRA-HT4C".into()
            }))
        );
        assert_eq!(
            parse_url("nocturne://together?code=K7QM-2XFD-9WRA-HT4C"),
            Some(DeepLink::App(AppDeepLink::Together {
                code: "K7QM-2XFD-9WRA-HT4C".into()
            }))
        );
        assert_eq!(
            parse_url("nocturne://together/?code=K7QM2XFD9WRAHT4C"),
            Some(DeepLink::App(AppDeepLink::Together {
                code: "K7QM2XFD9WRAHT4C".into()
            }))
        );
        assert_eq!(parse_url("nocturne://album?code=short"), None);
        assert_eq!(parse_url("nocturne://together?code=short"), None);
        assert_eq!(parse_url("nocturne://link?code=K7QM-2XFD-9WRA-HT4C&x=1"), None);
        assert_eq!(parse_url("nocturne://together?code=K7QM-2XFD-9WRA-HT4C&x=1"), None);
        assert_eq!(parse_url("nocturne://album/extra?code=K7QM-2XFD-9WRA-HT4C"), None);
        assert_eq!(parse_url("nocturne://together/extra?code=K7QM-2XFD-9WRA-HT4C"), None);
        assert_eq!(parse_url("nocturne://album?code=bad<script>"), None);
        assert_eq!(parse_url("nocturne://together?code=bad<script>"), None);
    }
}
