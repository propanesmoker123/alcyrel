//! Plain-text troubleshooting journal (Settings → Журнал). Two files of up to 5 MB each — the
//! current one and the previous one — so it never takes more than ~10 MB. Callers must never
//! pass tokens, cookies, URL queries or what the user listens to; `sanitize` also strips common
//! secret patterns defensively before writing to disk.

use std::cell::Cell;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager};

use crate::http::Http;

pub const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
const CURRENT: &str = "nocturne.log";
const PREVIOUS: &str = "nocturne.1.log";
const MAX_LINE: usize = 600;
const MAX_CONTEXT_LINES: usize = 16;
/// How much the "Скопировать" button hands over: enough for a session, small enough to paste.
const TAIL_BYTES: u64 = 96 * 1024;

pub struct Journal {
    dir: PathBuf,
    max: u64,
    file: Option<File>,
    size: u64,
}

impl Journal {
    pub fn open(dir: PathBuf, max: u64) -> Self {
        let _ = fs::create_dir_all(&dir);
        let mut j = Journal { dir, max, file: None, size: 0 };
        j.reopen();
        j
    }

    fn reopen(&mut self) {
        self.file = OpenOptions::new().create(true).append(true).open(self.dir.join(CURRENT)).ok();
        self.size = self.file.as_ref().and_then(|f| f.metadata().ok()).map(|m| m.len()).unwrap_or(0);
    }

    fn rotate(&mut self) {
        self.file = None;
        let cur = self.dir.join(CURRENT);
        let prev = self.dir.join(PREVIOUS);
        let renamed = fs::rename(&cur, &prev).is_ok()
            || (fs::remove_file(&prev).is_ok() && fs::rename(&cur, &prev).is_ok());
        if !renamed {
            let _ = OpenOptions::new().create(true).write(true).truncate(true).open(&cur);
        }
        self.reopen();
    }

    pub fn append(&mut self, line: &str) {
        let bytes = line.as_bytes();
        if self.size > 0 && self.size + bytes.len() as u64 > self.max {
            self.rotate();
        }
        if let Some(f) = self.file.as_mut() {
            if f.write_all(bytes).is_ok() {
                self.size += bytes.len() as u64;
            }
        }
    }

    /// The newest `max_bytes` of the journal (previous file first), cut at a line start.
    pub fn tail(&self, max_bytes: u64) -> String {
        let current = read_tail(&self.dir.join(CURRENT), max_bytes);
        let left = max_bytes.saturating_sub(current.len() as u64);
        let mut out = if left > 0 { read_tail(&self.dir.join(PREVIOUS), left) } else { Vec::new() };
        out.extend_from_slice(&current);
        let start = if out.len() as u64 >= max_bytes { out.iter().position(|&b| b == b'\n').map(|i| i + 1).unwrap_or(0) } else { 0 };
        String::from_utf8_lossy(&out[start..]).into_owned()
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }
}

fn read_tail(path: &Path, max_bytes: u64) -> Vec<u8> {
    let Ok(mut f) = File::open(path) else { return Vec::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let from = len.saturating_sub(max_bytes);
    if f.seek(SeekFrom::Start(from)).is_err() {
        return Vec::new();
    }
    let mut buf = Vec::new();
    let _ = f.read_to_end(&mut buf);
    buf
}

fn is_url_delim(b: u8, in_brackets: bool) -> bool {
    if b == b']' && in_brackets {
        return false;
    }
    b.is_ascii_whitespace() || matches!(b, b'"' | b'\'' | b'<' | b'>' | b')' | b']' | b'}' | b',')
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
}

fn is_kv_value_delim(b: u8) -> bool {
    b.is_ascii_whitespace() || matches!(b, b';' | b',' | b'\'' | b'"' | b'&' | b'}' | b']')
}

fn match_ci_prefix<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    if s.len() < prefix.len() || !s.is_char_boundary(prefix.len()) {
        return None;
    }
    let head = &s[..prefix.len()];
    if head.eq_ignore_ascii_case(prefix) {
        Some(head)
    } else {
        None
    }
}

