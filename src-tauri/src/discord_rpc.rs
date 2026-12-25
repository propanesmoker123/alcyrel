//! Pure-Rust Discord Rich Presence («Слушает в Alcyrel») over Windows Named Pipe IPC.
//!
//! Connects directly to `\\?\pipe\discord-ipc-0`..`9` without external RPC crates, performs the
//! binary little-endian Discord IPC v1 handshake, and sends Listening (`type: 2`) `SET_ACTIVITY`
//! payloads with live progress timestamps, sanitized artwork URLs, and clickable action buttons.
//!
//! When no Discord Application ID is compiled in (`ALCYREL_DISCORD_CLIENT_ID` or
//! [`DEFAULT_DISCORD_CLIENT_ID`]) or Discord is not running, all commands degrade to silent,
//! non-blocking no-ops with a 10-second reconnect backoff.

#![cfg_attr(not(windows), allow(dead_code))]

#[cfg(windows)]
use std::fs::{File, OpenOptions};
use std::io::Read;
#[cfg(any(windows, test))]
use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
#[cfg(windows)]
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;
use url::{Host, Url};
#[cfg(windows)]
use uuid::Uuid;

/// Compile-time fallback Discord Application ID (Snowflake: 17..=22 ASCII digits).
/// Override at build time with the `ALCYREL_DISCORD_CLIENT_ID` environment variable.
pub const DEFAULT_DISCORD_CLIENT_ID: &str = "1585877808679489548";

pub const OP_HANDSHAKE: u32 = 0;
pub const OP_FRAME: u32 = 1;
pub const OP_CLOSE: u32 = 2;
pub const OP_PING: u32 = 3;
pub const OP_PONG: u32 = 4;

/// Hard upper bound for a single Discord IPC frame payload to prevent OOM on malformed data.
pub const MAX_IPC_FRAME_BYTES: usize = 256 * 1024;
/// Discord enforces a strict 32-byte UTF-8 ceiling on button labels (critical for Cyrillic).
pub const MAX_BUTTON_LABEL_BYTES: usize = 32;
pub const ALCYREL_ASSET_KEY: &str = "alcyrel";
pub const ALCYREL_SITE_URL: &str = "https://alcyrel.space";

const MAX_FIELD_CHARS: usize = 128;
const MAX_COVER_URL_LEN: usize = 256;
const MAX_DETAIL_URL_LEN: usize = 256;
const MAX_BUTTON_URL_LEN: usize = 512;
const MAX_DURATION_SECS: f64 = 7.0 * 86_400.0;
const MIN_DURATION_FOR_TIMESTAMPS_SECS: f64 = 0.5;
/// Discord `status_display_type`: 0 = App name, 1 = State (artist), 2 = Details (track title).
const STATUS_DISPLAY_DETAILS: u8 = 2;
const FALLBACK_TITLE: &str = "Без названия";
const FALLBACK_ARTIST: &str = "Неизвестный исполнитель";
const FALLBACK_SERVICE: &str = "Alcyrel";
const PAUSED_SMALL_TEXT: &str = "На паузе · Alcyrel";
const BUTTON_LISTEN_TOGETHER_LABEL: &str = "Слушать вместе";
const BUTTON_OPEN_TRACK_LABEL: &str = "Открыть трек";
const BUTTON_DOWNLOAD_LABEL: &str = "Скачать Alcyrel";
const MAIN_WINDOW_ONLY_ERR: &str = "Команда доступна только в главном окне";

#[cfg(windows)]
const CONNECT_BACKOFF: Duration = Duration::from_secs(10);
#[cfg(any(windows, test))]
const MAX_CONTROL_FRAMES: usize = 8;

/// Validates a Discord Application ID snowflake (17..=22 ASCII digits after trimming).
fn validate_client_id(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if (17..=22).contains(&trimmed.len()) && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        Some(trimmed)
    } else {
        None
    }
}

/// Resolves the compile-time Discord Application ID from `ALCYREL_DISCORD_CLIENT_ID`,
/// falling back to [`DEFAULT_DISCORD_CLIENT_ID`]. Returns `None` when unconfigured.
pub fn configured_client_id() -> Option<&'static str> {
    if let Some(env_id) = option_env!("ALCYREL_DISCORD_CLIENT_ID").and_then(validate_client_id) {
        return Some(env_id);
    }
    validate_client_id(DEFAULT_DISCORD_CLIENT_ID)
}

/// Encodes a Discord IPC binary frame: `[opcode: u32 LE][payload_len: u32 LE][utf8 JSON]`.
pub fn encode_frame(op: u32, payload: &Value) -> Result<Vec<u8>, String> {
    let body = serde_json::to_vec(payload).map_err(|e| format!("IPC JSON encode failed: {e}"))?;
    if body.len() > MAX_IPC_FRAME_BYTES {
        return Err(format!(
            "IPC frame payload too large: {} bytes (max {MAX_IPC_FRAME_BYTES})",
            body.len()
        ));
    }
    let len = u32::try_from(body.len()).map_err(|_| "IPC frame length overflow".to_string())?;
    let mut frame = Vec::with_capacity(8 + body.len());
    frame.extend_from_slice(&op.to_le_bytes());
    frame.extend_from_slice(&len.to_le_bytes());
    frame.extend_from_slice(&body);
    Ok(frame)
}

/// Reads and decodes a single Discord IPC binary frame, rejecting frames above [`MAX_IPC_FRAME_BYTES`].
pub fn read_frame<R: Read>(reader: &mut R) -> Result<(u32, Value), String> {
    let mut header = [0u8; 8];
    reader
        .read_exact(&mut header)
        .map_err(|e| format!("IPC read header failed: {e}"))?;
    let op = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
    let len = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
    if len > MAX_IPC_FRAME_BYTES {
        return Err(format!(
            "IPC frame exceeds limit: {len} bytes (max {MAX_IPC_FRAME_BYTES})"
        ));
    }
    let mut buf = vec![0u8; len];
    reader
        .read_exact(&mut buf)
        .map_err(|e| format!("IPC read body failed: {e}"))?;
    let payload: Value =
        serde_json::from_slice(&buf).map_err(|e| format!("IPC JSON decode failed: {e}"))?;
    Ok((op, payload))
}

