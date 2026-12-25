//! Custom Tauri URI-scheme range-streaming handler (`http://ytstream.localhost/yt/stream/<token>`
//! on Windows WebView2, `ytstream://localhost/yt/stream/<token>` elsewhere) for YouTube audio
//! (`itag=140`) and HD H.264 video (`itag=137`/`136`/`135`) streams.
//!
//! Why a custom Tauri protocol instead of `http://127.0.0.1:<port>`:
//! 1. WebView2 142+ (`Local Network Access` / `Private Network Access`) blocks `<audio>` and `<video>`
//!    subresource loads from `http://tauri.localhost` to `http://127.0.0.1:*`. A registered Tauri
//!    custom scheme (`http://ytstream.localhost`) is handled directly inside WebView2's virtual host
//!    filter with zero PNA blocks, zero open TCP ports, and zero firewall prompts.
//! 2. `googlevideo.com` binds signed stream URLs to the InnerTube client's `User-Agent` and throttles
//!    open-ended `Range: bytes=0-` requests; capping each `206 Partial Content` response to 1 MiB
//!    gives unthrottled CDN throughput, tiny memory usage, and instant timeline seeking.
//! 3. Each stream is gated behind a short-lived 256-bit random capability token and pinned
//!    to the original service's media hosts. Images have a separate, bounded HTTPS-only route.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};
use url::Url;

use crate::{http::Http, net_proxy::NetworkProxy, proxy::Origin};

const MAX_ENTRIES: usize = 512;
#[allow(dead_code)]
const MAX_LOCAL_FILES: usize = 512;
#[allow(dead_code)]
const MAX_LOCAL_COVERS: usize = 512;
#[allow(dead_code)]
const MAX_LOCAL_COVER_BYTES: usize = 4 * 1024 * 1024;
#[allow(dead_code)]
const MAX_LOCAL_COVER_TOTAL_BYTES: usize = 128 * 1024 * 1024;
const MAX_LOCAL_FULL_RESPONSE_BYTES: u64 = 100 * 1024 * 1024;
const ENTRY_TTL: Duration = Duration::from_secs(4 * 3600);
const MAX_REDIRECT_HOPS: usize = 4;
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
/// 1 MiB slice per `206 Partial Content` response: avoids YouTube CDN open-range throttling
/// and keeps IPC/protocol buffers small while Chromium's MultiBufferDataSource streams seamlessly.
const MAX_SLICE_BYTES: u64 = 1024 * 1024;
/// Upper bound for an un-ranged `200 OK` fallback response (e.g. direct MP3 tracks from VK/SC CDN).
const MAX_FULL_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
/// Upper bound for a `206 Partial Content` slice response (`MAX_SLICE_BYTES` plus small margin).
const MAX_PARTIAL_RESPONSE_BYTES: usize = (MAX_SLICE_BYTES as usize) + 64 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
enum StreamKind {
    GoogleVideo,
    Cdn(crate::proxy::Origin),
    #[cfg(test)]
    TestLoopback,
}

impl StreamKind {
    fn allows_hop(self, url: &str) -> bool {
        match self {
            Self::GoogleVideo => is_allowed_googlevideo_url(url),
            Self::Cdn(expected) => is_allowed_cdn_audio_url(url) == Some(expected),
            #[cfg(test)]
            Self::TestLoopback => url.starts_with("http://127.0.0.1:"),
        }
    }
}

#[derive(Clone)]
struct StreamEntry {
    url: String,
    kind: StreamKind,
    user_agent: String,
    mime_type: String,
    content_length: Option<u64>,
    origin_header: Option<&'static str>,
    referer_header: Option<&'static str>,
    created_at: Instant,
}

#[derive(Default)]
struct Registry {
    entries: HashMap<String, StreamEntry>,
    order: VecDeque<String>,
}

impl Registry {
    fn insert(&mut self, token: String, entry: StreamEntry) {
        let now = Instant::now();
        while let Some(front) = self.order.front() {
            let expired = self
                .entries
                .get(front)
                .is_none_or(|e| now.saturating_duration_since(e.created_at) >= ENTRY_TTL);
            if expired || self.entries.len() >= MAX_ENTRIES {
                if let Some(old) = self.order.pop_front() {
                    self.entries.remove(&old);
                }
            } else {
                break;
            }
        }
        self.order.push_back(token.clone());
        self.entries.insert(token, entry);
    }

    fn get(&self, token: &str) -> Option<StreamEntry> {
        let entry = self.entries.get(token)?;
        (entry.created_at.elapsed() < ENTRY_TTL).then(|| entry.clone())
    }
}

pub fn is_allowed_googlevideo_url(raw: &str) -> bool {
    let authority_has_at = raw
        .trim()
        .split_once("://")
        .is_some_and(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or("").contains('@'));
    if authority_has_at {
        return false;
    }
    let Ok(u) = Url::parse(raw) else {
        return false;
    };
    if u.scheme() != "https"
        || u.port().is_some()
        || !u.username().is_empty()
        || u.password().is_some()
    {
        return false;
    }
    let Some(host) = u.host_str().map(str::to_ascii_lowercase) else {
        return false;
    };
    crate::net_proxy::valid_domain(&host)
        && (host == "googlevideo.com" || host.ends_with(".googlevideo.com"))
}

/// Validates direct VK or SoundCloud CDN audio URLs allowed for CORS-clean equalization streaming.
pub fn is_allowed_cdn_audio_url(raw: &str) -> Option<crate::proxy::Origin> {
    match crate::proxy::origin_for(raw) {
        Some(o @ (crate::proxy::Origin::Vk | crate::proxy::Origin::Sc)) => Some(o),
        _ => None,
    }
}

fn mime_for_audio_url(raw: &str) -> &'static str {
    let path = Url::parse(raw)
        .ok()
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_default();
    if path.ends_with(".mp3") {
        "audio/mpeg"
    } else if path.ends_with(".m4a") || path.ends_with(".mp4") {
        "audio/mp4"
    } else if path.ends_with(".ogg") || path.ends_with(".opus") {
        "audio/ogg"
    } else if path.ends_with(".wav") {
        "audio/wav"
    } else {
        "application/octet-stream"
    }
}

/// Parses single-range HTTP `Range: bytes=...` headers, supporting `start-end`, `start-`, and suffix `-len`.
pub fn parse_byte_range(raw: &str, total_len: Option<u64>) -> Option<(u64, Option<u64>)> {
    let trimmed = raw.trim();
    let rest = trimmed.strip_prefix("bytes=")?;
    if rest.is_empty() || rest.len() > 64 || rest.contains(',') {
        return None;
    }
    let (start_s, end_s) = rest.split_once('-')?;
    if start_s.is_empty() {
        // Suffix range `bytes=-N` (must be strictly positive ASCII digits)
        if end_s.is_empty() || !end_s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let suffix: u64 = end_s.parse().ok().filter(|&n| n > 0)?;
        let total = total_len.filter(|&t| t > 0)?;
        let n = suffix.min(total);
        return Some((total - n, Some(total - 1)));
    }
    if !start_s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let start: u64 = start_s.parse().ok()?;
    if end_s.is_empty() {
        return Some((start, None));
    }
    if !end_s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let end: u64 = end_s.parse().ok()?;
    if end < start {
        return None;
    }
    Some((start, Some(end)))
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| "stream rng failed".to_string())?;
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn format_protocol_url(token: &str) -> String {
    #[cfg(windows)]
    {
        format!("http://ytstream.localhost/yt/stream/{token}")
    }
    #[cfg(not(windows))]
    {
        format!("ytstream://localhost/yt/stream/{token}")
    }
}

#[allow(dead_code)]
fn format_local_stream_url(token: &str) -> String {
    #[cfg(windows)]
    {
        format!("http://ytstream.localhost/local/stream/{token}")
    }
    #[cfg(not(windows))]
    {
        format!("ytstream://localhost/local/stream/{token}")
    }
}

