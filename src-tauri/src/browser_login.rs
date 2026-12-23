//! Zero-setup isolated system-browser login for VK, Spotify, and SoundCloud.
//!
//! Launches a real installed Chromium-based browser (preferring the user's default Chromium
//! browser — Chrome, Edge, Yandex Browser, Brave, Vivaldi, or Opera — and falling back to
//! installed Chromium browsers) in a persistent Alcyrel-owned auth profile directory (`shared-<kind>`)
//! so Google / OAuth sessions stay signed in across platforms for 1-click sign-in. Never reads or
//! touches the user's personal browser profile, never requests non-service cookies, clears only
//! the target service's own cookies from the helper profile after handoff (so signing out in Alcyrel
//! never auto-logs back in), and terminates the helper browser process on completion or app exit.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use cookie::{time::OffsetDateTime, Cookie, SameSite};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};
use tokio::sync::{oneshot, watch};
use tokio_tungstenite::tungstenite::{protocol::WebSocketConfig, Message};
use url::Url;

use crate::deep_link::AuthService;
use crate::oauth_loopback::{self, ReleaseGuard};
use crate::session_cookies::SessionCookie;

#[cfg(windows)]
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

const PROFILE_ROOT_NAME: &str = "browser-login";
const LEGACY_PROFILE_ROOT_NAME: &str = "spotify-chrome-login";
const SHARED_PROFILE_PREFIX: &str = "shared-";
const ALL_SHARED_PROFILES: &[&str] = &[
    "shared-chrome",
    "shared-edge",
    "shared-yandex",
    "shared-brave",
    "shared-vivaldi",
    "shared-opera",
    "shared-chromium",
];
const ALL_AUTH_SERVICES: [AuthService; 3] = [
    AuthService::Vk,
    AuthService::Spotify,
    AuthService::SoundCloud,
];
const LOGIN_TIMEOUT: Duration = Duration::from_secs(600);
const STARTUP_WAIT_STEPS: usize = 150;
const FALLBACK_STARTUP_WAIT_STEPS: usize = 80;
const EARLY_EXIT_WAIT_TICKS: u8 = 15;
const STARTUP_STEP_DELAY: Duration = Duration::from_millis(100);
const POLL_INTERVAL: Duration = Duration::from_millis(650);
const SAME_FINGERPRINT_COOLDOWN: Duration = Duration::from_secs(4);
const CDP_TIMEOUT: Duration = Duration::from_secs(4);
const CDP_LIMIT: usize = 512 * 1024;
const MAX_COOKIES_PER_READ: usize = 250;
const MAX_COOKIE_LIFETIME_SECS: i64 = 10 * 365 * 86_400;
const MAX_SC_OAUTH_TOKEN_LEN: usize = 2048;

const NO_BROWSER_ERROR: &str = "Не найден установленный браузер на базе Chromium (Chrome, Edge, Яндекс Браузер, Brave, Vivaldi или Opera). Установите один из них или войдите в приложении.";
const LAUNCH_ERROR: &str = "Не удалось открыть окно браузера для входа. Попробуйте ещё раз или войдите в приложении.";
const TRANSPORT_ERROR: &str = "Окно входа в браузере не ответило. Закройте его и повторите вход.";
const TIMEOUT_ERROR: &str = "Время входа через браузер истекло. Попробуйте ещё раз.";

const VK_COOKIE_URLS: &[&str] = &[
    "https://vk.ru/",
    "https://login.vk.ru/",
    "https://id.vk.ru/",
    "https://vk.com/",
    "https://login.vk.com/",
    "https://id.vk.com/",
];

const SPOTIFY_COOKIE_URLS: &[&str] = &[
    "https://open.spotify.com/",
    "https://accounts.spotify.com/",
    "https://www.spotify.com/",
];

const SC_COOKIE_URLS: &[&str] = &[
    "https://soundcloud.com/",
    "https://secure.soundcloud.com/",
    "https://api-auth.soundcloud.com/",
];

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ValidatedCookies {
    pub cookies: Vec<SessionCookie>,
    pub sc_oauth_token: Option<String>,
    pub sc_refresh_token: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum HandoffOutcome {
    Authenticated,
    NeedLogin,
    Failed(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BrowserKind {
    Chrome,
    Edge,
    Yandex,
    Brave,
    Vivaldi,
    Opera,
    Chromium,
}

impl BrowserKind {
    fn label(self) -> &'static str {
        match self {
            Self::Chrome => "chrome",
            Self::Edge => "edge",
            Self::Yandex => "yandex",
            Self::Brave => "brave",
            Self::Vivaldi => "vivaldi",
            Self::Opera => "opera",
            Self::Chromium => "chromium",
        }
    }

    fn shared_profile_name(self) -> String {
        format!("{SHARED_PROFILE_PREFIX}{}", self.label())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProfileMode {
    /// Persistent `shared-<kind>` profile so Google/IdP sessions carry across VK/SC/Spotify.
    Persistent,
    /// Single-use UUID directory deleted on close (used by isolated cleanup tests).
    Ephemeral,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BrowserCandidate {
    pub kind: BrowserKind,
    pub exe: PathBuf,
}

fn login_url(service: AuthService) -> &'static str {
    match service {
        AuthService::Vk => "https://vk.ru/",
        AuthService::Spotify => {
            "https://accounts.spotify.com/login?continue=https%3A%2F%2Fopen.spotify.com%2F"
        }
        AuthService::SoundCloud => "https://soundcloud.com/signin",
        AuthService::YouTube => "https://www.youtube.com/",
    }
}

fn cookie_urls(service: AuthService) -> &'static [&'static str] {
    match service {
        AuthService::Vk => VK_COOKIE_URLS,
        AuthService::Spotify => SPOTIFY_COOKIE_URLS,
        AuthService::SoundCloud => SC_COOKIE_URLS,
        AuthService::YouTube => &["https://www.youtube.com/", "https://music.youtube.com/"],
    }
}

fn valid_prog_id(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return None;
    }
    trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        .then_some(trimmed)
}

/// Safely extracts an absolute local `.exe` path from a Windows `shell\open\command` string.
/// Rejects UNC paths, relative paths, control characters, and non-executable targets.
pub(crate) fn parse_command_exe(command: &str) -> Option<PathBuf> {
    let trimmed = command.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    let raw_exe = if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        rest[..end].trim()
    } else {
        let lower = trimmed.to_ascii_lowercase();
        let mut found = None;
        let mut search_from = 0usize;
        while let Some(rel) = lower[search_from..].find(".exe") {
            let end = search_from + rel + 4;
            let after = trimmed.as_bytes().get(end).copied();
            if after.is_none() || after.is_some_and(|b| b.is_ascii_whitespace()) {
                found = Some(trimmed[..end].trim());
                break;
            }
            search_from = end;
        }
        found?
    };

    if raw_exe.is_empty()
        || raw_exe.len() > 1024
        || raw_exe.contains('"')
        || raw_exe.starts_with(r"\\")
        || raw_exe.starts_with("//")
    {
        return None;
    }
    let bytes = raw_exe.as_bytes();
    if bytes.len() < 4 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' || !matches!(bytes[2], b'\\' | b'/') {
        return None;
    }
    if !raw_exe.to_ascii_lowercase().ends_with(".exe") {
        return None;
    }
    let path = PathBuf::from(raw_exe);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return None;
    }
    Some(path)
}

fn ancestor_contains_ascii(path: &Path, needle: &str) -> bool {
    let needle = needle.to_ascii_lowercase();
    path.ancestors().skip(1).any(|anc| {
        anc.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| name.to_ascii_lowercase().contains(&needle))
    })
}

/// Resolves an Opera `launcher.exe` wrapper path to its real `opera.exe` binary (sibling or latest
/// versioned subfolder) so we own the real Chromium browser process instead of a short-lived stub.
fn resolve_opera_exe(launcher: &Path) -> Option<PathBuf> {
    let dir = launcher.parent()?;
    let direct = dir.join("opera.exe");
    if direct.is_file() {
        return Some(direct);
    }
    let mut best: Option<(Vec<u64>, PathBuf)> = None;
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let sub = entry.path();
        if !sub.is_dir() {
            continue;
        }
        let Some(name) = sub.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let parts: Option<Vec<u64>> = name.split('.').map(|p| p.parse::<u64>().ok()).collect();
        let Some(ver) = parts.filter(|v| !v.is_empty()) else {
            continue;
        };
        let candidate = sub.join("opera.exe");
        if candidate.is_file() {
            let replace = best.as_ref().is_none_or(|(cur, _)| ver > *cur);
            if replace {
                best = Some((ver, candidate));
            }
        }
    }
    best.map(|(_, path)| path)
}

/// Matches a binary path strictly against known Chromium-based browsers that support
/// isolated `--user-data-dir` + `--remote-debugging-port=0`.
pub(crate) fn classify_browser_exe(path: &Path) -> Option<BrowserCandidate> {
    let file_name = path.file_name()?.to_str()?.to_ascii_lowercase();
    match file_name.as_str() {
        "chrome.exe" => Some(BrowserCandidate {
            kind: BrowserKind::Chrome,
            exe: path.to_path_buf(),
        }),
        "msedge.exe" => Some(BrowserCandidate {
            kind: BrowserKind::Edge,
            exe: path.to_path_buf(),
        }),
        "brave.exe" => Some(BrowserCandidate {
            kind: BrowserKind::Brave,
            exe: path.to_path_buf(),
        }),
        "vivaldi.exe" => Some(BrowserCandidate {
            kind: BrowserKind::Vivaldi,
            exe: path.to_path_buf(),
        }),
        "opera.exe" => Some(BrowserCandidate {
            kind: BrowserKind::Opera,
            exe: path.to_path_buf(),
        }),
        "chromium.exe" => Some(BrowserCandidate {
            kind: BrowserKind::Chromium,
            exe: path.to_path_buf(),
        }),
        "browser.exe" if ancestor_contains_ascii(path, "yandex") => Some(BrowserCandidate {
            kind: BrowserKind::Yandex,
            exe: path.to_path_buf(),
        }),
        "launcher.exe" if ancestor_contains_ascii(path, "opera") => {
            resolve_opera_exe(path).map(|exe| BrowserCandidate {
                kind: BrowserKind::Opera,
                exe,
            })
        }
        _ => None,
    }
}

#[cfg(windows)]
fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn read_reg_sz(
    root: windows_sys::Win32::System::Registry::HKEY,
    subkey: &str,
    value_name: Option<&str>,
) -> Option<String> {
    use windows_sys::Win32::System::Registry::{
        RegGetValueW, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
    };

    const FLAGS: u32 = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ;
    let subkey_w = to_wide(subkey);
    let name_w = value_name.map(to_wide);
    let mut byte_len: u32 = 0;
    let status = unsafe {
        RegGetValueW(
            root,
            subkey_w.as_ptr(),
            name_w.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
            FLAGS,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut byte_len,
        )
    };
    if status != 0 || byte_len == 0 || byte_len > 8192 {
        return None;
    }
    let mut buf = vec![0u16; (byte_len as usize).div_ceil(2)];
    let status = unsafe {
        RegGetValueW(
            root,
            subkey_w.as_ptr(),
            name_w.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
            FLAGS,
            std::ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut byte_len,
        )
    };
    if status != 0 {
        return None;
    }
    let nul = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16(&buf[..nul]).ok()
}

#[cfg(windows)]
fn detect_default_chromium_browser() -> Option<BrowserCandidate> {
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};

    let prog_id = read_reg_sz(
        HKEY_CURRENT_USER,
        r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoiceLatest\ProgId",
        Some("ProgId"),
    )
    .or_else(|| {
        read_reg_sz(
            HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice",
            Some("ProgId"),
        )
    })?;
    let prog_id = valid_prog_id(&prog_id)?;
    let cmd_key = format!(r"Software\Classes\{prog_id}\shell\open\command");
    let cmd = read_reg_sz(HKEY_CURRENT_USER, &cmd_key, None)
        .or_else(|| read_reg_sz(HKEY_LOCAL_MACHINE, &cmd_key, None))?;
    let exe = parse_command_exe(&cmd)?;
    let candidate = classify_browser_exe(&exe)?;
    candidate.exe.is_file().then_some(candidate)
}

#[cfg(windows)]
pub(crate) fn detect_chromium_browsers() -> Vec<BrowserCandidate> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    let mut push_if_valid = |candidate: BrowserCandidate| {
        if !candidate.exe.is_file() {
            return;
        }
        let key = candidate
            .exe
            .canonicalize()
            .unwrap_or_else(|_| candidate.exe.clone())
            .to_string_lossy()
            .to_ascii_lowercase();
        if seen.insert(key) {
            out.push(candidate);
        }
    };

    if let Some(default) = detect_default_chromium_browser() {
        push_if_valid(default);
    }

    let roots: Vec<PathBuf> = ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .collect();

    const FALLBACKS: &[(BrowserKind, &str)] = &[
        (BrowserKind::Chrome, r"Google\Chrome\Application\chrome.exe"),
        (BrowserKind::Edge, r"Microsoft\Edge\Application\msedge.exe"),
        (BrowserKind::Yandex, r"Yandex\YandexBrowser\Application\browser.exe"),
        (BrowserKind::Brave, r"BraveSoftware\Brave-Browser\Application\brave.exe"),
        (BrowserKind::Vivaldi, r"Vivaldi\Application\vivaldi.exe"),
        (BrowserKind::Opera, r"Programs\Opera\opera.exe"),
        (BrowserKind::Opera, r"Programs\Opera\launcher.exe"),
        (BrowserKind::Opera, r"Opera\opera.exe"),
        (BrowserKind::Opera, r"Opera\launcher.exe"),
        (BrowserKind::Opera, r"Programs\Opera GX\opera.exe"),
        (BrowserKind::Opera, r"Programs\Opera GX\launcher.exe"),
        (BrowserKind::Opera, r"Opera GX\opera.exe"),
        (BrowserKind::Opera, r"Opera GX\launcher.exe"),
    ];

    for &(kind, rel) in FALLBACKS {
        for base in &roots {
            let exe = base.join(rel);
            if !exe.is_file() {
                continue;
            }
            if let Some(candidate) = classify_browser_exe(&exe) {
                push_if_valid(candidate);
            } else {
                push_if_valid(BrowserCandidate { kind, exe });
            }
        }
    }

    out
}