#[derive(Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiscordPresenceUpdate {
    pub title: String,
    pub artist: String,
    pub album: Option<String>,
    pub service_name: String,
    pub cover_url: Option<String>,
    pub track_url: Option<String>,
    #[serde(default)]
    pub join_url: Option<String>,
    pub duration_sec: f64,
    pub position_sec: f64,
    pub playing: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscordRpcStatus {
    pub configured: bool,
    pub connected: bool,
}

fn clean_whitespace(raw: &str) -> String {
    let replaced: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    replaced.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Sanitizes a Rich Presence string field to Discord's 2..=128 character requirement.
/// Single-character values are padded with U+200B so Discord never rejects them.
fn fit_presence_field(raw: &str, fallback: &str) -> String {
    let mut text = clean_whitespace(raw);
    if text.is_empty() {
        text = clean_whitespace(fallback);
    }
    let char_count = text.chars().count();
    if char_count > MAX_FIELD_CHARS {
        let prefix: String = text.chars().take(MAX_FIELD_CHARS - 1).collect();
        text = format!("{}…", prefix.trim_end());
    }
    if text.chars().count() == 1 {
        text.push('\u{200B}');
    }
    text
}

/// Cleanly truncates a UTF-8 string so its byte length never exceeds `max_bytes`,
/// respecting Unicode character boundaries and appending `…` when clipped.
pub fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    if max_bytes == 0 {
        return String::new();
    }
    const ELLIPSIS: &str = "…";
    if max_bytes <= ELLIPSIS.len() {
        let mut end = 0;
        for (idx, ch) in input.char_indices() {
            let next = idx + ch.len_utf8();
            if next > max_bytes {
                break;
            }
            end = next;
        }
        return input[..end].to_string();
    }
    let budget = max_bytes - ELLIPSIS.len();
    let mut end = 0;
    for (idx, ch) in input.char_indices() {
        let next = idx + ch.len_utf8();
        if next > budget {
            break;
        }
        end = next;
    }
    let prefix = input[..end].trim_end();
    format!("{prefix}{ELLIPSIS}")
}

fn sanitize_https_url_with_max(raw: Option<&str>, max_len: usize) -> Option<&str> {
    let s = raw?.trim();
    if s.is_empty() || s.len() > max_len {
        return None;
    }
    if s.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let authority = s
        .split_once("://")?
        .1
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    // Reject explicit userinfo (including empty `@host`), explicit ports (`:443`/`:8443`), and IPv6 literals.
    if authority.is_empty() || authority.contains('@') || authority.contains(':') {
        return None;
    }
    let parsed = Url::parse(s).ok()?;
    if parsed.scheme() != "https"
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    match parsed.host()? {
        Host::Domain(host) => {
            let clean = host.trim_end_matches('.').to_ascii_lowercase();
            if !clean.contains('.')
                || clean == "localhost"
                || clean.ends_with(".localhost")
                || clean.ends_with(".local")
            {
                return None;
            }
            Some(s)
        }
        Host::Ipv4(_) | Host::Ipv6(_) => None,
    }
}

/// Validates a public HTTPS artwork URL suitable for Discord `assets.large_image` (<= 256 bytes).
pub fn sanitize_https_url(raw: Option<&str>) -> Option<&str> {
    sanitize_https_url_with_max(raw, MAX_COVER_URL_LEN)
}

fn is_allowed_track_host(host: &str) -> bool {
    let clean = host.trim_end_matches('.').to_ascii_lowercase();
    if clean == "open.spotify.com" || clean == "youtu.be" || clean == "www.youtu.be" {
        return true;
    }
    const ALLOWED_ROOTS: &[&str] = &["vk.com", "vk.ru", "soundcloud.com", "youtube.com"];
    ALLOWED_ROOTS
        .iter()
        .any(|root| clean == *root || clean.ends_with(&format!(".{root}")))
}

/// Validates a public HTTPS track link restricted to supported music platforms.
pub fn sanitize_track_url(raw: Option<&str>) -> Option<&str> {
    let s = sanitize_https_url_with_max(raw, MAX_BUTTON_URL_LEN)?;
    let parsed = Url::parse(s).ok()?;
    match parsed.host()? {
        Host::Domain(host) if is_allowed_track_host(host) => Some(s),
        _ => None,
    }
}

fn is_crockford_base32_char(b: u8) -> bool {
    matches!(
        b,
        b'0'..=b'9'
            | b'A'..=b'H'
            | b'J'..=b'K'
            | b'M'..=b'N'
            | b'P'..=b'T'
            | b'V'..=b'Z'
    )
}

fn is_valid_together_code(code: &str) -> bool {
    let bytes = code.as_bytes();
    if bytes.len() != 19 {
        return false;
    }
    bytes.iter().enumerate().all(|(idx, &b)| {
        if idx == 4 || idx == 9 || idx == 14 {
            b == b'-'
        } else {
            is_crockford_base32_char(b)
        }
    })
}

/// Validates a «Слушать вместе» handoff URL strictly pinned to `https://alcyrel.space/join/#XXXX-XXXX-XXXX-XXXX`.
pub fn sanitize_join_url(raw: Option<&str>) -> Option<&str> {
    let s = sanitize_https_url_with_max(raw, MAX_BUTTON_URL_LEN)?;
    let parsed = Url::parse(s).ok()?;
    let Host::Domain(host) = parsed.host()? else {
        return None;
    };
    if !host.trim_end_matches('.').eq_ignore_ascii_case("alcyrel.space") {
        return None;
    }
    if parsed.path() != "/join/" && parsed.path() != "/join" {
        return None;
    }
    if parsed.query().is_some() {
        return None;
    }
    let frag = parsed.fragment()?;
    if !is_valid_together_code(frag) {
        return None;
    }
    Some(s)
}

/// Builds a Discord RPC `SET_ACTIVITY` JSON payload.
///
/// When `update` is `None`, emits `{ "activity": null }` to clear the user's status.
/// When `update` is `Some`, emits a Listening (`type: 2`) activity with `status_display_type: 2`
/// (showing the track title directly in Discord member lists), sanitized metadata, Unix-second
/// progress timestamps while playing, artwork fallback `"alcyrel"`, clickable track links when
/// within Discord's 256-byte limit, and up to two action buttons within Discord's 32-byte UTF-8
/// label ceiling.
pub fn build_set_activity_payload(
    pid: u32,
    nonce: &str,
    update: Option<&DiscordPresenceUpdate>,
    now_ms: i64,
) -> Value {
    build_set_activity_payload_with_options(pid, nonce, update, now_ms, true)
}

