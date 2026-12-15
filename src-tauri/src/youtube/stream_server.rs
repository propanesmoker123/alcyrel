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
//! 3. Each stream is gated behind a short-lived 256-bit random capability token and strictly allows
//!    `https://*.googlevideo.com` upstream URLs only.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};
use url::Url;

const MAX_ENTRIES: usize = 512;
const ENTRY_TTL: Duration = Duration::from_secs(4 * 3600);
const MAX_REDIRECT_HOPS: usize = 4;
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
    host == "googlevideo.com" || host.ends_with(".googlevideo.com")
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
    client: reqwest::Client,
}

impl StreamServer {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(25))
            .build()
            .expect("yt stream http client");
        Self {
            registry: Arc::new(Mutex::new(Registry::default())),
            client,
        }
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

        let upstream_range = if is_head && !client_sent_range {
            "bytes=0-0".to_owned()
        } else {
            format!("bytes={start}-{end}")
        };

        let Ok(mut current) = Url::parse(&entry.url) else {
            return empty_response(502, cors_origin, &[]);
        };
        let mut hops = 0usize;
        let mut upstream = loop {
            let mut req = self
                .client
                .get(current.clone())
                .header(reqwest::header::USER_AGENT, &entry.user_agent)
                .header(reqwest::header::ACCEPT_ENCODING, "identity")
                .header(reqwest::header::RANGE, &upstream_range);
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

        let cr_out = if upstream_status == 206 {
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

pub async fn handle_protocol_request(
    app: &AppHandle,
    webview_label: &str,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let req_origin = request
        .headers()
        .get(tauri::http::header::ORIGIN)
        .and_then(|v| v.to_str().ok());
    if webview_label != "main" {
        return empty_response(403, allowed_cors_origin(req_origin), &[]);
    }
    let st = app.state::<super::YouTubeState>();
    let method = request.method().as_str();
    let path = request.uri().path();
    let range_hdr = request
        .headers()
        .get(tauri::http::header::RANGE)
        .and_then(|v| v.to_str().ok());
    st.streamer()
        .serve(method, path, range_hdr, req_origin, false)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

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

        let bad = srv
            .serve("GET", &format!("/yt/stream/{}", "0".repeat(64)), Some("bytes=0-10"), None, true)
            .await;
        assert_eq!(bad.status().as_u16(), 404);

        let ok = srv
            .serve("GET", &path, Some("bytes=10-19"), Some("http://tauri.localhost"), true)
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
            .serve("GET", &path, Some("bytes=0-"), Some("https://evil.example"), true)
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
            .serve("GET", &path, Some("bytes=0-10"), Some("http://tauri.localhost"), true)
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
}