#[cfg(not(windows))]
pub(crate) fn detect_chromium_browsers() -> Vec<BrowserCandidate> {
    Vec::new()
}

/// Strips Windows `\\?\` verbatim prefixes so Chromium forks (Opera, Yandex, Edge, Chrome)
/// receive a standard local path in `--user-data-dir=...`.
pub(crate) fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{unc}"))
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

fn remove_dir_with_retries_max(target: &Path, max_attempts: usize) -> bool {
    let attempts = max_attempts.max(1);
    for attempt in 0..attempts {
        if std::fs::remove_dir_all(target).is_ok() || !target.exists() {
            return true;
        }
        if attempt + 1 < attempts {
            let wait_ms = if attempt < 5 { 60 } else { 120 };
            std::thread::sleep(Duration::from_millis(wait_ms));
        }
    }
    !target.exists()
}

fn remove_dir_with_retries(target: &Path) -> bool {
    remove_dir_with_retries_max(target, 15)
}

fn remove_profile_with_retries(root: &Path, profile: &Path, max_attempts: usize) {
    let Ok(meta) = std::fs::symlink_metadata(profile) else {
        return;
    };
    if meta.file_type().is_symlink() {
        return;
    }
    let Ok(root_canon) = root.canonicalize() else {
        return;
    };
    let Ok(profile_canon) = profile.canonicalize() else {
        return;
    };
    if profile_canon.parent() != Some(root_canon.as_path()) {
        return;
    }
    let valid_uuid = profile_canon
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| uuid::Uuid::parse_str(name).is_ok());
    if !valid_uuid {
        return;
    }
    let _ = remove_dir_with_retries_max(&profile_canon, max_attempts);
}

fn remove_profile(root: &Path, profile: &Path) {
    remove_profile_with_retries(root, profile, 15);
}

#[cfg(test)]
pub(crate) fn has_saved_profiles(root: &Path) -> bool {
    let Ok(root_canon) = root.canonicalize() else {
        return false;
    };
    ALL_SHARED_PROFILES.iter().any(|name| {
        let dir = root_canon.join(name);
        std::fs::symlink_metadata(&dir)
            .ok()
            .is_some_and(|m| m.is_dir() && !m.file_type().is_symlink())
    })
}

pub(crate) fn remove_shared_profiles(root: &Path) -> Result<usize, String> {
    if !root.exists() {
        return Ok(0);
    }
    let root_canon = root
        .canonicalize()
        .map_err(|_| "Не удалось открыть каталог профиля браузера.".to_owned())?;
    let mut removed = 0usize;
    for &name in ALL_SHARED_PROFILES {
        let candidate = root_canon.join(name);
        let Ok(meta) = std::fs::symlink_metadata(&candidate) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let Ok(canon) = candidate.canonicalize() else {
            continue;
        };
        if canon.parent() != Some(root_canon.as_path()) {
            continue;
        }
        if !remove_dir_with_retries(&canon) {
            return Err("Не удалось очистить профиль браузера — закройте окно входа и повторите попытку.".into());
        }
        removed += 1;
    }
    Ok(removed)
}

pub(crate) fn cleanup_orphans(root: &Path, active_profiles: &HashSet<String>) {
    let Ok(root_canon) = root.canonicalize() else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(&root_canon) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            if active_profiles.contains(name) {
                continue;
            }
        }
        remove_profile(&root_canon, &path);
    }
}

pub fn init_in_background(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(base) = app.path().app_local_data_dir() else {
            return;
        };
        let active = app.state::<BrowserLoginState>().active_profile_names();
        cleanup_orphans(&base.join(PROFILE_ROOT_NAME), &active);
        cleanup_orphans(&base.join(LEGACY_PROFILE_ROOT_NAME), &HashSet::new());
    });
}

fn opaque_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

pub(crate) fn parse_devtools_active_port(text: &str) -> Result<Url, String> {
    let error = || TRANSPORT_ERROR.to_owned();
    if text.len() > 200 {
        return Err(error());
    }
    let mut lines = text.lines();
    let port: u16 = lines
        .next()
        .ok_or_else(error)?
        .trim()
        .parse()
        .map_err(|_| error())?;
    let path = lines.next().ok_or_else(error)?.trim();
    if port < 1024
        || lines.next().is_some_and(|extra| !extra.trim().is_empty())
        || !path.strip_prefix("/devtools/browser/").is_some_and(opaque_id)
    {
        return Err(error());
    }
    Url::parse(&format!("ws://127.0.0.1:{port}{path}")).map_err(|_| error())
}

pub(crate) fn validate_page_socket(raw: &str, port: u16) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|_| TRANSPORT_ERROR.to_owned())?;
    if url.scheme() != "ws"
        || url.host_str() != Some("127.0.0.1")
        || url.port() != Some(port)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().strip_prefix("/devtools/page/").is_some_and(opaque_id)
    {
        return Err(TRANSPORT_ERROR.into());
    }
    Ok(url)
}

fn clean_https_page_url(page: &Value) -> Option<Url> {
    if page["type"].as_str() != Some("page") {
        return None;
    }
    let url = Url::parse(page["url"].as_str()?).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port_or_known_default() != Some(443)
    {
        return None;
    }
    Some(url)
}

fn is_vk_transitional_path(path: &str) -> bool {
    path == "/"
        || path.starts_with("/login")
        || path.starts_with("/join")
        || path.starts_with("/restore")
        || path.starts_with("/auth")
        || path.starts_with("/challenge")
        || path == "/al_login.php"
}

/// Selects the best ready service page from Chromium `/json/list` targets.
/// Never selects third-party OAuth pages (Google, Apple, Facebook, VK ID) so we wait cleanly
/// until login completes and redirects back to the music service itself.
pub(crate) fn select_service_page(service: AuthService, pages: &[Value]) -> Option<&Value> {
    match service {
        AuthService::Vk => {
            let matches_host = |page: &&Value, hosts: &[&str], non_transitional_only: bool| {
                clean_https_page_url(page).is_some_and(|url| {
                    url.host_str().is_some_and(|h| hosts.contains(&h))
                        && (!non_transitional_only || !is_vk_transitional_path(url.path()))
                })
            };
            pages
                .iter()
                .find(|p| matches_host(p, &["vk.ru", "vk.com"], true))
                .or_else(|| pages.iter().find(|p| matches_host(p, &["vk.ru", "vk.com"], false)))
                .or_else(|| {
                    pages
                        .iter()
                        .find(|p| matches_host(p, &["m.vk.ru", "m.vk.com"], false))
                })
        }
        AuthService::Spotify => {
            let is_open = |page: &&Value| {
                clean_https_page_url(page)
                    .is_some_and(|url| url.host_str() == Some("open.spotify.com"))
            };
            let is_www = |page: &&Value| {
                clean_https_page_url(page).is_some_and(|url| {
                    url.host_str() == Some("www.spotify.com")
                        && !url.path().contains("why-not-available")
                })
            };
            let is_accounts_status = |page: &&Value| {
                clean_https_page_url(page).is_some_and(|url| {
                    url.host_str() == Some("accounts.spotify.com")
                        && url.path().ends_with("/status")
                })
            };
            pages
                .iter()
                .find(is_open)
                .or_else(|| pages.iter().find(is_www))
                .or_else(|| pages.iter().find(is_accounts_status))
        }
        AuthService::SoundCloud => {
            let is_sc_post_signin = |page: &&Value| {
                clean_https_page_url(page).is_some_and(|url| {
                    url.host_str() == Some("soundcloud.com")
                        && !url.path().starts_with("/signin")
                })
            };
            let is_sc_any_non_callback = |page: &&Value| {
                clean_https_page_url(page).is_some_and(|url| {
                    url.host_str() == Some("soundcloud.com") && url.path() != "/signin/callback"
                })
            };
            pages
                .iter()
                .find(is_sc_post_signin)
                .or_else(|| pages.iter().find(is_sc_any_non_callback))
        }
        AuthService::YouTube => pages.iter().find(|page| {
            clean_https_page_url(page).is_some_and(|url| {
                matches!(
                    url.host_str(),
                    Some("www.youtube.com" | "youtube.com" | "music.youtube.com")
                )
            })
        }),
    }
}

fn allowed_bare_domain(service: AuthService, bare: &str) -> bool {
    match service {
        AuthService::Vk => matches!(
            bare,
            "vk.ru" | "login.vk.ru" | "id.vk.ru" | "vk.com" | "login.vk.com" | "id.vk.com"
        ),
        AuthService::Spotify => matches!(
            bare,
            "spotify.com" | "open.spotify.com" | "accounts.spotify.com" | "www.spotify.com"
        ),
        AuthService::SoundCloud => matches!(
            bare,
            "soundcloud.com"
                | "www.soundcloud.com"
                | "secure.soundcloud.com"
                | "api-auth.soundcloud.com"
        ),
        AuthService::YouTube => matches!(
            bare,
            "youtube.com" | "www.youtube.com" | "music.youtube.com" | "m.youtube.com"
        ),
    }
}

fn valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 256
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

fn valid_cookie_value(val: &str) -> bool {
    !val.is_empty()
        && val.len() <= 8192
        && val != "DELETED"
        && val.bytes().all(|b| (33..=126).contains(&b) && b != b';')
}

fn valid_cookie_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 1024
        && path.bytes().all(|b| (33..=126).contains(&b) && b != b';')
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Validates and converts a single CDP `Network.Cookie` JSON object into a `SessionCookie`,
/// preserving leading-dot domain scope vs host-only scope for WebView2.
pub(crate) fn parse_cdp_cookie(
    service: AuthService,
    value: &Value,
    now: i64,
) -> Option<SessionCookie> {
    let name = value["name"].as_str()?;
    let content = value["value"].as_str()?;
    let raw_domain = value["domain"].as_str()?.trim();
    let path = value["path"].as_str().unwrap_or("/");
    if !valid_cookie_name(name) || !valid_cookie_value(content) || !valid_cookie_path(path) {
        return None;
    }

    let is_domain_cookie = raw_domain.starts_with('.');
    let bare = raw_domain.trim_start_matches('.').to_ascii_lowercase();
    if !allowed_bare_domain(service, &bare) {
        return None;
    }

    let secure = value["secure"].as_bool().unwrap_or(false);
    let http_only = value["httpOnly"].as_bool().unwrap_or(false);

    if name.starts_with("__Host-") && (!secure || is_domain_cookie || path != "/") {
        return None;
    }
    if name.starts_with("__Secure-") && !secure {
        return None;
    }
    if service == AuthService::Spotify && name == "sp_dc" && (!secure || !http_only) {
        return None;
    }

    let domain = if is_domain_cookie {
        format!(".{bare}")
    } else {
        bare
    };

    let mut cookie = Cookie::new(name.to_owned(), content.to_owned());
    cookie.set_domain(domain.clone());
    cookie.set_path(path.to_owned());
    cookie.set_secure(secure);
    cookie.set_http_only(http_only);

    if let Some(site) = value["sameSite"].as_str() {
        match site.trim().to_ascii_lowercase().as_str() {
            "strict" => cookie.set_same_site(SameSite::Strict),
            "lax" => cookie.set_same_site(SameSite::Lax),
            "none" | "no_restriction" if secure => cookie.set_same_site(SameSite::None),
            _ => {}
        }
    }

    let explicit_session = value["session"].as_bool().unwrap_or(false);
    let expires_opt = value["expires"].as_f64();
    let is_session = explicit_session || expires_opt.is_some_and(|e| e < 0.0);
    if !is_session {
        let expires = expires_opt?;
        if !expires.is_finite() || expires <= now as f64 {
            return None;
        }
        let clamped = (expires.trunc() as i64).min(now.saturating_add(MAX_COOKIE_LIFETIME_SECS));
        cookie.set_expires(OffsetDateTime::from_unix_timestamp(clamped).ok()?);
    }

    Some(SessionCookie { cookie, domain })
}

fn extract_sc_cookie_token(cookies: &[SessionCookie], name: &str) -> Option<String> {
    let normalize = |c: &SessionCookie| -> Option<String> {
        if c.cookie.name() != name {
            return None;
        }
        let cleaned = c.cookie.value().trim().trim_matches('"');
        ((1..=MAX_SC_OAUTH_TOKEN_LEN).contains(&cleaned.len())
            && cleaned != "DELETED"
            && cleaned.bytes().all(|b| b.is_ascii_graphic()))
        .then(|| cleaned.to_owned())
    };
    cookies
        .iter()
        .find_map(|c| {
            matches!(
                c.domain.as_str(),
                ".soundcloud.com" | "soundcloud.com" | "www.soundcloud.com"
            )
            .then(|| normalize(c))
            .flatten()
        })
        .or_else(|| cookies.iter().find_map(normalize))
}