fn build_set_activity_payload_with_options(
    pid: u32,
    nonce: &str,
    update: Option<&DiscordPresenceUpdate>,
    now_ms: i64,
    rich_fields: bool,
) -> Value {
    let Some(u) = update else {
        return json!({
            "cmd": "SET_ACTIVITY",
            "args": {
                "pid": pid,
                "activity": Value::Null,
            },
            "nonce": nonce,
        });
    };

    let details = fit_presence_field(&u.title, FALLBACK_TITLE);
    let state = fit_presence_field(&u.artist, FALLBACK_ARTIST);
    let service_clean = clean_whitespace(&u.service_name);

    let large_image = sanitize_https_url(u.cover_url.as_deref()).unwrap_or(ALCYREL_ASSET_KEY);
    let large_text_source = u
        .album
        .as_deref()
        .map(clean_whitespace)
        .filter(|s| !s.is_empty());
    let large_text = match large_text_source {
        Some(album) => fit_presence_field(&album, FALLBACK_SERVICE),
        None => fit_presence_field(&u.service_name, FALLBACK_SERVICE),
    };
    let small_text = if !u.playing {
        PAUSED_SMALL_TEXT.to_string()
    } else if !service_clean.is_empty() && !service_clean.eq_ignore_ascii_case(FALLBACK_SERVICE) {
        fit_presence_field(
            &format!("{service_clean} · {FALLBACK_SERVICE}"),
            FALLBACK_SERVICE,
        )
    } else {
        FALLBACK_SERVICE.to_string()
    };

    let track_url = sanitize_track_url(u.track_url.as_deref());
    let short_track_url = track_url.filter(|url| url.len() <= MAX_DETAIL_URL_LEN);
    let join_url = sanitize_join_url(u.join_url.as_deref());

    let mut buttons = Vec::with_capacity(2);
    if let Some(url) = join_url {
        buttons.push(json!({
            "label": truncate_utf8_bytes(BUTTON_LISTEN_TOGETHER_LABEL, MAX_BUTTON_LABEL_BYTES),
            "url": url,
        }));
    } else if let Some(url) = track_url {
        buttons.push(json!({
            "label": truncate_utf8_bytes(BUTTON_OPEN_TRACK_LABEL, MAX_BUTTON_LABEL_BYTES),
            "url": url,
        }));
    }
    buttons.push(json!({
        "label": truncate_utf8_bytes(BUTTON_DOWNLOAD_LABEL, MAX_BUTTON_LABEL_BYTES),
        "url": ALCYREL_SITE_URL,
    }));

    let mut activity = serde_json::Map::new();
    activity.insert("type".into(), json!(2));
    if rich_fields {
        activity.insert("status_display_type".into(), json!(STATUS_DISPLAY_DETAILS));
    }
    activity.insert("details".into(), json!(details));
    if rich_fields {
        if let Some(url) = short_track_url {
            activity.insert("details_url".into(), json!(url));
        }
    }
    activity.insert("state".into(), json!(state));

    if u.playing
        && u.duration_sec.is_finite()
        && u.duration_sec > MIN_DURATION_FOR_TIMESTAMPS_SECS
    {
        let safe_dur = u.duration_sec.min(MAX_DURATION_SECS);
        let safe_pos = if u.position_sec.is_finite() {
            u.position_sec.clamp(0.0, safe_dur)
        } else {
            0.0
        };
        let pos_ms = (safe_pos * 1000.0).round() as i64;
        let dur_ms = (safe_dur * 1000.0).round() as i64;
        let start_ms = now_ms.saturating_sub(pos_ms);
        let end_ms = start_ms.saturating_add(dur_ms);
        // Discord desktop IPC `SET_ACTIVITY` expects Unix epoch seconds (10 digits)
        // for `timestamps.start` and `timestamps.end` to render the Listening progress bar.
        let start = start_ms.div_euclid(1000);
        let end = end_ms.div_euclid(1000).max(start.saturating_add(1));
        activity.insert(
            "timestamps".into(),
            json!({
                "start": start,
                "end": end,
            }),
        );
    }

    let mut assets = serde_json::Map::new();
    assets.insert("large_image".into(), json!(large_image));
    assets.insert("large_text".into(), json!(large_text));
    if rich_fields {
        if let Some(url) = short_track_url {
            assets.insert("large_url".into(), json!(url));
        }
    }
    assets.insert("small_image".into(), json!(ALCYREL_ASSET_KEY));
    assets.insert("small_text".into(), json!(small_text));
    activity.insert("assets".into(), Value::Object(assets));
    activity.insert("buttons".into(), Value::Array(buttons));

    json!({
        "cmd": "SET_ACTIVITY",
        "args": {
            "pid": pid,
            "activity": Value::Object(activity),
        },
        "nonce": nonce,
    })
}

#[cfg(windows)]
fn unix_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

#[cfg(any(windows, test))]
#[derive(Debug, PartialEq, Eq)]
enum IpcReplyError {
    Transport(String),
    Protocol(String),
}

#[cfg(any(windows, test))]
fn read_reply<S: Read + Write>(
    stream: &mut S,
    expected_nonce: Option<&str>,
) -> Result<Value, IpcReplyError> {
    for _ in 0..MAX_CONTROL_FRAMES {
        let (op, payload) = read_frame(stream).map_err(IpcReplyError::Transport)?;
        match op {
            OP_PING => {
                let pong = encode_frame(OP_PONG, &payload).map_err(IpcReplyError::Transport)?;
                stream
                    .write_all(&pong)
                    .map_err(|e| IpcReplyError::Transport(format!("IPC pong write failed: {e}")))?;
                stream
                    .flush()
                    .map_err(|e| IpcReplyError::Transport(format!("IPC pong flush failed: {e}")))?;
            }
            OP_CLOSE => {
                return Err(IpcReplyError::Transport(
                    "Discord closed IPC connection".into(),
                ));
            }
            OP_FRAME => {
                if let Some(nonce) = expected_nonce {
                    let frame_nonce = payload.get("nonce").and_then(Value::as_str);
                    if frame_nonce.is_some() && frame_nonce != Some(nonce) {
                        continue;
                    }
                    if frame_nonce.is_none()
                        && payload.get("cmd").and_then(Value::as_str) == Some("DISPATCH")
                    {
                        continue;
                    }
                }
                if payload.get("evt").and_then(Value::as_str) == Some("ERROR") {
                    let msg = payload
                        .get("data")
                        .and_then(|d| d.get("message"))
                        .and_then(Value::as_str)
                        .unwrap_or("Discord IPC error");
                    return Err(IpcReplyError::Protocol(msg.to_string()));
                }
                return Ok(payload);
            }
            _ => continue,
        }
    }
    Err(IpcReplyError::Transport(
        "Too many unexpected Discord IPC frames".into(),
    ))
}