#[allow(dead_code)]
fn format_local_cover_url(token: &str) -> String {
    #[cfg(windows)]
    {
        format!("http://ytstream.localhost/local/cover/{token}")
    }
    #[cfg(not(windows))]
    {
        format!("ytstream://localhost/local/cover/{token}")
    }
}

#[derive(Clone)]
struct LocalFileEntry {
    path: PathBuf,
    mime_type: String,
}

#[derive(Default)]
struct LocalFileRegistry {
    entries: HashMap<String, LocalFileEntry>,
    #[allow(dead_code)]
    order: VecDeque<String>,
}

impl LocalFileRegistry {
    #[allow(dead_code)]
    fn insert(&mut self, token: String, entry: LocalFileEntry) {
        if let std::collections::hash_map::Entry::Occupied(mut e) =
            self.entries.entry(token.clone())
        {
            e.insert(entry);
            return;
        }
        while self.entries.len() >= MAX_LOCAL_FILES {
            if let Some(old) = self.order.pop_front() {
                self.entries.remove(&old);
            } else {
                break;
            }
        }
        self.order.push_back(token.clone());
        self.entries.insert(token, entry);
    }

    fn get(&self, token: &str) -> Option<LocalFileEntry> {
        self.entries.get(token).cloned()
    }
}

#[derive(Clone)]
struct LocalCoverEntry {
    bytes: Arc<Vec<u8>>,
    mime_type: String,
}

struct LocalCoverRegistry {
    entries: HashMap<String, LocalCoverEntry>,
    #[allow(dead_code)]
    order: VecDeque<String>,
    #[allow(dead_code)]
    total_bytes: usize,
    #[allow(dead_code)]
    salt: [u8; 32],
}

impl LocalCoverRegistry {
    fn new() -> Self {
        let mut salt = [0u8; 32];
        let _ = getrandom::fill(&mut salt);
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            total_bytes: 0,
            salt,
        }
    }

    #[allow(dead_code)]
    fn token_for(&self, mime_type: &str, bytes: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(self.salt);
        hasher.update(mime_type.as_bytes());
        hasher.update([0u8]);
        hasher.update(bytes);
        let digest = hasher.finalize();
        let mut hex = String::with_capacity(64);
        for b in digest {
            use std::fmt::Write;
            let _ = write!(&mut hex, "{b:02x}");
        }
        hex
    }

    #[allow(dead_code)]
    fn insert(&mut self, bytes: Vec<u8>, mime_type: String) -> String {
        let token = self.token_for(&mime_type, &bytes);
        if self.entries.contains_key(&token) {
            return token;
        }
        let len = bytes.len();
        while self.entries.len() >= MAX_LOCAL_COVERS
            || (self.total_bytes.saturating_add(len) > MAX_LOCAL_COVER_TOTAL_BYTES
                && !self.entries.is_empty())
        {
            if let Some(old) = self.order.pop_front() {
                if let Some(removed) = self.entries.remove(&old) {
                    self.total_bytes = self.total_bytes.saturating_sub(removed.bytes.len());
                }
            } else {
                break;
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(len);
        self.order.push_back(token.clone());
        self.entries.insert(
            token.clone(),
            LocalCoverEntry {
                bytes: Arc::new(bytes),
                mime_type,
            },
        );
        token
    }

    fn get(&self, token: &str) -> Option<LocalCoverEntry> {
        self.entries.get(token).cloned()
    }
}

enum LocalReadOutcome {
    Ok {
        status: u16,
        body: Vec<u8>,
        content_length: u64,
        content_range: Option<String>,
    },
    Error(u16, Option<String>),
}

fn default_app_origin() -> &'static str {
    #[cfg(windows)]
    {
        "http://tauri.localhost"
    }
    #[cfg(not(windows))]
    {
        "tauri://localhost"
    }
}

fn allowed_cors_origin(req_origin: Option<&str>) -> &'static str {
    match req_origin.map(str::trim) {
        Some("http://tauri.localhost") => "http://tauri.localhost",
        Some("https://tauri.localhost") => "https://tauri.localhost",
        Some("tauri://localhost") => "tauri://localhost",
        #[cfg(debug_assertions)]
        Some("http://127.0.0.1:1420") => "http://127.0.0.1:1420",
        #[cfg(debug_assertions)]
        Some("http://localhost:1420") => "http://localhost:1420",
        _ => default_app_origin(),
    }
}

fn sanitize_media_content_type(raw: Option<&str>, fallback: &str) -> String {
    let pick = |candidate: &str| -> Option<String> {
        let trimmed = candidate.trim();
        if trimmed.is_empty() || trimmed.contains('\r') || trimmed.contains('\n') {
            return None;
        }
        let essence = trimmed
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if essence.starts_with("audio/")
            || essence.starts_with("video/")
            || essence == "application/octet-stream"
        {
            Some(trimmed.to_owned())
        } else {
            None
        }
    };
    raw.and_then(pick)
        .or_else(|| pick(fallback))
        .unwrap_or_else(|| "application/octet-stream".to_owned())
}

fn empty_response(status: u16, cors_origin: &str, extra_headers: &[(&str, &str)]) -> tauri::http::Response<Vec<u8>> {
    let mut builder = tauri::http::Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", cors_origin)
        .header("Vary", "Origin")
        .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        .header("Access-Control-Allow-Headers", "Range")
        .header("Accept-Ranges", "bytes")
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Length", "0");
    for &(k, v) in extra_headers {
        builder = builder.header(k, v);
    }
    builder.body(Vec::new()).unwrap_or_else(|_| {
        tauri::http::Response::builder()
            .status(500)
            .body(Vec::new())
            .unwrap()
    })
}

#[derive(Clone)]
pub struct StreamServer {
    registry: Arc<Mutex<Registry>>,
    local_files: Arc<Mutex<LocalFileRegistry>>,
    local_covers: Arc<Mutex<LocalCoverRegistry>>,
}

impl StreamServer {
    pub fn new() -> Self {
        Self {
            registry: Arc::new(Mutex::new(Registry::default())),
            local_files: Arc::new(Mutex::new(LocalFileRegistry::default())),
            local_covers: Arc::new(Mutex::new(LocalCoverRegistry::new())),
        }
    }