pub(crate) fn validate_service_cookies(
    service: AuthService,
    raw: &[Value],
    now: i64,
) -> Option<ValidatedCookies> {
    if raw.is_empty() || raw.len() > MAX_COOKIES_PER_READ {
        return None;
    }
    let cookies: Vec<SessionCookie> = raw
        .iter()
        .filter_map(|item| parse_cdp_cookie(service, item, now))
        .collect();
    if cookies.is_empty() {
        return None;
    }
    match service {
        AuthService::Vk => {
            let has_auth = cookies
                .iter()
                .any(|c| matches!(c.cookie.name(), "remixnsid" | "remixsid" | "p"));
            has_auth.then_some(ValidatedCookies {
                cookies,
                sc_oauth_token: None,
                sc_refresh_token: None,
            })
        }
        AuthService::Spotify => {
            let has_sp_dc = cookies.iter().any(|c| c.cookie.name() == "sp_dc");
            has_sp_dc.then_some(ValidatedCookies {
                cookies,
                sc_oauth_token: None,
                sc_refresh_token: None,
            })
        }
        AuthService::SoundCloud => {
            let sc_oauth_token = extract_sc_cookie_token(&cookies, "oauth_token");
            let sc_refresh_token = extract_sc_cookie_token(&cookies, "oauth_refresh_token");
            sc_oauth_token.as_ref()?;
            Some(ValidatedCookies {
                cookies,
                sc_oauth_token,
                sc_refresh_token,
            })
        }
        AuthService::YouTube => {
            let has_sapisid = cookies.iter().any(|c| {
                matches!(
                    c.cookie.name(),
                    "SAPISID" | "__Secure-3PAPISID" | "__Secure-1PAPISID"
                )
            });
            has_sapisid.then_some(ValidatedCookies {
                cookies,
                sc_oauth_token: None,
                sc_refresh_token: None,
            })
        }
    }
}

/// Validates SoundCloud cookies collected by the Alcyrel bridge extension.
/// Accepts `oauth_token`, `oauth_refresh_token`, or `secure.soundcloud.com` / `api-auth.soundcloud.com`
/// session cookies so `sc::login::apply_extension_cookies` can refresh an expired access token or
/// mint a fresh one via silent PKCE when the SoundCloud web session is still signed in.
pub(crate) fn validate_sc_extension_cookies(raw: &[Value], now: i64) -> Option<ValidatedCookies> {
    if raw.is_empty() || raw.len() > MAX_COOKIES_PER_READ {
        return None;
    }
    let cookies: Vec<SessionCookie> = raw
        .iter()
        .filter_map(|item| parse_cdp_cookie(AuthService::SoundCloud, item, now))
        .collect();
    if cookies.is_empty() {
        return None;
    }
    let sc_oauth_token = extract_sc_cookie_token(&cookies, "oauth_token");
    let sc_refresh_token = extract_sc_cookie_token(&cookies, "oauth_refresh_token");
    let has_sc_domain = cookies
        .iter()
        .any(|c| c.domain.ends_with("soundcloud.com"));
    has_sc_domain.then_some(ValidatedCookies {
        cookies,
        sc_oauth_token,
        sc_refresh_token,
    })
}

fn cookie_fingerprint(validated: &ValidatedCookies) -> [u8; 32] {
    let mut parts: Vec<(&str, &str, &str, &str)> = validated
        .cookies
        .iter()
        .map(|c| {
            (
                c.domain.as_str(),
                c.cookie.path().unwrap_or("/"),
                c.cookie.name(),
                c.cookie.value(),
            )
        })
        .collect();
    parts.sort_unstable();
    let mut hasher = Sha256::new();
    for (domain, path, name, value) in parts {
        hasher.update(domain.as_bytes());
        hasher.update([0]);
        hasher.update(path.as_bytes());
        hasher.update([0]);
        hasher.update(name.as_bytes());
        hasher.update([0]);
        hasher.update(value.as_bytes());
        hasher.update([1]);
    }
    hasher.finalize().into()
}

async fn cdp(url: &Url, method: &str, params: Value) -> Result<Value, String> {
    if url.scheme() != "ws" || url.host_str() != Some("127.0.0.1") {
        return Err(TRANSPORT_ERROR.into());
    }
    tokio::time::timeout(CDP_TIMEOUT, async {
        let config = WebSocketConfig::default()
            .max_message_size(Some(CDP_LIMIT))
            .max_frame_size(Some(CDP_LIMIT));
        let (mut socket, _) =
            tokio_tungstenite::connect_async_with_config(url.as_str(), Some(config), false)
                .await
                .map_err(|_| TRANSPORT_ERROR)?;
        socket
            .send(Message::Text(
                json!({ "id": 1, "method": method, "params": params })
                    .to_string()
                    .into(),
            ))
            .await
            .map_err(|_| TRANSPORT_ERROR)?;
        for _ in 0..32 {
            let Some(message) = socket.next().await else {
                break;
            };
            match message.map_err(|_| TRANSPORT_ERROR)? {
                Message::Text(text) => {
                    let reply: Value = serde_json::from_str(&text).map_err(|_| TRANSPORT_ERROR)?;
                    if reply["id"] == 1 {
                        if reply.get("error").is_some() {
                            return Err(TRANSPORT_ERROR.to_owned());
                        }
                        let _ = socket.close(None).await;
                        return Ok(reply["result"].clone());
                    }
                }
                Message::Close(_) if method == "Browser.close" => return Ok(Value::Null),
                _ => {}
            }
        }
        Err(TRANSPORT_ERROR.to_owned())
    })
    .await
    .map_err(|_| TRANSPORT_ERROR.to_owned())?
}

async fn fetch_pages(client: &reqwest::Client, port: u16) -> Result<Vec<Value>, String> {
    let mut response = client
        .get(format!("http://127.0.0.1:{port}/json/list"))
        .send()
        .await
        .map_err(|_| TRANSPORT_ERROR)?;
    if !response.status().is_success() {
        return Err(TRANSPORT_ERROR.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| TRANSPORT_ERROR)? {
        if bytes.len() + chunk.len() > CDP_LIMIT {
            return Err(TRANSPORT_ERROR.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| TRANSPORT_ERROR.to_owned())
}

async fn fetch_service_cookies(
    service: AuthService,
    page: &Value,
    port: u16,
) -> Result<Option<ValidatedCookies>, String> {
    let raw_ws = page["webSocketDebuggerUrl"]
        .as_str()
        .ok_or(TRANSPORT_ERROR)?;
    let socket = validate_page_socket(raw_ws, port)?;
    // Restrict the CDP request itself, not just the output: cookies from Google/Apple/Facebook
    // or any unrelated site are never requested from Chromium.
    let reply = cdp(
        &socket,
        "Network.getCookies",
        json!({ "urls": cookie_urls(service) }),
    )
    .await?;
    let list = reply["cookies"]
        .as_array()
        .filter(|list| list.len() <= MAX_COOKIES_PER_READ)
        .ok_or(TRANSPORT_ERROR)?;
    Ok(validate_service_cookies(service, list, now_secs()))
}

/// Clears ONLY `service`'s own domain cookies inside the helper Chromium profile right after
/// session handoff so Google/Apple/Facebook sessions stay signed in for 1-click reuse across
/// platforms while signing out of `service` in Alcyrel never auto-logs back into the old account.
async fn clear_service_cookies(
    service: AuthService,
    client: &reqwest::Client,
    port: u16,
) {
    let Ok(pages) = fetch_pages(client, port).await else {
        return;
    };
    let Some(page) = select_service_page(service, &pages)
        .or_else(|| pages.iter().find(|p| p["type"].as_str() == Some("page")))
    else {
        return;
    };
    let Some(raw_ws) = page["webSocketDebuggerUrl"].as_str() else {
        return;
    };
    let Ok(url) = validate_page_socket(raw_ws, port) else {
        return;
    };
    let _ = tokio::time::timeout(CDP_TIMEOUT, async {
        let config = WebSocketConfig::default()
            .max_message_size(Some(CDP_LIMIT))
            .max_frame_size(Some(CDP_LIMIT));
        let Ok((mut socket, _)) =
            tokio_tungstenite::connect_async_with_config(url.as_str(), Some(config), false).await
        else {
            return;
        };
        let get_req = json!({
            "id": 1,
            "method": "Network.getCookies",
            "params": { "urls": cookie_urls(service) }
        });
        if socket
            .send(Message::Text(get_req.to_string().into()))
            .await
            .is_err()
        {
            return;
        }

        let mut raw_cookies: Option<Vec<Value>> = None;
        for _ in 0..32 {
            let Some(Ok(Message::Text(text))) = socket.next().await else {
                break;
            };
            let Ok(reply) = serde_json::from_str::<Value>(&text) else {
                break;
            };
            if reply["id"] == 1 {
                raw_cookies = reply["result"]["cookies"].as_array().cloned();
                break;
            }
        }

        let Some(cookies) = raw_cookies else {
            let _ = socket.close(None).await;
            return;
        };

        let mut next_id = 2u64;
        for item in cookies.iter().take(MAX_COOKIES_PER_READ) {
            let Some(name) = item["name"].as_str().filter(|n| valid_cookie_name(n)) else {
                continue;
            };
            let Some(raw_domain) = item["domain"].as_str().map(str::trim) else {
                continue;
            };
            let bare = raw_domain.trim_start_matches('.').to_ascii_lowercase();
            if !allowed_bare_domain(service, &bare) {
                continue;
            }
            let path = item["path"]
                .as_str()
                .filter(|p| valid_cookie_path(p))
                .unwrap_or("/");
            let req_id = next_id;
            next_id += 1;
            let del_req = json!({
                "id": req_id,
                "method": "Network.deleteCookies",
                "params": {
                    "name": name,
                    "domain": raw_domain,
                    "path": path,
                }
            });
            if socket
                .send(Message::Text(del_req.to_string().into()))
                .await
                .is_err()
            {
                break;
            }
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                if let Ok(reply) = serde_json::from_str::<Value>(&text) {
                    if reply["id"] == req_id {
                        break;
                    }
                }
            }
        }
        let _ = socket.close(None).await;
    })
    .await;
}

#[cfg(windows)]
fn assign_browser_job(child: &mut Child) -> Result<OwnedHandle, String> {
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(LAUNCH_ERROR.into());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&limits) as u32,
        ) != 0
            && AssignProcessToJobObject(raw, child.as_raw_handle()) != 0;
        if !ok {
            let _ = child.kill();
            let _ = child.wait();
            return Err(LAUNCH_ERROR.into());
        }
        Ok(job)
    }
}

struct OwnedBrowserHandle {
    child: Option<Child>,
    root: PathBuf,
    profile: PathBuf,
    ephemeral: bool,
    #[cfg(windows)]
    job: Option<OwnedHandle>,
}

impl OwnedBrowserHandle {
    fn child_exited(&mut self) -> bool {
        self.child
            .as_mut()
            .is_none_or(|c| c.try_wait().ok().flatten().is_some())
    }

    fn terminate_and_cleanup(mut self, wait_gracefully: bool) {
        if wait_gracefully {
            if let Some(child) = self.child.as_mut() {
                // Allow Chromium time to commit its SQLite Cookies store after Browser.close
                let grace = if self.ephemeral {
                    Duration::from_millis(1200)
                } else {
                    Duration::from_millis(2500)
                };
                let deadline = Instant::now() + grace;
                while Instant::now() < deadline {
                    if child.try_wait().ok().flatten().is_some() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(40));
                }
            }
        }
        #[cfg(windows)]
        drop(self.job.take());
        if let Some(mut child) = self.child.take() {
            if child.try_wait().ok().flatten().is_none() {
                let _ = child.kill();
            }
            let _ = child.wait();
        }
        let _ = std::fs::remove_file(self.profile.join("DevToolsActivePort"));
        if self.ephemeral {
            let max_attempts = if wait_gracefully { 15 } else { 3 };
            remove_profile_with_retries(&self.root, &self.profile, max_attempts);
        }
    }
}

type SharedHandle = Arc<Mutex<Option<OwnedBrowserHandle>>>;

fn take_handle(slot: &SharedHandle) -> Option<OwnedBrowserHandle> {
    slot.lock().unwrap_or_else(|e| e.into_inner()).take()
}

enum StartOutcome {
    Ready(BrowserProcess),
    Cancelled,
}

enum CandidateSpawn {
    Spawned(PathBuf),
    SpawnFailed,
    Cancelled,
}

struct BrowserProcess {
    handle: SharedHandle,
    debugger: Option<Url>,
    port: u16,
    client: reqwest::Client,
    kind: BrowserKind,
}