fn redact_urls(input: &str) -> String {
    const SCHEMES: &[&str] = &[
        "https://",
        "http://",
        "socks5h://",
        "socks5://",
        "wss://",
        "ws://",
        "nocturne://",
    ];
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        let rest = &input[i..];
        let matched = SCHEMES
            .iter()
            .find_map(|scheme| match_ci_prefix(rest, scheme).map(|head| (head, scheme.len())));
        if let Some((scheme_raw, scheme_len)) = matched {
            let after_scheme = &rest[scheme_len..];
            let mut in_brackets = false;
            let mut url_body_len = after_scheme.len();
            for (idx, b) in after_scheme.bytes().enumerate() {
                if b == b'[' {
                    in_brackets = true;
                } else if b == b']' && in_brackets {
                    in_brackets = false;
                    continue;
                }
                if is_url_delim(b, in_brackets) {
                    url_body_len = idx;
                    break;
                }
            }
            if url_body_len > 0 {
                let body = &after_scheme[..url_body_len];
                let (before_frag, has_frag) = match body.find('#') {
                    Some(f) => (&body[..f], true),
                    None => (body, false),
                };
                let (before_query, has_query) = match before_frag.find('?') {
                    Some(q) => (&before_frag[..q], true),
                    None => (before_frag, false),
                };
                let (authority, path) = match before_query.find('/') {
                    Some(s) => (&before_query[..s], &before_query[s..]),
                    None => (before_query, ""),
                };
                out.push_str(scheme_raw);
                if let Some((_, host)) = authority.rsplit_once('@') {
                    out.push_str("***@");
                    out.push_str(host);
                } else {
                    out.push_str(authority);
                }
                out.push_str(path);
                if has_query {
                    out.push_str("?...");
                }
                if has_frag {
                    out.push_str("#...");
                }
                i += scheme_len + url_body_len;
                continue;
            }
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_auth_schemes(input: &str) -> String {
    const SCHEMES: &[&str] = &["Bearer", "OAuth", "Basic"];
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        let prev_is_word = i > 0 && is_word_byte(bytes[i - 1]);
        let rest = &input[i..];
        if !prev_is_word {
            if let Some((matched, len)) = SCHEMES
                .iter()
                .find_map(|s| match_ci_prefix(rest, s).map(|h| (h, s.len())))
            {
                let after = &rest[len..];
                let ws_len = after.bytes().take_while(|b| *b == b' ' || *b == b'\t').count();
                if ws_len > 0 {
                    let tok_part = &after[ws_len..];
                    let tok_len = tok_part.bytes().take_while(|b| is_token_byte(*b)).count();
                    if tok_len >= 6 {
                        out.push_str(matched);
                        out.push_str(" ***");
                        i += len + ws_len + tok_len;
                        continue;
                    }
                }
            }
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_secret_kvs(input: &str) -> String {
    const KEYS: &[&str] = &[
        "access_token",
        "accessToken",
        "refresh_token",
        "refreshToken",
        "id_token",
        "idToken",
        "client_token",
        "clientToken",
        "client_secret",
        "clientSecret",
        "license_auth_token",
        "licenseAuthToken",
        "oauth_token",
        "oauthToken",
        "password",
        "passwd",
        "secret",
        "set-cookie",
        "cookie",
        "authorization",
        "api_key",
        "apiKey",
        "apikey",
        "x-nocturne-token",
        "remixsid",
        "remixnsid",
        "sp_dc",
    ];
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        let prev_is_word = i > 0 && is_word_byte(bytes[i - 1]);
        let rest = &input[i..];
        if !prev_is_word {
            if let Some((key_raw, key_len)) = KEYS
                .iter()
                .find_map(|k| match_ci_prefix(rest, k).map(|h| (h, k.len())))
            {
                let after_key = &rest[key_len..];
                let key_close_quote = usize::from(matches!(
                    after_key.as_bytes().first(),
                    Some(b'"' | b'\'')
                ));
                let after_kq = &after_key[key_close_quote..];
                let ws1 = after_kq.bytes().take_while(|b| *b == b' ' || *b == b'\t').count();
                if let Some(&sep) = after_kq.as_bytes().get(ws1) {
                    if sep == b'=' || sep == b':' {
                        let after_sep = &after_kq[ws1 + 1..];
                        let ws2 = after_sep.bytes().take_while(|b| *b == b' ' || *b == b'\t').count();
                        let after_ws2 = &after_sep[ws2..];
                        let open_quote = after_ws2
                            .as_bytes()
                            .first()
                            .copied()
                            .filter(|b| *b == b'"' || *b == b'\'');
                        let val_start = usize::from(open_quote.is_some());
                        let val_part = &after_ws2[val_start..];
                        // Preserve already-redacted "Authorization: Bearer ***".
                        let already_redacted_scheme = ["Bearer ***", "OAuth ***", "Basic ***"]
                            .iter()
                            .any(|p| match_ci_prefix(val_part, p).is_some());
                        if !already_redacted_scheme {
                            let val_len = if let Some(q) = open_quote {
                                val_part.bytes().position(|b| b == q).unwrap_or(val_part.len())
                            } else if key_raw.eq_ignore_ascii_case("authorization") {
                                // Redact entire header value up to `;`, `,`, or EOL (e.g. `Token abc123`).
                                val_part
                                    .bytes()
                                    .position(|b| matches!(b, b';' | b',' | b'\r' | b'\n' | b'"' | b'\''))
                                    .unwrap_or(val_part.len())
                            } else {
                                val_part
                                    .bytes()
                                    .position(is_kv_value_delim)
                                    .unwrap_or(val_part.len())
                            };
                            if val_len > 0 {
                                out.push_str(key_raw);
                                out.push_str(&after_key[..key_close_quote + ws1 + 1 + ws2 + val_start]);
                                out.push_str("***");
                                i += key_len + key_close_quote + ws1 + 1 + ws2 + val_start + val_len;
                                continue;
                            }
                        }
                    }
                }
            }
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Defensively strips URL credentials/queries, auth bearer tokens, and secret key-value pairs.
pub fn redact_secrets(msg: &str) -> String {
    let step1 = redact_urls(msg);
    let step2 = redact_auth_schemes(&step1);
    redact_secret_kvs(&step2)
}

/// One line per entry, redacted and bounded, so a hostile or huge message cannot bloat or leak.
pub fn sanitize(msg: &str) -> String {
    let redacted = redact_secrets(msg);
    let mut out = String::new();
    let mut chars = redacted.chars().take(MAX_LINE + 1).map(|c| if c.is_control() { ' ' } else { c });
    for ch in chars.by_ref().take(MAX_LINE) {
        out.push(ch);
    }
    if chars.next().is_some() {
        out.push('…');
    }
    out
}

/// "2026-10-06 13:45:07 UTC" from a Unix time in seconds.
pub fn timestamp(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil-from-days (H. Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02} UTC", rem / 3600, rem % 3600 / 60, rem % 60)
}

static SINK: OnceLock<Mutex<Journal>> = OnceLock::new();
static APP_STARTED_AT: OnceLock<Instant> = OnceLock::new();
static PANIC_HOOK_INSTALLED: OnceLock<()> = OnceLock::new();

pub fn init(app: &AppHandle) {
    let _ = APP_STARTED_AT.get_or_init(Instant::now);
    let Ok(dir) = app.path().app_log_dir() else { return };
    let _ = SINK.set(Mutex::new(Journal::open(dir, MAX_FILE_BYTES)));
    let webview = tauri::webview_version().unwrap_or_else(|_| "?".into());
    write(
        "app",
        &format!("Alcyrel {} started ({} {}, WebView2 {webview})", app.package_info().version, std::env::consts::OS, std::env::consts::ARCH),
    );
}

thread_local! {
    static IN_PANIC_HOOK: Cell<bool> = const { Cell::new(false) };
}

fn write_nonblocking(area: &str, msg: &str) {
    let msg = sanitize(msg);
    if cfg!(debug_assertions) {
        eprintln!("[{area}] {msg}");
    }
    let Some(sink) = SINK.get() else { return };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    if let Ok(mut j) = sink.try_lock() {
        j.append(&format!("{} [{area}] {msg}\n", timestamp(now)));
    }
}

/// Captures unexpected Rust panics into the troubleshooting journal before delegating to the default hook.
/// Guarded against reentrancy and uses non-blocking `try_lock` so panicking while holding the journal lock never deadlocks.
pub fn install_panic_hook() {
    let _ = PANIC_HOOK_INSTALLED.get_or_init(|| {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let reentered = IN_PANIC_HOOK.with(|flag| {
                if flag.get() {
                    true
                } else {
                    flag.set(true);
                    false
                }
            });
            if !reentered {
                let loc = info
                    .location()
                    .map(|l| format!("{}:{}", l.file(), l.line()))
                    .unwrap_or_else(|| "unknown".into());
                let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
                    (*s).to_string()
                } else if let Some(s) = info.payload().downcast_ref::<String>() {
                    s.clone()
                } else {
                    "non-string panic payload".into()
                };
                write_nonblocking("panic", &format!("{loc}: {payload}"));
                IN_PANIC_HOOK.with(|flag| flag.set(false));
            }
            prev(info);
        }));
    });
}

pub fn write(area: &str, msg: &str) {
    let msg = sanitize(msg);
    if cfg!(debug_assertions) {
        eprintln!("[{area}] {msg}");
    }
    let Some(sink) = SINK.get() else { return };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    if let Ok(mut j) = sink.lock() {
        j.append(&format!("{} [{area}] {msg}\n", timestamp(now)));
    }
}

fn valid_area(area: &str) -> bool {
    !area.is_empty() && area.len() <= 16 && area.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')
}

#[tauri::command]
pub fn journal_write(area: String, message: String) {
    if valid_area(&area) {
        write(&area, &message);
    }
}

pub fn tail() -> String {
    SINK.get().and_then(|s| s.lock().ok().map(|j| j.tail(TAIL_BYTES))).unwrap_or_default()
}

pub fn format_diagnostic_header(
    version: &str,
    webview: &str,
    uptime_secs: u64,
    proxy_summary: &str,
    discord_summary: &str,
    obs_summary: &str,
    context: Option<&str>,
) -> String {
    let mut out = String::from("=== Alcyrel Diagnostics ===\n");
    out.push_str(&format!(
        "app: version={} os={}/{} webview={} uptime={}s\n",
        sanitize(version),
        std::env::consts::OS,
        std::env::consts::ARCH,
        sanitize(webview),
        uptime_secs
    ));
    out.push_str(&format!(
        "net: proxy={} discord={} obs={}\n",
        sanitize(proxy_summary),
        sanitize(discord_summary),
        sanitize(obs_summary)
    ));
    if let Some(ctx) = context {
        for line in ctx.lines().filter(|l| !l.trim().is_empty()).take(MAX_CONTEXT_LINES) {
            out.push_str(&sanitize(line));
            out.push('\n');
        }
    }
    out.push_str("=== Journal ===\n");
    out
}

pub async fn build_diagnostic_tail(app: &AppHandle, http: &Http, context: Option<&str>) -> String {
    let version = app.package_info().version.to_string();
    let webview = tauri::webview_version().unwrap_or_else(|_| "?".into());
    let uptime_secs = APP_STARTED_AT.get().map(|t| t.elapsed().as_secs()).unwrap_or(0);
    let proxy_summary = http.network.diagnostic_summary();
    let discord_summary = app
        .try_state::<crate::discord_rpc::DiscordRpcState>()
        .map(|st| {
            let s = st.status();
            if !s.configured {
                "unconfigured"
            } else if s.connected {
                "connected"
            } else {
                "idle"
            }
        })
        .unwrap_or("off")
        .to_string();
    let obs_summary = app
        .try_state::<crate::obs_overlay::ObsOverlayState>()
        .map(|st| {
            let s = st.status_snapshot();
            if s.running {
                format!("on(:{})", s.port)
            } else if s.error.is_some() {
                "err".to_string()
            } else {
                "off".to_string()
            }
        })
        .unwrap_or_else(|| "off".to_string());
    let header = format_diagnostic_header(
        &version,
        &webview,
        uptime_secs,
        &proxy_summary,
        &discord_summary,
        &obs_summary,
        context,
    );
    let body = tauri::async_runtime::spawn_blocking(tail).await.unwrap_or_default();
    format!("{header}{body}")
}

#[tauri::command]
pub async fn journal_tail(app: AppHandle, context: Option<String>) -> String {
    let http = app.state::<Http>();
    build_diagnostic_tail(&app, &http, context.as_deref()).await
}

#[tauri::command]
pub async fn journal_open_dir(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = SINK.get().and_then(|s| s.lock().ok().map(|j| j.dir().to_path_buf())).ok_or("journal is off")?;
    tauri::async_runtime::spawn_blocking(move || {
        app.opener().open_path(dir.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("nocturne-journal-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn rotates_into_one_previous_file() {
        let dir = temp_dir();
        let mut j = Journal::open(dir.clone(), 40);
        for i in 0..10 {
            j.append(&format!("line {i:02} ........\n")); // 17 bytes: two fit under 40
        }
        let cur = fs::read_to_string(dir.join(CURRENT)).unwrap();
        let prev = fs::read_to_string(dir.join(PREVIOUS)).unwrap();
        assert_eq!(cur, "line 08 ........\nline 09 ........\n");
        assert_eq!(prev, "line 06 ........\nline 07 ........\n");
        assert!(fs::read_dir(&dir).unwrap().count() == 2, "never more than two files");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn keeps_appending_across_restarts() {
        let dir = temp_dir();
        Journal::open(dir.clone(), 1000).append("a\n");
        Journal::open(dir.clone(), 1000).append("b\n");
        assert_eq!(fs::read_to_string(dir.join(CURRENT)).unwrap(), "a\nb\n");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn tail_spans_both_files_and_starts_on_a_line() {
        let dir = temp_dir();
        let mut j = Journal::open(dir.clone(), 40);
        for i in 0..6 {
            j.append(&format!("line {i:02} ........\n"));
        }
        assert_eq!(j.tail(1000), "line 02 ........\nline 03 ........\nline 04 ........\nline 05 ........\n");
        assert_eq!(j.tail(30), "line 05 ........\n");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn sanitize_flattens_and_bounds() {
        assert_eq!(sanitize("a\nb\r\tc"), "a b  c");
        assert_eq!(sanitize(&"x".repeat(700)).chars().count(), MAX_LINE + 1);
    }

    #[test]
    fn timestamps_are_utc_calendar_dates() {
        assert_eq!(timestamp(0), "1970-01-01 00:00:00 UTC");
        assert_eq!(timestamp(1_791_291_372), "2026-10-06 12:56:12 UTC");
        assert_eq!(timestamp(951_782_400), "2000-02-29 00:00:00 UTC");
    }

    #[test]
    fn frontend_areas_are_short_lowercase_words() {
        assert!(valid_area("player"));
        assert!(valid_area("log-in"));
        assert!(!valid_area(""));
        assert!(!valid_area("Player"));
        assert!(!valid_area("a b"));
        assert!(!valid_area(&"a".repeat(17)));
    }

    #[test]
    fn rotate_truncates_current_when_previous_cannot_be_replaced() {
        let dir = temp_dir();
        // Block PREVIOUS with a directory so both rename and remove_file fail.
        fs::create_dir(dir.join(PREVIOUS)).unwrap();
        let mut j = Journal::open(dir.clone(), 40);
        for i in 0..6 {
            j.append(&format!("line {i:02} ........\n"));
        }
        let cur = fs::read_to_string(dir.join(CURRENT)).unwrap();
        assert_eq!(cur, "line 04 ........\nline 05 ........\n");
        assert!(j.size <= 40);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn redact_secrets_strips_tokens_credentials_and_queries() {
        let bearer = sanitize("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig");
        assert!(!bearer.contains("eyJhbGci"));
        assert!(bearer.contains("Bearer ***"));

        let url = sanitize("GET https://user:secret@proxy.example:8080/api?access_token=abc&v=1 failed");
        assert_eq!(url, "GET https://***@proxy.example:8080/api?... failed");

        let socks = sanitize("dial socks5h://alice:hunter2@198.51.100.7:10808 timeout");
        assert_eq!(socks, "dial socks5h://***@198.51.100.7:10808 timeout");

        let kv = sanitize("cookie=remixsid=987654321; password=mysecretpass");
        assert!(!kv.contains("987654321"));
        assert!(!kv.contains("mysecretpass"));

        let json_secret = sanitize(r#"err={"access_token":"vk1.a.SUPERSECRET","clientSecret":"topsecret","password":"pw"}"#);
        assert!(!json_secret.contains("SUPERSECRET"));
        assert!(!json_secret.contains("topsecret"));
        assert!(!json_secret.contains("\"pw\""));

        let deep = sanitize("opened nocturne://together?code=ABCD-EFGH-JKLM-NPQR#frag");
        assert_eq!(deep, "opened nocturne://together?...#...");

        let ipv6 = sanitize("GET https://[::1]:8443/api?token=secret123#hash failed");
        assert_eq!(ipv6, "GET https://[::1]:8443/api?...#... failed");
    }

    #[test]
    fn format_diagnostic_header_includes_runtime_metadata_and_redacts_context() {
        let header = format_diagnostic_header(
            "0.4.4",
            "131.0.2903.51",
            125,
            "mode=custom services=[sc:socks5h,youtube:https]",
            "connected",
            "on(:47312)",
            Some("services: active=youtube connected=[vk,youtube]\nleaked: Bearer secretToken12345"),
        );
        assert!(header.starts_with("=== Alcyrel Diagnostics ===\n"));
        assert!(header.contains("version=0.4.4"));
        assert!(header.contains("webview=131.0.2903.51"));
        assert!(header.contains("uptime=125s"));
        assert!(header.contains("proxy=mode=custom services=[sc:socks5h,youtube:https]"));
        assert!(header.contains("discord=connected"));
        assert!(header.contains("obs=on(:47312)"));
        assert!(header.contains("services: active=youtube connected=[vk,youtube]"));
        assert!(!header.contains("secretToken12345"));
        assert!(header.ends_with("=== Journal ===\n"));
    }
}