    #[allow(dead_code)]
    pub fn register_local_file(&self, path: PathBuf, mime_type: &str) -> String {
        let token = random_token().unwrap_or_else(|_| {
            format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            )
        });
        let clean_mime = sanitize_media_content_type(Some(mime_type), "application/octet-stream");
        let mut g = self
            .local_files
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        g.insert(
            token.clone(),
            LocalFileEntry {
                path,
                mime_type: clean_mime,
            },
        );
        format_local_stream_url(&token)
    }

    #[allow(dead_code)]
    pub fn register_local_cover(&self, bytes: Vec<u8>, mime_type: &str) -> String {
        if bytes.is_empty() || bytes.len() > MAX_LOCAL_COVER_BYTES {
            return String::new();
        }
        let Some(clean_mime) = image_content_type(mime_type)
            .filter(|m| matches!(m.as_str(), "image/jpeg" | "image/png"))
        else {
            return String::new();
        };
        let mut g = self
            .local_covers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let token = g.insert(bytes, clean_mime);
        format_local_cover_url(&token)
    }

    pub async fn serve_local_stream(
        &self,
        method: &str,
        path: &str,
        raw_range: Option<&str>,
        req_origin: Option<&str>,
    ) -> tauri::http::Response<Vec<u8>> {
        let cors_origin = allowed_cors_origin(req_origin);
        if method.eq_ignore_ascii_case("OPTIONS") {
            return empty_response(204, cors_origin, &[]);
        }
        let is_head = method.eq_ignore_ascii_case("HEAD");
        if !method.eq_ignore_ascii_case("GET") && !is_head {
            return empty_response(405, cors_origin, &[]);
        }

        let clean_path = path.split('?').next().unwrap_or(path);
        let token = clean_path.strip_prefix("/local/stream/").unwrap_or("");
        if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
            return empty_response(404, cors_origin, &[]);
        }

        let entry = {
            let g = self.local_files.lock().unwrap_or_else(|p| p.into_inner());
            g.get(token)
        };
        let Some(entry) = entry else {
            return empty_response(404, cors_origin, &[]);
        };

        let raw_range_owned = raw_range.map(str::to_owned);
        let file_path = entry.path;
        let content_type =
            sanitize_media_content_type(Some(&entry.mime_type), "application/octet-stream");

        let read_result = tokio::task::spawn_blocking(move || -> LocalReadOutcome {
            let meta = match fs::symlink_metadata(&file_path) {
                Ok(m) => m,
                Err(_) => return LocalReadOutcome::Error(404, None),
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                return LocalReadOutcome::Error(403, None);
            }
            let total_len = meta.len();

            if let Some(ref raw_r) = raw_range_owned {
                if total_len == 0 {
                    return LocalReadOutcome::Error(416, Some("bytes */0".to_owned()));
                }
                let Some((start, end_opt)) = parse_byte_range(raw_r, Some(total_len)) else {
                    return LocalReadOutcome::Error(416, Some(format!("bytes */{total_len}")));
                };
                if start >= total_len {
                    return LocalReadOutcome::Error(416, Some(format!("bytes */{total_len}")));
                }
                let cap_end = start.saturating_add(MAX_SLICE_BYTES - 1).min(total_len - 1);
                let end = end_opt.map_or(cap_end, |req_e| req_e.min(cap_end));
                let slice_len = (end - start + 1) as usize;
                let content_range = format!("bytes {start}-{end}/{total_len}");
                if is_head {
                    return LocalReadOutcome::Ok {
                        status: 206,
                        body: Vec::new(),
                        content_length: slice_len as u64,
                        content_range: Some(content_range),
                    };
                }
                let mut file = match fs::File::open(&file_path) {
                    Ok(f) => f,
                    Err(_) => return LocalReadOutcome::Error(404, None),
                };
                if file.seek(SeekFrom::Start(start)).is_err() {
                    return LocalReadOutcome::Error(500, None);
                }
                let mut buf = vec![0u8; slice_len];
                let mut read_total = 0usize;
                while read_total < slice_len {
                    match file.read(&mut buf[read_total..]) {
                        Ok(0) => break,
                        Ok(n) => read_total += n,
                        Err(_) => return LocalReadOutcome::Error(500, None),
                    }
                }
                buf.truncate(read_total);
                if read_total == 0 {
                    return LocalReadOutcome::Error(416, Some(format!("bytes */{total_len}")));
                }
                let actual_end = start.saturating_add(read_total.saturating_sub(1) as u64);
                return LocalReadOutcome::Ok {
                    status: 206,
                    content_length: read_total as u64,
                    body: buf,
                    content_range: Some(format!("bytes {start}-{actual_end}/{total_len}")),
                };
            }

            if is_head {
                return LocalReadOutcome::Ok {
                    status: 200,
                    body: Vec::new(),
                    content_length: total_len,
                    content_range: None,
                };
            }
            if total_len == 0 {
                return LocalReadOutcome::Ok {
                    status: 200,
                    body: Vec::new(),
                    content_length: 0,
                    content_range: None,
                };
            }
            let mut file = match fs::File::open(&file_path) {
                Ok(f) => f,
                Err(_) => return LocalReadOutcome::Error(404, None),
            };
            if total_len <= MAX_LOCAL_FULL_RESPONSE_BYTES {
                let mut buf = Vec::with_capacity(total_len as usize);
                if file
                    .take(MAX_LOCAL_FULL_RESPONSE_BYTES)
                    .read_to_end(&mut buf)
                    .is_err()
                {
                    return LocalReadOutcome::Error(500, None);
                }
                let len = buf.len() as u64;
                LocalReadOutcome::Ok {
                    status: 200,
                    body: buf,
                    content_length: len,
                    content_range: None,
                }
            } else {
                let slice_len = MAX_SLICE_BYTES.min(total_len) as usize;
                let mut buf = vec![0u8; slice_len];
                let mut read_total = 0usize;
                while read_total < slice_len {
                    match file.read(&mut buf[read_total..]) {
                        Ok(0) => break,
                        Ok(n) => read_total += n,
                        Err(_) => return LocalReadOutcome::Error(500, None),
                    }
                }
                buf.truncate(read_total);
                let actual_end = read_total.saturating_sub(1) as u64;
                LocalReadOutcome::Ok {
                    status: 206,
                    content_length: read_total as u64,
                    body: buf,
                    content_range: Some(format!("bytes 0-{actual_end}/{total_len}")),
                }
            }
        })
        .await;

        match read_result {
            Ok(LocalReadOutcome::Ok {
                status,
                body,
                content_length,
                content_range,
            }) => {
                let mut b = tauri::http::Response::builder()
                    .status(status)
                    .header("Content-Type", &content_type)
                    .header("Accept-Ranges", "bytes")
                    .header("Content-Length", content_length.to_string())
                    .header("Access-Control-Allow-Origin", cors_origin)
                    .header("Vary", "Origin")
                    .header(
                        "Access-Control-Expose-Headers",
                        "Content-Length, Content-Range, Accept-Ranges",
                    )
                    .header("Cache-Control", "no-store")
                    .header("X-Content-Type-Options", "nosniff");
                if let Some(cr) = content_range {
                    b = b.header("Content-Range", cr);
                }
                b.body(body)
                    .unwrap_or_else(|_| empty_response(500, cors_origin, &[]))
            }
            Ok(LocalReadOutcome::Error(status, Some(cr))) => {
                empty_response(status, cors_origin, &[("Content-Range", &cr)])
            }
            Ok(LocalReadOutcome::Error(status, None)) => empty_response(status, cors_origin, &[]),
            Err(_) => empty_response(500, cors_origin, &[]),
        }
    }

    pub fn serve_local_cover(
        &self,
        method: &str,
        path: &str,
        req_origin: Option<&str>,
    ) -> tauri::http::Response<Vec<u8>> {
        let cors_origin = allowed_cors_origin(req_origin);
        if method.eq_ignore_ascii_case("OPTIONS") {
            return empty_response(204, cors_origin, &[]);
        }
        let is_head = method.eq_ignore_ascii_case("HEAD");
        if !method.eq_ignore_ascii_case("GET") && !is_head {
            return empty_response(405, cors_origin, &[]);
        }

        let clean_path = path.split('?').next().unwrap_or(path);
        let token = clean_path.strip_prefix("/local/cover/").unwrap_or("");
        if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
            return empty_response(404, cors_origin, &[]);
        }

        let entry = {
            let g = self.local_covers.lock().unwrap_or_else(|p| p.into_inner());
            g.get(token)
        };
        let Some(entry) = entry else {
            return empty_response(404, cors_origin, &[]);
        };

        let body = if is_head {
            Vec::new()
        } else {
            (*entry.bytes).clone()
        };

        tauri::http::Response::builder()
            .status(200)
            .header("Content-Type", &entry.mime_type)
            .header("Content-Length", entry.bytes.len().to_string())
            .header("Cache-Control", "private, max-age=3600")
            .header("Access-Control-Allow-Origin", cors_origin)
            .header("Vary", "Origin")
            .header("Content-Security-Policy", "default-src 'none'; sandbox")
            .header("X-Content-Type-Options", "nosniff")
            .body(body)
            .unwrap_or_else(|_| empty_response(500, cors_origin, &[]))
    }

    pub fn register(
        &self,
        upstream_url: &str,
        user_agent: &str,
        mime_type: &str,
        content_length: Option<u64>,
    ) -> Result<String, String> {
        self.register_internal(
            upstream_url,
            user_agent,
            mime_type,
            content_length,
            None,
            None,
            false,
        )
    }

    pub fn register_cdn_audio(&self, upstream_url: &str, user_agent: &str) -> Result<String, String> {
        let Some(origin) = is_allowed_cdn_audio_url(upstream_url) else {
            return Err("disallowed upstream media host".into());
        };
        let (orig, refer) = crate::proxy::headers_for(origin);
        let mime = mime_for_audio_url(upstream_url);
        self.register_internal(
            upstream_url,
            user_agent,
            mime,
            None,
            Some(orig),
            Some(refer),
            false,
        )
    }

    #[cfg(test)]
    pub fn register_for_test(
        &self,
        upstream_url: &str,
        user_agent: &str,
        mime_type: &str,
        content_length: Option<u64>,
    ) -> Result<String, String> {
        self.register_internal(
            upstream_url,
            user_agent,
            mime_type,
            content_length,
            None,
            None,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn register_internal(
        &self,
        upstream_url: &str,
        user_agent: &str,
        mime_type: &str,
        content_length: Option<u64>,
        origin_header: Option<&'static str>,
        referer_header: Option<&'static str>,
        allow_loopback: bool,
    ) -> Result<String, String> {
        let kind = if is_allowed_googlevideo_url(upstream_url) {
            StreamKind::GoogleVideo
        } else if let Some(origin) = is_allowed_cdn_audio_url(upstream_url) {
            StreamKind::Cdn(origin)
        } else {
            #[cfg(test)]
            if allow_loopback && upstream_url.starts_with("http://127.0.0.1:") {
                StreamKind::TestLoopback
            } else {
                return Err("disallowed upstream media host".into());
            }
            #[cfg(not(test))]
            {
                let _ = allow_loopback;
                return Err("disallowed upstream media host".into());
            }
        };
        let token = random_token()?;
        let clean_mime = mime_type
            .split(';')
            .next()
            .map(str::trim)
            .filter(|m| !m.is_empty() && m.bytes().all(|b| b.is_ascii_graphic()))
            .unwrap_or("application/octet-stream")
            .to_owned();
        let mut g = self
            .registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        g.insert(
            token.clone(),
            StreamEntry {
                url: upstream_url.to_owned(),
                kind,
                user_agent: user_agent.to_owned(),
                mime_type: clean_mime,
                content_length: content_length.filter(|&n| n > 0),
                origin_header,
                referer_header,
                created_at: Instant::now(),
            },
        );
        Ok(format_protocol_url(&token))
    }

    pub async fn serve(
        &self,
        network: &NetworkProxy,
        method: &str,
        path: &str,
        raw_range: Option<&str>,
        req_origin: Option<&str>,
        allow_test_loopback: bool,
    ) -> tauri::http::Response<Vec<u8>> {
        let cors_origin = allowed_cors_origin(req_origin);
        if method.eq_ignore_ascii_case("OPTIONS") {
            return empty_response(204, cors_origin, &[]);
        }
        let is_head = method.eq_ignore_ascii_case("HEAD");
        if !method.eq_ignore_ascii_case("GET") && !is_head {
            return empty_response(405, cors_origin, &[]);
        }

        let clean_path = path.split('?').next().unwrap_or(path);
        if clean_path.starts_with("/local/stream/") {
            return self
                .serve_local_stream(method, clean_path, raw_range, req_origin)
                .await;
        }
        if clean_path.starts_with("/local/cover/") {
            return self.serve_local_cover(method, clean_path, req_origin);
        }
        let token = clean_path
            .strip_prefix("/yt/stream/")
            .or_else(|| clean_path.strip_prefix('/'))
            .unwrap_or("");
        if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
            return empty_response(404, cors_origin, &[]);
        }

        let entry = {
            let g = self.registry.lock().unwrap_or_else(|p| p.into_inner());
            g.get(token)
        };
        let Some(entry) = entry else {
            return empty_response(404, cors_origin, &[]);
        };

        let parsed_range = raw_range.and_then(|r| parse_byte_range(r, entry.content_length));
        if raw_range.is_some() && parsed_range.is_none() {
            if let Some(total) = entry.content_length {
                let cr = format!("bytes */{total}");
                return empty_response(416, cors_origin, &[("Content-Range", &cr)]);
            }
            return empty_response(416, cors_origin, &[]);
        }

        let (start, end, client_sent_range) = match parsed_range {
            Some((s, end_opt)) => {
                if let Some(total) = entry.content_length {
                    if s >= total {
                        let cr = format!("bytes */{total}");
                        return empty_response(416, cors_origin, &[("Content-Range", &cr)]);
                    }
                    let cap_end = s.saturating_add(MAX_SLICE_BYTES - 1).min(total - 1);
                    let e = end_opt.map_or(cap_end, |req_e| req_e.min(cap_end));
                    (s, e, true)
                } else {
                    let cap_end = s.saturating_add(MAX_SLICE_BYTES - 1);
                    let e = end_opt.map_or(cap_end, |req_e| req_e.min(cap_end));
                    (s, e, true)
                }
            }
            None => {
                // Probe without Range header: bound initial fetch to MAX_SLICE_BYTES or known short length
                let max_e = entry
                    .content_length
                    .map(|t| t.saturating_sub(1).min(MAX_SLICE_BYTES - 1))
                    .unwrap_or(MAX_SLICE_BYTES - 1);
                (0, max_e, false)
            }
        };

        let upstream_range: Option<String> = if is_head && !client_sent_range {
            Some("bytes=0-0".to_owned())
        } else if client_sent_range {
            Some(format!("bytes={start}-{end}"))
        } else {
            None
        };

        let Ok(mut current) = Url::parse(&entry.url) else {
            return empty_response(502, cors_origin, &[]);
        };
        let mut hops = 0usize;
        let mut upstream = loop {
            let mut req = network
                .stream_client_for_url(&current)
                .get(current.clone())
                .header(reqwest::header::USER_AGENT, &entry.user_agent)
                .header(reqwest::header::ACCEPT_ENCODING, "identity");
            if let Some(ref rh) = upstream_range {
                req = req.header(reqwest::header::RANGE, rh.as_str());
            }
            let hop_headers = is_allowed_cdn_audio_url(current.as_str()).map(crate::proxy::headers_for);
            if let Some(orig) = hop_headers.map(|(o, _)| o).or(entry.origin_header) {
                req = req.header(reqwest::header::ORIGIN, orig);
            }
            if let Some(refer) = hop_headers.map(|(_, r)| r).or(entry.referer_header) {
                req = req.header(reqwest::header::REFERER, refer);
            }
            let resp = match req.send().await {
                Ok(r) => r,
                Err(e) => {
                    crate::journal::write(
                        "youtube",
                        &format!("stream upstream network error: {}", e.without_url()),
                    );
                    return empty_response(502, cors_origin, &[]);
                }
            };
            if matches!(resp.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                if hops >= MAX_REDIRECT_HOPS {
                    return empty_response(502, cors_origin, &[]);
                }
                let Some(loc) = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                else {
                    break resp;
                };
                let Ok(next) = current.join(loc.trim()) else {
                    return empty_response(502, cors_origin, &[]);
                };
                let ok_hop = entry.kind.allows_hop(next.as_str()) && (allow_test_loopback || next.scheme() == "https");
                if !ok_hop {
                    return empty_response(502, cors_origin, &[]);
                }
                current = next;
                hops += 1;
                continue;
            }
            break resp;
        };

        let upstream_status = upstream.status().as_u16();
        if upstream_status == 416 {
            return empty_response(416, cors_origin, &[]);
        }
        if !matches!(upstream_status, 200 | 206) {
            crate::journal::write(
                "youtube",
                &format!("stream upstream HTTP {upstream_status}"),
            );
            return empty_response(502, cors_origin, &[]);
        }

        let content_type = sanitize_media_content_type(
            upstream
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            &entry.mime_type,
        );

        let upstream_cr = upstream
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.contains('\r') && !s.contains('\n'))
            .map(str::to_owned);

        let total_from_cr = upstream_cr
            .as_deref()
            .and_then(|cr| cr.rsplit_once('/'))
            .and_then(|(_, t)| t.parse::<u64>().ok())
            .or(entry.content_length);

        if is_head {
            let head_len = if client_sent_range {
                end.saturating_sub(start).saturating_add(1)
            } else {
                total_from_cr.unwrap_or(0)
            };
            let mut b = tauri::http::Response::builder()
                .status(if client_sent_range { 206 } else { 200 })
                .header("Content-Type", &content_type)
                .header("Accept-Ranges", "bytes")
                .header("Content-Length", head_len.to_string())
                .header("Access-Control-Allow-Origin", cors_origin)
                .header("Vary", "Origin")
                .header(
                    "Access-Control-Expose-Headers",
                    "Content-Length, Content-Range, Accept-Ranges",
                )
                .header("Cache-Control", "no-store")
                .header("X-Content-Type-Options", "nosniff");
            if client_sent_range {
                if let Some(cr) = upstream_cr.or_else(|| {
                    total_from_cr.map(|tot| format!("bytes {start}-{end}/{tot}"))
                }) {
                    b = b.header("Content-Range", cr);
                }
            }
            return b.body(Vec::new()).unwrap_or_else(|_| empty_response(500, cors_origin, &[]));
        }

        let max_body_bytes = if upstream_status == 206 {
            MAX_PARTIAL_RESPONSE_BYTES
        } else {
            MAX_FULL_RESPONSE_BYTES
        };
        if upstream
            .content_length()
            .is_some_and(|declared| declared > max_body_bytes as u64)
        {
            crate::journal::write("youtube", "stream upstream response exceeded byte limit");
            return empty_response(502, cors_origin, &[]);
        }
        let mut body_vec = Vec::with_capacity(
            upstream
                .content_length()
                .map(|n| (n as usize).min(max_body_bytes))
                .unwrap_or(0),
        );
        loop {
            match upstream.chunk().await {
                Ok(Some(chunk)) => {
                    if body_vec.len().saturating_add(chunk.len()) > max_body_bytes {
                        crate::journal::write("youtube", "stream upstream body exceeded byte limit");
                        return empty_response(502, cors_origin, &[]);
                    }
                    body_vec.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(_) => {
                    crate::journal::write("youtube", "stream upstream chunk read failed");
                    return empty_response(502, cors_origin, &[]);
                }
            }
        }
        let actual_len = body_vec.len();

        let cr_out = if client_sent_range && upstream_status == 206 {
            upstream_cr.or_else(|| {
                if actual_len == 0 {
                    return None;
                }
                let actual_end = start.saturating_add(actual_len.saturating_sub(1) as u64);
                total_from_cr.map(|tot| format!("bytes {start}-{actual_end}/{tot}"))
            })
        } else {
            None
        };

        let status_out = if cr_out.is_some() { 206 } else { 200 };

        let mut builder = tauri::http::Response::builder()
            .status(status_out)
            .header("Content-Type", &content_type)
            .header("Accept-Ranges", "bytes")
            .header("Content-Length", actual_len.to_string())
            .header("Access-Control-Allow-Origin", cors_origin)
            .header("Vary", "Origin")
            .header(
                "Access-Control-Expose-Headers",
                "Content-Length, Content-Range, Accept-Ranges",
            )
            .header("Cache-Control", "no-store")
            .header("X-Content-Type-Options", "nosniff");

        if let Some(cr_val) = cr_out {
            builder = builder.header("Content-Range", cr_val);
        }

        builder
            .body(body_vec)
            .unwrap_or_else(|_| empty_response(500, cors_origin, &[]))
    }
}