impl BrowserProcess {
    async fn start(
        root: PathBuf,
        service: AuthService,
        shared_handle: SharedHandle,
        cancelled_flag: Arc<AtomicBool>,
        cancel_rx: &mut oneshot::Receiver<()>,
        on_profile_created: impl FnMut(&str),
    ) -> Result<StartOutcome, String> {
        let candidates = tauri::async_runtime::spawn_blocking(detect_chromium_browsers)
            .await
            .map_err(|_| LAUNCH_ERROR.to_owned())?;
        Self::start_with_mode(
            candidates,
            root,
            ProfileMode::Persistent,
            String::new(),
            login_url(service),
            &[],
            shared_handle,
            cancelled_flag,
            cancel_rx,
            on_profile_created,
        )
        .await
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    async fn start_with_candidates(
        candidates: Vec<BrowserCandidate>,
        root: PathBuf,
        initial_profile_name: String,
        target_url: &str,
        extra_args: &[&str],
        shared_handle: SharedHandle,
        cancelled_flag: Arc<AtomicBool>,
        cancel_rx: &mut oneshot::Receiver<()>,
        on_profile_created: impl FnMut(&str),
    ) -> Result<StartOutcome, String> {
        Self::start_with_mode(
            candidates,
            root,
            ProfileMode::Ephemeral,
            initial_profile_name,
            target_url,
            extra_args,
            shared_handle,
            cancelled_flag,
            cancel_rx,
            on_profile_created,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn start_with_mode(
        candidates: Vec<BrowserCandidate>,
        root: PathBuf,
        mode: ProfileMode,
        initial_profile_name: String,
        target_url: &str,
        extra_args: &[&str],
        shared_handle: SharedHandle,
        cancelled_flag: Arc<AtomicBool>,
        cancel_rx: &mut oneshot::Receiver<()>,
        mut on_profile_created: impl FnMut(&str),
    ) -> Result<StartOutcome, String> {
        if cancelled_flag.load(Ordering::Acquire) || cancel_rx.try_recv().is_ok() {
            cancelled_flag.store(true, Ordering::Release);
            return Ok(StartOutcome::Cancelled);
        }
        if candidates.is_empty() {
            return Err(NO_BROWSER_ERROR.into());
        }

        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(CDP_TIMEOUT)
            .build()
            .map_err(|_| LAUNCH_ERROR.to_owned())?;

        let root_canon = {
            let root = root.clone();
            tauri::async_runtime::spawn_blocking(move || -> Result<PathBuf, String> {
                std::fs::create_dir_all(&root).map_err(|_| LAUNCH_ERROR.to_owned())?;
                root.canonicalize().map_err(|_| LAUNCH_ERROR.to_owned())
            })
            .await
            .map_err(|_| LAUNCH_ERROR.to_owned())??
        };

        let total = candidates.len();
        let extra_owned: Vec<String> = extra_args.iter().map(|s| (*s).to_owned()).collect();
        let target_owned = target_url.to_owned();
        let ephemeral = mode == ProfileMode::Ephemeral;
        let mut last_error: &'static str = LAUNCH_ERROR;

        for (idx, candidate) in candidates.into_iter().enumerate() {
            if cancelled_flag.load(Ordering::Acquire) || cancel_rx.try_recv().is_ok() {
                cancelled_flag.store(true, Ordering::Release);
                return Ok(StartOutcome::Cancelled);
            }

            let profile_name = match mode {
                ProfileMode::Persistent => {
                    let shared = candidate.kind.shared_profile_name();
                    on_profile_created(&shared);
                    shared
                }
                ProfileMode::Ephemeral => {
                    if idx == 0 {
                        initial_profile_name.clone()
                    } else {
                        let next = uuid::Uuid::new_v4().to_string();
                        on_profile_created(&next);
                        next
                    }
                }
            };

            let spawn_root = root_canon.clone();
            let spawn_exe = candidate.exe.clone();
            let spawn_target = target_owned.clone();
            let spawn_extra = extra_owned.clone();
            let spawn_handle = Arc::clone(&shared_handle);
            let spawn_cancelled = Arc::clone(&cancelled_flag);

            // Always await spawn_blocking to completion (never cancel via select!) so cancellation
            // cannot detach an in-flight spawn or release BrowserLoginState before cleanup finishes.
            let spawn_outcome = tauri::async_runtime::spawn_blocking(move || -> Result<CandidateSpawn, String> {
                if spawn_cancelled.load(Ordering::Acquire) {
                    return Ok(CandidateSpawn::Cancelled);
                }

                let profile = spawn_root.join(&profile_name);
                if ephemeral {
                    std::fs::create_dir(&profile).map_err(|_| LAUNCH_ERROR.to_owned())?;
                } else {
                    if let Ok(meta) = std::fs::symlink_metadata(&profile) {
                        if meta.file_type().is_symlink() {
                            return Err(LAUNCH_ERROR.into());
                        }
                    }
                    std::fs::create_dir_all(&profile).map_err(|_| LAUNCH_ERROR.to_owned())?;
                }
                // Remove any leftover DevToolsActivePort from an earlier session before spawning
                // so startup readiness never reads a dead port from a reused persistent profile.
                let _ = std::fs::remove_file(profile.join("DevToolsActivePort"));

                if spawn_cancelled.load(Ordering::Acquire) {
                    if ephemeral {
                        remove_profile(&spawn_root, &profile);
                    }
                    return Ok(CandidateSpawn::Cancelled);
                }

                let cli_profile = strip_verbatim_prefix(&profile);
                let mut cmd = Command::new(&spawn_exe);
                for arg in &spawn_extra {
                    cmd.arg(arg);
                }
                let spawn_res = cmd
                    .arg(format!("--user-data-dir={}", cli_profile.display()))
                    .arg("--remote-debugging-port=0")
                    .args([
                        "--remote-debugging-address=127.0.0.1",
                        "--no-first-run",
                        "--no-default-browser-check",
                        "--hide-crash-restore-bubble",
                        "--disable-session-crashed-bubble",
                        "--disable-extensions",
                        "--disable-default-apps",
                        "--disable-sync",
                        "--new-window",
                        &spawn_target,
                    ])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();

                let Ok(mut child) = spawn_res else {
                    if ephemeral {
                        remove_profile(&spawn_root, &profile);
                    }
                    return Ok(CandidateSpawn::SpawnFailed);
                };

                #[cfg(windows)]
                let job = match assign_browser_job(&mut child) {
                    Ok(j) => Some(j),
                    Err(_) => {
                        if ephemeral {
                            remove_profile(&spawn_root, &profile);
                        }
                        return Ok(CandidateSpawn::SpawnFailed);
                    }
                };

                let owned = OwnedBrowserHandle {
                    child: Some(child),
                    root: spawn_root.clone(),
                    profile: profile.clone(),
                    ephemeral,
                    #[cfg(windows)]
                    job,
                };

                if spawn_cancelled.load(Ordering::Acquire) {
                    owned.terminate_and_cleanup(false);
                    return Ok(CandidateSpawn::Cancelled);
                }

                {
                    let mut slot = spawn_handle.lock().unwrap_or_else(|e| e.into_inner());
                    *slot = Some(owned);
                }

                // Re-check after storing in case cancellation raced right before the lock.
                if spawn_cancelled.load(Ordering::Acquire) {
                    if let Some(handle) = take_handle(&spawn_handle) {
                        handle.terminate_and_cleanup(false);
                    }
                    return Ok(CandidateSpawn::Cancelled);
                }

                Ok(CandidateSpawn::Spawned(profile))
            })
            .await
            .map_err(|_| LAUNCH_ERROR.to_owned())??;

            let profile = match spawn_outcome {
                CandidateSpawn::Cancelled => return Ok(StartOutcome::Cancelled),
                CandidateSpawn::SpawnFailed => continue,
                CandidateSpawn::Spawned(profile) => profile,
            };

            last_error = TRANSPORT_ERROR;
            let mut process = Self {
                handle: Arc::clone(&shared_handle),
                debugger: None,
                port: 0,
                client: client.clone(),
                kind: candidate.kind,
            };

            let active_port_file = profile.join("DevToolsActivePort");
            let has_fallback = idx + 1 < total;
            let wait_steps = if has_fallback {
                FALLBACK_STARTUP_WAIT_STEPS
            } else {
                STARTUP_WAIT_STEPS
            };
            let mut exited_ticks = 0u8;
            let mut ready = false;

            for _ in 0..wait_steps {
                if let Ok(text) = std::fs::read_to_string(&active_port_file) {
                    // DevToolsActivePort may be read while Chromium is still flushing it; verify HTTP /json/list answers.
                    if let Ok(url) = parse_devtools_active_port(&text) {
                        if let Some(port) = url.port() {
                            if fetch_pages(&client, port).await.is_ok() {
                                process.debugger = Some(url);
                                process.port = port;
                                ready = true;
                                break;
                            }
                        }
                    }
                }
                if process.child_exited() {
                    exited_ticks = exited_ticks.saturating_add(1);
                    if exited_ticks >= EARLY_EXIT_WAIT_TICKS {
                        break;
                    }
                }
                tokio::select! {
                    biased;
                    _ = &mut *cancel_rx => {
                        cancelled_flag.store(true, Ordering::Release);
                        process.close().await;
                        return Ok(StartOutcome::Cancelled);
                    }
                    _ = tokio::time::sleep(STARTUP_STEP_DELAY) => {}
                }
            }

            if ready {
                if cancelled_flag.load(Ordering::Acquire) || cancel_rx.try_recv().is_ok() {
                    cancelled_flag.store(true, Ordering::Release);
                    process.close().await;
                    return Ok(StartOutcome::Cancelled);
                }
                return Ok(StartOutcome::Ready(process));
            }

            // Candidate failed to establish CDP; cleanly terminate + delete its temp profile
            // before falling back to the next installed Chromium browser.
            process.close().await;
        }

        Err(last_error.into())
    }

    fn child_exited(&self) -> bool {
        let mut guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_mut().is_none_or(OwnedBrowserHandle::child_exited)
    }

    async fn close(mut self) {
        if let Some(url) = self.debugger.take() {
            if !self.child_exited() {
                let _ = cdp(&url, "Browser.close", json!({})).await;
            }
        }
        if let Some(handle) = take_handle(&self.handle) {
            let _ = tauri::async_runtime::spawn_blocking(move || {
                handle.terminate_and_cleanup(true);
            })
            .await;
        }
    }
}

impl Drop for BrowserProcess {
    fn drop(&mut self) {
        let Some(handle) = take_handle(&self.handle) else {
            return;
        };
        // Never block a Tokio async worker thread if dropped synchronously (e.g. cancellation/shutdown).
        std::thread::spawn(move || {
            handle.terminate_and_cleanup(false);
        });
    }
}

struct ActiveAttempt {
    attempt_id: u64,
    profile_names: Vec<String>,
    cancel: Option<oneshot::Sender<()>>,
    cancelled_flag: Arc<AtomicBool>,
    released: watch::Receiver<bool>,
    browser_handle: SharedHandle,
}

struct ReleasingAttempt {
    profile_names: Vec<String>,
    released: watch::Receiver<bool>,
    browser_handle: SharedHandle,
}

#[derive(Default)]
struct LoginStateInner {
    active: HashMap<AuthService, ActiveAttempt>,
    releasing: HashMap<AuthService, ReleasingAttempt>,
}

impl LoginStateInner {
    fn active_releasing(&mut self, service: AuthService) -> Option<watch::Receiver<bool>> {
        match self.releasing.get(&service) {
            Some(entry) if !*entry.released.borrow() => Some(entry.released.clone()),
            Some(_) => {
                self.releasing.remove(&service);
                None
            }
            None => None,
        }
    }
}

pub struct BrowserLoginState {
    next_id: AtomicU64,
    inner: Mutex<LoginStateInner>,
    reset_gate: tokio::sync::Mutex<()>,
}

type ReservedAttempt = (
    u64,
    oneshot::Receiver<()>,
    Arc<AtomicBool>,
    ReleaseGuard,
    SharedHandle,
);

impl BrowserLoginState {
    pub fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            inner: Mutex::new(LoginStateInner::default()),
            reset_gate: tokio::sync::Mutex::new(()),
        }
    }

    fn lock_inner(&self) -> MutexGuard<'_, LoginStateInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn is_active(&self, service: AuthService) -> bool {
        self.lock_inner().active.contains_key(&service)
    }

    fn is_current(&self, service: AuthService, attempt_id: u64) -> bool {
        self.lock_inner()
            .active
            .get(&service)
            .is_some_and(|a| a.attempt_id == attempt_id)
    }

    fn active_profile_names(&self) -> HashSet<String> {
        let inner = self.lock_inner();
        inner
            .active
            .values()
            .flat_map(|a| a.profile_names.iter().cloned())
            .chain(
                inner
                    .releasing
                    .values()
                    .filter(|r| !*r.released.borrow())
                    .flat_map(|r| r.profile_names.iter().cloned()),
            )
            .collect()
    }

    fn register_profile(&self, service: AuthService, attempt_id: u64, profile_name: String) {
        let mut inner = self.lock_inner();
        if let Some(attempt) = inner
            .active
            .get_mut(&service)
            .filter(|a| a.attempt_id == attempt_id)
        {
            attempt.profile_names.push(profile_name);
        }
    }

    fn reserve(
        &self,
        service: AuthService,
        profile_name: String,
    ) -> Result<ReservedAttempt, Option<watch::Receiver<bool>>> {
        let mut inner = self.lock_inner();
        if inner.active.contains_key(&service) {
            return Err(None);
        }
        if let Some(rx) = inner.active_releasing(service) {
            return Err(Some(rx));
        }
        let attempt_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let cancelled_flag = Arc::new(AtomicBool::new(false));
        let (release_guard, released_rx) = oauth_loopback::release_channel();
        let browser_handle = Arc::new(Mutex::new(None));
        inner.active.insert(
            service,
            ActiveAttempt {
                attempt_id,
                profile_names: vec![profile_name],
                cancel: Some(cancel_tx),
                cancelled_flag: Arc::clone(&cancelled_flag),
                released: released_rx,
                browser_handle: Arc::clone(&browser_handle),
            },
        );
        Ok((
            attempt_id,
            cancel_rx,
            cancelled_flag,
            release_guard,
            browser_handle,
        ))
    }