#[cfg(any(windows, test))]
fn perform_handshake<S: Read + Write>(stream: &mut S, client_id: &str) -> Result<(), String> {
    let handshake = encode_frame(
        OP_HANDSHAKE,
        &json!({
            "v": 1,
            "client_id": client_id,
        }),
    )?;
    stream
        .write_all(&handshake)
        .map_err(|e| format!("IPC handshake write failed: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("IPC handshake flush failed: {e}"))?;
    let reply = read_reply(stream, None).map_err(|e| match e {
        IpcReplyError::Transport(m) | IpcReplyError::Protocol(m) => m,
    })?;
    if reply.get("evt").and_then(Value::as_str) != Some("READY") {
        return Err("Discord IPC handshake did not return READY".into());
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn send_activity_once<S: Read + Write>(
    stream: &mut S,
    pid: u32,
    nonce: &str,
    update: Option<&DiscordPresenceUpdate>,
    now_ms: i64,
    rich_fields: bool,
) -> Result<(), IpcReplyError> {
    let payload = build_set_activity_payload_with_options(pid, nonce, update, now_ms, rich_fields);
    let frame = encode_frame(OP_FRAME, &payload).map_err(IpcReplyError::Transport)?;
    stream
        .write_all(&frame)
        .map_err(|e| IpcReplyError::Transport(format!("IPC activity write failed: {e}")))?;
    stream
        .flush()
        .map_err(|e| IpcReplyError::Transport(format!("IPC activity flush failed: {e}")))?;
    let _ = read_reply(stream, Some(nonce))?;
    Ok(())
}

#[cfg(any(windows, test))]
fn send_activity_on<S: Read + Write>(
    stream: &mut S,
    pid: u32,
    nonce: &str,
    update: Option<&DiscordPresenceUpdate>,
    now_ms: i64,
    compat_mode: &mut bool,
) -> Result<(), String> {
    let rich = !*compat_mode && update.is_some();
    match send_activity_once(stream, pid, nonce, update, now_ms, rich) {
        Ok(()) => Ok(()),
        Err(IpcReplyError::Protocol(_)) if rich => {
            *compat_mode = true;
            let fallback_nonce = format!("{nonce}-compat");
            send_activity_once(stream, pid, &fallback_nonce, update, now_ms, false).map_err(|e| {
                match e {
                    IpcReplyError::Transport(m) | IpcReplyError::Protocol(m) => m,
                }
            })
        }
        Err(IpcReplyError::Transport(m)) | Err(IpcReplyError::Protocol(m)) => Err(m),
    }
}

#[cfg(windows)]
fn open_discord_pipe(client_id: &str) -> Result<Option<File>, String> {
    let mut last_handshake_err: Option<String> = None;
    for slot in 0..10 {
        let path = format!(r"\\?\pipe\discord-ipc-{slot}");
        let Ok(mut pipe) = OpenOptions::new().read(true).write(true).open(&path) else {
            continue;
        };
        match perform_handshake(&mut pipe, client_id) {
            Ok(()) => return Ok(Some(pipe)),
            Err(err) => last_handshake_err = Some(err),
        }
    }
    match last_handshake_err {
        Some(err) => Err(err),
        None => Ok(None),
    }
}

#[derive(Default)]
struct DiscordRpcInner {
    #[cfg(windows)]
    pipe: Option<File>,
    connected: bool,
    #[cfg(windows)]
    compat_mode: bool,
    #[cfg(windows)]
    last_connect_attempt: Option<Instant>,
    #[cfg(windows)]
    last_logged_error: Option<String>,
}

/// Thread-safe Discord IPC connection manager registered with Tauri state.
#[derive(Default)]
pub struct DiscordRpcState {
    inner: Arc<Mutex<DiscordRpcInner>>,
    connected_flag: Arc<AtomicBool>,
    latest_seq: Arc<AtomicU64>,
}

impl DiscordRpcState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn status(&self) -> DiscordRpcStatus {
        let configured = configured_client_id().is_some();
        let connected = configured && self.connected_flag.load(Ordering::Acquire);
        DiscordRpcStatus {
            configured,
            connected,
        }
    }

    /// Best-effort non-blocking synchronous presence clear for `RunEvent::Exit` (never hangs exit).
    pub fn clear_sync(&self) {
        self.latest_seq.fetch_add(1, Ordering::AcqRel);
        self.connected_flag.store(false, Ordering::Release);
        let Ok(mut inner) = self.inner.try_lock() else {
            return;
        };
        #[cfg(windows)]
        {
            if let Some(mut pipe) = inner.pipe.take() {
                let nonce = Uuid::new_v4().to_string();
                let payload =
                    build_set_activity_payload(std::process::id(), &nonce, None, unix_now_ms());
                if let Ok(frame) = encode_frame(OP_FRAME, &payload) {
                    let _ = pipe.write_all(&frame);
                    let _ = pipe.flush();
                }
            }
            inner.last_connect_attempt = None;
        }
        inner.connected = false;
    }
}

#[cfg(windows)]
fn update_with_inner(
    state: &Arc<Mutex<DiscordRpcInner>>,
    connected_flag: &Arc<AtomicBool>,
    latest_seq: &Arc<AtomicU64>,
    seq: u64,
    update: Option<DiscordPresenceUpdate>,
) -> bool {
    if seq != latest_seq.load(Ordering::Acquire) {
        return connected_flag.load(Ordering::Acquire);
    }
    let mut inner = state.lock().unwrap_or_else(|e| e.into_inner());
    if seq != latest_seq.load(Ordering::Acquire) {
        return inner.connected;
    }

    let Some(update) = update else {
        if let Some(mut pipe) = inner.pipe.take() {
            let nonce = Uuid::new_v4().to_string();
            let mut compat = inner.compat_mode;
            let _ = send_activity_on(
                &mut pipe,
                std::process::id(),
                &nonce,
                None,
                unix_now_ms(),
                &mut compat,
            );
        }
        inner.connected = false;
        connected_flag.store(false, Ordering::Release);
        inner.compat_mode = false;
        inner.last_connect_attempt = None;
        inner.last_logged_error = None;
        return false;
    };

    let Some(client_id) = configured_client_id() else {
        inner.pipe = None;
        inner.connected = false;
        connected_flag.store(false, Ordering::Release);
        inner.compat_mode = false;
        return false;
    };

    if inner.pipe.is_none() {
        if inner
            .last_connect_attempt
            .is_some_and(|t| t.elapsed() < CONNECT_BACKOFF)
        {
            return false;
        }
        inner.last_connect_attempt = Some(Instant::now());
        match open_discord_pipe(client_id) {
            Ok(Some(pipe)) => {
                inner.pipe = Some(pipe);
                inner.connected = true;
                connected_flag.store(true, Ordering::Release);
                inner.compat_mode = false;
                inner.last_logged_error = None;
                crate::journal::write("discord", "connected to IPC pipe");
            }
            Ok(None) => {
                inner.connected = false;
                connected_flag.store(false, Ordering::Release);
                return false;
            }
            Err(err) => {
                inner.connected = false;
                connected_flag.store(false, Ordering::Release);
                if inner.last_logged_error.as_deref() != Some(err.as_str()) {
                    crate::journal::write("discord", &format!("pipe handshake failed: {err}"));
                    inner.last_logged_error = Some(err);
                }
                return false;
            }
        }
    }

    let pid = std::process::id();
    let nonce = Uuid::new_v4().to_string();
    let prev_compat = inner.compat_mode;
    let mut compat = inner.compat_mode;
    let send_res = inner.pipe.as_mut().map_or_else(
        || Err("pipe closed".to_string()),
        |pipe| send_activity_on(pipe, pid, &nonce, Some(&update), unix_now_ms(), &mut compat),
    );
    inner.compat_mode = compat;
    if !prev_compat && compat {
        crate::journal::write("discord", "switched to compat activity payload");
    }

    if send_res.is_ok() {
        inner.last_logged_error = None;
        connected_flag.store(true, Ordering::Release);
        return true;
    }

    let err_msg = send_res.unwrap_err();
    if inner.last_logged_error.as_deref() != Some(err_msg.as_str()) {
        crate::journal::write("discord", &format!("activity send failed: {err_msg}"));
        inner.last_logged_error = Some(err_msg);
    }

    // Pipe broke (Discord closed or restarted): drop stale handle and allow one immediate retry
    // only if the backoff window has elapsed since our previous connection attempt.
    inner.pipe = None;
    inner.connected = false;
    connected_flag.store(false, Ordering::Release);
    inner.compat_mode = false;
    if inner
        .last_connect_attempt
        .is_none_or(|t| t.elapsed() >= CONNECT_BACKOFF)
    {
        inner.last_connect_attempt = Some(Instant::now());
        if let Ok(Some(mut pipe)) = open_discord_pipe(client_id) {
            let retry_nonce = Uuid::new_v4().to_string();
            let mut retry_compat = false;
            if send_activity_on(
                &mut pipe,
                pid,
                &retry_nonce,
                Some(&update),
                unix_now_ms(),
                &mut retry_compat,
            )
            .is_ok()
            {
                inner.pipe = Some(pipe);
                inner.connected = true;
                connected_flag.store(true, Ordering::Release);
                inner.compat_mode = retry_compat;
                inner.last_logged_error = None;
                crate::journal::write("discord", "reconnected to IPC pipe");
                return true;
            }
        }
    }
    false
}

#[cfg(not(windows))]
fn update_with_inner(
    state: &Arc<Mutex<DiscordRpcInner>>,
    connected_flag: &Arc<AtomicBool>,
    latest_seq: &Arc<AtomicU64>,
    seq: u64,
    update: Option<DiscordPresenceUpdate>,
) -> bool {
    let _ = (state, connected_flag, latest_seq, seq, update, configured_client_id());
    false
}

#[tauri::command]
pub async fn discord_rpc_update(
    window: tauri::Webview,
    state: State<'_, DiscordRpcState>,
    update: Option<DiscordPresenceUpdate>,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err(MAIN_WINDOW_ONLY_ERR.into());
    }
    let seq = state.latest_seq.fetch_add(1, Ordering::AcqRel) + 1;
    let inner = Arc::clone(&state.inner);
    let connected_flag = Arc::clone(&state.connected_flag);
    let latest_seq = Arc::clone(&state.latest_seq);
    tauri::async_runtime::spawn_blocking(move || {
        update_with_inner(&inner, &connected_flag, &latest_seq, seq, update)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn discord_rpc_clear(
    window: tauri::Webview,
    state: State<'_, DiscordRpcState>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err(MAIN_WINDOW_ONLY_ERR.into());
    }
    let seq = state.latest_seq.fetch_add(1, Ordering::AcqRel) + 1;
    let inner = Arc::clone(&state.inner);
    let connected_flag = Arc::clone(&state.connected_flag);
    let latest_seq = Arc::clone(&state.latest_seq);
    tauri::async_runtime::spawn_blocking(move || {
        let _ = update_with_inner(&inner, &connected_flag, &latest_seq, seq, None);
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn discord_rpc_status(
    window: tauri::Webview,
    state: State<'_, DiscordRpcState>,
) -> Result<DiscordRpcStatus, String> {
    if window.label() != "main" {
        return Err(MAIN_WINDOW_ONLY_ERR.into());
    }
    Ok(state.status())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    struct MockPipe {
        inbound: Cursor<Vec<u8>>,
        outbound: Vec<u8>,
    }

    impl MockPipe {
        fn with_responses(frames: &[Vec<u8>]) -> Self {
            let mut inbound = Vec::new();
            for frame in frames {
                inbound.extend_from_slice(frame);
            }
            Self {
                inbound: Cursor::new(inbound),
                outbound: Vec::new(),
            }
        }
    }

    impl Read for MockPipe {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            self.inbound.read(buf)
        }
    }

    impl Write for MockPipe {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.outbound.write(buf)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn sample_update() -> DiscordPresenceUpdate {
        DiscordPresenceUpdate {
            title: "Группа крови".into(),
            artist: "Кино".into(),
            album: Some("Группа крови".into()),
            service_name: "VK Музыка".into(),
            cover_url: Some("https://sun9-1.userapi.com/cover.jpg".into()),
            track_url: Some("https://vk.com/audio-2000123456_456239017".into()),
            join_url: None,
            duration_sec: 285.0,
            position_sec: 45.0,
            playing: true,
        }
    }

    #[test]
    fn client_id_validation_accepts_snowflakes_and_rejects_invalid_values() {
        assert_eq!(validate_client_id(""), None);
        assert_eq!(validate_client_id("   "), None);
        assert_eq!(validate_client_id("1234567890123456"), None); // 16 digits
        assert_eq!(validate_client_id("12345678901234567890123"), None); // 23 digits
        assert_eq!(validate_client_id("12345678901234567a"), None);
        assert_eq!(
            validate_client_id("  12345678901234567  "),
            Some("12345678901234567")
        );
        assert_eq!(
            validate_client_id("1234567890123456789012"),
            Some("1234567890123456789012")
        );
    }

    #[test]
    fn frame_encode_decode_roundtrip_and_oversized_rejection() {
        let payload = json!({ "v": 1, "client_id": "123456789012345678" });
        let bytes = encode_frame(OP_HANDSHAKE, &payload).expect("encode should succeed");
        assert_eq!(&bytes[0..4], &OP_HANDSHAKE.to_le_bytes());
        let expected_len = (bytes.len() - 8) as u32;
        assert_eq!(&bytes[4..8], &expected_len.to_le_bytes());

        let mut cursor = Cursor::new(bytes);
        let (op, decoded) = read_frame(&mut cursor).expect("decode should succeed");
        assert_eq!(op, OP_HANDSHAKE);
        assert_eq!(decoded, payload);

        // Oversized frame header must fail before allocating huge memory.
        let mut oversized = Vec::new();
        oversized.extend_from_slice(&OP_FRAME.to_le_bytes());
        oversized.extend_from_slice(&((MAX_IPC_FRAME_BYTES as u32) + 1).to_le_bytes());
        let err = read_frame(&mut Cursor::new(oversized)).expect_err("oversized frame must fail");
        assert!(err.contains("exceeds limit"));

        // Encoding an oversized payload is also rejected.
        let huge = json!({ "blob": "a".repeat(MAX_IPC_FRAME_BYTES + 16) });
        assert!(encode_frame(OP_FRAME, &huge).is_err());
    }

    #[test]
    fn truncate_utf8_bytes_respects_cyrillic_and_emoji_boundaries() {
        let open_label = truncate_utf8_bytes(BUTTON_OPEN_TRACK_LABEL, MAX_BUTTON_LABEL_BYTES);
        let download_label = truncate_utf8_bytes(BUTTON_DOWNLOAD_LABEL, MAX_BUTTON_LABEL_BYTES);
        assert_eq!(open_label, "Открыть трек");
        assert!(open_label.len() <= MAX_BUTTON_LABEL_BYTES);
        assert_eq!(download_label, "Скачать Alcyrel");
        assert!(download_label.len() <= MAX_BUTTON_LABEL_BYTES);

        let long_cyrillic = "Очень длинная русская кнопка в Discord";
        assert!(long_cyrillic.len() > 32);
        let clipped = truncate_utf8_bytes(long_cyrillic, MAX_BUTTON_LABEL_BYTES);
        assert!(clipped.len() <= MAX_BUTTON_LABEL_BYTES);
        assert!(clipped.ends_with('…'));

        let emojis = "🎵".repeat(12); // 48 bytes
        let clipped_emojis = truncate_utf8_bytes(&emojis, MAX_BUTTON_LABEL_BYTES);
        assert!(clipped_emojis.len() <= MAX_BUTTON_LABEL_BYTES);
        assert!(clipped_emojis.ends_with('…'));

        assert_eq!(truncate_utf8_bytes("АБВ", 2), "А");
        assert_eq!(truncate_utf8_bytes("АБВ", 0), "");
    }

    #[test]
    fn payload_listening_playing_has_type_2_timestamps_assets_and_buttons() {
        let now_ms = 1_700_000_000_000_i64;
        let payload = build_set_activity_payload(4242, "nonce-1", Some(&sample_update()), now_ms);

        assert_eq!(payload["cmd"], "SET_ACTIVITY");
        assert_eq!(payload["args"]["pid"], 4242);
        assert_eq!(payload["nonce"], "nonce-1");

        let act = &payload["args"]["activity"];
        assert_eq!(act["type"], 2);
        assert_eq!(act["status_display_type"], 2);
        assert_eq!(act["details"], "Группа крови");
        assert_eq!(act["details_url"], "https://vk.com/audio-2000123456_456239017");
        assert_eq!(act["state"], "Кино");
        assert_eq!(act["timestamps"]["start"], 1_700_000_000 - 45);
        assert_eq!(act["timestamps"]["end"], 1_700_000_000 - 45 + 285);
        assert_eq!(act["assets"]["large_image"], "https://sun9-1.userapi.com/cover.jpg");
        assert_eq!(act["assets"]["large_text"], "Группа крови");
        assert_eq!(act["assets"]["large_url"], "https://vk.com/audio-2000123456_456239017");
        assert_eq!(act["assets"]["small_image"], "alcyrel");
        assert_eq!(act["assets"]["small_text"], "VK Музыка · Alcyrel");

        let buttons = act["buttons"].as_array().expect("buttons array");
        assert_eq!(buttons.len(), 2);
        assert_eq!(buttons[0]["label"], "Открыть трек");
        assert_eq!(buttons[0]["url"], "https://vk.com/audio-2000123456_456239017");
        assert_eq!(buttons[1]["label"], "Скачать Alcyrel");
        assert_eq!(buttons[1]["url"], "https://alcyrel.space");
        for btn in buttons {
            let label = btn["label"].as_str().unwrap();
            assert!(label.len() <= MAX_BUTTON_LABEL_BYTES);
        }

        // Track URLs > 256 bytes stay on buttons (512-byte limit) but are omitted from details_url/large_url.
        let mut long_url_update = sample_update();
        let long_url = format!("https://soundcloud.com/artist/{}", "a".repeat(260));
        long_url_update.track_url = Some(long_url.clone());
        let long_payload = build_set_activity_payload(1, "n-long", Some(&long_url_update), now_ms);
        let long_act = &long_payload["args"]["activity"];
        assert!(long_act.get("details_url").is_none());
        assert!(long_act["assets"].get("large_url").is_none());
        assert_eq!(long_act["buttons"][0]["url"], long_url);
    }

    #[test]
    fn payload_omits_timestamps_when_paused_or_invalid_duration() {
        let mut paused = sample_update();
        paused.playing = false;
        let payload = build_set_activity_payload(1, "n2", Some(&paused), 1_700_000_000_000);
        let act = &payload["args"]["activity"];
        assert!(act.get("timestamps").is_none());
        assert_eq!(act["assets"]["small_text"], "На паузе · Alcyrel");

        let mut short = sample_update();
        short.duration_sec = 0.5;
        let payload_short = build_set_activity_payload(1, "n3", Some(&short), 1_700_000_000_000);
        assert!(payload_short["args"]["activity"].get("timestamps").is_none());

        let mut nan_dur = sample_update();
        nan_dur.duration_sec = f64::NAN;
        let payload_nan = build_set_activity_payload(1, "n4", Some(&nan_dur), 1_700_000_000_000);
        assert!(payload_nan["args"]["activity"].get("timestamps").is_none());
    }

    #[test]
    fn payload_pads_single_char_and_truncates_over_128_chars_safely() {
        let mut u = sample_update();
        u.title = "Я".into();
        u.artist = "X".into();
        u.album = Some("Д".repeat(160));
        let payload = build_set_activity_payload(1, "n5", Some(&u), 1_700_000_000_000);
        let act = &payload["args"]["activity"];

        let details = act["details"].as_str().unwrap();
        let state = act["state"].as_str().unwrap();
        let large_text = act["assets"]["large_text"].as_str().unwrap();
        assert!(details.chars().count() >= 2);
        assert!(details.starts_with('Я'));
        assert!(state.chars().count() >= 2);
        assert!(state.starts_with('X'));
        assert_eq!(large_text.chars().count(), MAX_FIELD_CHARS);
        assert!(large_text.ends_with('…'));

        // Empty album falls back to service_name.
        u.album = Some("   ".into());
        u.service_name = "SoundCloud".into();
        let payload_fallback = build_set_activity_payload(1, "n6", Some(&u), 1_700_000_000_000);
        assert_eq!(
            payload_fallback["args"]["activity"]["assets"]["large_text"],
            "SoundCloud"
        );
    }

    #[test]
    fn cover_url_sanitization_and_alcyrel_fallback() {
        assert_eq!(
            sanitize_https_url(Some("https://i.scdn.co/image/abc123")),
            Some("https://i.scdn.co/image/abc123")
        );
        assert_eq!(sanitize_https_url(Some("http://i.scdn.co/image/abc123")), None);
        assert_eq!(sanitize_https_url(Some("local://covers/1.jpg")), None);
        assert_eq!(sanitize_https_url(Some("http://ytstream.localhost/img?u=1")), None);
        assert_eq!(sanitize_https_url(Some("https://localhost/cover.jpg")), None);
        assert_eq!(sanitize_https_url(Some("https://sub.localhost/cover.jpg")), None);
        assert_eq!(sanitize_https_url(Some("https://127.0.0.1/cover.jpg")), None);
        assert_eq!(sanitize_https_url(Some("https://user@i.scdn.co/a.jpg")), None);
        assert_eq!(sanitize_https_url(Some("https://@i.scdn.co/a.jpg")), None);
        assert_eq!(sanitize_https_url(Some("https://i.scdn.co:443/a.jpg")), None);
        assert_eq!(sanitize_https_url(Some("https://i.scdn.co:8443/a.jpg")), None);
        let too_long = format!("https://i.scdn.co/{}", "a".repeat(250));
        assert_eq!(sanitize_https_url(Some(&too_long)), None);

        let mut u = sample_update();
        u.cover_url = Some("local://cover/track.jpg".into());
        let payload = build_set_activity_payload(1, "n7", Some(&u), 1_700_000_000_000);
        assert_eq!(
            payload["args"]["activity"]["assets"]["large_image"],
            "alcyrel"
        );
    }

    #[test]
    fn track_url_allows_only_supported_music_domains() {
        for allowed in [
            "https://vk.com/audio1_2",
            "https://m.vk.com/audio1_2",
            "https://vk.ru/audio1_2",
            "https://soundcloud.com/artist/track",
            "https://m.soundcloud.com/artist/track",
            "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://youtu.be/dQw4w9WgXcQ",
        ] {
            assert_eq!(sanitize_track_url(Some(allowed)), Some(allowed));
        }

        for blocked in [
            "http://vk.com/audio1_2",
            "https://evil-vk.com/audio1_2",
            "https://vk.com.evil.example/audio1_2",
            "https://evil.spotify.com/track/123",
            "https://example.com/track",
            "https://localhost/audio1_2",
            "https://user@vk.com/audio1_2",
            "https://vk.com:8443/audio1_2",
            "file:///C:/Music/song.mp3",
        ] {
            assert_eq!(sanitize_track_url(Some(blocked)), None, "should block {blocked}");
        }

        let mut u = sample_update();
        u.track_url = Some("https://evil.example/phish".into());
        let payload = build_set_activity_payload(1, "n8", Some(&u), 1_700_000_000_000);
        let buttons = payload["args"]["activity"]["buttons"].as_array().unwrap();
        assert_eq!(buttons.len(), 1);
        assert_eq!(buttons[0]["label"], "Скачать Alcyrel");
    }

    #[test]
    fn together_join_url_is_strictly_validated_and_replaces_first_button() {
        let valid = "https://alcyrel.space/join/#K7QM-2XFD-9WRA-HT4C";
        assert_eq!(sanitize_join_url(Some(valid)), Some(valid));
        assert_eq!(
            sanitize_join_url(Some("https://alcyrel.space/join#K7QM-2XFD-9WRA-HT4C")),
            Some("https://alcyrel.space/join#K7QM-2XFD-9WRA-HT4C")
        );

        for blocked in [
            "http://alcyrel.space/join/#K7QM-2XFD-9WRA-HT4C",
            "https://evil.alcyrel.space/join/#K7QM-2XFD-9WRA-HT4C",
            "https://alcyrel.space/other/#K7QM-2XFD-9WRA-HT4C",
            "https://alcyrel.space/join/?code=K7QM-2XFD-9WRA-HT4C#K7QM-2XFD-9WRA-HT4C",
            "https://alcyrel.space/join/",
            "https://alcyrel.space/join/#short",
            "https://alcyrel.space/join/#K7QM-2XFD-9WRA-HT4I", // invalid Crockford 'I'
            "https://alcyrel.space/join/#k7qm-2xfd-9wra-ht4c", // lowercase rejected
            "https://alcyrel.space:443/join/#K7QM-2XFD-9WRA-HT4C",
            "https://user@alcyrel.space/join/#K7QM-2XFD-9WRA-HT4C",
        ] {
            assert_eq!(sanitize_join_url(Some(blocked)), None, "must reject {blocked}");
        }

        let mut u = sample_update();
        u.join_url = Some(valid.into());
        let payload = build_set_activity_payload(1, "n-join", Some(&u), 1_700_000_000_000);
        let act = &payload["args"]["activity"];
        let buttons = act["buttons"].as_array().unwrap();
        assert_eq!(buttons.len(), 2);
        assert_eq!(buttons[0]["label"], "Слушать вместе");
        assert!(buttons[0]["label"].as_str().unwrap().len() <= MAX_BUTTON_LABEL_BYTES);
        assert_eq!(buttons[0]["url"], valid);
        assert_eq!(buttons[1]["label"], "Скачать Alcyrel");
        assert_eq!(buttons[1]["url"], "https://alcyrel.space");
        // Track title and artwork still keep direct clickable links to the track.
        assert_eq!(act["details_url"], "https://vk.com/audio-2000123456_456239017");
        assert_eq!(act["assets"]["large_url"], "https://vk.com/audio-2000123456_456239017");
    }

    #[test]
    fn clear_payload_sets_activity_null() {
        let payload = build_set_activity_payload(77, "clear-1", None, 1_700_000_000_000);
        assert_eq!(payload["cmd"], "SET_ACTIVITY");
        assert_eq!(payload["args"]["pid"], 77);
        assert!(payload["args"]["activity"].is_null());
        assert_eq!(payload["nonce"], "clear-1");
    }

    #[test]
    fn mock_pipe_handshake_handles_ping_and_set_activity_roundtrip() {
        let ping = encode_frame(OP_PING, &json!({ "ping": 1 })).unwrap();
        let ready = encode_frame(
            OP_FRAME,
            &json!({ "cmd": "DISPATCH", "evt": "READY", "data": { "v": 1 } }),
        )
        .unwrap();
        let ack = encode_frame(
            OP_FRAME,
            &json!({ "cmd": "SET_ACTIVITY", "evt": null, "nonce": "n-act", "data": {} }),
        )
        .unwrap();

        let mut pipe = MockPipe::with_responses(&[ping, ready, ack]);
        perform_handshake(&mut pipe, "123456789012345678").expect("handshake succeeds");
        let mut compat = false;
        send_activity_on(
            &mut pipe,
            999,
            "n-act",
            Some(&sample_update()),
            1_700_000_000_000,
            &mut compat,
        )
        .expect("activity send succeeds");
        assert!(!compat);

        // Verify outbound stream contains: OP_HANDSHAKE, OP_PONG, OP_FRAME(SET_ACTIVITY).
        let mut out = Cursor::new(pipe.outbound);
        let (op0, p0) = read_frame(&mut out).unwrap();
        assert_eq!(op0, OP_HANDSHAKE);
        assert_eq!(p0["v"], 1);
        assert_eq!(p0["client_id"], "123456789012345678");

        let (op1, p1) = read_frame(&mut out).unwrap();
        assert_eq!(op1, OP_PONG);
        assert_eq!(p1["ping"], 1);

        let (op2, p2) = read_frame(&mut out).unwrap();
        assert_eq!(op2, OP_FRAME);
        assert_eq!(p2["cmd"], "SET_ACTIVITY");
        assert_eq!(p2["nonce"], "n-act");
        assert_eq!(p2["args"]["activity"]["type"], 2);
        assert_eq!(p2["args"]["activity"]["status_display_type"], 2);
    }

    #[test]
    fn mock_pipe_falls_back_to_compat_payload_on_protocol_error() {
        let reject = encode_frame(
            OP_FRAME,
            &json!({
                "cmd": "SET_ACTIVITY",
                "evt": "ERROR",
                "nonce": "n-rich",
                "data": { "code": 4000, "message": "Invalid payload" }
            }),
        )
        .unwrap();
        let ack_compat = encode_frame(
            OP_FRAME,
            &json!({ "cmd": "SET_ACTIVITY", "evt": null, "nonce": "n-rich-compat", "data": {} }),
        )
        .unwrap();

        let mut pipe = MockPipe::with_responses(&[reject, ack_compat]);
        let mut compat = false;
        send_activity_on(
            &mut pipe,
            100,
            "n-rich",
            Some(&sample_update()),
            1_700_000_000_000,
            &mut compat,
        )
        .expect("compat fallback succeeds");
        assert!(compat);

        let mut out = Cursor::new(pipe.outbound);
        let (_, first) = read_frame(&mut out).unwrap();
        assert_eq!(first["args"]["activity"]["status_display_type"], 2);
        let (_, second) = read_frame(&mut out).unwrap();
        assert!(second["args"]["activity"].get("status_display_type").is_none());
        assert!(second["args"]["activity"].get("details_url").is_none());
        assert!(second["args"]["activity"]["assets"].get("large_url").is_none());
        assert_eq!(second["nonce"], "n-rich-compat");
    }

    #[test]
    fn mock_pipe_handshake_rejects_close_frame() {
        let closed = encode_frame(
            OP_CLOSE,
            &json!({ "code": 4000, "message": "Invalid Client ID" }),
        )
        .unwrap();
        let mut pipe = MockPipe::with_responses(&[closed]);
        let err = perform_handshake(&mut pipe, "123456789012345678").expect_err("close must fail");
        assert!(err.contains("closed"));
    }
}