pub const EMBED_HOST_PATH: &str = "/yt/embed";
const EMBED_BRIDGE_HTML: &str = include_str!("embed_bridge.html");

pub fn embed_host_url() -> &'static str {
    #[cfg(windows)]
    {
        "http://ytstream.localhost/yt/embed"
    }
    #[cfg(not(windows))]
    {
        "ytstream://localhost/yt/embed"
    }
}

fn serve_embed_for_label(
    webview_label: &str,
    method: &str,
    path: &str,
) -> Option<tauri::http::Response<Vec<u8>>> {
    if webview_label != super::player::LABEL {
        return None;
    }
    let clean_path = path.split('?').next().unwrap_or(path);
    if clean_path != EMBED_HOST_PATH || !matches!(method, "GET" | "HEAD") {
        return None;
    }
    let body = if method == "HEAD" {
        Vec::new()
    } else {
        EMBED_BRIDGE_HTML.as_bytes().to_vec()
    };
    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Length", EMBED_BRIDGE_HTML.len().to_string())
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "strict-origin-when-cross-origin")
        .header("X-Content-Type-Options", "nosniff")
        .body(body)
        .ok()
}

/// Accept one encoded CDN URL. Decode only the outer query, preserving the CDN signature.
pub(crate) fn image_target(query: &str) -> Option<(Url, Origin)> {
    let mut params = url::form_urlencoded::parse(query.as_bytes());
    let (key, value) = params.next()?;
    if key != "u" || params.next().is_some() {
        return None;
    }
    let origin = crate::proxy::origin_for(&value)?;
    Some((Url::parse(&value).ok()?, origin))
}