    fn clear_if_current(&self, service: AuthService, attempt_id: u64) {
        let mut inner = self.lock_inner();
        if inner
            .active
            .get(&service)
            .is_some_and(|a| a.attempt_id == attempt_id)
        {
            inner.active.remove(&service);
        }
    }

    pub fn cancel(&self, service: AuthService) -> Option<watch::Receiver<bool>> {
        let mut inner = self.lock_inner();
        if let Some(mut attempt) = inner.active.remove(&service) {
            let released = attempt.released;
            inner.releasing.insert(
                service,
                ReleasingAttempt {
                    profile_names: attempt.profile_names,
                    released: released.clone(),
                    browser_handle: Arc::clone(&attempt.browser_handle),
                },
            );
            attempt.cancelled_flag.store(true, Ordering::Release);
            drop(inner);
            if let Some(tx) = attempt.cancel.take() {
                let _ = tx.send(());
            }
            return Some(released);
        }
        inner.active_releasing(service)
    }

    pub async fn cancel_and_wait(&self, service: AuthService) {
        if let Some(rx) = self.cancel(service) {
            oauth_loopback::wait_released(rx).await;
            let _ = self.lock_inner().active_releasing(service);
        }
    }

    pub async fn cancel_others_and_wait(&self, keep: AuthService) {
        for service in ALL_AUTH_SERVICES {
            if service != keep {
                self.cancel_and_wait(service).await;
            }
        }
    }

    pub fn shutdown_all(&self) {
        let (attempts, releasing_handles): (Vec<ActiveAttempt>, Vec<SharedHandle>) = {
            let mut inner = self.lock_inner();
            let active = inner.active.drain().map(|(_, attempt)| attempt).collect();
            let releasing = inner
                .releasing
                .drain()
                .map(|(_, entry)| entry.browser_handle)
                .collect();
            (active, releasing)
        };
        for mut attempt in attempts {
            attempt.cancelled_flag.store(true, Ordering::Release);
            if let Some(tx) = attempt.cancel.take() {
                let _ = tx.send(());
            }
            if let Some(handle) = take_handle(&attempt.browser_handle) {
                handle.terminate_and_cleanup(false);
            }
        }
        for browser_handle in releasing_handles {
            if let Some(handle) = take_handle(&browser_handle) {
                handle.terminate_and_cleanup(false);
            }
        }
    }
}

pub fn shutdown_all(app: &AppHandle) {
    app.state::<BrowserLoginState>().shutdown_all();
}

/// Removes persisted shared browser-login SSO profiles when the user signs out,
/// so no Google/Apple/Facebook session cookies remain on disk after logout.
pub(crate) async fn clear_saved_profiles(app: &AppHandle) {
    let state = app.state::<BrowserLoginState>();
    let _reset_guard = state.reset_gate.lock().await;
    for service in ALL_AUTH_SERVICES {
        state.cancel_and_wait(service).await;
    }
    let Ok(dir) = app.path().app_local_data_dir() else {
        return;
    };
    let root = dir.join(PROFILE_ROOT_NAME);
    let removed = tauri::async_runtime::spawn_blocking(move || remove_shared_profiles(&root))
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or(0);
    if removed > 0 {
        crate::journal::write(
            "auth",
            &format!("cleared saved browser login profiles on logout ({removed})"),
        );
    }
}

enum PollDecision {
    Authenticated,
    ClosedByUser,
    Cancelled,
    Failed(String),
}

async fn poll_cdp_until_authenticated<F, Fut>(
    service: AuthService,
    client: &reqwest::Client,
    port: u16,
    mut is_exited: impl FnMut() -> bool,
    mut cancelled: oneshot::Receiver<()>,
    verify: F,
) -> PollDecision
where
    F: Fn(ValidatedCookies) -> Fut,
    Fut: Future<Output = HandoffOutcome>,
{
    let mut saw_page = false;
    let mut empty_page_ticks = 0u8;
    let mut transport_error_ticks = 0u8;
    let mut vk_p_only_ticks = 0u8;
    let mut last_rejected: Option<([u8; 32], Instant)> = None;

    loop {
        let pages_res = tokio::select! {
            biased;
            _ = &mut cancelled => return PollDecision::Cancelled,
            res = fetch_pages(client, port) => res,
        };
        let pages = match pages_res {
            Ok(pages) => {
                transport_error_ticks = 0;
                pages
            }
            Err(_) => {
                if is_exited() {
                    return PollDecision::ClosedByUser;
                }
                transport_error_ticks = transport_error_ticks.saturating_add(1);
                if transport_error_ticks >= 5 {
                    return PollDecision::ClosedByUser;
                }
                tokio::select! {
                    biased;
                    _ = &mut cancelled => return PollDecision::Cancelled,
                    _ = tokio::time::sleep(POLL_INTERVAL) => continue,
                }
            }
        };

        let page_count = pages
            .iter()
            .filter(|p| p["type"].as_str() == Some("page"))
            .count();
        if page_count > 0 {
            saw_page = true;
            empty_page_ticks = 0;
        } else if saw_page {
            empty_page_ticks = empty_page_ticks.saturating_add(1);
            if empty_page_ticks >= 2 || is_exited() {
                return PollDecision::ClosedByUser;
            }
        } else if is_exited() {
            return PollDecision::ClosedByUser;
        }

        if let Some(page) = select_service_page(service, &pages) {
            let cookies_res = tokio::select! {
                biased;
                _ = &mut cancelled => return PollDecision::Cancelled,
                res = fetch_service_cookies(service, page, port) => res,
            };
            if let Ok(Some(validated)) = cookies_res {
                // On VK transitional pages (`/`, `/login`, `/challenge.html`, etc.) while QR/VK ID
                // login is redirecting to `/feed`, `login.vk.ru` may set `p` slightly before `.vk.ru`
                // sets `remixnsid`. Allow up to 2 poll ticks so both cookie sets settle together.
                let waiting_for_vk_remix = service == AuthService::Vk
                    && clean_https_page_url(page)
                        .is_some_and(|u| is_vk_transitional_path(u.path()))
                    && !validated
                        .cookies
                        .iter()
                        .any(|c| matches!(c.cookie.name(), "remixnsid" | "remixsid"))
                    && vk_p_only_ticks < 2;
                if waiting_for_vk_remix {
                    vk_p_only_ticks = vk_p_only_ticks.saturating_add(1);
                } else {
                    vk_p_only_ticks = 0;
                    let fp = cookie_fingerprint(&validated);
                    let throttled = last_rejected.is_some_and(|(prev_fp, at)| {
                        prev_fp == fp && at.elapsed() < SAME_FINGERPRINT_COOLDOWN
                    });
                    if !throttled {
                        let outcome = tokio::select! {
                            biased;
                            _ = &mut cancelled => return PollDecision::Cancelled,
                            res = verify(validated) => res,
                        };
                        match outcome {
                            HandoffOutcome::Authenticated => return PollDecision::Authenticated,
                            HandoffOutcome::NeedLogin => {
                                last_rejected = Some((fp, Instant::now()));
                            }
                            HandoffOutcome::Failed(err) => return PollDecision::Failed(err),
                        }
                    }
                }
            }
        }

        tokio::select! {
            biased;
            _ = &mut cancelled => return PollDecision::Cancelled,
            _ = tokio::time::sleep(POLL_INTERVAL) => {}
        }
    }
}