fn image_redirect(current: &Url, expected: Origin, location: &str) -> Option<Url> {
    let loc = location.trim();
    if loc.is_empty() || loc.contains('\\') || loc.chars().any(char::is_control) {
        return None;
    }
    // Validate absolute authorities before join() normalises :443 or empty user info away.
    let absolute;
    let raw = if loc.starts_with("//") {
        absolute = format!("https:{loc}");
        &absolute
    } else if Url::parse(loc).is_ok() {
        loc
    } else {
        absolute = current.join(loc).ok()?.into();
        &absolute
    };
    if crate::proxy::origin_for(raw)? != expected {
        return None;
    }
    Url::parse(raw).ok()
}

pub(crate) fn image_content_type(raw: &str) -> Option<String> {
    let media = raw.split(';').next()?.trim().to_ascii_lowercase();
    let subtype = media.strip_prefix("image/")?;
    if subtype.is_empty()
        || !subtype.bytes().all(|b| b.is_ascii_alphanumeric() || b"+.-_".contains(&b))
    {
        return None;
    }
    Some(media)
}

async fn image_response(
    mut upstream: reqwest::Response,
    cors: &str,
) -> tauri::http::Response<Vec<u8>> {
    if upstream.status() != reqwest::StatusCode::OK {
        return empty_response(502, cors, &[]);
    }
    let Some(mime) = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(image_content_type)
    else {
        return empty_response(415, cors, &[]);
    };
    if upstream.content_length().is_some_and(|n| n > MAX_IMAGE_BYTES as u64) {
        return empty_response(413, cors, &[]);
    }
    let mut body = Vec::new();
    loop {
        match upstream.chunk().await {
            Ok(Some(chunk)) if chunk.len() <= MAX_IMAGE_BYTES - body.len() => body.extend_from_slice(&chunk),
            Ok(Some(_)) => return empty_response(413, cors, &[]),
            Ok(None) => break,
            Err(_) => return empty_response(502, cors, &[]),
        }
    }
    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", mime)
        .header("Content-Length", body.len())
        .header("Cache-Control", "public, max-age=86400")
        .header("Access-Control-Allow-Origin", cors)
        .header("Vary", "Origin")
        .header("Content-Security-Policy", "default-src 'none'; sandbox")
        .header("X-Content-Type-Options", "nosniff")
        .body(body)
        .unwrap_or_else(|_| empty_response(500, cors, &[]))
}

async fn serve_image(
    http: &Http,
    method: &str,
    query: &str,
    cors: &str,
) -> tauri::http::Response<Vec<u8>> {
    if method == "OPTIONS" {
        return empty_response(204, cors, &[]);
    }
    if method != "GET" {
        return empty_response(405, cors, &[]);
    }
    let Some((mut current, expected)) = image_target(query) else {
        return empty_response(403, cors, &[]);
    };
    let (origin, referer) = crate::proxy::headers_for(expected);
    let ua = http.user_agent();
    for hop in 0..=MAX_REDIRECT_HOPS {
        let Ok(response) = http
            .client_for_url(&current)
            .get(current.clone())
            .header(reqwest::header::USER_AGENT, &ua)
            .header(reqwest::header::ORIGIN, origin)
            .header(reqwest::header::REFERER, referer)
            .header(reqwest::header::ACCEPT, "image/*")
            .timeout(Duration::from_secs(15))
            .send()
            .await
        else {
            return empty_response(502, cors, &[]);
        };
        if !crate::http::is_redirect_status(response.status()) {
            return image_response(response, cors).await;
        }
        if hop >= MAX_REDIRECT_HOPS {
            break;
        }
        let Some(next) = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|loc| image_redirect(&current, expected, loc))
        else {
            return empty_response(403, cors, &[]);
        };
        current = next;
    }
    empty_response(502, cors, &[])
}