/// Runs an isolated real-browser login for `service`: opens the user's preferred Chromium
/// browser in Alcyrel's persistent `shared-<kind>` profile (preserving Google / IdP sessions
/// across platforms), automatically detects completion, transfers only `service`'s validated
/// cookies to `verify`, clears `service`'s own cookies from the helper profile before closing
/// the browser, and brings Alcyrel back to the foreground on `service`.
pub(crate) async fn run_service_login<F, Fut>(
    app: &AppHandle,
    service: AuthService,
    verify: F,
) -> Result<bool, String>
where
    F: Fn(ValidatedCookies) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = HandoffOutcome> + Send,
{
    let state = app.state::<BrowserLoginState>();
    let _reset_guard = state.reset_gate.lock().await;
    // All services share the persistent `shared-<kind>` profile directory, so close any
    // previously abandoned login window for another service before opening this one.
    state.cancel_others_and_wait(service).await;

    let (attempt_id, mut cancel_rx, cancelled_flag, release_guard, browser_handle) = loop {
        match state.reserve(service, String::new()) {
            Ok(reserved) => break reserved,
            Err(Some(wait_rx)) => {
                oauth_loopback::wait_released(wait_rx).await;
                let _ = state.lock_inner().active_releasing(service);
            }
            Err(None) => {
                return Err(format!(
                    "Завершите текущий вход {}.",
                    service.display_name()
                ));
            }
        }
    };
    let _release = release_guard;

    let root = match app.path().app_local_data_dir() {
        Ok(dir) => dir.join(PROFILE_ROOT_NAME),
        Err(_) => {
            state.clear_if_current(service, attempt_id);
            return Err(LAUNCH_ERROR.into());
        }
    };

    let process = match BrowserProcess::start(
        root,
        service,
        Arc::clone(&browser_handle),
        Arc::clone(&cancelled_flag),
        &mut cancel_rx,
        |next_profile| state.register_profile(service, attempt_id, next_profile.to_owned()),
    )
    .await
    {
        Ok(StartOutcome::Ready(proc)) => proc,
        Ok(StartOutcome::Cancelled) => {
            state.clear_if_current(service, attempt_id);
            crate::journal::write(
                "auth",
                &format!("browser login cancelled ({})", service.as_str()),
            );
            return Ok(false);
        }
        Err(err) => {
            state.clear_if_current(service, attempt_id);
            return Err(err);
        }
    };

    crate::journal::write(
        "auth",
        &format!(
            "browser login started ({}, {})",
            service.as_str(),
            process.kind.label()
        ),
    );

    let client = process.client.clone();
    let port = process.port;
    let poll_fut = poll_cdp_until_authenticated(
        service,
        &client,
        port,
        || process.child_exited(),
        cancel_rx,
        verify,
    );

    let outcome = match tokio::time::timeout(LOGIN_TIMEOUT, poll_fut).await {
        Ok(decision) => decision,
        Err(_) => PollDecision::Failed(TIMEOUT_ERROR.into()),
    };

    // Strip only `service`'s own cookies from the persistent helper profile before closing
    // so Google (`accounts.google.com`) stays signed in while signing out in Alcyrel never traps
    // the user in auto-relogin.
    if matches!(outcome, PollDecision::Authenticated | PollDecision::Failed(_))
        && !process.child_exited()
    {
        clear_service_cookies(service, &client, port).await;
    }

    // Close the browser window gracefully (committing SQLite cookies to disk) BEFORE returning
    // and bringing Alcyrel to the foreground.
    process.close().await;
    let still_current = state.is_current(service, attempt_id);
    state.clear_if_current(service, attempt_id);

    match outcome {
        PollDecision::Authenticated if still_current => {
            crate::journal::write(
                "auth",
                &format!("browser login completed ({})", service.as_str()),
            );
            crate::tray::show_main(app);
            crate::deep_link::emit_returned(app, service);
            Ok(true)
        }
        PollDecision::Authenticated | PollDecision::Cancelled => {
            crate::journal::write(
                "auth",
                &format!("browser login cancelled ({})", service.as_str()),
            );
            Ok(false)
        }
        PollDecision::ClosedByUser => {
            crate::journal::write(
                "auth",
                &format!("browser login window closed ({})", service.as_str()),
            );
            Ok(false)
        }
        PollDecision::Failed(err) => {
            crate::journal::write(
                "auth",
                &format!("browser login failed ({})", service.as_str()),
            );
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn parses_registry_browser_commands_and_rejects_unsafe_paths() {
        assert_eq!(
            parse_command_exe(r#""C:\Program Files\Google\Chrome\Application\chrome.exe" --single-argument %1"#),
            Some(PathBuf::from(
                r"C:\Program Files\Google\Chrome\Application\chrome.exe"
            ))
        );
        assert_eq!(
            parse_command_exe(r#"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe %1"#),
            Some(PathBuf::from(
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
            ))
        );
        assert_eq!(
            parse_command_exe(r#""C:\Users\User\AppData\Local\Yandex\YandexBrowser\Application\browser.exe" -- "%1""#),
            Some(PathBuf::from(
                r"C:\Users\User\AppData\Local\Yandex\YandexBrowser\Application\browser.exe"
            ))
        );
        for bad in [
            "",
            r"\\server\share\chrome.exe",
            r"chrome.exe %1",
            r"C:\Tools\..\Windows\chrome.exe",
            r"C:\Tools\script.bat %1",
            "\"C:\\Chrome\\chrome.exe\r\n\"",
            r#""C:\Chrome\chrome.exe"#,
        ] {
            assert_eq!(parse_command_exe(bad), None, "{bad}");
        }
    }

    #[test]
    fn classifies_only_known_chromium_browsers_and_resolves_opera_launcher() {
        assert_eq!(
            classify_browser_exe(Path::new(r"C:\Program Files\Google\Chrome\Application\chrome.exe"))
                .map(|b| b.kind),
            Some(BrowserKind::Chrome)
        );
        assert_eq!(
            classify_browser_exe(Path::new(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"))
                .map(|b| b.kind),
            Some(BrowserKind::Edge)
        );
        assert_eq!(
            classify_browser_exe(Path::new(
                r"C:\Users\me\AppData\Local\Yandex\YandexBrowser\Application\browser.exe"
            ))
            .map(|b| b.kind),
            Some(BrowserKind::Yandex)
        );
        assert_eq!(
            classify_browser_exe(Path::new(
                r"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe"
            ))
            .map(|b| b.kind),
            Some(BrowserKind::Brave)
        );
        assert_eq!(
            classify_browser_exe(Path::new(r"C:\Users\me\AppData\Local\Vivaldi\Application\vivaldi.exe"))
                .map(|b| b.kind),
            Some(BrowserKind::Vivaldi)
        );
        assert_eq!(
            classify_browser_exe(Path::new(r"C:\Users\me\AppData\Local\Programs\Opera\opera.exe"))
                .map(|b| b.kind),
            Some(BrowserKind::Opera)
        );

        // Non-Chromium browsers and unrelated binaries must be rejected strictly.
        for bad in [
            r"C:\Program Files\Mozilla Firefox\firefox.exe",
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
            r"C:\RandomApp\browser.exe",
            r"C:\RandomApp\launcher.exe",
        ] {
            assert_eq!(classify_browser_exe(Path::new(bad)), None, "{bad}");
        }

        // Opera launcher.exe resolves to highest versioned opera.exe rather than spawning the stub.
        let tmp = std::env::temp_dir().join(format!("alcyrel-opera-test-{}", uuid::Uuid::new_v4()));
        let opera_dir = tmp.join("Opera");
        let v100 = opera_dir.join("100.0.1.2");
        let v114 = opera_dir.join("114.0.5.9");
        std::fs::create_dir_all(&v100).unwrap();
        std::fs::create_dir_all(&v114).unwrap();
        std::fs::write(opera_dir.join("launcher.exe"), b"").unwrap();
        std::fs::write(v100.join("opera.exe"), b"").unwrap();
        std::fs::write(v114.join("opera.exe"), b"").unwrap();
        let resolved = classify_browser_exe(&opera_dir.join("launcher.exe")).unwrap();
        assert_eq!(resolved.kind, BrowserKind::Opera);
        assert_eq!(resolved.exe, v114.join("opera.exe"));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn valid_prog_id_rejects_traversal_and_whitespace() {
        assert_eq!(valid_prog_id("ChromeHTML"), Some("ChromeHTML"));
        assert_eq!(valid_prog_id("YandexHTML.ABCD1234"), Some("YandexHTML.ABCD1234"));
        assert_eq!(valid_prog_id("MSEdgeHTM"), Some("MSEdgeHTM"));
        for bad in ["", r"Chrome\..\..\Evil", "Chrome HTML", "bad/id", &"a".repeat(129)] {
            assert_eq!(valid_prog_id(bad), None, "{bad}");
        }
    }

    #[test]
    fn devtools_active_port_and_page_socket_stay_strictly_loopback() {
        assert_eq!(
            parse_devtools_active_port("31567\r\n/devtools/browser/230da7a0-b061-400c-becf-f3566a52d142\r\n")
                .unwrap()
                .as_str(),
            "ws://127.0.0.1:31567/devtools/browser/230da7a0-b061-400c-becf-f3566a52d142"
        );
        for raw in [
            "0\n/devtools/browser/id",
            "80\n/devtools/browser/id",
            "31567\nhttps://evil.test/",
            "31567\n/devtools/browser/../../other",
            "31567\n/devtools/browser/id?token=extra",
            "31567\n/devtools/browser/id\nextra",
            &"9".repeat(205),
        ] {
            assert!(parse_devtools_active_port(raw).is_err(), "{raw}");
        }

        assert!(validate_page_socket(
            "ws://127.0.0.1:31567/devtools/page/ABCDEF0123456789ABCDEF0123456789",
            31567
        )
        .is_ok());
        for raw in [
            "ws://evil.test:31567/devtools/page/id",
            "ws://127.0.0.1:31568/devtools/page/id",
            "ws://user@127.0.0.1:31567/devtools/page/id",
            "ws://127.0.0.1:31567/devtools/browser/id",
            "ws://127.0.0.1:31567/devtools/page/id?x=1",
            "ws://127.0.0.1:31567/devtools/page/id#frag",
            "wss://127.0.0.1:31567/devtools/page/id",
        ] {
            assert!(validate_page_socket(raw, 31567).is_err(), "{raw}");
        }
    }

    #[test]
    fn service_page_selection_ignores_oauth_providers_and_picks_target_pages() {
        let google = json!({"type":"page","url":"https://accounts.google.com/o/oauth2/v2/auth"});
        let vk_id = json!({"type":"page","url":"https://id.vk.ru/auth"});
        let vk_feed = json!({"type":"page","url":"https://vk.ru/feed"});
        let vk_mobile = json!({"type":"page","url":"https://m.vk.ru/feed"});
        assert!(select_service_page(AuthService::Vk, &[google.clone(), vk_id.clone()]).is_none());
        assert_eq!(
            select_service_page(AuthService::Vk, &[vk_mobile.clone(), vk_feed.clone()]),
            Some(&vk_feed)
        );

        let sp_login = json!({"type":"page","url":"https://accounts.spotify.com/login"});
        let sp_region = json!({"type":"page","url":"https://www.spotify.com/int/why-not-available/"});
        let sp_open = json!({"type":"page","url":"https://open.spotify.com/"});
        let sp_status = json!({"type":"page","url":"https://accounts.spotify.com/en/status"});
        assert!(select_service_page(
            AuthService::Spotify,
            &[google.clone(), sp_login.clone(), sp_region.clone()]
        )
        .is_none());
        assert_eq!(
            select_service_page(AuthService::Spotify, &[sp_status.clone(), sp_open.clone()]),
            Some(&sp_open)
        );
        assert_eq!(
            select_service_page(AuthService::Spotify, &[sp_login, sp_status.clone()]),
            Some(&sp_status)
        );

        let sc_secure = json!({"type":"page","url":"https://secure.soundcloud.com/web-auth"});
        let sc_cb = json!({"type":"page","url":"https://soundcloud.com/signin/callback?code=x"});
        let sc_signin = json!({"type":"page","url":"https://soundcloud.com/signin"});
        let sc_discover = json!({"type":"page","url":"https://soundcloud.com/discover"});
        assert!(select_service_page(AuthService::SoundCloud, &[google, sc_secure, sc_cb]).is_none());
        assert_eq!(
            select_service_page(AuthService::SoundCloud, &[sc_signin, sc_discover.clone()]),
            Some(&sc_discover)
        );
    }

    #[test]
    fn cookie_validation_preserves_scope_enforces_invariants_and_excludes_foreign_domains() {
        let now = 1_800_000_000i64;

        // Spotify: preserves leading dot vs host-only, requires secure+httpOnly on sp_dc, drops Google cookies.
        let sp_raw = vec![
            json!({"name":"sp_dc","value":"tok-sp","domain":".spotify.com","path":"/","secure":true,"httpOnly":true,"sameSite":"Lax","expires":2_000_000_000.0}),
            json!({"name":"__Host-sp_csrf","value":"csrf","domain":"open.spotify.com","path":"/","secure":true,"httpOnly":false,"session":true,"expires":-1}),
            json!({"name":"SID","value":"google-secret","domain":".google.com","path":"/","secure":true,"httpOnly":true,"expires":2_000_000_000.0}),
            json!({"name":"bad_host","value":"x","domain":".spotify.com","path":"/","secure":true,"httpOnly":false,"session":true}),
            json!({"name":"__Host-bad","value":"x","domain":".spotify.com","path":"/","secure":true,"httpOnly":false,"session":true}),
            json!({"name":"__Secure-bad","value":"x","domain":"open.spotify.com","path":"/","secure":false,"httpOnly":false,"session":true}),
            json!({"name":"expired","value":"x","domain":".spotify.com","path":"/","secure":true,"httpOnly":false,"expires":1_700_000_000.0}),
            json!({"name":"deleted","value":"DELETED","domain":".spotify.com","path":"/","secure":true,"httpOnly":false,"session":true}),
        ];
        let validated = validate_service_cookies(AuthService::Spotify, &sp_raw, now).unwrap();
        assert_eq!(validated.cookies.len(), 3); // sp_dc, __Host-sp_csrf, bad_host
        assert_eq!(validated.cookies[0].domain, ".spotify.com");
        assert_eq!(validated.cookies[1].domain, "open.spotify.com");
        assert!(validated.cookies.iter().all(|c| !c.domain.contains("google")));

        // Insecure sp_dc must fail validation completely.
        let bad_sp = vec![
            json!({"name":"sp_dc","value":"tok-sp","domain":".spotify.com","path":"/","secure":false,"httpOnly":true,"expires":2_000_000_000.0}),
        ];
        assert!(validate_service_cookies(AuthService::Spotify, &bad_sp, now).is_none());

        // VK: requires remixnsid/remixsid/p, rejects anonymous remixlang alone.
        let vk_anon = vec![
            json!({"name":"remixlang","value":"0","domain":".vk.ru","path":"/","secure":true,"httpOnly":false,"session":true}),
        ];
        assert!(validate_service_cookies(AuthService::Vk, &vk_anon, now).is_none());
        let vk_auth = vec![
            json!({"name":"remixnsid","value":"vk1.a.session","domain":".vk.ru","path":"/","secure":true,"httpOnly":true,"expires":2_000_000_000.0}),
            json!({"name":"p","value":"p-cookie","domain":"login.vk.ru","path":"/","secure":true,"httpOnly":true,"expires":9_999_999_999.0}),
            json!({"name":"evil","value":"1","domain":".vk.ru.evil.test","path":"/","secure":true,"httpOnly":true,"session":true}),
        ];
        let vk_valid = validate_service_cookies(AuthService::Vk, &vk_auth, now).unwrap();
        assert_eq!(vk_valid.cookies.len(), 2);
        assert_eq!(vk_valid.cookies[0].domain, ".vk.ru");
        assert_eq!(vk_valid.cookies[1].domain, "login.vk.ru");
        // Huge expiry is clamped to now + 10 years.
        assert_eq!(
            vk_valid.cookies[1]
                .cookie
                .expires_datetime()
                .unwrap()
                .unix_timestamp(),
            now + MAX_COOKIE_LIFETIME_SECS
        );

        // SoundCloud: extracts oauth_token and retains secure.soundcloud.com cookies.
        let sc_raw = vec![
            json!({"name":"oauth_token","value":"2-123-abc","domain":".soundcloud.com","path":"/","secure":true,"httpOnly":false,"expires":2_000_000_000.0}),
            json!({"name":"sc_session","value":"sess","domain":"secure.soundcloud.com","path":"/","secure":true,"httpOnly":true,"session":true}),
            json!({"name":"SID","value":"google-secret","domain":".google.com","path":"/","secure":true,"httpOnly":true,"session":true}),
        ];
        let sc_valid = validate_service_cookies(AuthService::SoundCloud, &sc_raw, now).unwrap();
        assert_eq!(sc_valid.sc_oauth_token.as_deref(), Some("2-123-abc"));
        assert_eq!(sc_valid.cookies.len(), 2);
    }

    #[test]
    fn orphan_cleanup_deletes_only_inactive_uuid_subdirectories() {
        let root = std::env::temp_dir().join(format!("alcyrel-orphan-test-{}", uuid::Uuid::new_v4()));
        let stale_uuid = uuid::Uuid::new_v4().to_string();
        let active_uuid = uuid::Uuid::new_v4().to_string();
        let non_uuid = "keep-me";
        std::fs::create_dir_all(root.join(&stale_uuid)).unwrap();
        std::fs::create_dir_all(root.join(&active_uuid)).unwrap();
        std::fs::create_dir_all(root.join(non_uuid)).unwrap();

        let active: HashSet<String> = [active_uuid.clone()].into_iter().collect();
        cleanup_orphans(&root, &active);

        assert!(!root.join(&stale_uuid).exists());
        assert!(root.join(&active_uuid).exists());
        assert!(root.join(non_uuid).exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn mock_cdp_poll_requests_only_service_urls_retries_need_login_and_completes() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let step = Arc::new(AtomicUsize::new(0));
        let requested_urls = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));

        let step_srv = Arc::clone(&step);
        let urls_srv = Arc::clone(&requested_urls);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let step_c = Arc::clone(&step_srv);
                let urls_c = Arc::clone(&urls_srv);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = stream.peek(&mut buf).await else {
                        return;
                    };
                    let head = String::from_utf8_lossy(&buf[..n]);
                    if head.starts_with("GET /json/list ") {
                        let _ = stream.read(&mut buf).await;
                        let current = step_c.load(Ordering::SeqCst);
                        let body = if current == 0 {
                            // User is still on Google OAuth; must NOT touch cookies yet.
                            step_c.store(1, Ordering::SeqCst);
                            json!([{"type":"page","url":"https://accounts.google.com/o/oauth2/v2/auth","webSocketDebuggerUrl":format!("ws://127.0.0.1:{port}/devtools/page/PAGE1")}]).to_string()
                        } else {
                            json!([{"type":"page","url":"https://open.spotify.com/","webSocketDebuggerUrl":format!("ws://127.0.0.1:{port}/devtools/page/PAGE1")}]).to_string()
                        };
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else if head.starts_with("GET /devtools/page/PAGE1 ") {
                        let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                            return;
                        };
                        if let Some(Ok(Message::Text(txt))) = ws.next().await {
                            let req: Value = serde_json::from_str(&txt).unwrap();
                            assert_eq!(req["method"], "Network.getCookies");
                            let urls: Vec<String> = req["params"]["urls"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .map(|v| v.as_str().unwrap().to_owned())
                                .collect();
                            urls_c.lock().unwrap().push(urls);

                            let cur = step_c.load(Ordering::SeqCst);
                            let cookie_val = if cur == 1 {
                                step_c.store(2, Ordering::SeqCst);
                                "initial-sp-dc"
                            } else {
                                "verified-sp-dc"
                            };
                            let reply = json!({
                                "id": req["id"],
                                "result": {
                                    "cookies": [
                                        {"name":"sp_dc","value":cookie_val,"domain":".spotify.com","path":"/","secure":true,"httpOnly":true,"sameSite":"Lax","expires":2_500_000_000.0},
                                        {"name":"SID","value":"must-be-dropped","domain":".google.com","path":"/","secure":true,"httpOnly":true,"expires":2_500_000_000.0}
                                    ]
                                }
                            });
                            let _ = ws.send(Message::Text(reply.to_string().into())).await;
                        }
                    }
                });
            }
        });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let verify_calls = Arc::new(AtomicUsize::new(0));
        let vc = Arc::clone(&verify_calls);

        let decision = poll_cdp_until_authenticated(
            AuthService::Spotify,
            &client,
            port,
            || false,
            cancel_rx,
            move |validated| {
                let vc = Arc::clone(&vc);
                async move {
                    let call = vc.fetch_add(1, Ordering::SeqCst);
                    assert!(validated.cookies.iter().all(|c| !c.domain.contains("google")));
                    if call == 0 {
                        assert_eq!(validated.cookies[0].cookie.value(), "initial-sp-dc");
                        HandoffOutcome::NeedLogin
                    } else {
                        assert_eq!(validated.cookies[0].cookie.value(), "verified-sp-dc");
                        HandoffOutcome::Authenticated
                    }
                }
            },
        )
        .await;

        server.abort();
        assert!(matches!(decision, PollDecision::Authenticated));
        assert_eq!(verify_calls.load(Ordering::SeqCst), 2);
        let seen_urls = requested_urls.lock().unwrap();
        assert_eq!(seen_urls.len(), 2);
        for batch in seen_urls.iter() {
            assert_eq!(
                batch,
                &vec![
                    "https://open.spotify.com/".to_owned(),
                    "https://accounts.spotify.com/".to_owned(),
                    "https://www.spotify.com/".to_owned(),
                ]
            );
        }
    }

    #[tokio::test]
    async fn browser_login_state_cancellation_waits_for_release_and_blocks_duplicates() {
        let state = BrowserLoginState::new();
        let (id1, rx1, _flag1, guard1, _h1) = state.reserve(AuthService::Vk, "p1".into()).unwrap();
        assert!(state.is_active(AuthService::Vk));
        assert!(state.is_current(AuthService::Vk, id1));
        assert!(!state.is_active(AuthService::Spotify));
        // Duplicate active login for same service is rejected immediately.
        assert!(matches!(
            state.reserve(AuthService::Vk, "p2".into()),
            Err(None)
        ));

        let cancel_rx = state.cancel(AuthService::Vk).unwrap();
        assert!(!state.is_active(AuthService::Vk));
        assert!(rx1.await.is_ok());

        // Attempting to reserve while previous is still releasing returns the release waiter.
        let wait_rx = match state.reserve(AuthService::Vk, "p2".into()) {
            Err(Some(rx)) => rx,
            _ => panic!("expected release waiter"),
        };

        drop(guard1);
        oauth_loopback::wait_released(cancel_rx).await;
        oauth_loopback::wait_released(wait_rx).await;

        // After release completes, a new attempt reserves cleanly.
        let (id2, _rx2, _flag2, _guard2, _h2) = state.reserve(AuthService::Vk, "p2".into()).unwrap();
        assert_ne!(id1, id2);
        assert!(state.is_active(AuthService::Vk));
    }

    #[tokio::test]
    async fn mock_cdp_vk_and_soundcloud_scope_cookie_urls_and_handle_window_close_and_cancel() {
        // 1. VK flow: strictly queries the 6 VK URLs only, returns remixnsid + login.vk.ru p cookie.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let vk_urls = Arc::new(Mutex::new(Vec::<String>::new()));
        let vk_urls_srv = Arc::clone(&vk_urls);
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let vk_urls_c = Arc::clone(&vk_urls_srv);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = stream.peek(&mut buf).await else { return };
                    let head = String::from_utf8_lossy(&buf[..n]);
                    if head.starts_with("GET /json/list ") {
                        let _ = stream.read(&mut buf).await;
                        let body = json!([
                            {"type":"page","url":"https://vk.ru/feed","webSocketDebuggerUrl":format!("ws://127.0.0.1:{port}/devtools/page/VK1")}
                        ]).to_string();
                        let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else if head.starts_with("GET /devtools/page/VK1 ") {
                        let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { return };
                        if let Some(Ok(Message::Text(txt))) = ws.next().await {
                            let req: Value = serde_json::from_str(&txt).unwrap();
                            *vk_urls_c.lock().unwrap() = req["params"]["urls"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .map(|v| v.as_str().unwrap().to_owned())
                                .collect();
                            let reply = json!({
                                "id": req["id"],
                                "result": {
                                    "cookies": [
                                        {"name":"remixnsid","value":"vk1.a.real","domain":".vk.ru","path":"/","secure":true,"httpOnly":true,"expires":2_500_000_000.0},
                                        {"name":"p","value":"p_real","domain":"login.vk.ru","path":"/","secure":true,"httpOnly":true,"expires":2_500_000_000.0}
                                    ]
                                }
                            });
                            let _ = ws.send(Message::Text(reply.to_string().into())).await;
                        }
                    }
                });
            }
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let decision = poll_cdp_until_authenticated(
            AuthService::Vk,
            &client,
            port,
            || false,
            cancel_rx,
            |validated| async move {
                assert_eq!(validated.cookies.len(), 2);
                assert!(validated.sc_oauth_token.is_none());
                HandoffOutcome::Authenticated
            },
        )
        .await;
        srv.abort();
        assert!(matches!(decision, PollDecision::Authenticated));
        assert_eq!(
            *vk_urls.lock().unwrap(),
            VK_COOKIE_URLS.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>()
        );

        // 2. SoundCloud flow: strictly queries soundcloud.com + secure.soundcloud.com and extracts oauth_token.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let sc_urls = Arc::new(Mutex::new(Vec::<String>::new()));
        let sc_urls_srv = Arc::clone(&sc_urls);
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { break };
                let sc_urls_c = Arc::clone(&sc_urls_srv);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = stream.peek(&mut buf).await else { return };
                    let head = String::from_utf8_lossy(&buf[..n]);
                    if head.starts_with("GET /json/list ") {
                        let _ = stream.read(&mut buf).await;
                        let body = json!([
                            {"type":"page","url":"https://soundcloud.com/discover","webSocketDebuggerUrl":format!("ws://127.0.0.1:{port}/devtools/page/SC1")}
                        ]).to_string();
                        let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else if head.starts_with("GET /devtools/page/SC1 ") {
                        let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { return };
                        if let Some(Ok(Message::Text(txt))) = ws.next().await {
                            let req: Value = serde_json::from_str(&txt).unwrap();
                            *sc_urls_c.lock().unwrap() = req["params"]["urls"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .map(|v| v.as_str().unwrap().to_owned())
                                .collect();
                            let reply = json!({
                                "id": req["id"],
                                "result": {
                                    "cookies": [
                                        {"name":"oauth_token","value":"2-999-sc","domain":".soundcloud.com","path":"/","secure":true,"httpOnly":false,"expires":2_500_000_000.0},
                                        {"name":"sc_sess","value":"ok","domain":"secure.soundcloud.com","path":"/","secure":true,"httpOnly":true,"session":true}
                                    ]
                                }
                            });
                            let _ = ws.send(Message::Text(reply.to_string().into())).await;
                        }
                    }
                });
            }
        });
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let decision = poll_cdp_until_authenticated(
            AuthService::SoundCloud,
            &client,
            port,
            || false,
            cancel_rx,
            |validated| async move {
                assert_eq!(validated.sc_oauth_token.as_deref(), Some("2-999-sc"));
                assert_eq!(validated.cookies.len(), 2);
                HandoffOutcome::Authenticated
            },
        )
        .await;
        srv.abort();
        assert!(matches!(decision, PollDecision::Authenticated));
        assert_eq!(
            *sc_urls.lock().unwrap(),
            SC_COOKIE_URLS.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>()
        );

        // 3. Window close by user returns ClosedByUser cleanly without error.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = listener.local_addr().unwrap().port();
        drop(listener);
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let decision = poll_cdp_until_authenticated(
            AuthService::Vk,
            &client,
            closed_port,
            || true,
            cancel_rx,
            |_| async { HandoffOutcome::Authenticated },
        )
        .await;
        assert!(matches!(decision, PollDecision::ClosedByUser));

        // 4. Explicit cancel during verification aborts cleanly with Cancelled.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { break };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = stream.peek(&mut buf).await else { return };
                    let head = String::from_utf8_lossy(&buf[..n]);
                    if head.starts_with("GET /json/list ") {
                        let _ = stream.read(&mut buf).await;
                        let body = json!([
                            {"type":"page","url":"https://open.spotify.com/","webSocketDebuggerUrl":format!("ws://127.0.0.1:{port}/devtools/page/SP9")}
                        ]).to_string();
                        let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else if head.starts_with("GET /devtools/page/SP9 ") {
                        let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { return };
                        if let Some(Ok(Message::Text(txt))) = ws.next().await {
                            let req: Value = serde_json::from_str(&txt).unwrap();
                            let reply = json!({
                                "id": req["id"],
                                "result": {
                                    "cookies": [
                                        {"name":"sp_dc","value":"tok","domain":".spotify.com","path":"/","secure":true,"httpOnly":true,"expires":2_500_000_000.0}
                                    ]
                                }
                            });
                            let _ = ws.send(Message::Text(reply.to_string().into())).await;
                        }
                    }
                });
            }
        });
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let cancel_slot = Arc::new(Mutex::new(Some(cancel_tx)));
        let decision = poll_cdp_until_authenticated(
            AuthService::Spotify,
            &client,
            port,
            || false,
            cancel_rx,
            move |_| {
                let slot = Arc::clone(&cancel_slot);
                async move {
                    if let Some(tx) = slot.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    HandoffOutcome::Authenticated
                }
            },
        )
        .await;
        srv.abort();
        assert!(matches!(decision, PollDecision::Cancelled));
    }

    #[test]
    fn strip_verbatim_prefix_removes_windows_extended_path_prefixes() {
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\C:\Users\me\AppData\Local\profile")),
            PathBuf::from(r"C:\Users\me\AppData\Local\profile")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\UNC\server\share\dir")),
            PathBuf::from(r"\\server\share\dir")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"C:\Users\me\profile")),
            PathBuf::from(r"C:\Users\me\profile")
        );
    }

    #[test]
    fn vk_page_selection_deprioritizes_challenge_and_auth_paths_and_sc_prefers_root_oauth_token() {
        let vk_challenge = json!({"type":"page","url":"https://vk.ru/challenge.html?tid=abc"});
        let vk_auth = json!({"type":"page","url":"https://vk.ru/auth"});
        let vk_feed = json!({"type":"page","url":"https://vk.ru/feed"});
        assert_eq!(
            select_service_page(AuthService::Vk, &[vk_challenge.clone(), vk_auth, vk_feed.clone()]),
            Some(&vk_feed)
        );
        // Falls back to transitional vk.ru page if it's the only VK page present.
        assert_eq!(
            select_service_page(AuthService::Vk, std::slice::from_ref(&vk_challenge)),
            Some(&vk_challenge)
        );

        let now = 1_800_000_000i64;
        let long_tok = "t".repeat(1024);
        let sc_raw = vec![
            json!({"name":"oauth_token","value":"secure-sub-tok","domain":"secure.soundcloud.com","path":"/","secure":true,"httpOnly":true,"expires":2_000_000_000.0}),
            json!({"name":"oauth_token","value":long_tok,"domain":".soundcloud.com","path":"/","secure":true,"httpOnly":false,"expires":2_000_000_000.0}),
        ];
        let validated = validate_service_cookies(AuthService::SoundCloud, &sc_raw, now).unwrap();
        assert_eq!(validated.sc_oauth_token.as_deref(), Some(long_tok.as_str()));
    }

    #[test]
    fn shutdown_all_cleans_up_releasing_handles_as_well_as_active_handles() {
        let root = std::env::temp_dir().join(format!("alcyrel-shutdown-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let root_canon = root.canonicalize().unwrap();
        let prof_active = uuid::Uuid::new_v4().to_string();
        let prof_releasing = uuid::Uuid::new_v4().to_string();
        let p_active = root_canon.join(&prof_active);
        let p_releasing = root_canon.join(&prof_releasing);
        std::fs::create_dir(&p_active).unwrap();
        std::fs::create_dir(&p_releasing).unwrap();

        let state = BrowserLoginState::new();
        let (_id1, _rx1, _f1, _g1, h_active) = state.reserve(AuthService::Vk, prof_active.clone()).unwrap();
        *h_active.lock().unwrap() = Some(OwnedBrowserHandle {
            child: None,
            root: root_canon.clone(),
            profile: p_active.clone(),
            ephemeral: true,
            #[cfg(windows)]
            job: None,
        });

        let (_id2, _rx2, _f2, _g2, h_releasing) = state.reserve(AuthService::Spotify, prof_releasing.clone()).unwrap();
        *h_releasing.lock().unwrap() = Some(OwnedBrowserHandle {
            child: None,
            root: root_canon.clone(),
            profile: p_releasing.clone(),
            ephemeral: true,
            #[cfg(windows)]
            job: None,
        });

        // Move Spotify attempt into `releasing` state via cancel().
        let _rel_rx = state.cancel(AuthService::Spotify).unwrap();
        assert!(!state.is_active(AuthService::Spotify));
        // Active profile names must protect BOTH active and releasing profiles from orphan cleanup.
        let protected = state.active_profile_names();
        assert!(protected.contains(&prof_active));
        assert!(protected.contains(&prof_releasing));

        // shutdown_all must clean up both active and releasing handles/profiles.
        state.shutdown_all();
        assert!(!p_active.exists(), "active profile must be deleted on shutdown_all");
        assert!(!p_releasing.exists(), "releasing profile must be deleted on shutdown_all");
        let _ = std::fs::remove_dir_all(&root_canon);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn real_installed_chromium_cdp_isolated_profile_roundtrip_and_cleanup() {
        let browsers = detect_chromium_browsers();
        assert!(
            !browsers.is_empty(),
            "expected at least one installed Chromium browser on Windows test host"
        );

        let root = std::env::temp_dir().join(format!("alcyrel-real-cdp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let root_canon = root.canonicalize().unwrap();

        // Exercise EVERY detected installed Chromium browser (e.g. both Chrome and Edge) through the
        // production BrowserProcess::start_with_candidates path (in headless mode).
        for candidate in &browsers {
            let profile_name = uuid::Uuid::new_v4().to_string();
            let profile = root_canon.join(&profile_name);
            let shared_handle: SharedHandle = Arc::new(Mutex::new(None));
            let cancelled_flag = Arc::new(AtomicBool::new(false));
            let (_cancel_tx, mut cancel_rx) = oneshot::channel();

            let proc = match BrowserProcess::start_with_candidates(
                vec![candidate.clone()],
                root_canon.clone(),
                profile_name,
                "about:blank",
                &["--headless=new"],
                shared_handle,
                cancelled_flag,
                &mut cancel_rx,
                |_| {},
            )
            .await
            .unwrap_or_else(|e| panic!("browser {:?} failed to start: {e}", candidate.kind))
            {
                StartOutcome::Ready(p) => p,
                StartOutcome::Cancelled => panic!("unexpected cancel"),
            };

            let pages = fetch_pages(&proc.client, proc.port)
                .await
                .expect("real Chromium /json/list must respond");
            let page = pages
                .iter()
                .find(|p| p["type"].as_str() == Some("page"))
                .expect("at least one page target");
            let page_ws =
                validate_page_socket(page["webSocketDebuggerUrl"].as_str().unwrap(), proc.port)
                    .expect("page websocket must match loopback port");

            let reply = cdp(
                &page_ws,
                "Network.getCookies",
                json!({ "urls": SPOTIFY_COOKIE_URLS }),
            )
            .await
            .expect("Network.getCookies must succeed on real Chromium");
            assert!(reply["cookies"].as_array().is_some());
            assert!(
                reply["cookies"].as_array().unwrap().is_empty(),
                "fresh isolated profile must never inherit personal browser cookies"
            );

            proc.close().await;
            assert!(
                !profile.exists(),
                "temporary isolated profile directory must be deleted on close ({:?})",
                candidate.kind
            );
        }

        // Verify post-spawn fallback: candidate #0 exits immediately without DevToolsActivePort,
        // so start_with_candidates cleans up candidate #0's profile and succeeds on candidate #1.
        let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let bogus_exit = BrowserCandidate {
            kind: BrowserKind::Opera,
            exe: PathBuf::from(&system_root).join(r"System32\where.exe"),
        };
        let real_fallback = browsers[0].clone();
        let initial_prof = uuid::Uuid::new_v4().to_string();
        let fallback_profiles = Arc::new(Mutex::new(Vec::<String>::new()));
        let fp_rec = Arc::clone(&fallback_profiles);
        let shared_handle: SharedHandle = Arc::new(Mutex::new(None));
        let cancelled_flag = Arc::new(AtomicBool::new(false));
        let (_cancel_tx, mut cancel_rx) = oneshot::channel();

        let fallback_proc = match BrowserProcess::start_with_candidates(
            vec![bogus_exit, real_fallback.clone()],
            root_canon.clone(),
            initial_prof.clone(),
            "about:blank",
            &["--headless=new"],
            shared_handle,
            cancelled_flag,
            &mut cancel_rx,
            move |next| fp_rec.lock().unwrap().push(next.to_owned()),
        )
        .await
        .expect("must fall back cleanly from immediately-exiting candidate #0 to real Chromium")
        {
            StartOutcome::Ready(p) => p,
            StartOutcome::Cancelled => panic!("unexpected cancel"),
        };
        assert_eq!(fallback_proc.kind, real_fallback.kind);
        assert!(
            !root_canon.join(&initial_prof).exists(),
            "failed candidate #0 profile must be cleaned up before fallback"
        );
        let recorded = fallback_profiles.lock().unwrap().clone();
        assert_eq!(recorded.len(), 1);
        fallback_proc.close().await;
        assert!(
            !root_canon.join(&recorded[0]).exists(),
            "fallback candidate profile must be deleted on close"
        );

        // Verify cancellation during startup cleans up immediately without leaking profiles.
        let cancel_prof = uuid::Uuid::new_v4().to_string();
        let shared_handle: SharedHandle = Arc::new(Mutex::new(None));
        let cancelled_flag = Arc::new(AtomicBool::new(false));
        let (cancel_tx, mut cancel_rx) = oneshot::channel();
        let _ = cancel_tx.send(());
        let res = BrowserProcess::start_with_candidates(
            vec![browsers[0].clone()],
            root_canon.clone(),
            cancel_prof.clone(),
            "about:blank",
            &["--headless=new"],
            shared_handle,
            cancelled_flag,
            &mut cancel_rx,
            |_| {},
        )
        .await
        .expect("cancelled startup must return Ok(Cancelled)");
        assert!(matches!(res, StartOutcome::Cancelled));
        assert!(!root_canon.join(&cancel_prof).exists());

        // Verify Persistent mode: Google/IdP cookies persist on disk across two browser launches
        // while `clear_service_cookies` wipes ONLY the target service's cookies (`sp_dc`), and
        // `remove_shared_profiles` resets the saved profile cleanly.
        let primary_browser = browsers[0].clone();
        let shared_dir = root_canon.join(primary_browser.kind.shared_profile_name());
        {
            let shared_handle: SharedHandle = Arc::new(Mutex::new(None));
            let cancelled_flag = Arc::new(AtomicBool::new(false));
            let (_cancel_tx, mut cancel_rx) = oneshot::channel();
            let proc1 = match BrowserProcess::start_with_mode(
                vec![primary_browser.clone()],
                root_canon.clone(),
                ProfileMode::Persistent,
                String::new(),
                "about:blank",
                &["--headless=new"],
                shared_handle,
                cancelled_flag,
                &mut cancel_rx,
                |_| {},
            )
            .await
            .expect("persistent launch #1 must succeed")
            {
                StartOutcome::Ready(p) => p,
                StartOutcome::Cancelled => panic!("unexpected cancel"),
            };

            let pages = fetch_pages(&proc1.client, proc1.port).await.unwrap();
            let page = pages.iter().find(|p| p["type"].as_str() == Some("page")).unwrap();
            let ws = validate_page_socket(page["webSocketDebuggerUrl"].as_str().unwrap(), proc1.port).unwrap();
            let exp = (now_secs() + 86_400) as f64;
            cdp(
                &ws,
                "Network.setCookie",
                json!({
                    "name": "SAPISID",
                    "value": "google-persisted-session",
                    "domain": ".google.com",
                    "path": "/",
                    "secure": true,
                    "httpOnly": true,
                    "expires": exp,
                }),
            )
            .await
            .expect("setting simulated Google persistent cookie must succeed");
            cdp(
                &ws,
                "Network.setCookie",
                json!({
                    "name": "sp_dc",
                    "value": "spotify-temp-session",
                    "domain": ".spotify.com",
                    "path": "/",
                    "secure": true,
                    "httpOnly": true,
                    "expires": exp,
                }),
            )
            .await
            .expect("setting Spotify cookie must succeed");

            clear_service_cookies(AuthService::Spotify, &proc1.client, proc1.port).await;
            proc1.close().await;
        }

        assert!(shared_dir.is_dir(), "persistent shared profile must remain on disk after close");
        assert!(has_saved_profiles(&root_canon));

        // Second launch on the same persistent profile (e.g. switching from Spotify to SoundCloud):
        // Google cookie MUST still be present on disk, while Spotify's `sp_dc` MUST be gone!
        {
            let shared_handle: SharedHandle = Arc::new(Mutex::new(None));
            let cancelled_flag = Arc::new(AtomicBool::new(false));
            let (_cancel_tx, mut cancel_rx) = oneshot::channel();
            let proc2 = match BrowserProcess::start_with_mode(
                vec![primary_browser],
                root_canon.clone(),
                ProfileMode::Persistent,
                String::new(),
                "about:blank",
                &["--headless=new"],
                shared_handle,
                cancelled_flag,
                &mut cancel_rx,
                |_| {},
            )
            .await
            .expect("persistent launch #2 must succeed cleanly even after prior DevToolsActivePort")
            {
                StartOutcome::Ready(p) => p,
                StartOutcome::Cancelled => panic!("unexpected cancel"),
            };

            let pages = fetch_pages(&proc2.client, proc2.port).await.unwrap();
            let page = pages.iter().find(|p| p["type"].as_str() == Some("page")).unwrap();
            let ws = validate_page_socket(page["webSocketDebuggerUrl"].as_str().unwrap(), proc2.port).unwrap();
            let sp_after = cdp(&ws, "Network.getCookies", json!({ "urls": SPOTIFY_COOKIE_URLS }))
                .await
                .unwrap();
            assert!(
                sp_after["cookies"].as_array().unwrap().is_empty(),
                "service cookies must be cleared from helper profile after handoff"
            );

            let google_after = cdp(
                &ws,
                "Network.getCookies",
                json!({ "urls": ["https://accounts.google.com/"] }),
            )
            .await
            .unwrap();
            let has_google = google_after["cookies"]
                .as_array()
                .unwrap()
                .iter()
                .any(|c| c["name"] == "SAPISID" && c["value"] == "google-persisted-session");
            assert!(
                has_google,
                "Google session cookie must persist across browser launches for 1-click sign-in"
            );
            proc2.close().await;
        }

        let removed = remove_shared_profiles(&root_canon).unwrap();
        assert_eq!(removed, 1);
        assert!(!has_saved_profiles(&root_canon));
        assert!(!shared_dir.exists());

        let _ = std::fs::remove_dir_all(&root_canon);
    }

    #[test]
    fn validate_sc_extension_cookies_accepts_both_oauth_token_and_secure_web_auth_session() {
        let now = 1_700_000_000;
        let with_www_token = vec![json!({
            "name": "oauth_token",
            "value": "2-123456-78901234-abcdef123456",
            "domain": "www.soundcloud.com",
            "path": "/",
            "secure": true,
            "httpOnly": false,
            "expires": now + 86_400
        })];
        let v1 = validate_sc_extension_cookies(&with_www_token, now)
            .expect("www.soundcloud.com oauth_token accepted");
        assert_eq!(
            v1.sc_oauth_token.as_deref(),
            Some("2-123456-78901234-abcdef123456")
        );

        let web_auth_only = vec![
            json!({
                "name": "__Secure-sc_session",
                "value": "live_web_auth_session_cookie",
                "domain": "secure.soundcloud.com",
                "path": "/",
                "secure": true,
                "httpOnly": true,
                "expires": now + 86_400
            }),
            json!({
                "name": "sc_api_auth_sid",
                "value": "api_auth_cookie_val",
                "domain": "api-auth.soundcloud.com",
                "path": "/",
                "secure": true,
                "httpOnly": true,
                "expires": now + 86_400
            }),
            json!({
                "name": "oauth_refresh_token",
                "value": "\"rt-123456-abcdef\"",
                "domain": ".soundcloud.com",
                "path": "/",
                "secure": true,
                "httpOnly": true,
                "expires": now + 86_400
            }),
        ];
        let v2 = validate_sc_extension_cookies(&web_auth_only, now)
            .expect("secure + api-auth + oauth_refresh_token cookies accepted");
        assert!(v2.sc_oauth_token.is_none());
        assert_eq!(v2.sc_refresh_token.as_deref(), Some("rt-123456-abcdef"));
        assert_eq!(v2.cookies.len(), 3);
    }
}