pub async fn handle_protocol_request(
    app: &AppHandle,
    webview_label: &str,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let req_origin = request
        .headers()
        .get(tauri::http::header::ORIGIN)
        .and_then(|v| v.to_str().ok());
    let method = request.method().as_str();
    let path = request.uri().path();
    if webview_label == super::player::LABEL {
        return serve_embed_for_label(webview_label, method, path)
            .unwrap_or_else(|| empty_response(403, allowed_cors_origin(req_origin), &[]));
    }
    if path == "/img"
        && matches!(webview_label, "main" | crate::island::LABEL | crate::quicksearch::LABEL | crate::tray::LABEL)
    {
        return serve_image(
            &app.state::<Http>(),
            method,
            request.uri().query().unwrap_or_default(),
            allowed_cors_origin(req_origin),
        )
        .await;
    }
    if path.starts_with("/local/cover/")
        && matches!(
            webview_label,
            "main" | crate::island::LABEL | crate::quicksearch::LABEL | crate::tray::LABEL
        )
    {
        return app
            .state::<super::YouTubeState>()
            .streamer()
            .serve_local_cover(method, path, req_origin);
    }
    if webview_label != "main" {
        return empty_response(403, allowed_cors_origin(req_origin), &[]);
    }
    let st = app.state::<super::YouTubeState>();
    let range_hdr = request
        .headers()
        .get(tauri::http::header::RANGE)
        .and_then(|v| v.to_str().ok());
    st.streamer()
        .serve(&app.state::<Http>().network, method, path, range_hdr, req_origin, false)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn image_query_preserves_signed_parameters_and_pins_redirects() {
        let url = "https://i.ytimg.com/a.jpg?token=red%2Bblue&quality=1";
        let query = format!("u={}", urlencoding::encode(url));
        let (start, origin) = image_target(&query).unwrap();
        assert_eq!(start.as_str(), url);
        assert_eq!(origin, Origin::YouTube);
        assert!(image_target(&format!("{query}&{query}")).is_none());
        assert!(image_target("x=https://i.ytimg.com/x").is_none());
        for loc in ["../better", "//yt3.ggpht.com/a", "https://i.ytimg.com/b"] {
            assert!(image_redirect(&start, origin, loc).is_some(), "{loc}");
        }
        for loc in [
            "http://i.ytimg.com/b",
            "https://i.ytimg.com:443/x",
            "//@i.ytimg.com/a",
            "//i.scdn.co/image/b",
            "https://i.ytimg.com.evil.example/a",
            "//127.0.0.1/x",
            "//localhost/x",
            "https://[::1]/a",
            "data:image/png,x",
        ] {
            assert!(image_redirect(&start, origin, loc).is_none(), "{loc}");
        }
    }

    #[tokio::test]
    async fn only_bounded_image_responses_can_be_cached() {
        let upstream = |mime: &str, size: usize| {
            tauri::http::Response::builder()
                .header("Content-Type", mime)
                .body(vec![7u8; size])
                .unwrap()
                .into()
        };
        let cors = default_app_origin();
        let response = image_response(upstream("image/webp", 8), cors).await;
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["Content-Type"], "image/webp");
        assert_eq!(response.headers()["Cache-Control"], "public, max-age=86400");
        assert_eq!(response.body().len(), 8);
        for (mime, size, status) in [
            ("text/html", 8, 415),
            ("image/png, text/html", 8, 415),
            ("image/jpeg", MAX_IMAGE_BYTES + 1, 413),
        ] {
            let response = image_response(upstream(mime, size), cors).await;
            assert_eq!(response.status().as_u16(), status);
            assert_eq!(response.headers()["Cache-Control"], "no-store");
            assert!(response.body().is_empty());
        }
    }

    #[test]
    fn allows_only_clean_https_googlevideo_hosts() {
        assert!(is_allowed_googlevideo_url(
            "https://rr2---sn-4g5e6nsz.googlevideo.com/videoplayback?expire=123"
        ));
        assert!(is_allowed_googlevideo_url(
            "https://googlevideo.com/videoplayback"
        ));
        assert!(!is_allowed_googlevideo_url(
            "http://rr2---sn-4g5e6nsz.googlevideo.com/videoplayback"
        ));
        assert!(!is_allowed_googlevideo_url(
            "https://googlevideo.com.evil.example/videoplayback"
        ));
        assert!(!is_allowed_googlevideo_url(
            "https://rr2.googlevideo.com:8443/videoplayback"
        ));
        assert!(!is_allowed_googlevideo_url(
            "https://user@rr2.googlevideo.com/videoplayback"
        ));
    }

    #[test]
    fn validates_single_byte_ranges() {
        assert_eq!(parse_byte_range("bytes=0-65535", None), Some((0, Some(65535))));
        assert_eq!(parse_byte_range("bytes=1024-", None), Some((1024, None)));
        assert_eq!(
            parse_byte_range("bytes=-500", Some(2000)),
            Some((1500, Some(1999)))
        );
        assert!(parse_byte_range("bytes=100-50", None).is_none());
        assert!(parse_byte_range("bytes=0-10, 20-30", None).is_none());
        assert!(parse_byte_range("items=0-10", None).is_none());
    }

    #[tokio::test]
    async fn streams_partial_content_with_capability_token_and_rejects_bad_tokens() {
        let payload = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_addr = upstream.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = upstream.accept().await {
                let mut buf = [0u8; 1024];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                assert!(req.contains("range: bytes=10-19\r\n"));
                assert!(req.contains("user-agent: testvisionos/1.0\r\n"));
                let slice = &payload[10..=19];
                let resp = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/mp4\r\nContent-Length: {}\r\nContent-Range: bytes 10-19/{}\r\nConnection: close\r\n\r\n",
                    slice.len(),
                    payload.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.write_all(slice).await;
            }
        });

        let srv = StreamServer::new();
        assert!(srv
            .register("https://evil.example.com/a.mp4", "UA", "audio/mp4", None)
            .is_err());

        let stream_url = srv
            .register_for_test(
                &format!("http://{up_addr}/videoplayback"),
                "TestVisionOS/1.0",
                "audio/mp4; codecs=\"mp4a.40.2\"",
                Some(payload.len() as u64),
            )
            .unwrap();
        assert!(
            stream_url.starts_with("http://ytstream.localhost/yt/stream/")
                || stream_url.starts_with("ytstream://localhost/yt/stream/")
        );

        let path = Url::parse(&stream_url).unwrap().path().to_owned();

        let network = NetworkProxy::new();
        let bad = srv
            .serve(&network, "GET", &format!("/yt/stream/{}", "0".repeat(64)), Some("bytes=0-10"), None, true)
            .await;
        assert_eq!(bad.status().as_u16(), 404);

        let ok = srv
            .serve(&network, "GET", &path, Some("bytes=10-19"), Some("http://tauri.localhost"), true)
            .await;
        assert_eq!(ok.status().as_u16(), 206);
        assert_eq!(
            ok.headers()
                .get("content-range")
                .and_then(|v| v.to_str().ok()),
            Some("bytes 10-19/36")
        );
        assert_eq!(ok.body().as_slice(), b"ABCDEFGHIJ");
    }

    #[test]
    fn registers_vk_and_sc_cdn_audio_and_rejects_foreign_hosts() {
        let srv = StreamServer::new();
        let vk_url = srv
            .register_cdn_audio("https://cs9-4v4.vkuseraudio.net/p1/track.mp3", "UA/1.0")
            .expect("vk cdn audio allowed");
        assert!(vk_url.contains("/yt/stream/"));

        let sc_url = srv
            .register_cdn_audio("https://cf-media.sndcdn.com/abc.128.mp3", "UA/1.0")
            .expect("sc cdn audio allowed");
        assert!(sc_url.contains("/yt/stream/"));

        assert!(srv
            .register_cdn_audio("https://evil.example/a.mp3", "UA/1.0")
            .is_err());
    }

    #[tokio::test]
    async fn returns_200_with_cors_when_upstream_ignores_range_from_zero() {
        let up = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_addr = up.local_addr().unwrap();
        let payload = b"FULL-MP3-PAYLOAD-BYTES";
        tokio::spawn(async move {
            if let Ok((mut s, _)) = up.accept().await {
                let mut buf = [0u8; 2048];
                let _ = s.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                );
                let _ = s.write_all(resp.as_bytes()).await;
                let _ = s.write_all(payload).await;
            }
        });

        let srv = StreamServer::new();
        let stream_url = srv
            .register_for_test(&format!("http://{up_addr}/track.mp3"), "UA/1.0", "audio/mpeg", None)
            .unwrap();
        let path = Url::parse(&stream_url).unwrap().path().to_owned();
        let resp = srv
            .serve(&NetworkProxy::new(), "GET", &path, Some("bytes=0-"), Some("https://evil.example"), true)
            .await;
        assert_eq!(resp.status().as_u16(), 200);
        assert_eq!(
            resp.headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some(default_app_origin())
        );
        assert_eq!(
            resp.headers()
                .get("x-content-type-options")
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert!(resp.headers().get("content-range").is_none());
        assert_eq!(resp.body().as_slice(), payload);
    }

    #[test]
    fn sanitizes_media_content_types_and_never_serves_html() {
        assert_eq!(
            sanitize_media_content_type(Some("audio/mp4; codecs=\"mp4a.40.2\""), "audio/mpeg"),
            "audio/mp4; codecs=\"mp4a.40.2\""
        );
        assert_eq!(
            sanitize_media_content_type(Some("text/html; charset=utf-8"), "audio/mpeg"),
            "audio/mpeg"
        );
        assert_eq!(
            sanitize_media_content_type(Some("text/html"), "image/svg+xml"),
            "application/octet-stream"
        );
    }

    #[test]
    fn rejects_zero_suffix_ranges_and_userinfo_in_googlevideo_urls() {
        assert_eq!(parse_byte_range("bytes=-0", Some(100)), None);
        assert_eq!(parse_byte_range("bytes=-+5", Some(100)), None);
        assert_eq!(parse_byte_range("bytes=-", Some(100)), None);
        assert_eq!(parse_byte_range("bytes=-10", Some(100)), Some((90, Some(99))));
        assert!(!is_allowed_googlevideo_url("https://:@rr1.googlevideo.com/videoplayback"));
        assert!(!is_allowed_googlevideo_url("https://:secret@rr1.googlevideo.com/videoplayback"));
        assert!(!is_allowed_googlevideo_url("https://user@rr1.googlevideo.com/videoplayback"));
        assert!(is_allowed_googlevideo_url("https://rr1.googlevideo.com/videoplayback"));
    }

    #[tokio::test]
    async fn rejects_oversized_206_upstream_response() {
        let up = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_addr = up.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = up.accept().await {
                let mut buf = [0u8; 2048];
                let _ = s.read(&mut buf).await;
                let declared = MAX_PARTIAL_RESPONSE_BYTES + 1;
                let resp = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/mpeg\r\nContent-Range: bytes 0-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    declared - 1,
                    declared,
                    declared
                );
                let _ = s.write_all(resp.as_bytes()).await;
            }
        });

        let srv = StreamServer::new();
        let stream_url = srv
            .register_for_test(&format!("http://{up_addr}/huge.mp3"), "UA/1.0", "audio/mpeg", None)
            .unwrap();
        let path = Url::parse(&stream_url).unwrap().path().to_owned();
        let resp = srv
            .serve(&NetworkProxy::new(), "GET", &path, Some("bytes=0-10"), Some("http://tauri.localhost"), true)
            .await;
        assert_eq!(resp.status().as_u16(), 502);
    }

    #[test]
    fn isolates_stream_redirects_within_their_own_origin_family() {
        assert!(StreamKind::GoogleVideo.allows_hop("https://rr2.googlevideo.com/videoplayback"));
        assert!(!StreamKind::GoogleVideo.allows_hop("https://cs9-4v4.vkuseraudio.net/track.mp3"));
        assert!(!StreamKind::GoogleVideo.allows_hop("https://cf-media.sndcdn.com/track.mp3"));

        assert!(StreamKind::Cdn(crate::proxy::Origin::Vk)
            .allows_hop("https://cs9-4v4.vkuseraudio.net/track.mp3"));
        assert!(!StreamKind::Cdn(crate::proxy::Origin::Vk)
            .allows_hop("https://cf-media.sndcdn.com/track.mp3"));
        assert!(!StreamKind::Cdn(crate::proxy::Origin::Vk)
            .allows_hop("https://rr2.googlevideo.com/videoplayback"));

        assert!(StreamKind::Cdn(crate::proxy::Origin::Sc)
            .allows_hop("https://cf-media.sndcdn.com/track.mp3"));
        assert!(!StreamKind::Cdn(crate::proxy::Origin::Sc)
            .allows_hop("https://cs9-4v4.vkuseraudio.net/track.mp3"));
    }

    #[tokio::test]
    async fn plain_get_without_range_returns_200_full_body_without_range_header() {
        let payload = vec![b'A'; 128];
        let payload_srv = payload.clone();
        let up = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_addr = up.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = up.accept().await {
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                assert!(!req.contains("range:"), "plain GET must not send synthetic Range header");
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload_srv.len()
                );
                let _ = s.write_all(resp.as_bytes()).await;
                let _ = s.write_all(&payload_srv).await;
            }
        });

        let srv = StreamServer::new();
        let stream_url = srv
            .register_for_test(
                &format!("http://{up_addr}/full.mp3"),
                "UA/1.0",
                "audio/mpeg",
                Some(payload.len() as u64),
            )
            .unwrap();
        let path = Url::parse(&stream_url).unwrap().path().to_owned();
        let resp = srv
            .serve(&NetworkProxy::new(), "GET", &path, None, Some("http://tauri.localhost"), true)
            .await;
        assert_eq!(resp.status().as_u16(), 200);
        assert!(resp.headers().get("content-range").is_none());
        assert_eq!(resp.body().as_slice(), payload.as_slice());
    }

    #[test]
    fn embed_host_route_serves_html_only_to_yt_player_and_blocks_streams() {
        let ok = serve_embed_for_label(super::super::player::LABEL, "GET", EMBED_HOST_PATH)
            .expect("yt-player must receive guest embed host HTML");
        assert_eq!(ok.status().as_u16(), 200);
        assert_eq!(
            ok.headers().get("content-type").and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(
            ok.headers().get("referrer-policy").and_then(|v| v.to_str().ok()),
            Some("strict-origin-when-cross-origin")
        );
        let body = String::from_utf8_lossy(ok.body());
        assert!(body.contains("window.__alcyrelYtPlayer"));
        assert!(body.contains("https://www.youtube.com"));

        let head = serve_embed_for_label(super::super::player::LABEL, "HEAD", EMBED_HOST_PATH)
            .expect("HEAD /yt/embed should succeed");
        assert_eq!(head.status().as_u16(), 200);
        assert!(head.body().is_empty());

        // yt-player must NEVER be served stream endpoints or arbitrary paths, and main must not serve /yt/embed.
        let fake_token = "a".repeat(64);
        assert!(serve_embed_for_label(
            super::super::player::LABEL,
            "GET",
            &format!("/yt/stream/{fake_token}")
        )
        .is_none());
        assert!(serve_embed_for_label(super::super::player::LABEL, "POST", EMBED_HOST_PATH).is_none());
        assert!(serve_embed_for_label("main", "GET", EMBED_HOST_PATH).is_none());
        assert!(serve_embed_for_label("other", "GET", EMBED_HOST_PATH).is_none());
    }

    #[tokio::test]
    async fn serves_local_stream_full_partial_range_invalid_range_and_rejects_symlinks() {
        let dir = std::env::temp_dir().join(format!(
            "alcyrel-local-stream-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("sample.mp3");
        let payload = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        fs::write(&file_path, payload).unwrap();

        let srv = StreamServer::new();
        let url = srv.register_local_file(file_path.clone(), "audio/mpeg");
        assert!(
            url.starts_with("http://ytstream.localhost/local/stream/")
                || url.starts_with("ytstream://localhost/local/stream/")
        );
        let path = Url::parse(&url).unwrap().path().to_owned();
        let net = NetworkProxy::new();

        // Full 200 GET
        let full = srv
            .serve(&net, "GET", &path, None, Some("http://tauri.localhost"), false)
            .await;
        assert_eq!(full.status().as_u16(), 200);
        assert_eq!(
            full.headers().get("content-type").and_then(|v| v.to_str().ok()),
            Some("audio/mpeg")
        );
        assert_eq!(
            full.headers().get("accept-ranges").and_then(|v| v.to_str().ok()),
            Some("bytes")
        );
        assert_eq!(
            full.headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("http://tauri.localhost")
        );
        assert_eq!(full.body().as_slice(), payload);

        // Partial 206 GET
        let partial = srv
            .serve(
                &net,
                "GET",
                &path,
                Some("bytes=10-19"),
                Some("http://tauri.localhost"),
                false,
            )
            .await;
        assert_eq!(partial.status().as_u16(), 206);
        assert_eq!(
            partial
                .headers()
                .get("content-range")
                .and_then(|v| v.to_str().ok()),
            Some("bytes 10-19/36")
        );
        assert_eq!(partial.body().as_slice(), b"ABCDEFGHIJ");

        // HEAD with range
        let head = srv
            .serve(
                &net,
                "HEAD",
                &path,
                Some("bytes=0-9"),
                Some("http://tauri.localhost"),
                false,
            )
            .await;
        assert_eq!(head.status().as_u16(), 206);
        assert_eq!(
            head.headers().get("content-length").and_then(|v| v.to_str().ok()),
            Some("10")
        );
        assert!(head.body().is_empty());

        // Invalid range -> 416
        let bad_range = srv
            .serve(
                &net,
                "GET",
                &path,
                Some("bytes=999-1000"),
                Some("http://tauri.localhost"),
                false,
            )
            .await;
        assert_eq!(bad_range.status().as_u16(), 416);
        assert_eq!(
            bad_range
                .headers()
                .get("content-range")
                .and_then(|v| v.to_str().ok()),
            Some("bytes */36")
        );

        let malformed_range = srv
            .serve(
                &net,
                "GET",
                &path,
                Some("bytes=20-10"),
                Some("http://tauri.localhost"),
                false,
            )
            .await;
        assert_eq!(malformed_range.status().as_u16(), 416);

        // Directory (non-regular file) -> 403
        let dir_url = srv.register_local_file(dir.clone(), "audio/mpeg");
        let dir_path = Url::parse(&dir_url).unwrap().path().to_owned();
        let dir_resp = srv
            .serve(&net, "GET", &dir_path, None, Some("http://tauri.localhost"), false)
            .await;
        assert_eq!(dir_resp.status().as_u16(), 403);

        // Symlink rejection -> 403 (when OS permits creating a symlink in temp dir)
        let link_path = dir.join("link.mp3");
        #[cfg(windows)]
        let symlink_res = std::os::windows::fs::symlink_file(&file_path, &link_path);
        #[cfg(unix)]
        let symlink_res = std::os::unix::fs::symlink(&file_path, &link_path);
        if symlink_res.is_ok() {
            let link_url = srv.register_local_file(link_path, "audio/mpeg");
            let link_req_path = Url::parse(&link_url).unwrap().path().to_owned();
            let link_resp = srv
                .serve(
                    &net,
                    "GET",
                    &link_req_path,
                    None,
                    Some("http://tauri.localhost"),
                    false,
                )
                .await;
            assert_eq!(link_resp.status().as_u16(), 403);
        }

        // Unknown token -> 404
        let missing = srv
            .serve(
                &net,
                "GET",
                &format!("/local/stream/{}", "f".repeat(64)),
                None,
                None,
                false,
            )
            .await;
        assert_eq!(missing.status().as_u16(), 404);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn serves_local_cover_and_enforces_mime_and_size_bounds() {
        let srv = StreamServer::new();
        let jpeg = vec![0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10];
        let url = srv.register_local_cover(jpeg.clone(), "image/jpeg");
        assert!(
            url.starts_with("http://ytstream.localhost/local/cover/")
                || url.starts_with("ytstream://localhost/local/cover/")
        );
        // Same cover deduplicates to the exact same URL
        assert_eq!(srv.register_local_cover(jpeg.clone(), "image/jpeg"), url);

        let path = Url::parse(&url).unwrap().path().to_owned();
        let net = NetworkProxy::new();
        let resp = srv
            .serve(&net, "GET", &path, None, Some("http://tauri.localhost"), false)
            .await;
        assert_eq!(resp.status().as_u16(), 200);
        assert_eq!(
            resp.headers().get("content-type").and_then(|v| v.to_str().ok()),
            Some("image/jpeg")
        );
        assert_eq!(
            resp.headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("private, max-age=3600")
        );
        assert_eq!(
            resp.headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("http://tauri.localhost")
        );
        assert_eq!(resp.body().as_slice(), jpeg.as_slice());

        // Rejects non-JPEG/PNG and oversized covers
        assert!(srv.register_local_cover(b"<svg/>".to_vec(), "image/svg+xml").is_empty());
        assert!(srv.register_local_cover(Vec::new(), "image/png").is_empty());
        assert!(srv
            .register_local_cover(vec![0u8; MAX_LOCAL_COVER_BYTES + 1], "image/jpeg")
            .is_empty());
    }
}
