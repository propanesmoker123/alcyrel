//! Track audio downloader for VK Music and SoundCloud only.
//!
//! Pure-Rust implementation:
//! - Direct streams (MP3 / M4A / OGG) and HLS `.m3u8` (clear & AES-128-CBC)
//! - Pure-Rust MPEG-TS audio demuxing (MP3 & ADTS AAC), fMP4 concatenation, and raw MP3 HLS
//! - Pure-Rust ID3v2.3 metadata & JPEG/PNG cover art embedding for `.mp3`
//! - Strict SSRF/origin isolation, size bounds, Windows-safe filename sanitization, atomic writes

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use cbc::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use url::Url;

use crate::http::Http;
use crate::proxy::{headers_for, origin_for, Origin};
use crate::wallpaper::is_unc_path;
use crate::youtube::stream_server::StreamServer;
use crate::youtube::YouTubeState;

pub const MAX_TRACK_BYTES: usize = 100 * 1024 * 1024;
pub const MAX_PLAYLIST_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_SEGMENTS: usize = 2000;
pub const MAX_COVER_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_KEY_BYTES: usize = 16;
pub const CANCELLED_ERROR: &str = "Загрузка отменена";

const MAX_REDIRECT_HOPS: usize = 5;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const CHUNK_TIMEOUT: Duration = Duration::from_secs(45);
const MAX_REGISTRY_ENTRIES: usize = 2000;
#[allow(dead_code)]
const MAX_LOCAL_FILES_LIST: usize = 2000;
#[allow(dead_code)]
const MAX_ID3_READ_BYTES: usize = 6 * 1024 * 1024;
#[allow(dead_code)]
const MAX_MP4_MOOV_BYTES: usize = 8 * 1024 * 1024;
#[allow(dead_code)]
const MAX_FLAC_META_BYTES: usize = 6 * 1024 * 1024;
const MAX_STEM_CHARS: usize = 140;

const DRM_STREAM_ERROR: &str = "Поток защищён DRM и недоступен для скачивания";
const UNSUPPORTED_SERVICE_ERROR: &str = "Скачивание доступно только для VK Музыки и SoundCloud";

type Aes128CbcDec = cbc::Decryptor<aes::Aes128>;

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum DownloadService {
    Vk,
    Sc,
}

impl DownloadService {
    fn as_str(self) -> &'static str {
        match self {
            Self::Vk => "vk",
            Self::Sc => "sc",
        }
    }
}

pub fn parse_service(service: &str) -> Result<(DownloadService, Origin), String> {
    match service {
        "vk" => Ok((DownloadService::Vk, Origin::Vk)),
        "sc" => Ok((DownloadService::Sc, Origin::Sc)),
        _ => Err(UNSUPPORTED_SERVICE_ERROR.to_string()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTrackRequest {
    pub download_id: Option<String>,
    pub service: String,
    pub track_id: Option<u64>,
    pub stream_url: Option<String>,
    pub artist: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub album: Option<String>,
    pub cover_url: Option<String>,
    pub target_dir: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub done: usize,
    pub total: usize,
    pub percent: u8,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DownloadResult {
    pub path: String,
    pub file_name: String,
    pub bytes: usize,
    pub format: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LocalTrackInfo {
    pub id: String,
    pub path: String,
    pub file_name: String,
    pub artist: String,
    pub title: String,
    pub album: Option<String>,
    pub duration: u32,
    pub format: String,
    pub bytes: u64,
    pub modified_at: u64,
    pub cover_url: Option<String>,
}

#[allow(dead_code)]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LocalAudioMeta {
    pub artist: String,
    pub title: String,
    pub album: Option<String>,
    pub duration: u32,
    pub cover: Option<(&'static str, Vec<u8>)>,
}

#[derive(Default)]
struct RegistryInner {
    set: HashSet<PathBuf>,
    order: VecDeque<PathBuf>,
    cancels: HashMap<String, Arc<AtomicBool>>,
}

/// RAII guard removing an active download's cancel flag whenever `download_track` exits.
pub struct CancelGuard {
    inner: Arc<Mutex<RegistryInner>>,
    key: String,
    flag: Arc<AtomicBool>,
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .cancels
            .get(&self.key)
            .is_some_and(|existing| Arc::ptr_eq(existing, &self.flag))
        {
            guard.cancels.remove(&self.key);
        }
    }
}

/// Tracks files written by this session and active download cancellation flags.
#[derive(Default)]
pub struct DownloadRegistry {
    inner: Arc<Mutex<RegistryInner>>,
}

impl DownloadRegistry {
    pub fn record(&self, path: &Path) {
        let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.set.insert(canonical.clone()) {
            guard.order.push_back(canonical);
            while guard.order.len() > MAX_REGISTRY_ENTRIES {
                if let Some(oldest) = guard.order.pop_front() {
                    guard.set.remove(&oldest);
                }
            }
        }
    }

    #[allow(dead_code)]
    pub fn remove(&self, canonical_path: &Path) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.set.remove(canonical_path) {
            guard.order.retain(|p| p != canonical_path);
        }
    }

    pub fn contains(&self, canonical_path: &Path) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.set.contains(canonical_path)
    }

    pub fn register_cancel(&self, download_id: Option<&str>) -> (Arc<AtomicBool>, CancelGuard) {
        let key = download_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("anon-{}", uuid::Uuid::new_v4().simple()));
        let flag = Arc::new(AtomicBool::new(false));
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.cancels.insert(key.clone(), Arc::clone(&flag));
        }
        (
            Arc::clone(&flag),
            CancelGuard {
                inner: Arc::clone(&self.inner),
                key,
                flag,
            },
        )
    }

    #[allow(dead_code)]
    pub fn cancel(&self, download_id: Option<&str>) -> usize {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        match download_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => {
                if let Some(flag) = guard.cancels.get(id) {
                    flag.store(true, Ordering::Relaxed);
                    1
                } else {
                    0
                }
            }
            None => {
                for flag in guard.cancels.values() {
                    flag.store(true, Ordering::Relaxed);
                }
                guard.cancels.len()
            }
        }
    }
}

fn check_cancelled(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        Err(CANCELLED_ERROR.to_string())
    } else {
        Ok(())
    }
}

pub fn validate_origin_url(raw: &str, expected: Origin) -> Result<Url, String> {
    if origin_for(raw) != Some(expected) {
        return Err("Адрес аудиопотока не разрешён".into());
    }
    Url::parse(raw).map_err(|_| "Некорректный адрес аудиопотока".into())
}

fn resolve_origin_url(base: &Url, raw: &str, expected: Origin) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Пустой адрес в плейлисте".into());
    }
    let resolved = base
        .join(trimmed)
        .map_err(|_| "Некорректный адрес в плейлисте".to_string())?;
    validate_origin_url(resolved.as_str(), expected)
}

async fn send_validated_get(
    http: &Http,
    url: &str,
    expected: Origin,
) -> Result<reqwest::Response, String> {
    validate_origin_url(url, expected)?;
    let ua = http.user_agent();
    let (origin, referer) = headers_for(expected);
    let resp = tokio::time::timeout(
        REQUEST_TIMEOUT,
        http.send_with_validated_redirects(
            url,
            MAX_REDIRECT_HOPS,
            |u| origin_for(u.as_str()) == Some(expected),
            |client, u| {
                client
                    .get(u.clone())
                    .header(reqwest::header::USER_AGENT, &ua)
                    .header(reqwest::header::ORIGIN, origin)
                    .header(reqwest::header::REFERER, referer)
            },
        ),
    )
    .await
    .map_err(|_| "Истекло время ожидания ответа сервера".to_string())?
    .map_err(|_| "Ошибка сети при скачивании".to_string())?;

    let status = resp.status();
    if !status.is_success() {
        return Err(format!("Сервер вернул ошибку HTTP {}", status.as_u16()));
    }
    if origin_for(resp.url().as_str()) != Some(expected) {
        return Err("Адрес аудиопотока не разрешён".into());
    }
    Ok(resp)
}

async fn read_response_bounded(
    mut resp: reqwest::Response,
    max_bytes: usize,
    exact_bytes: Option<usize>,
    on_progress: Option<&Channel<DownloadProgress>>,
    cancel: &AtomicBool,
) -> Result<Vec<u8>, String> {
    check_cancelled(cancel)?;
    if resp.content_length().is_some_and(|n| n > max_bytes as u64) {
        return Err("Файл слишком большой для скачивания".into());
    }
    let total = resp.content_length().unwrap_or(0) as usize;
    let cap = resp
        .content_length()
        .map(|n| (n as usize).min(4 * 1024 * 1024))
        .unwrap_or(0);
    let mut buf = Vec::with_capacity(cap);
    let mut last_percent: u8 = 0;

    loop {
        check_cancelled(cancel)?;
        let chunk = tokio::time::timeout(CHUNK_TIMEOUT, resp.chunk())
            .await
            .map_err(|_| "Истекло время ожидания загрузки данных".to_string())?
            .map_err(|_| "Обрыв соединения при скачивании".to_string())?;
        check_cancelled(cancel)?;
        let Some(chunk) = chunk else {
            break;
        };
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err("Файл слишком большой для скачивания".into());
        }
        buf.extend_from_slice(&chunk);
        if let Some(ch) = on_progress {
            if total > 0 {
                let pct = (((buf.len() as u64) * 95) / (total as u64)).min(95) as u8;
                if pct > last_percent {
                    last_percent = pct;
                    let _ = ch.send(DownloadProgress {
                        done: buf.len(),
                        total,
                        percent: pct,
                    });
                }
            }
        }
    }

    if let Some(expected_len) = exact_bytes {
        if buf.len() != expected_len {
            return Err("Некорректный размер ключа шифрования".into());
        }
    }
    Ok(buf)
}

async fn fetch_bytes(
    http: &Http,
    url: &str,
    expected: Origin,
    max_bytes: usize,
    exact_bytes: Option<usize>,
    cancel: &AtomicBool,
) -> Result<(Vec<u8>, Option<String>, Url), String> {
    check_cancelled(cancel)?;
    let resp = send_validated_get(http, url, expected).await?;
    check_cancelled(cancel)?;
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(';').next().unwrap_or(s).trim().to_ascii_lowercase());
    let final_url = resp.url().clone();
    let bytes = read_response_bounded(resp, max_bytes, exact_bytes, None, cancel).await?;
    Ok((bytes, content_type, final_url))
}

fn looks_like_m3u8_header(url: &Url, content_type: Option<&str>) -> bool {
    let path_is_m3u8 = url
        .path()
        .to_ascii_lowercase()
        .ends_with(".m3u8");
    let ct_is_m3u8 = content_type.is_some_and(|ct| ct.contains("mpegurl"));
    path_is_m3u8 || ct_is_m3u8
}

fn bytes_start_with_extm3u(data: &[u8]) -> bool {
    let stripped = data.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(data);
    let trimmed = stripped
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .map_or(&[][..], |idx| &stripped[idx..]);
    trimmed.starts_with(b"#EXTM3U")
}

pub fn detect_direct_format(content_type: Option<&str>, data: &[u8]) -> &'static str {
    if data.len() >= 12 && &data[4..8] == b"ftyp" {
        return "m4a";
    }
    if data.starts_with(b"OggS") {
        return "ogg";
    }
    if let Some(ct) = content_type {
        let lower = ct.to_ascii_lowercase();
        if lower.contains("mp4") || lower.contains("m4a") {
            return "m4a";
        }
        if lower.contains("ogg") {
            return "ogg";
        }
    }
    "mp3"
}

// ── HLS M3U8 parsing & AES-128-CBC decryption ───────────────────────────────

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HlsKey {
    pub uri: Url,
    pub iv: Option<[u8; 16]>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HlsSegment {
    pub url: Url,
    pub key: Option<HlsKey>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MediaPlaylist {
    pub media_sequence: u64,
    pub init_url: Option<Url>,
    pub segments: Vec<HlsSegment>,
}

/// Parses comma-separated `KEY=VALUE` HLS tag attributes, preserving commas and `=` inside quotes.
pub fn parse_m3u8_attrs(input: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i] == b',' || bytes[i].is_ascii_whitespace()) {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let key_start = i;
        while i < bytes.len() && bytes[i] != b'=' && bytes[i] != b',' {
            i += 1;
        }
        let key = input[key_start..i].trim().to_ascii_uppercase();
        if i >= bytes.len() || bytes[i] != b'=' {
            if i < bytes.len() {
                i += 1;
            }
            continue;
        }
        i += 1; // skip '='
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let val = if i < bytes.len() && bytes[i] == b'"' {
            i += 1;
            let val_start = i;
            while i < bytes.len() && bytes[i] != b'"' {
                i += 1;
            }
            let s = input[val_start..i].to_string();
            if i < bytes.len() && bytes[i] == b'"' {
                i += 1;
            }
            while i < bytes.len() && bytes[i] != b',' {
                i += 1;
            }
            s
        } else {
            let val_start = i;
            while i < bytes.len() && bytes[i] != b',' {
                i += 1;
            }
            input[val_start..i].trim().to_string()
        };
        if !key.is_empty() {
            out.push((key, val));
        }
    }
    out
}

pub fn parse_hex_iv(raw: &str) -> Result<[u8; 16], String> {
    let hex = raw
        .trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))
        .ok_or_else(|| "Некорректный IV в HLS-плейлисте".to_string())?;
    if hex.is_empty() || hex.len() > 32 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Некорректный IV в HLS-плейлисте".into());
    }
    let padded = format!("{hex:0>32}");
    let mut iv = [0u8; 16];
    for (idx, chunk) in padded.as_bytes().chunks_exact(2).enumerate() {
        let s = std::str::from_utf8(chunk).map_err(|_| "Некорректный IV в HLS-плейлисте")?;
        iv[idx] = u8::from_str_radix(s, 16).map_err(|_| "Некорректный IV в HLS-плейлисте")?;
    }
    Ok(iv)
}

pub fn default_sequence_iv(media_sequence: u64, seg_index: usize) -> [u8; 16] {
    ((media_sequence as u128).wrapping_add(seg_index as u128)).to_be_bytes()
}

pub fn decrypt_aes128_cbc(key: &[u8; 16], iv: &[u8; 16], ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    if ciphertext.is_empty() || !ciphertext.len().is_multiple_of(16) {
        return Err("Не удалось расшифровать сегмент аудиопотока".into());
    }
    let mut buf = ciphertext.to_vec();
    let decryptor = Aes128CbcDec::new_from_slices(key, iv)
        .map_err(|_| "Не удалось инициализировать расшифровку AES-128".to_string())?;
    let plain_len = decryptor
        .decrypt_padded_mut::<Pkcs7>(&mut buf)
        .map_err(|_| "Не удалось расшифровать сегмент аудиопотока".to_string())?
        .len();
    buf.truncate(plain_len);
    Ok(buf)
}

/// If `playlist` is an HLS master playlist (`#EXT-X-STREAM-INF`), validates all variant URLs
/// against `expected` and returns the highest-bandwidth variant URL.
pub fn parse_master_variant(
    playlist: &str,
    base_url: &Url,
    expected: Origin,
) -> Result<Option<Url>, String> {
    let mut best: Option<(u64, Url)> = None;
    let mut pending_bandwidth: Option<u64> = None;

    for raw_line in playlist.lines() {
        let line = raw_line.trim().trim_start_matches('\u{FEFF}');
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            let attrs = parse_m3u8_attrs(rest);
            let bw = attrs
                .iter()
                .find(|(k, _)| k == "BANDWIDTH")
                .and_then(|(_, v)| v.parse::<u64>().ok())
                .unwrap_or(0);
            pending_bandwidth = Some(bw);
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if let Some(bw) = pending_bandwidth.take() {
            let url = resolve_origin_url(base_url, line, expected)?;
            if best.as_ref().is_none_or(|(best_bw, _)| bw > *best_bw) {
                best = Some((bw, url));
            }
        }
    }

    Ok(best.map(|(_, u)| u))
}

pub fn parse_media_playlist(
    playlist: &str,
    base_url: &Url,
    expected: Origin,
) -> Result<MediaPlaylist, String> {
    let mut media_sequence: u64 = 0;
    let mut init_url: Option<Url> = None;
    let mut current_key: Option<HlsKey> = None;
    let mut segments = Vec::new();

    for raw_line in playlist.lines() {
        let line = raw_line.trim().trim_start_matches('\u{FEFF}');
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            if let Ok(seq) = rest.trim().parse::<u64>() {
                media_sequence = seq;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MAP:") {
            let attrs = parse_m3u8_attrs(rest);
            if let Some((_, uri)) = attrs.iter().find(|(k, _)| k == "URI") {
                init_url = Some(resolve_origin_url(base_url, uri, expected)?);
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-KEY:") {
            let attrs = parse_m3u8_attrs(rest);
            let method = attrs
                .iter()
                .find(|(k, _)| k == "METHOD")
                .map(|(_, v)| v.to_ascii_uppercase())
                .unwrap_or_default();
            match method.as_str() {
                "NONE" => {
                    current_key = None;
                }
                "AES-128" => {
                    let uri_raw = attrs
                        .iter()
                        .find(|(k, _)| k == "URI")
                        .map(|(_, v)| v.as_str())
                        .ok_or_else(|| "В HLS-плейлисте отсутствует ссылка на ключ".to_string())?;
                    let uri = resolve_origin_url(base_url, uri_raw, expected)?;
                    let iv = attrs
                        .iter()
                        .find(|(k, _)| k == "IV")
                        .map(|(_, v)| parse_hex_iv(v))
                        .transpose()?;
                    current_key = Some(HlsKey { uri, iv });
                }
                _ => {
                    return Err(DRM_STREAM_ERROR.to_string());
                }
            }
            continue;
        }
        if line.starts_with("#EXT-X-STREAM-INF:") {
            return Err("Слишком глубокая вложенность HLS-плейлиста".into());
        }
        if line.starts_with('#') {
            continue;
        }

        if segments.len() >= MAX_SEGMENTS {
            return Err("В аудиопотоке слишком много сегментов".into());
        }
        let seg_url = resolve_origin_url(base_url, line, expected)?;
        segments.push(HlsSegment {
            url: seg_url,
            key: current_key.clone(),
        });
    }

    if segments.is_empty() {
        return Err("Аудиоплейлист не содержит сегментов".into());
    }

    Ok(MediaPlaylist {
        media_sequence,
        init_url,
        segments,
    })
}

// ── Pure-Rust MPEG-TS audio demuxer ─────────────────────────────────────────

const TS_PACKET_SIZE: usize = 188;
const TS_SYNC_BYTE: u8 = 0x47;
const STREAM_TYPE_MPEG1_AUDIO: u8 = 0x03;
const STREAM_TYPE_MPEG2_AUDIO: u8 = 0x04;
const STREAM_TYPE_ADTS_AAC: u8 = 0x0F;

pub fn is_mpeg_ts(data: &[u8]) -> bool {
    data.len() >= TS_PACKET_SIZE
        && data[0] == TS_SYNC_BYTE
        && (data.len() < TS_PACKET_SIZE * 2 || data[TS_PACKET_SIZE] == TS_SYNC_BYTE)
}

pub fn is_fmp4_segment(data: &[u8]) -> bool {
    data.len() >= 8
        && matches!(
            &data[4..8],
            b"ftyp" | b"styp" | b"moof" | b"moov" | b"sidx" | b"mdat"
        )
}

fn ts_payload(pkt: &[u8]) -> Option<(u16, bool, &[u8])> {
    if pkt.len() != TS_PACKET_SIZE || pkt[0] != TS_SYNC_BYTE {
        return None;
    }
    let tei = (pkt[1] & 0x80) != 0;
    if tei {
        return None;
    }
    let pusi = (pkt[1] & 0x40) != 0;
    let pid = (((pkt[1] & 0x1F) as u16) << 8) | (pkt[2] as u16);
    let afc = (pkt[3] >> 4) & 0x03;
    let payload_offset = match afc {
        0b01 => 4,
        0b11 => {
            let af_len = pkt[4] as usize;
            5usize.checked_add(af_len)?
        }
        _ => return None,
    };
    if payload_offset >= TS_PACKET_SIZE {
        return None;
    }
    Some((pid, pusi, &pkt[payload_offset..]))
}

fn parse_pat_pmt_pid(pusi: bool, payload: &[u8]) -> Option<u16> {
    let section = if pusi {
        let ptr = *payload.first()? as usize;
        payload.get(1 + ptr..)?
    } else {
        payload
    };
    if section.len() < 12 || section[0] != 0x00 {
        return None;
    }
    let section_len = (((section[1] & 0x0F) as usize) << 8) | (section[2] as usize);
    let end = (3 + section_len).min(section.len());
    let entries_end = end.checked_sub(4)?;
    if entries_end < 8 {
        return None;
    }
    let mut pos = 8;
    while pos + 4 <= entries_end {
        let program_number = u16::from_be_bytes([section[pos], section[pos + 1]]);
        let pmt_pid = (((section[pos + 2] & 0x1F) as u16) << 8) | (section[pos + 3] as u16);
        if program_number != 0 {
            return Some(pmt_pid);
        }
        pos += 4;
    }
    None
}

fn parse_pmt_audio_stream(pusi: bool, payload: &[u8]) -> Option<(u16, u8)> {
    let section = if pusi {
        let ptr = *payload.first()? as usize;
        payload.get(1 + ptr..)?
    } else {
        payload
    };
    if section.len() < 16 || section[0] != 0x02 {
        return None;
    }
    let section_len = (((section[1] & 0x0F) as usize) << 8) | (section[2] as usize);
    let end = (3 + section_len).min(section.len());
    let streams_end = end.checked_sub(4)?;
    let program_info_len = (((section[10] & 0x0F) as usize) << 8) | (section[11] as usize);
    let mut pos = 12usize.checked_add(program_info_len)?;
    while pos + 5 <= streams_end {
        let stream_type = section[pos];
        let es_pid = (((section[pos + 1] & 0x1F) as u16) << 8) | (section[pos + 2] as u16);
        let es_info_len = (((section[pos + 3] & 0x0F) as usize) << 8) | (section[pos + 4] as usize);
        if matches!(
            stream_type,
            STREAM_TYPE_MPEG1_AUDIO | STREAM_TYPE_MPEG2_AUDIO | STREAM_TYPE_ADTS_AAC
        ) {
            return Some((es_pid, stream_type));
        }
        pos = pos.checked_add(5)?.checked_add(es_info_len)?;
    }
    None
}

fn flush_pes(pes_buf: &mut Vec<u8>, out: &mut Vec<u8>, max_bytes: usize) -> Result<(), String> {
    if pes_buf.len() >= 9
        && pes_buf[0] == 0x00
        && pes_buf[1] == 0x00
        && pes_buf[2] == 0x01
    {
        let pes_packet_len = u16::from_be_bytes([pes_buf[4], pes_buf[5]]) as usize;
        let header_data_len = pes_buf[8] as usize;
        let payload_start = 9usize.saturating_add(header_data_len);
        let payload_end = if pes_packet_len > 0 {
            (6usize.saturating_add(pes_packet_len)).min(pes_buf.len())
        } else {
            pes_buf.len()
        };
        if payload_start < payload_end {
            let chunk = &pes_buf[payload_start..payload_end];
            if out.len().saturating_add(chunk.len()) > max_bytes {
                return Err("Файл слишком большой для скачивания".into());
            }
            out.extend_from_slice(chunk);
        }
    }
    pes_buf.clear();
    Ok(())
}

#[derive(Default)]
pub struct TsAudioDemuxer {
    pmt_pid: Option<u16>,
    audio_pid: Option<u16>,
    stream_type: Option<u8>,
}

impl TsAudioDemuxer {
    pub fn demux_segment(
        &mut self,
        segment: &[u8],
        out: &mut Vec<u8>,
        max_bytes: usize,
    ) -> Result<(), String> {
        let packet_count = segment.len() / TS_PACKET_SIZE;

        // Pass 1: locate PAT -> PMT -> audio elementary stream PID.
        for i in 0..packet_count {
            let pkt = &segment[i * TS_PACKET_SIZE..(i + 1) * TS_PACKET_SIZE];
            let Some((pid, pusi, payload)) = ts_payload(pkt) else {
                continue;
            };
            if pid == 0x0000 {
                if let Some(pmt) = parse_pat_pmt_pid(pusi, payload) {
                    self.pmt_pid = Some(pmt);
                }
            } else if Some(pid) == self.pmt_pid {
                if let Some((es_pid, st)) = parse_pmt_audio_stream(pusi, payload) {
                    self.audio_pid = Some(es_pid);
                    self.stream_type = Some(st);
                }
            }
        }

        // Fallback when segment lacks PAT/PMT: locate PES packets with audio stream_id 0xC0..=0xDF.
        if self.audio_pid.is_none() {
            for i in 0..packet_count {
                let pkt = &segment[i * TS_PACKET_SIZE..(i + 1) * TS_PACKET_SIZE];
                let Some((pid, pusi, payload)) = ts_payload(pkt) else {
                    continue;
                };
                if pusi
                    && payload.len() >= 9
                    && payload[0] == 0x00
                    && payload[1] == 0x00
                    && payload[2] == 0x01
                    && (0xC0..=0xDF).contains(&payload[3])
                {
                    self.audio_pid = Some(pid);
                    break;
                }
            }
        }

        let Some(target_pid) = self.audio_pid else {
            return Ok(());
        };

        // Pass 2: assemble PES payloads cleanly for this segment.
        let mut pes_buf: Vec<u8> = Vec::new();
        let mut in_pes = false;

        for i in 0..packet_count {
            let pkt = &segment[i * TS_PACKET_SIZE..(i + 1) * TS_PACKET_SIZE];
            let Some((pid, pusi, payload)) = ts_payload(pkt) else {
                continue;
            };
            if pid != target_pid {
                continue;
            }
            if pusi {
                if in_pes && !pes_buf.is_empty() {
                    flush_pes(&mut pes_buf, out, max_bytes)?;
                }
                pes_buf.extend_from_slice(payload);
                in_pes = true;
            } else if in_pes {
                if pes_buf.len().saturating_add(payload.len()) > max_bytes {
                    return Err("Файл слишком большой для скачивания".into());
                }
                pes_buf.extend_from_slice(payload);
            }
        }

        if in_pes && !pes_buf.is_empty() {
            flush_pes(&mut pes_buf, out, max_bytes)?;
        }

        Ok(())
    }

    pub fn detected_format(&self, extracted: &[u8]) -> &'static str {
        match self.stream_type {
            Some(STREAM_TYPE_ADTS_AAC) => "aac",
            Some(STREAM_TYPE_MPEG1_AUDIO | STREAM_TYPE_MPEG2_AUDIO) => "mp3",
            _ => {
                if extracted.len() >= 2
                    && extracted[0] == 0xFF
                    && (extracted[1] & 0xF6) == 0xF0
                {
                    "aac"
                } else {
                    "mp3"
                }
            }
        }
    }
}

// ── Pure-Rust ID3v2.3 metadata + cover art ──────────────────────────────────

/// Strips any leading ID3v2 tag(s) so prepending our ID3v2.3 tag never duplicates headers,
/// and also removes HLS per-segment ID3 timestamp headers.
pub fn strip_leading_id3v2(mut data: &[u8]) -> &[u8] {
    while data.len() >= 10
        && &data[0..3] == b"ID3"
        && data[3] < 0xFF
        && data[4] < 0xFF
        && data[6..10].iter().all(|&b| b < 0x80)
    {
        let body_len = ((data[6] as usize) << 21)
            | ((data[7] as usize) << 14)
            | ((data[8] as usize) << 7)
            | (data[9] as usize);
        let footer_len = if (data[5] & 0x10) != 0 { 10 } else { 0 };
        let Some(total) = 10usize.checked_add(body_len).and_then(|v| v.checked_add(footer_len))
        else {
            break;
        };
        if total > data.len() {
            break;
        }
        data = &data[total..];
    }
    data
}

fn encode_syncsafe(len: u32) -> [u8; 4] {
    [
        ((len >> 21) & 0x7F) as u8,
        ((len >> 14) & 0x7F) as u8,
        ((len >> 7) & 0x7F) as u8,
        (len & 0x7F) as u8,
    ]
}

fn push_id3_text_frame(frames: &mut Vec<u8>, id: &[u8; 4], value: &str) {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return;
    }
    let mut payload = Vec::with_capacity(3 + trimmed.len() * 2);
    payload.push(0x01); // UTF-16 with BOM
    payload.extend_from_slice(&[0xFF, 0xFE]); // UTF-16LE BOM
    for unit in trimmed.encode_utf16() {
        payload.extend_from_slice(&unit.to_le_bytes());
    }
    if let Ok(len) = u32::try_from(payload.len()) {
        frames.extend_from_slice(id);
        frames.extend_from_slice(&len.to_be_bytes());
        frames.extend_from_slice(&[0x00, 0x00]);
        frames.extend_from_slice(&payload);
    }
}

fn push_id3_apic_frame(frames: &mut Vec<u8>, mime: &str, image_bytes: &[u8]) {
    if image_bytes.is_empty() {
        return;
    }
    let mut payload = Vec::with_capacity(mime.len() + 4 + image_bytes.len());
    payload.push(0x00); // ISO-8859-1
    payload.extend_from_slice(mime.as_bytes());
    payload.push(0x00); // MIME null terminator
    payload.push(0x03); // Front cover
    payload.push(0x00); // Empty description null terminator
    payload.extend_from_slice(image_bytes);
    if let Ok(len) = u32::try_from(payload.len()) {
        frames.extend_from_slice(b"APIC");
        frames.extend_from_slice(&len.to_be_bytes());
        frames.extend_from_slice(&[0x00, 0x00]);
        frames.extend_from_slice(&payload);
    }
}

pub fn detect_cover_mime(data: &[u8]) -> Option<&'static str> {
    if data.len() >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF {
        Some("image/jpeg")
    } else if data.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("image/png")
    } else {
        None
    }
}

pub fn build_id3v23_tag(
    title: &str,
    subtitle: Option<&str>,
    artist: &str,
    album: Option<&str>,
    cover: Option<(&str, &[u8])>,
) -> Vec<u8> {
    let full_title = match subtitle.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sub) if !title.trim().is_empty() => format!("{} ({sub})", title.trim()),
        _ => title.trim().to_string(),
    };

    let mut frames = Vec::new();
    push_id3_text_frame(&mut frames, b"TIT2", &full_title);
    push_id3_text_frame(&mut frames, b"TPE1", artist);
    if let Some(alb) = album {
        push_id3_text_frame(&mut frames, b"TALB", alb);
    }
    if let Some((mime, img)) = cover {
        push_id3_apic_frame(&mut frames, mime, img);
    }

    if frames.is_empty() {
        return Vec::new();
    }
    let Ok(body_len) = u32::try_from(frames.len()) else {
        return Vec::new();
    };
    if body_len > 0x0FFF_FFFF {
        return Vec::new();
    }

    let mut tag = Vec::with_capacity(10 + frames.len());
    tag.extend_from_slice(b"ID3");
    tag.extend_from_slice(&[0x03, 0x00, 0x00]); // ID3v2.3.0, flags = 0
    tag.extend_from_slice(&encode_syncsafe(body_len));
    tag.extend_from_slice(&frames);
    tag
}

pub fn embed_id3v23(
    mp3_bytes: &[u8],
    title: &str,
    subtitle: Option<&str>,
    artist: &str,
    album: Option<&str>,
    cover: Option<(&str, &[u8])>,
) -> Vec<u8> {
    let audio = strip_leading_id3v2(mp3_bytes);
    let tag = build_id3v23_tag(title, subtitle, artist, album, cover);
    let mut out = Vec::with_capacity(tag.len() + audio.len());
    out.extend_from_slice(&tag);
    out.extend_from_slice(audio);
    out
}

// ── Local audio metadata parser (MP3/ID3v2, M4A, FLAC, WAV, OGG) ───────────

#[allow(dead_code)]
pub fn audio_mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "mp3" => Some("audio/mpeg"),
        "m4a" => Some("audio/mp4"),
        "aac" => Some("audio/aac"),
        "ogg" => Some("audio/ogg"),
        "flac" => Some("audio/flac"),
        "wav" => Some("audio/wav"),
        _ => None,
    }
}

#[allow(dead_code)]
pub fn parse_filename_artist_title(stem: &str) -> (String, String) {
    let trimmed = stem.trim();
    for sep in [" - ", " — ", " – "] {
        if let Some((left, right)) = trimmed.split_once(sep) {
            let a = left.trim();
            let t = right.trim();
            if !a.is_empty() && !t.is_empty() {
                return (a.to_string(), t.to_string());
            }
        }
    }
    (String::new(), trimmed.to_string())
}

fn clean_display_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if !rest.to_ascii_uppercase().starts_with("UNC\\") {
                return rest.to_owned();
            }
        }
    }
    s.into_owned()
}

#[allow(dead_code)]
fn decode_syncsafe(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 4 || bytes[..4].iter().any(|&b| b >= 0x80) {
        return None;
    }
    Some(
        ((bytes[0] as usize) << 21)
            | ((bytes[1] as usize) << 14)
            | ((bytes[2] as usize) << 7)
            | (bytes[3] as usize),
    )
}

#[allow(dead_code)]
fn deunsync_id3(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    let mut i = 0;
    while i < data.len() {
        out.push(data[i]);
        if data[i] == 0xFF && i + 1 < data.len() && data[i + 1] == 0x00 {
            i += 2;
        } else {
            i += 1;
        }
    }
    out
}

#[allow(dead_code)]
fn decode_id3_text(payload: &[u8]) -> Option<String> {
    if payload.is_empty() {
        return None;
    }
    let encoding = payload[0];
    let raw = &payload[1..];
    let decoded = match encoding {
        0x00 => {
            let slice = raw.split(|&b| b == 0).next().unwrap_or(raw);
            slice.iter().map(|&b| b as char).collect::<String>()
        }
        0x01 => {
            if raw.len() < 2 {
                return None;
            }
            let (le, body) = match (raw[0], raw[1]) {
                (0xFF, 0xFE) => (true, &raw[2..]),
                (0xFE, 0xFF) => (false, &raw[2..]),
                _ => (true, raw),
            };
            let mut units = Vec::with_capacity(body.len() / 2);
            for chunk in body.chunks_exact(2) {
                let u = if le {
                    u16::from_le_bytes([chunk[0], chunk[1]])
                } else {
                    u16::from_be_bytes([chunk[0], chunk[1]])
                };
                if u == 0 {
                    break;
                }
                units.push(u);
            }
            String::from_utf16_lossy(&units)
        }
        0x02 => {
            let mut units = Vec::with_capacity(raw.len() / 2);
            for chunk in raw.chunks_exact(2) {
                let u = u16::from_be_bytes([chunk[0], chunk[1]]);
                if u == 0 {
                    break;
                }
                units.push(u);
            }
            String::from_utf16_lossy(&units)
        }
        0x03 => {
            let slice = raw.split(|&b| b == 0).next().unwrap_or(raw);
            String::from_utf8_lossy(slice).into_owned()
        }
        _ => return None,
    };
    let trimmed = decoded.trim().trim_matches('\0').trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

#[allow(dead_code)]
fn parse_id3_apic(payload: &[u8]) -> Option<(u8, &'static str, Vec<u8>)> {
    if payload.len() < 8 {
        return None;
    }
    let encoding = payload[0];
    let rest = &payload[1..];
    let mime_end = rest.iter().position(|&b| b == 0)?;
    let pic_type_idx = mime_end + 1;
    let desc_start = mime_end + 2;
    if desc_start >= rest.len() {
        return None;
    }
    let pic_type = rest[pic_type_idx];
    let desc_and_img = &rest[desc_start..];
    let img_offset = match encoding {
        0x00 | 0x03 => desc_and_img.iter().position(|&b| b == 0)? + 1,
        0x01 | 0x02 => {
            let mut pos = 0;
            let mut found = None;
            while pos + 1 < desc_and_img.len() {
                if desc_and_img[pos] == 0 && desc_and_img[pos + 1] == 0 {
                    found = Some(pos + 2);
                    break;
                }
                pos += 2;
            }
            found?
        }
        _ => return None,
    };
    let img = desc_and_img.get(img_offset..)?;
    if img.is_empty() || img.len() > MAX_COVER_BYTES {
        return None;
    }
    let mime = detect_cover_mime(img)?;
    Some((pic_type, mime, img.to_vec()))
}

#[allow(dead_code)]
fn parse_id3v2_from_file(file: &mut fs::File, file_len: u64, meta: &mut LocalAudioMeta) -> u64 {
    let mut offset: u64 = 0;
    let mut cover_is_front = false;

    loop {
        if file.seek(SeekFrom::Start(offset)).is_err() {
            break;
        }
        let mut hdr = [0u8; 10];
        if file.read_exact(&mut hdr).is_err() {
            break;
        }
        if &hdr[0..3] != b"ID3" || hdr[3] == 0xFF || hdr[4] == 0xFF {
            break;
        }
        let Some(tag_size) = decode_syncsafe(&hdr[6..10]) else {
            break;
        };
        let major = hdr[3];
        let flags = hdr[5];
        let footer_len: u64 = if (flags & 0x10) != 0 { 10 } else { 0 };
        let Some(tag_end) = offset
            .checked_add(10)
            .and_then(|v| v.checked_add(tag_size as u64))
            .and_then(|v| v.checked_add(footer_len))
        else {
            break;
        };
        if tag_end > file_len {
            break;
        }

        if matches!(major, 3 | 4) && tag_size > 0 && tag_size <= MAX_ID3_READ_BYTES {
            let mut raw_body = vec![0u8; tag_size];
            if file.read_exact(&mut raw_body).is_ok() {
                let body_storage: Vec<u8>;
                let body: &[u8] = if major == 3 && (flags & 0x80) != 0 {
                    body_storage = deunsync_id3(&raw_body);
                    &body_storage
                } else {
                    &raw_body
                };

                let mut cursor = 0usize;
                if (flags & 0x40) != 0 && body.len() >= 4 {
                    if major == 3 {
                        let ext = u32::from_be_bytes([body[0], body[1], body[2], body[3]]) as usize;
                        cursor = cursor.saturating_add(4).saturating_add(ext);
                    } else if let Some(ext) = decode_syncsafe(&body[0..4]) {
                        cursor = cursor.saturating_add(ext);
                    }
                }

                while cursor + 10 <= body.len() {
                    if body[cursor] == 0 {
                        break;
                    }
                    let id = &body[cursor..cursor + 4];
                    if !id
                        .iter()
                        .all(|&b| b.is_ascii_uppercase() || b.is_ascii_digit())
                    {
                        break;
                    }
                    let frame_size = if major == 4 {
                        decode_syncsafe(&body[cursor + 4..cursor + 8]).unwrap_or_else(|| {
                            u32::from_be_bytes([
                                body[cursor + 4],
                                body[cursor + 5],
                                body[cursor + 6],
                                body[cursor + 7],
                            ]) as usize
                        })
                    } else {
                        u32::from_be_bytes([
                            body[cursor + 4],
                            body[cursor + 5],
                            body[cursor + 6],
                            body[cursor + 7],
                        ]) as usize
                    };
                    let frame_flags = [body[cursor + 8], body[cursor + 9]];
                    let data_start = cursor + 10;
                    let Some(data_end) = data_start.checked_add(frame_size) else {
                        break;
                    };
                    if data_end > body.len() {
                        break;
                    }

                    let mut frame_data = &body[data_start..data_end];
                    let frame_storage: Vec<u8>;
                    if major == 4 {
                        let has_unsync = (flags & 0x80) != 0 || (frame_flags[1] & 0x02) != 0;
                        let has_dli = (frame_flags[1] & 0x01) != 0;
                        if has_unsync {
                            frame_storage = deunsync_id3(frame_data);
                            frame_data = &frame_storage;
                        }
                        if has_dli && frame_data.len() >= 4 {
                            frame_data = &frame_data[4..];
                        }
                    }

                    match id {
                        b"TIT2" => {
                            if let Some(t) = decode_id3_text(frame_data) {
                                meta.title = t;
                            }
                        }
                        b"TPE1" => {
                            if let Some(a) = decode_id3_text(frame_data) {
                                meta.artist = a;
                            }
                        }
                        b"TALB" => {
                            if let Some(alb) = decode_id3_text(frame_data) {
                                meta.album = Some(alb);
                            }
                        }
                        b"APIC" if !cover_is_front => {
                            if let Some((pic_type, mime, bytes)) = parse_id3_apic(frame_data) {
                                if pic_type == 0x03 || meta.cover.is_none() {
                                    meta.cover = Some((mime, bytes));
                                    if pic_type == 0x03 {
                                        cover_is_front = true;
                                    }
                                }
                            }
                        }
                        _ => {}
                    }

                    cursor = data_end;
                }
            }
        }

        offset = tag_end;
    }

    offset
}

#[allow(dead_code)]
struct MpegFrameInfo {
    bitrate_bps: u64,
    sample_rate: u32,
    samples_per_frame: u32,
    frame_len: usize,
    is_mpeg1: bool,
    is_mono: bool,
}

#[allow(dead_code)]
fn parse_mpeg_header(hdr: [u8; 4]) -> Option<MpegFrameInfo> {
    if hdr[0] != 0xFF || (hdr[1] & 0xE0) != 0xE0 {
        return None;
    }
    let version_bits = (hdr[1] >> 3) & 0x03;
    let layer_bits = (hdr[1] >> 1) & 0x03;
    if version_bits == 0x01 || layer_bits != 0x01 {
        // Require valid MPEG version and Layer III
        return None;
    }
    let bitrate_idx = ((hdr[2] >> 4) & 0x0F) as usize;
    let sr_idx = ((hdr[2] >> 2) & 0x03) as usize;
    if bitrate_idx == 0 || bitrate_idx == 15 || sr_idx == 3 {
        return None;
    }
    let padding = ((hdr[2] >> 1) & 0x01) as usize;
    let is_mono = ((hdr[3] >> 6) & 0x03) == 0x03;

    const MPEG1_L3_BITRATES: [u64; 16] = [
        0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
    ];
    const MPEG2_L3_BITRATES: [u64; 16] = [
        0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
    ];
    const SR_MPEG1: [u32; 3] = [44100, 48000, 32000];
    const SR_MPEG2: [u32; 3] = [22050, 24000, 16000];
    const SR_MPEG25: [u32; 3] = [11025, 12000, 8000];

    let is_mpeg1 = version_bits == 0x03;
    let bitrate_kbps = if is_mpeg1 {
        MPEG1_L3_BITRATES[bitrate_idx]
    } else {
        MPEG2_L3_BITRATES[bitrate_idx]
    };
    if bitrate_kbps == 0 {
        return None;
    }
    let sample_rate = match version_bits {
        0x03 => SR_MPEG1[sr_idx],
        0x02 => SR_MPEG2[sr_idx],
        0x00 => SR_MPEG25[sr_idx],
        _ => return None,
    };
    let samples_per_frame = if is_mpeg1 { 1152 } else { 576 };
    let bitrate_bps = bitrate_kbps * 1000;
    let frame_len =
        ((samples_per_frame as u64 / 8) * bitrate_bps / sample_rate as u64) as usize + padding;
    if frame_len < 4 {
        return None;
    }

    Some(MpegFrameInfo {
        bitrate_bps,
        sample_rate,
        samples_per_frame,
        frame_len,
        is_mpeg1,
        is_mono,
    })
}

#[allow(dead_code)]
fn estimate_mp3_duration(file: &mut fs::File, audio_start: u64, file_len: u64) -> u32 {
    if audio_start >= file_len || file.seek(SeekFrom::Start(audio_start)).is_err() {
        return 0;
    }
    let to_read = (file_len - audio_start).min(65536) as usize;
    let mut buf = vec![0u8; to_read];
    let mut read_len = 0;
    while read_len < to_read {
        match file.read(&mut buf[read_len..]) {
            Ok(0) => break,
            Ok(n) => read_len += n,
            Err(_) => break,
        }
    }
    buf.truncate(read_len);
    if buf.len() < 4 {
        return 0;
    }

    let mut fallback: Option<(usize, MpegFrameInfo)> = None;
    for pos in 0..=buf.len() - 4 {
        let Some(info) = parse_mpeg_header([buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]])
        else {
            continue;
        };

        // Check Xing / Info VBR header inside this frame.
        let side_info = match (info.is_mpeg1, info.is_mono) {
            (true, false) => 32usize,
            (true, true) => 17,
            (false, false) => 17,
            (false, true) => 9,
        };
        let xing_pos = pos + 4 + side_info;
        if xing_pos + 12 <= buf.len()
            && (&buf[xing_pos..xing_pos + 4] == b"Xing" || &buf[xing_pos..xing_pos + 4] == b"Info")
        {
            let flags = u32::from_be_bytes([
                buf[xing_pos + 4],
                buf[xing_pos + 5],
                buf[xing_pos + 6],
                buf[xing_pos + 7],
            ]);
            if (flags & 0x01) != 0 {
                let frames = u32::from_be_bytes([
                    buf[xing_pos + 8],
                    buf[xing_pos + 9],
                    buf[xing_pos + 10],
                    buf[xing_pos + 11],
                ]) as u64;
                if frames > 0 {
                    return ((frames * info.samples_per_frame as u64) / info.sample_rate as u64)
                        as u32;
                }
            }
        }

        // Check VBRI header at offset +36 from frame start.
        let vbri_pos = pos + 4 + 32;
        if vbri_pos + 18 <= buf.len() && &buf[vbri_pos..vbri_pos + 4] == b"VBRI" {
            let frames = u32::from_be_bytes([
                buf[vbri_pos + 14],
                buf[vbri_pos + 15],
                buf[vbri_pos + 16],
                buf[vbri_pos + 17],
            ]) as u64;
            if frames > 0 {
                return ((frames * info.samples_per_frame as u64) / info.sample_rate as u64) as u32;
            }
        }

        // Confirm second consecutive MPEG frame sync when buffer allows.
        let next_pos = pos + info.frame_len;
        if next_pos + 4 <= buf.len() {
            if parse_mpeg_header([
                buf[next_pos],
                buf[next_pos + 1],
                buf[next_pos + 2],
                buf[next_pos + 3],
            ])
            .is_some()
            {
                let audio_bytes = file_len.saturating_sub(audio_start + pos as u64);
                return ((audio_bytes.saturating_mul(8)) / info.bitrate_bps) as u32;
            }
            if fallback.is_none() {
                fallback = Some((pos, info));
            }
        } else {
            let audio_bytes = file_len.saturating_sub(audio_start + pos as u64);
            return ((audio_bytes.saturating_mul(8)) / info.bitrate_bps) as u32;
        }
    }

    if let Some((pos, info)) = fallback {
        let audio_bytes = file_len.saturating_sub(audio_start + pos as u64);
        return ((audio_bytes.saturating_mul(8)) / info.bitrate_bps) as u32;
    }
    0
}

#[allow(dead_code)]
fn mp4_iter_boxes<'a>(data: &'a [u8], mut f: impl FnMut(&[u8; 4], &'a [u8])) {
    let mut pos = 0usize;
    while pos + 8 <= data.len() {
        let size32 = u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]);
        let box_type: [u8; 4] = [data[pos + 4], data[pos + 5], data[pos + 6], data[pos + 7]];
        let (header_len, total_len) = if size32 == 1 {
            if pos + 16 > data.len() {
                break;
            }
            let size64 = u64::from_be_bytes([
                data[pos + 8],
                data[pos + 9],
                data[pos + 10],
                data[pos + 11],
                data[pos + 12],
                data[pos + 13],
                data[pos + 14],
                data[pos + 15],
            ]);
            let Ok(sz) = usize::try_from(size64) else {
                break;
            };
            (16usize, sz)
        } else if size32 == 0 {
            (8usize, data.len() - pos)
        } else {
            (8usize, size32 as usize)
        };
        if total_len < header_len {
            break;
        }
        let Some(end) = pos.checked_add(total_len) else {
            break;
        };
        if end > data.len() {
            break;
        }
        f(&box_type, &data[pos + header_len..end]);
        pos = end;
    }
}

#[allow(dead_code)]
fn mp4_extract_data_payload(atom_body: &[u8]) -> Option<&[u8]> {
    let mut found = None;
    mp4_iter_boxes(atom_body, |btype, payload| {
        if btype == b"data" && found.is_none() && payload.len() > 8 {
            found = Some(&payload[8..]);
        }
    });
    found
}

#[allow(dead_code)]
fn parse_mp4_moov(moov: &[u8], meta: &mut LocalAudioMeta) {
    mp4_iter_boxes(moov, |btype, payload| match btype {
        b"mvhd" => {
            if payload.len() >= 20 && payload[0] == 0 {
                let timescale =
                    u32::from_be_bytes([payload[12], payload[13], payload[14], payload[15]]) as u64;
                let duration =
                    u32::from_be_bytes([payload[16], payload[17], payload[18], payload[19]]) as u64;
                if let Some(secs) = duration.checked_div(timescale) {
                    meta.duration = secs as u32;
                }
            } else if payload.len() >= 32 && payload[0] == 1 {
                let timescale =
                    u32::from_be_bytes([payload[20], payload[21], payload[22], payload[23]]) as u64;
                let duration = u64::from_be_bytes([
                    payload[24],
                    payload[25],
                    payload[26],
                    payload[27],
                    payload[28],
                    payload[29],
                    payload[30],
                    payload[31],
                ]);
                if let Some(secs) = duration.checked_div(timescale) {
                    meta.duration = secs as u32;
                }
            }
        }
        b"udta" => {
            mp4_iter_boxes(payload, |utype, upayload| {
                if utype == b"meta" && upayload.len() > 4 {
                    // MP4 `meta` is a FullBox: 4 bytes version+flags before child boxes.
                    mp4_iter_boxes(&upayload[4..], |mtype, mpayload| {
                        if mtype == b"ilst" {
                            mp4_iter_boxes(mpayload, |itype, ipayload| match itype {
                                b"\xa9nam" => {
                                    if let Some(raw) = mp4_extract_data_payload(ipayload) {
                                        let s = String::from_utf8_lossy(raw).trim().to_string();
                                        if !s.is_empty() {
                                            meta.title = s;
                                        }
                                    }
                                }
                                b"\xa9ART" => {
                                    if let Some(raw) = mp4_extract_data_payload(ipayload) {
                                        let s = String::from_utf8_lossy(raw).trim().to_string();
                                        if !s.is_empty() {
                                            meta.artist = s;
                                        }
                                    }
                                }
                                b"\xa9alb" => {
                                    if let Some(raw) = mp4_extract_data_payload(ipayload) {
                                        let s = String::from_utf8_lossy(raw).trim().to_string();
                                        if !s.is_empty() {
                                            meta.album = Some(s);
                                        }
                                    }
                                }
                                b"covr" if meta.cover.is_none() => {
                                    if let Some(raw) = mp4_extract_data_payload(ipayload) {
                                        if raw.len() <= MAX_COVER_BYTES {
                                            if let Some(mime) = detect_cover_mime(raw) {
                                                meta.cover = Some((mime, raw.to_vec()));
                                            }
                                        }
                                    }
                                }
                                _ => {}
                            });
                        }
                    });
                }
            });
        }
        _ => {}
    });
}

#[allow(dead_code)]
fn parse_m4a_meta(file: &mut fs::File, file_len: u64, meta: &mut LocalAudioMeta) {
    let mut pos: u64 = 0;
    while pos + 8 <= file_len {
        if file.seek(SeekFrom::Start(pos)).is_err() {
            break;
        }
        let mut hdr = [0u8; 8];
        if file.read_exact(&mut hdr).is_err() {
            break;
        }
        let size32 = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
        let box_type = [hdr[4], hdr[5], hdr[6], hdr[7]];
        let (header_len, total_len) = if size32 == 1 {
            let mut ext = [0u8; 8];
            if file.read_exact(&mut ext).is_err() {
                break;
            }
            (16u64, u64::from_be_bytes(ext))
        } else if size32 == 0 {
            (8u64, file_len - pos)
        } else {
            (8u64, size32)
        };
        if total_len < header_len {
            break;
        }
        let Some(next_pos) = pos.checked_add(total_len) else {
            break;
        };
        if next_pos > file_len {
            break;
        }
        if &box_type == b"moov" {
            let payload_len = (total_len - header_len) as usize;
            if payload_len <= MAX_MP4_MOOV_BYTES {
                let mut moov = vec![0u8; payload_len];
                if file.read_exact(&mut moov).is_ok() {
                    parse_mp4_moov(&moov, meta);
                }
            }
            break;
        }
        pos = next_pos;
    }
}

#[allow(dead_code)]
fn parse_flac_meta(file: &mut fs::File, meta: &mut LocalAudioMeta) {
    if file.seek(SeekFrom::Start(0)).is_err() {
        return;
    }
    let mut magic = [0u8; 4];
    if file.read_exact(&mut magic).is_err() || &magic != b"fLaC" {
        return;
    }

    let mut total_read = 0usize;
    loop {
        let mut bhdr = [0u8; 4];
        if file.read_exact(&mut bhdr).is_err() {
            break;
        }
        let is_last = (bhdr[0] & 0x80) != 0;
        let block_type = bhdr[0] & 0x7F;
        let block_len = ((bhdr[1] as usize) << 16) | ((bhdr[2] as usize) << 8) | (bhdr[3] as usize);

        if block_type == 0 && block_len >= 34 {
            let mut si = [0u8; 34];
            if file.read_exact(&mut si).is_ok() {
                let sample_rate =
                    ((si[10] as u32) << 12) | ((si[11] as u32) << 4) | ((si[12] as u32) >> 4);
                let total_samples = (((si[13] & 0x0F) as u64) << 32)
                    | ((si[14] as u64) << 24)
                    | ((si[15] as u64) << 16)
                    | ((si[16] as u64) << 8)
                    | (si[17] as u64);
                if sample_rate > 0 {
                    meta.duration = (total_samples / sample_rate as u64) as u32;
                }
            }
            if block_len > 34 && file.seek(SeekFrom::Current((block_len - 34) as i64)).is_err() {
                break;
            }
        } else if (block_type == 4 || block_type == 6)
            && total_read.saturating_add(block_len) <= MAX_FLAC_META_BYTES
        {
            total_read += block_len;
            let mut block = vec![0u8; block_len];
            if file.read_exact(&mut block).is_err() {
                break;
            }
            if block_type == 4 {
                // VORBIS_COMMENT
                if block.len() >= 8 {
                    let vendor_len =
                        u32::from_le_bytes([block[0], block[1], block[2], block[3]]) as usize;
                    let count_pos = 4usize.saturating_add(vendor_len);
                    if count_pos + 4 <= block.len() {
                        let count = u32::from_le_bytes([
                            block[count_pos],
                            block[count_pos + 1],
                            block[count_pos + 2],
                            block[count_pos + 3],
                        ]) as usize;
                        let mut p = count_pos + 4;
                        for _ in 0..count.min(256) {
                            if p + 4 > block.len() {
                                break;
                            }
                            let len = u32::from_le_bytes([
                                block[p],
                                block[p + 1],
                                block[p + 2],
                                block[p + 3],
                            ]) as usize;
                            p += 4;
                            let Some(end) = p.checked_add(len) else {
                                break;
                            };
                            if end > block.len() {
                                break;
                            }
                            if let Ok(entry) = std::str::from_utf8(&block[p..end]) {
                                if let Some((k, v)) = entry.split_once('=') {
                                    let val = v.trim();
                                    if !val.is_empty() {
                                        match k.to_ascii_uppercase().as_str() {
                                            "TITLE" => meta.title = val.to_string(),
                                            "ARTIST" => meta.artist = val.to_string(),
                                            "ALBUM" => meta.album = Some(val.to_string()),
                                            _ => {}
                                        }
                                    }
                                }
                            }
                            p = end;
                        }
                    }
                }
            } else if block_type == 6 && meta.cover.is_none() {
                // METADATA_BLOCK_PICTURE
                let mut p = 4usize; // picture_type
                if p + 4 <= block.len() {
                    let mime_len =
                        u32::from_be_bytes([block[p], block[p + 1], block[p + 2], block[p + 3]])
                            as usize;
                    p = p.saturating_add(4).saturating_add(mime_len);
                    if p + 4 <= block.len() {
                        let desc_len = u32::from_be_bytes([
                            block[p],
                            block[p + 1],
                            block[p + 2],
                            block[p + 3],
                        ]) as usize;
                        p = p.saturating_add(4).saturating_add(desc_len).saturating_add(16);
                        if p + 4 <= block.len() {
                            let img_len = u32::from_be_bytes([
                                block[p],
                                block[p + 1],
                                block[p + 2],
                                block[p + 3],
                            ]) as usize;
                            p += 4;
                            if img_len > 0
                                && img_len <= MAX_COVER_BYTES
                                && p.saturating_add(img_len) <= block.len()
                            {
                                let img = &block[p..p + img_len];
                                if let Some(mime) = detect_cover_mime(img) {
                                    meta.cover = Some((mime, img.to_vec()));
                                }
                            }
                        }
                    }
                }
            }
        } else if file.seek(SeekFrom::Current(block_len as i64)).is_err() {
            break;
        }

        if is_last {
            break;
        }
    }
}

#[allow(dead_code)]
fn parse_wav_meta(file: &mut fs::File, file_len: u64, meta: &mut LocalAudioMeta) {
    if file.seek(SeekFrom::Start(0)).is_err() {
        return;
    }
    let mut riff = [0u8; 12];
    if file.read_exact(&mut riff).is_err() || &riff[0..4] != b"RIFF" || &riff[8..12] != b"WAVE" {
        return;
    }
    let mut pos: u64 = 12;
    let mut byte_rate: u64 = 0;
    let mut data_size: u64 = 0;

    while pos + 8 <= file_len {
        if file.seek(SeekFrom::Start(pos)).is_err() {
            break;
        }
        let mut chdr = [0u8; 8];
        if file.read_exact(&mut chdr).is_err() {
            break;
        }
        let cid = [chdr[0], chdr[1], chdr[2], chdr[3]];
        let csize = u32::from_le_bytes([chdr[4], chdr[5], chdr[6], chdr[7]]) as u64;
        if &cid == b"fmt " && csize >= 16 {
            let mut fmt = [0u8; 16];
            if file.read_exact(&mut fmt).is_ok() {
                let channels = u16::from_le_bytes([fmt[2], fmt[3]]) as u64;
                let sample_rate = u32::from_le_bytes([fmt[4], fmt[5], fmt[6], fmt[7]]) as u64;
                let br = u32::from_le_bytes([fmt[8], fmt[9], fmt[10], fmt[11]]) as u64;
                let bits = u16::from_le_bytes([fmt[14], fmt[15]]) as u64;
                byte_rate = if br > 0 {
                    br
                } else {
                    sample_rate.saturating_mul(channels).saturating_mul(bits / 8)
                };
            }
        } else if &cid == b"data" {
            data_size = csize.min(file_len.saturating_sub(pos + 8));
        }

        if byte_rate > 0 && data_size > 0 {
            meta.duration = (data_size / byte_rate) as u32;
            break;
        }
        let padded = csize.saturating_add(csize & 1);
        let Some(next) = pos.checked_add(8).and_then(|v| v.checked_add(padded)) else {
            break;
        };
        pos = next;
    }
}

#[allow(dead_code)]
fn parse_ogg_meta(file: &mut fs::File, file_len: u64, meta: &mut LocalAudioMeta) {
    if file.seek(SeekFrom::Start(0)).is_err() {
        return;
    }
    let head_len = file_len.min(4096) as usize;
    let mut head = vec![0u8; head_len];
    if file.read_exact(&mut head).is_err() || !head.starts_with(b"OggS") {
        return;
    }
    let sample_rate: u64 = if let Some(idx) = head.windows(7).position(|w| w == b"\x01vorbis") {
        if idx + 16 <= head.len() {
            u32::from_le_bytes([
                head[idx + 12],
                head[idx + 13],
                head[idx + 14],
                head[idx + 15],
            ]) as u64
        } else {
            0
        }
    } else if head.windows(8).any(|w| w == b"OpusHead") {
        48000
    } else {
        0
    };
    if sample_rate == 0 {
        return;
    }

    let tail_start = file_len.saturating_sub(65536);
    if file.seek(SeekFrom::Start(tail_start)).is_err() {
        return;
    }
    let tail_len = (file_len - tail_start) as usize;
    let mut tail = vec![0u8; tail_len];
    if file.read_exact(&mut tail).is_err() {
        return;
    }
    if tail.len() >= 14 {
        for i in (0..=tail.len() - 14).rev() {
            if &tail[i..i + 4] == b"OggS" {
                let granule = u64::from_le_bytes([
                    tail[i + 6],
                    tail[i + 7],
                    tail[i + 8],
                    tail[i + 9],
                    tail[i + 10],
                    tail[i + 11],
                    tail[i + 12],
                    tail[i + 13],
                ]);
                if granule != u64::MAX && granule > 0 {
                    meta.duration = (granule / sample_rate) as u32;
                    break;
                }
            }
        }
    }
}

/// Pure-Rust metadata reader reading only headers/tags from local audio files.
#[allow(dead_code)]
pub fn parse_local_audio_meta(path: &Path) -> LocalAudioMeta {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    let (artist, title) = parse_filename_artist_title(stem);
    let mut meta = LocalAudioMeta {
        artist,
        title,
        album: None,
        duration: 0,
        cover: None,
    };

    let Ok(mut file) = fs::File::open(path) else {
        return meta;
    };
    let Ok(fmeta) = file.metadata() else {
        return meta;
    };
    let file_len = fmeta.len();
    if file_len == 0 {
        return meta;
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();

    let mut magic = [0u8; 4];
    let has_magic = file.read_exact(&mut magic).is_ok();
    let _ = file.seek(SeekFrom::Start(0));

    if ext == "mp3" || (has_magic && &magic[0..3] == b"ID3") {
        let audio_start = parse_id3v2_from_file(&mut file, file_len, &mut meta);
        if ext == "mp3" || ext.is_empty() {
            meta.duration = estimate_mp3_duration(&mut file, audio_start, file_len);
        }
    } else if ext == "m4a" {
        parse_m4a_meta(&mut file, file_len, &mut meta);
    } else if ext == "flac" {
        parse_flac_meta(&mut file, &mut meta);
    } else if ext == "wav" {
        parse_wav_meta(&mut file, file_len, &mut meta);
    } else if ext == "ogg" {
        parse_ogg_meta(&mut file, file_len, &mut meta);
    }

    meta
}

#[allow(dead_code)]
fn stable_local_id(canonical_path: &Path) -> String {
    let digest = Sha256::digest(canonical_path.to_string_lossy().as_bytes());
    let mut hex = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

#[allow(dead_code)]
fn list_local_tracks_in_dir(
    dir: &Path,
    stream_server: &StreamServer,
) -> Result<Vec<LocalTrackInfo>, String> {
    match fs::symlink_metadata(dir) {
        Ok(meta) if meta.file_type().is_dir() || (meta.file_type().is_symlink() && dir.is_dir()) => {}
        Ok(_) => return Err("Указанный путь для загрузок не является папкой".into()),
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("Не удалось открыть папку загрузок: {e}")),
    }

    let entries = fs::read_dir(dir)
        .map_err(|e| format!("Не удалось прочитать папку загрузок: {e}"))?;

    struct Candidate {
        path: PathBuf,
        file_name: String,
        format: String,
        bytes: u64,
        modified_at: u64,
    }

    let mut candidates = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let Some(file_name) = path.file_name().and_then(|n| n.to_str()).map(str::to_owned) else {
            continue;
        };
        if file_name.starts_with('.') {
            continue;
        }
        let Some(ext) = path
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
        else {
            continue;
        };
        if audio_mime_for_ext(&ext).is_none() {
            continue;
        }
        let modified_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
            .unwrap_or(0);
        candidates.push(Candidate {
            path,
            file_name,
            format: ext,
            bytes: meta.len(),
            modified_at,
        });
    }

    candidates.sort_by(|a, b| {
        b.modified_at
            .cmp(&a.modified_at)
            .then_with(|| a.file_name.cmp(&b.file_name))
    });
    candidates.truncate(MAX_LOCAL_FILES_LIST);

    let mut out = Vec::with_capacity(candidates.len());
    // Cap cover registration to the newest 512 tracks so older tracks never evict top-of-list covers
    // from LocalCoverRegistry's 512-entry FIFO cache.
    let mut registered_covers = 0usize;
    for item in candidates {
        let canon = fs::canonicalize(&item.path).unwrap_or_else(|_| item.path.clone());
        let id = stable_local_id(&canon);
        let parsed = parse_local_audio_meta(&canon);
        let cover_url = if registered_covers < 512 {
            parsed.cover.and_then(|(mime, bytes)| {
                let url = stream_server.register_local_cover(bytes, mime);
                if !url.is_empty() {
                    registered_covers += 1;
                    Some(url)
                } else {
                    None
                }
            })
        } else {
            None
        };
        out.push(LocalTrackInfo {
            id,
            path: clean_display_path(&canon),
            file_name: item.file_name,
            artist: parsed.artist,
            title: parsed.title,
            album: parsed.album,
            duration: parsed.duration,
            format: item.format,
            bytes: item.bytes,
            modified_at: item.modified_at,
            cover_url,
        });
    }

    Ok(out)
}

// ── Paths, filename sanitization & race-free atomic writes ──────────────────

pub fn default_download_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(dir) = dirs::audio_dir() {
        return Ok(dir.join("Alcyrel"));
    }
    if let Some(dir) = dirs::download_dir() {
        return Ok(dir.join("Alcyrel"));
    }
    app.path()
        .app_local_data_dir()
        .map(|p| p.join("downloads"))
        .map_err(|e| format!("Не удалось определить папку загрузок: {e}"))
}

pub fn validate_target_dir(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err("Некорректный путь к папке загрузок".into());
    }
    if trimmed.starts_with(r"\\") || trimmed.starts_with("//") {
        return Err("Сетевые пути (UNC) не поддерживаются для загрузок".into());
    }
    let path = PathBuf::from(trimmed);
    if is_unc_path(&path) {
        return Err("Сетевые пути (UNC) не поддерживаются для загрузок".into());
    }
    if !path.is_absolute() {
        return Err("Путь к папке загрузок должен быть абсолютным".into());
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("Путь к папке загрузок не может содержать «..»".into());
    }
    Ok(path)
}

fn ensure_download_dir(dir: &Path, is_default: bool) -> Result<PathBuf, String> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_dir() || (meta.file_type().is_symlink() && dir.is_dir()) {
            return Ok(dir.to_path_buf());
        }
        return Err("Указанный путь для загрузок не является папкой".into());
    }
    if is_default {
        fs::create_dir_all(dir)
            .map_err(|e| format!("Не удалось создать папку загрузок: {e}"))?;
        return Ok(dir.to_path_buf());
    }
    if dir.parent().is_some_and(Path::is_dir) {
        fs::create_dir(dir)
            .map_err(|e| format!("Не удалось создать папку загрузок: {e}"))?;
        return Ok(dir.to_path_buf());
    }
    Err("Выбранная папка загрузок не существует".into())
}

fn is_windows_reserved_name(stem: &str) -> bool {
    let base = stem.split('.').next().unwrap_or(stem).trim_end();
    let upper = base.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub fn sanitize_filename_stem(artist: &str, title: &str) -> String {
    let artist = artist.trim();
    let title = title.trim();
    let combined = match (artist.is_empty(), title.is_empty()) {
        (false, false) => format!("{artist} - {title}"),
        (true, false) => title.to_string(),
        (false, true) => artist.to_string(),
        (true, true) => "track".to_string(),
    };

    let mut cleaned = String::with_capacity(combined.len());
    let mut prev_space = false;
    for ch in combined.chars() {
        let illegal = ch.is_control()
            || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*');
        let mapped = if illegal { ' ' } else { ch };
        if mapped.is_whitespace() {
            if !prev_space {
                cleaned.push(' ');
                prev_space = true;
            }
        } else {
            cleaned.push(mapped);
            prev_space = false;
        }
    }

    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']);
    let limited: String = trimmed.chars().take(MAX_STEM_CHARS).collect();
    let mut stem = limited.trim().trim_end_matches(['.', ' ']).to_string();

    if stem.is_empty() {
        stem = "track".to_string();
    } else if is_windows_reserved_name(&stem) {
        stem.push('_');
    }
    stem
}

pub fn write_unique_atomic(
    dir: &Path,
    stem: &str,
    ext: &str,
    data: &[u8],
) -> Result<(PathBuf, String), String> {
    if ext.is_empty() || !ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("Некорректное расширение файла".into());
    }

    let uid = uuid::Uuid::new_v4().simple().to_string();
    let tmp = dir.join(format!(".alcyrel-{uid}.part"));
    {
        let mut tmp_file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("Не удалось создать временный файл: {e}"))?;
        if let Err(e) = tmp_file.write_all(data).and_then(|()| tmp_file.flush()) {
            drop(tmp_file);
            let _ = fs::remove_file(&tmp);
            return Err(format!("Не удалось записать файл: {e}"));
        }
    }

    for idx in 1..=9999u32 {
        let candidate = if idx == 1 {
            format!("{stem}.{ext}")
        } else {
            format!("{stem} ({idx}).{ext}")
        };
        let dest = dir.join(&candidate);
        match fs::hard_link(&tmp, &dest) {
            Ok(()) => {
                let _ = fs::remove_file(&tmp);
                return Ok((dest, candidate));
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(_) => {
                // Fallback for filesystems without hard-link support (e.g. FAT32/exFAT).
                match OpenOptions::new().write(true).create_new(true).open(&dest) {
                    Ok(reserved) => {
                        drop(reserved);
                        if let Err(e) = fs::rename(&tmp, &dest) {
                            let _ = fs::remove_file(&dest);
                            let _ = fs::remove_file(&tmp);
                            return Err(format!("Не удалось сохранить файл: {e}"));
                        }
                        return Ok((dest, candidate));
                    }
                    Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                    Err(e) => {
                        let _ = fs::remove_file(&tmp);
                        return Err(format!("Не удалось сохранить файл: {e}"));
                    }
                }
            }
        }
    }

    let _ = fs::remove_file(&tmp);
    Err("Не удалось подобрать уникальное имя файла".into())
}

// ── Download pipeline ───────────────────────────────────────────────────────

async fn download_hls(
    http: &Http,
    initial_text: &str,
    initial_url: &Url,
    expected: Origin,
    on_progress: &Channel<DownloadProgress>,
    cancel: &AtomicBool,
) -> Result<(Vec<u8>, &'static str), String> {
    check_cancelled(cancel)?;
    // Follow at most 1 master playlist level.
    let (playlist_text, playlist_url) =
        if let Some(variant_url) = parse_master_variant(initial_text, initial_url, expected)? {
            let (bytes, _, final_url) = fetch_bytes(
                http,
                variant_url.as_str(),
                expected,
                MAX_PLAYLIST_BYTES,
                None,
                cancel,
            )
            .await?;
            let text = String::from_utf8(bytes)
                .map_err(|_| "Некорректная кодировка HLS-плейлиста".to_string())?;
            (text, final_url)
        } else {
            (initial_text.to_string(), initial_url.clone())
        };

    check_cancelled(cancel)?;
    let media = parse_media_playlist(&playlist_text, &playlist_url, expected)?;
    let total_steps = media.segments.len() + usize::from(media.init_url.is_some());
    let mut done_steps = 0usize;

    let mut out: Vec<u8> = Vec::new();
    let mut is_fmp4 = false;

    if let Some(ref init_url) = media.init_url {
        check_cancelled(cancel)?;
        let (init_bytes, _, _) = fetch_bytes(
            http,
            init_url.as_str(),
            expected,
            MAX_TRACK_BYTES,
            None,
            cancel,
        )
        .await?;
        if init_bytes.len() > MAX_TRACK_BYTES {
            return Err("Файл слишком большой для скачивания".into());
        }
        out.extend_from_slice(&init_bytes);
        is_fmp4 = true;
        done_steps += 1;
        let pct = ((done_steps * 95) / total_steps.max(1)).min(95) as u8;
        let _ = on_progress.send(DownloadProgress {
            done: done_steps,
            total: total_steps,
            percent: pct,
        });
    }

    let mut key_cache: HashMap<String, [u8; 16]> = HashMap::new();
    let mut ts_demuxer = TsAudioDemuxer::default();
    let mut detected_ts = false;

    for (seg_idx, seg) in media.segments.iter().enumerate() {
        check_cancelled(cancel)?;
        let (raw_seg, _, _) = fetch_bytes(
            http,
            seg.url.as_str(),
            expected,
            MAX_TRACK_BYTES,
            None,
            cancel,
        )
        .await?;
        check_cancelled(cancel)?;

        let plain_seg = if let Some(ref key_info) = seg.key {
            let key_uri = key_info.uri.as_str().to_string();
            let key = if let Some(&cached) = key_cache.get(&key_uri) {
                cached
            } else {
                let (key_bytes, _, _) = fetch_bytes(
                    http,
                    &key_uri,
                    expected,
                    MAX_KEY_BYTES,
                    Some(MAX_KEY_BYTES),
                    cancel,
                )
                .await?;
                let mut arr = [0u8; 16];
                arr.copy_from_slice(&key_bytes);
                key_cache.insert(key_uri, arr);
                arr
            };
            let iv = key_info
                .iv
                .unwrap_or_else(|| default_sequence_iv(media.media_sequence, seg_idx));
            decrypt_aes128_cbc(&key, &iv, &raw_seg)?
        } else {
            raw_seg
        };

        if seg_idx == 0 && !is_fmp4 {
            if is_mpeg_ts(&plain_seg) {
                detected_ts = true;
            } else if is_fmp4_segment(&plain_seg) {
                is_fmp4 = true;
            }
        }

        if detected_ts {
            ts_demuxer.demux_segment(&plain_seg, &mut out, MAX_TRACK_BYTES)?;
        } else if is_fmp4 {
            if out.len().saturating_add(plain_seg.len()) > MAX_TRACK_BYTES {
                return Err("Файл слишком большой для скачивания".into());
            }
            out.extend_from_slice(&plain_seg);
        } else {
            let stripped = strip_leading_id3v2(&plain_seg);
            if out.len().saturating_add(stripped.len()) > MAX_TRACK_BYTES {
                return Err("Файл слишком большой для скачивания".into());
            }
            out.extend_from_slice(stripped);
        }

        done_steps += 1;
        let pct = ((done_steps * 95) / total_steps.max(1)).min(95) as u8;
        let _ = on_progress.send(DownloadProgress {
            done: done_steps,
            total: total_steps,
            percent: pct,
        });
    }

    check_cancelled(cancel)?;
    if out.is_empty() {
        return Err("Не удалось извлечь аудио из потока".into());
    }

    let format = if detected_ts {
        ts_demuxer.detected_format(&out)
    } else if is_fmp4 {
        "m4a"
    } else {
        "mp3"
    };

    Ok((out, format))
}

async fn download_stream_audio(
    http: &Http,
    stream_url: &str,
    expected: Origin,
    on_progress: &Channel<DownloadProgress>,
    cancel: &AtomicBool,
) -> Result<(Vec<u8>, &'static str), String> {
    check_cancelled(cancel)?;
    let mut resp = send_validated_get(http, stream_url, expected).await?;
    check_cancelled(cancel)?;
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(';').next().unwrap_or(s).trim().to_ascii_lowercase());
    let final_url = resp.url().clone();

    if looks_like_m3u8_header(&final_url, content_type.as_deref()) {
        let playlist_bytes =
            read_response_bounded(resp, MAX_PLAYLIST_BYTES, None, None, cancel).await?;
        let text = String::from_utf8(playlist_bytes)
            .map_err(|_| "Некорректная кодировка HLS-плейлиста".to_string())?;
        return download_hls(http, &text, &final_url, expected, on_progress, cancel).await;
    }

    // Peek initial bytes (at least 16 bytes or EOF) to detect M3U8 served without .m3u8 extension/header.
    if resp.content_length().is_some_and(|n| n > MAX_TRACK_BYTES as u64) {
        return Err("Файл слишком большой для скачивания".into());
    }
    let total = resp.content_length().unwrap_or(0) as usize;
    let mut head = Vec::new();
    let mut reached_eof = false;
    while head.len() < 16 {
        check_cancelled(cancel)?;
        let chunk = tokio::time::timeout(CHUNK_TIMEOUT, resp.chunk())
            .await
            .map_err(|_| "Истекло время ожидания загрузки данных".to_string())?
            .map_err(|_| "Обрыв соединения при скачивании".to_string())?;
        check_cancelled(cancel)?;
        let Some(chunk) = chunk else {
            reached_eof = true;
            break;
        };
        if head.len().saturating_add(chunk.len()) > MAX_TRACK_BYTES {
            return Err("Файл слишком большой для скачивания".into());
        }
        head.extend_from_slice(&chunk);
    }

    if head.is_empty() {
        return Err("Получен пустой аудиофайл".into());
    }

    let is_hls = bytes_start_with_extm3u(&head);
    let limit = if is_hls { MAX_PLAYLIST_BYTES } else { MAX_TRACK_BYTES };
    if head.len() > limit {
        return Err("Файл слишком большой для скачивания".into());
    }

    let cap = if is_hls {
        head.len()
    } else {
        total.min(4 * 1024 * 1024).max(head.len())
    };
    let mut buf = Vec::with_capacity(cap);
    buf.extend_from_slice(&head);

    let mut last_percent: u8 = 0;
    if !is_hls && total > 0 {
        let pct = (((buf.len() as u64) * 95) / (total as u64)).min(95) as u8;
        if pct > last_percent {
            last_percent = pct;
            let _ = on_progress.send(DownloadProgress {
                done: buf.len(),
                total,
                percent: pct,
            });
        }
    }

    if !reached_eof {
        loop {
            check_cancelled(cancel)?;
            let chunk = tokio::time::timeout(CHUNK_TIMEOUT, resp.chunk())
                .await
                .map_err(|_| "Истекло время ожидания загрузки данных".to_string())?
                .map_err(|_| "Обрыв соединения при скачивании".to_string())?;
            check_cancelled(cancel)?;
            let Some(chunk) = chunk else {
                break;
            };
            if buf.len().saturating_add(chunk.len()) > limit {
                return Err("Файл слишком большой для скачивания".into());
            }
            buf.extend_from_slice(&chunk);
            if !is_hls && total > 0 {
                let pct = (((buf.len() as u64) * 95) / (total as u64)).min(95) as u8;
                if pct > last_percent {
                    last_percent = pct;
                    let _ = on_progress.send(DownloadProgress {
                        done: buf.len(),
                        total,
                        percent: pct,
                    });
                }
            }
        }
    }

    check_cancelled(cancel)?;
    if is_hls {
        let text = String::from_utf8(buf)
            .map_err(|_| "Некорректная кодировка HLS-плейлиста".to_string())?;
        return download_hls(http, &text, &final_url, expected, on_progress, cancel).await;
    }

    if buf.is_empty() {
        return Err("Получен пустой аудиофайл".into());
    }
    let format = detect_direct_format(content_type.as_deref(), &buf);
    Ok((buf, format))
}

async fn fetch_optional_cover(
    http: &Http,
    cover_url: Option<&str>,
    expected: Origin,
    cancel: &AtomicBool,
) -> Result<Option<(&'static str, Vec<u8>)>, String> {
    check_cancelled(cancel)?;
    let Some(raw) = cover_url.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if origin_for(raw) != Some(expected) {
        return Ok(None);
    }
    match fetch_bytes(http, raw, expected, MAX_COVER_BYTES, None, cancel).await {
        Ok((bytes, _, _)) => Ok(detect_cover_mime(&bytes).map(|mime| (mime, bytes))),
        Err(e) if e == CANCELLED_ERROR => Err(e),
        Err(_) => Ok(None),
    }
}

fn resolve_target_dir(
    app: &AppHandle,
    configured_dir: Option<&str>,
) -> Result<(PathBuf, bool), String> {
    if let Some(custom) = configured_dir.map(str::trim).filter(|s| !s.is_empty()) {
        Ok((validate_target_dir(custom)?, false))
    } else {
        Ok((default_download_dir(app)?, true))
    }
}

// ── Tauri commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn download_track(
    window: tauri::Webview,
    app: AppHandle,
    http: State<'_, Http>,
    registry: State<'_, DownloadRegistry>,
    req: DownloadTrackRequest,
    on_progress: Channel<DownloadProgress>,
) -> Result<DownloadResult, String> {
    if window.label() != "main" {
        return Err("Команда доступна только в главном окне".into());
    }
    let service_label = match req.service.as_str() {
        "vk" => "vk",
        "sc" => "sc",
        _ => "other",
    };
    let result = download_track_inner(&app, &http, &registry, req, &on_progress).await;
    if let Err(ref err) = result {
        if err == CANCELLED_ERROR {
            crate::journal::write("download", &format!("cancelled {service_label} track"));
        } else {
            crate::journal::write("download", &format!("failed {service_label} track: {err}"));
        }
    }
    result
}

async fn download_track_inner(
    app: &AppHandle,
    http: &Http,
    registry: &DownloadRegistry,
    req: DownloadTrackRequest,
    on_progress: &Channel<DownloadProgress>,
) -> Result<DownloadResult, String> {
    let (cancel_flag, _cancel_guard) = registry.register_cancel(req.download_id.as_deref());
    let (service, expected_origin) = parse_service(&req.service)?;
    let (target_dir, is_default_dir) = resolve_target_dir(app, req.target_dir.as_deref())?;

    // Fail fast if custom folder does not exist before doing network I/O.
    let target_dir = {
        let dir = target_dir.clone();
        tauri::async_runtime::spawn_blocking(move || ensure_download_dir(&dir, is_default_dir))
            .await
            .map_err(|e| e.to_string())??
    };

    check_cancelled(&cancel_flag)?;

    let stream_url = match service {
        DownloadService::Sc => {
            let track_id = req
                .track_id
                .filter(|&id| id > 0)
                .ok_or_else(|| "Не указан идентификатор трека SoundCloud".to_string())?;
            crate::sc::stream::resolve_download_stream(app, track_id).await?
        }
        DownloadService::Vk => {
            let raw = req
                .stream_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Отсутствует ссылка на аудиопоток VK".to_string())?;
            validate_origin_url(raw, Origin::Vk)?;
            raw.to_string()
        }
    };

    check_cancelled(&cancel_flag)?;

    let _ = on_progress.send(DownloadProgress {
        done: 0,
        total: 100,
        percent: 1,
    });

    let (raw_audio, format) = download_stream_audio(
        http,
        &stream_url,
        expected_origin,
        on_progress,
        &cancel_flag,
    )
    .await?;

    check_cancelled(&cancel_flag)?;

    let final_bytes = if format == "mp3" {
        let cover = fetch_optional_cover(
            http,
            req.cover_url.as_deref(),
            expected_origin,
            &cancel_flag,
        )
        .await?;
        check_cancelled(&cancel_flag)?;
        let cover_ref = cover.as_ref().map(|(mime, data)| (*mime, data.as_slice()));
        embed_id3v23(
            &raw_audio,
            &req.title,
            req.subtitle.as_deref(),
            &req.artist,
            req.album.as_deref(),
            cover_ref,
        )
    } else {
        raw_audio
    };

    check_cancelled(&cancel_flag)?;

    let stem = sanitize_filename_stem(&req.artist, &req.title);
    let ext = format.to_string();
    let bytes_len = final_bytes.len();
    let cancel_write = Arc::clone(&cancel_flag);

    let (saved_path, file_name) = tauri::async_runtime::spawn_blocking(move || {
        check_cancelled(&cancel_write)?;
        let (path, name) = write_unique_atomic(&target_dir, &stem, &ext, &final_bytes)?;
        if cancel_write.load(Ordering::Relaxed) {
            let _ = fs::remove_file(&path);
            return Err(CANCELLED_ERROR.to_string());
        }
        Ok((path, name))
    })
    .await
    .map_err(|e| e.to_string())??;

    registry.record(&saved_path);

    let _ = on_progress.send(DownloadProgress {
        done: 100,
        total: 100,
        percent: 100,
    });

    crate::journal::write(
        "download",
        &format!(
            "saved {} track ({format}, {bytes_len} bytes)",
            service.as_str()
        ),
    );

    Ok(DownloadResult {
        path: clean_display_path(&saved_path),
        file_name,
        bytes: bytes_len,
        format: format.to_string(),
    })
}

#[allow(dead_code)]
#[tauri::command]
pub fn download_cancel(
    window: tauri::Webview,
    registry: State<'_, DownloadRegistry>,
    download_id: Option<String>,
) -> Result<usize, String> {
    if window.label() != "main" {
        return Err("Команда доступна только в главном окне".into());
    }
    Ok(registry.cancel(download_id.as_deref()))
}

#[allow(dead_code)]
struct ValidatedLocalPath {
    canon: PathBuf,
    mime: &'static str,
    resolved_canon: Option<PathBuf>,
    default_canon: Option<PathBuf>,
}

#[allow(dead_code)]
async fn validate_local_audio_path(
    app: &AppHandle,
    registry: &DownloadRegistry,
    raw_path: &str,
    configured_dir: Option<&str>,
) -> Result<(PathBuf, &'static str), String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("Не указан путь к локальному файлу".into());
    }
    let (resolved_dir, _) = resolve_target_dir(app, configured_dir)?;
    let default_dir = default_download_dir(app).ok();
    let validated = validate_target_dir(trimmed)?;

    let checked = tauri::async_runtime::spawn_blocking(
        move || -> Result<ValidatedLocalPath, String> {
            let meta = fs::symlink_metadata(&validated)
                .map_err(|_| "Локальный файл не найден".to_string())?;
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err("Файл недоступен".into());
            }
            let ext = validated
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
                .unwrap_or_default();
            let Some(mime) = audio_mime_for_ext(&ext) else {
                return Err("Неподдерживаемый формат аудиофайла".into());
            };
            let canon =
                fs::canonicalize(&validated).map_err(|_| "Локальный файл не найден".to_string())?;
            let canon_ext = canon
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
                .unwrap_or_default();
            if audio_mime_for_ext(&canon_ext).is_none() {
                return Err("Неподдерживаемый формат аудиофайла".into());
            }
            let resolved_canon = fs::canonicalize(&resolved_dir).ok();
            let default_canon = default_dir.as_deref().and_then(|d| fs::canonicalize(d).ok());
            Ok(ValidatedLocalPath {
                canon,
                mime,
                resolved_canon,
                default_canon,
            })
        },
    )
    .await
    .map_err(|e| e.to_string())??;

    let allowed = registry.contains(&checked.canon)
        || checked
            .resolved_canon
            .as_deref()
            .is_some_and(|dir| checked.canon.starts_with(dir))
        || checked
            .default_canon
            .as_deref()
            .is_some_and(|dir| checked.canon.starts_with(dir));

    if !allowed {
        return Err("Файл находится вне папки загрузок".into());
    }

    Ok((checked.canon, checked.mime))
}

#[allow(dead_code)]
#[tauri::command]
pub async fn download_list_local(
    window: tauri::Webview,
    app: AppHandle,
    yt: State<'_, YouTubeState>,
    configured_dir: Option<String>,
) -> Result<Vec<LocalTrackInfo>, String> {
    if window.label() != "main" {
        return Err("Команда доступна только в главном окне".into());
    }
    let (resolved_dir, _) = resolve_target_dir(&app, configured_dir.as_deref())?;
    let stream_server = yt.streamer().clone();
    tauri::async_runtime::spawn_blocking(move || {
        list_local_tracks_in_dir(&resolved_dir, &stream_server)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[allow(dead_code)]
#[tauri::command]
pub async fn download_local_stream(
    window: tauri::Webview,
    app: AppHandle,
    registry: State<'_, DownloadRegistry>,
    yt: State<'_, YouTubeState>,
    path: String,
    configured_dir: Option<String>,
) -> Result<String, String> {
    if window.label() != "main" {
        return Err("Команда доступна только в главном окне".into());
    }
    let (canon, mime) =
        validate_local_audio_path(&app, &registry, &path, configured_dir.as_deref()).await?;
    Ok(yt.streamer().register_local_file(canon, mime))
}

#[allow(dead_code)]
#[tauri::command]
pub async fn download_delete_local(
    window: tauri::Webview,
    app: AppHandle,
    registry: State<'_, DownloadRegistry>,
    path: String,
    configured_dir: Option<String>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Команда доступна только в главном окне".into());
    }
    let (canon, _) =
        validate_local_audio_path(&app, &registry, &path, configured_dir.as_deref()).await?;
    let canon_for_rm = canon.clone();
    tauri::async_runtime::spawn_blocking(move || {
        fs::remove_file(&canon_for_rm).map_err(|e| format!("Не удалось удалить файл: {e}"))
    })
    .await
    .map_err(|e| e.to_string())??;
    registry.remove(&canon);
    Ok(())
}

#[tauri::command]
pub fn download_default_dir(window: tauri::Webview, app: AppHandle) -> Result<String, String> {
    if window.label() != "main" {
        return Err("Команда доступна только в главном окне".into());
    }
    Ok(default_download_dir(&app)?.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn download_reveal(
    window: tauri::Webview,
    app: AppHandle,
    registry: State<'_, DownloadRegistry>,
    path: Option<String>,
    configured_dir: Option<String>,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    if window.label() != "main" {
        return Err("Команда доступна только в главном окне".into());
    }

    let (resolved_dir, is_default_dir) = resolve_target_dir(&app, configured_dir.as_deref())?;
    let default_dir = default_download_dir(&app).ok();

    if let Some(raw_path) = path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let validated = validate_target_dir(raw_path)?;
        let (canon, resolved_canon, default_canon) =
            tauri::async_runtime::spawn_blocking(move || -> Result<(PathBuf, Option<PathBuf>, Option<PathBuf>), String> {
                let meta = fs::symlink_metadata(&validated)
                    .map_err(|_| "Скачанный файл не найден".to_string())?;
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err("Файл недоступен для показа".into());
                }
                let canon =
                    fs::canonicalize(&validated).map_err(|_| "Скачанный файл не найден".to_string())?;
                let resolved_canon = fs::canonicalize(&resolved_dir).ok();
                let default_canon = default_dir.as_deref().and_then(|d| fs::canonicalize(d).ok());
                Ok((canon, resolved_canon, default_canon))
            })
            .await
            .map_err(|e| e.to_string())??;

        let allowed = registry.contains(&canon)
            || resolved_canon.as_deref().is_some_and(|dir| canon.starts_with(dir))
            || default_canon.as_deref().is_some_and(|dir| canon.starts_with(dir));

        if !allowed {
            return Err("Файл находится вне папки загрузок".into());
        }

        let app_clone = app.clone();
        return tauri::async_runtime::spawn_blocking(move || {
            app_clone
                .opener()
                .reveal_item_in_dir(&canon)
                .map_err(|e| format!("Не удалось показать файл: {e}"))
        })
        .await
        .map_err(|e| e.to_string())?;
    }

    let dir = tauri::async_runtime::spawn_blocking(move || {
        ensure_download_dir(&resolved_dir, is_default_dir)
    })
    .await
    .map_err(|e| e.to_string())??;

    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        app_clone
            .opener()
            .open_path(dir.to_string_lossy(), None::<&str>)
            .map_err(|e| format!("Не удалось открыть папку загрузок: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ── Unit tests ──────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use cbc::cipher::BlockEncryptMut;

    type Aes128CbcEnc = cbc::Encryptor<aes::Aes128>;

    fn encrypt_aes128_cbc(key: &[u8; 16], iv: &[u8; 16], plaintext: &[u8]) -> Vec<u8> {
        let mut buf = vec![0u8; plaintext.len() + 16];
        buf[..plaintext.len()].copy_from_slice(plaintext);
        let len = Aes128CbcEnc::new_from_slices(key, iv)
            .unwrap()
            .encrypt_padded_mut::<Pkcs7>(&mut buf, plaintext.len())
            .unwrap()
            .len();
        buf.truncate(len);
        buf
    }

    fn make_ts_packet(pid: u16, pusi: bool, payload: &[u8], cc: u8) -> [u8; 188] {
        let mut pkt = [0xFFu8; 188];
        pkt[0] = 0x47;
        pkt[1] = (if pusi { 0x40 } else { 0x00 }) | ((pid >> 8) as u8 & 0x1F);
        pkt[2] = (pid & 0xFF) as u8;
        assert!(payload.len() <= 184);
        if payload.len() == 184 {
            pkt[3] = 0x10 | (cc & 0x0F); // payload only
            pkt[4..].copy_from_slice(payload);
        } else {
            // Use adaptation field stuffing so payload fills the tail cleanly
            let af_total = 184 - payload.len();
            pkt[3] = 0x30 | (cc & 0x0F); // adaptation field + payload
            pkt[4] = (af_total - 1) as u8;
            if af_total > 1 {
                pkt[5] = 0x00; // adaptation flags
            }
            pkt[4 + af_total..].copy_from_slice(payload);
        }
        pkt
    }

    fn make_pat_packet(pmt_pid: u16) -> [u8; 188] {
        // pointer_field=0, table_id=0x00, section_length=13 (5 header + 4 prog + 4 crc)
        let mut pat = vec![0x00, 0x00, 0xB0, 13];
        pat.extend_from_slice(&[0x00, 0x01, 0xC1, 0x00, 0x00]); // tsid, ver, sec, last_sec
        pat.extend_from_slice(&[0x00, 0x01]); // program_number = 1
        pat.push(0xE0 | ((pmt_pid >> 8) as u8 & 0x1F));
        pat.push((pmt_pid & 0xFF) as u8);
        pat.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]); // CRC32 placeholder
        let mut pkt = [0xFFu8; 188];
        pkt[0] = 0x47;
        pkt[1] = 0x40; // pusi, pid 0
        pkt[2] = 0x00;
        pkt[3] = 0x10; // payload only
        pkt[4..4 + pat.len()].copy_from_slice(&pat);
        pkt
    }

    fn make_pmt_packet(pmt_pid: u16, es_pid: u16, stream_type: u8) -> [u8; 188] {
        // pointer_field=0, table_id=0x02, section_length=18 (9 header + 5 ES + 4 crc)
        let mut pmt = vec![0x00, 0x02, 0xB0, 18];
        pmt.extend_from_slice(&[0x00, 0x01, 0xC1, 0x00, 0x00]);
        pmt.extend_from_slice(&[0xE1, 0x00]); // PCR PID
        pmt.extend_from_slice(&[0xF0, 0x00]); // program_info_length = 0
        pmt.push(stream_type);
        pmt.push(0xE0 | ((es_pid >> 8) as u8 & 0x1F));
        pmt.push((es_pid & 0xFF) as u8);
        pmt.extend_from_slice(&[0xF0, 0x00]); // es_info_length = 0
        pmt.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]); // CRC32 placeholder
        let mut pkt = [0xFFu8; 188];
        pkt[0] = 0x47;
        pkt[1] = 0x40 | ((pmt_pid >> 8) as u8 & 0x1F);
        pkt[2] = (pmt_pid & 0xFF) as u8;
        pkt[3] = 0x10;
        pkt[4..4 + pmt.len()].copy_from_slice(&pmt);
        pkt
    }

    fn make_audio_pes(audio_payload: &[u8]) -> Vec<u8> {
        let mut pes = Vec::new();
        pes.extend_from_slice(&[0x00, 0x00, 0x01, 0xC0]); // audio stream_id 0xC0
        let pes_len = (3 + 5 + audio_payload.len()) as u16;
        pes.extend_from_slice(&pes_len.to_be_bytes());
        pes.extend_from_slice(&[0x80, 0x80, 0x05]); // flags + 5-byte PTS
        pes.extend_from_slice(&[0x21, 0x00, 0x01, 0x00, 0x01]); // fake PTS
        pes.extend_from_slice(audio_payload);
        pes
    }

    #[test]
    fn rejects_youtube_and_spotify_services() {
        assert_eq!(parse_service("vk"), Ok((DownloadService::Vk, Origin::Vk)));
        assert_eq!(parse_service("sc"), Ok((DownloadService::Sc, Origin::Sc)));
        assert!(parse_service("youtube").is_err());
        assert!(parse_service("spotify").is_err());
        assert!(parse_service("").is_err());
        assert!(parse_service("VK").is_err());
    }

    #[test]
    fn sanitizes_filenames_for_windows_and_preserves_cyrillic() {
        assert_eq!(
            sanitize_filename_stem("Кино", "Группа крови"),
            "Кино - Группа крови"
        );
        assert_eq!(
            sanitize_filename_stem("A<>:\"/\\|?*B", "Title\x00\n..  "),
            "A B - Title"
        );
        assert_eq!(sanitize_filename_stem("", "CON"), "CON_");
        assert_eq!(sanitize_filename_stem("", "nul.txt"), "nul.txt_");
        assert_eq!(sanitize_filename_stem("", "PRN"), "PRN_");
        assert_eq!(sanitize_filename_stem("", "COM1"), "COM1_");
        assert_eq!(sanitize_filename_stem("", "lpt9"), "lpt9_");
        assert_eq!(sanitize_filename_stem("   ", "..."), "track");

        let long_title = "а".repeat(200);
        let stem = sanitize_filename_stem("Artist", &long_title);
        assert!(stem.chars().count() <= MAX_STEM_CHARS);
        assert!(stem.starts_with("Artist - "));
    }

    #[test]
    fn validates_destination_directories_strictly() {
        assert!(validate_target_dir(r"\\server\share\music").is_err());
        assert!(validate_target_dir("//server/share/music").is_err());
        assert!(validate_target_dir(r"\\?\UNC\server\share\music").is_err());
        assert!(validate_target_dir("relative/music").is_err());
        assert!(validate_target_dir(r"C:\Music\..\Windows").is_err());
        assert!(validate_target_dir("").is_err());
        assert!(validate_target_dir("C:\\Music\0bad").is_err());

        #[cfg(windows)]
        assert!(validate_target_dir(r"C:\Users\demo\Music\Alcyrel").is_ok());
        #[cfg(not(windows))]
        assert!(validate_target_dir("/tmp/alcyrel-music").is_ok());
    }

    #[test]
    fn allocates_unique_non_clobbering_filenames_atomically() {
        let dir = std::env::temp_dir().join(format!(
            "alcyrel-dl-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();

        let (p1, n1) = write_unique_atomic(&dir, "Song", "mp3", b"one").unwrap();
        let (p2, n2) = write_unique_atomic(&dir, "Song", "mp3", b"two").unwrap();
        let (p3, n3) = write_unique_atomic(&dir, "Song", "mp3", b"three").unwrap();

        assert_eq!(n1, "Song.mp3");
        assert_eq!(n2, "Song (2).mp3");
        assert_eq!(n3, "Song (3).mp3");
        assert_eq!(fs::read(&p1).unwrap(), b"one");
        assert_eq!(fs::read(&p2).unwrap(), b"two");
        assert_eq!(fs::read(&p3).unwrap(), b"three");

        // No leftover .part files
        let parts: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("part"))
            .collect();
        assert!(parts.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn demuxes_mpeg_ts_mp3_and_aac_streams_cleanly() {
        // 1. MP3 stream_type 0x03 across two TS packets (PUSI + continuation)
        let mp3_payload: Vec<u8> = [0xFFu8, 0xFB, 0x90, 0x64]
            .into_iter()
            .chain((0u8..=220).cycle().take(240))
            .collect();
        let pes = make_audio_pes(&mp3_payload);
        let mut ts = Vec::new();
        ts.extend_from_slice(&make_pat_packet(0x1000));
        ts.extend_from_slice(&make_pmt_packet(0x1000, 0x0101, STREAM_TYPE_MPEG1_AUDIO));
        ts.extend_from_slice(&make_ts_packet(0x0101, true, &pes[..180], 0));
        ts.extend_from_slice(&make_ts_packet(0x0101, false, &pes[180..], 1));

        assert!(is_mpeg_ts(&ts));
        let mut demuxer = TsAudioDemuxer::default();
        let mut extracted = Vec::new();
        demuxer
            .demux_segment(&ts, &mut extracted, MAX_TRACK_BYTES)
            .unwrap();
        assert_eq!(extracted, mp3_payload);
        assert_eq!(demuxer.detected_format(&extracted), "mp3");

        // 2. ADTS AAC stream_type 0x0F
        let aac_payload = vec![0xFF, 0xF1, 0x50, 0x80, 0x02, 0x1F, 0xFC, 0xAA, 0xBB, 0xCC];
        let aac_pes = make_audio_pes(&aac_payload);
        let mut ts_aac = Vec::new();
        ts_aac.extend_from_slice(&make_pat_packet(0x0200));
        ts_aac.extend_from_slice(&make_pmt_packet(0x0200, 0x0201, STREAM_TYPE_ADTS_AAC));
        ts_aac.extend_from_slice(&make_ts_packet(0x0201, true, &aac_pes, 0));

        let mut aac_demuxer = TsAudioDemuxer::default();
        let mut extracted_aac = Vec::new();
        aac_demuxer
            .demux_segment(&ts_aac, &mut extracted_aac, MAX_TRACK_BYTES)
            .unwrap();
        assert_eq!(extracted_aac, aac_payload);
        assert_eq!(aac_demuxer.detected_format(&extracted_aac), "aac");
    }

    #[test]
    fn decrypts_aes128_cbc_with_explicit_and_sequence_iv_and_rejects_sample_aes() {
        let key = *b"0123456789abcdef";
        let explicit_iv = parse_hex_iv("0x00112233445566778899aabbccddeeff").unwrap();
        let plaintext = b"hello pure-rust hls aes-128-cbc audio segment!";
        let ct = encrypt_aes128_cbc(&key, &explicit_iv, plaintext);
        assert_eq!(
            decrypt_aes128_cbc(&key, &explicit_iv, &ct).unwrap(),
            plaintext
        );

        let seq_iv = default_sequence_iv(42, 3);
        assert_eq!(seq_iv, 45u128.to_be_bytes());
        let ct_seq = encrypt_aes128_cbc(&key, &seq_iv, plaintext);
        assert_eq!(
            decrypt_aes128_cbc(&key, &seq_iv, &ct_seq).unwrap(),
            plaintext
        );

        let base = Url::parse("https://cs1-2v4.vkuseraudio.net/s/v1/ac/test/index.m3u8").unwrap();
        let drm_m3u8 = "#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"https://cs1-2v4.vkuseraudio.net/key\"\n#EXTINF:5.0,\nseg1.ts\n";
        let err = parse_media_playlist(drm_m3u8, &base, Origin::Vk).unwrap_err();
        assert_eq!(err, DRM_STREAM_ERROR);
    }

    #[test]
    fn parses_m3u8_media_sequence_map_key_and_rejects_foreign_origins() {
        let base = Url::parse("https://cs1-2v4.vkuseraudio.net/s/v1/ac/test/index.m3u8").unwrap();
        let m3u8 = "\
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI=\"init.mp4\"
#EXT-X-KEY:METHOD=NONE
#EXTINF:4.0,
seg0.m4s
#EXT-X-KEY:METHOD=AES-128,URI=\"key.pub?a=1,b=2\",IV=0x0102030405060708090a0b0c0d0e0f10
#EXTINF:4.0,
https://cs9-7v4.vkuseraudio.ru/s/v1/ac/test/seg1.m4s
";
        let parsed = parse_media_playlist(m3u8, &base, Origin::Vk).unwrap();
        assert_eq!(parsed.media_sequence, 10);
        assert_eq!(
            parsed.init_url.unwrap().as_str(),
            "https://cs1-2v4.vkuseraudio.net/s/v1/ac/test/init.mp4"
        );
        assert_eq!(parsed.segments.len(), 2);
        assert!(parsed.segments[0].key.is_none());
        assert_eq!(
            parsed.segments[0].url.as_str(),
            "https://cs1-2v4.vkuseraudio.net/s/v1/ac/test/seg0.m4s"
        );
        let k1 = parsed.segments[1].key.as_ref().unwrap();
        assert_eq!(
            k1.uri.as_str(),
            "https://cs1-2v4.vkuseraudio.net/s/v1/ac/test/key.pub?a=1,b=2"
        );
        assert_eq!(
            k1.iv,
            Some([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
        );
        assert_eq!(
            parsed.segments[1].url.as_str(),
            "https://cs9-7v4.vkuseraudio.ru/s/v1/ac/test/seg1.m4s"
        );

        // Foreign segment URL must be rejected
        let evil_seg = "#EXTM3U\n#EXTINF:5.0,\nhttps://evil.example/seg.ts\n";
        assert!(parse_media_playlist(evil_seg, &base, Origin::Vk).is_err());

        // Cross-service segment URL (SC host in VK playlist) must be rejected
        let cross_seg = "#EXTM3U\n#EXTINF:5.0,\nhttps://cf-hls-media.sndcdn.com/seg.mp3\n";
        assert!(parse_media_playlist(cross_seg, &base, Origin::Vk).is_err());

        // Foreign key URL must be rejected
        let evil_key = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"https://evil.example/key\"\n#EXTINF:5.0,\nseg0.ts\n";
        assert!(parse_media_playlist(evil_key, &base, Origin::Vk).is_err());
    }

    #[test]
    fn writes_valid_id3v23_with_utf16_frames_apic_and_strips_existing_id3v2() {
        // Pre-existing fake ID3v2.3 header (10-byte header + 5-byte body) + MP3 frame bytes
        let mut raw_mp3 = Vec::new();
        raw_mp3.extend_from_slice(b"ID3\x03\x00\x00\x00\x00\x00\x05hello");
        let audio_body = b"\xFF\xFB\x90\x64AUDIO_PAYLOAD";
        raw_mp3.extend_from_slice(audio_body);

        let fake_jpeg = [0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10];
        assert_eq!(detect_cover_mime(&fake_jpeg), Some("image/jpeg"));
        assert_eq!(detect_cover_mime(b"RIFF1234WEBP"), None);

        let tagged = embed_id3v23(
            &raw_mp3,
            "Песня",
            Some("Remix"),
            "Артист",
            Some("Альбом"),
            Some(("image/jpeg", &fake_jpeg)),
        );

        assert_eq!(&tagged[0..5], b"ID3\x03\x00");
        assert_eq!(tagged[5], 0x00);
        // Decode syncsafe tag size
        assert!(tagged[6..10].iter().all(|&b| b < 0x80));
        let tag_body_size = ((tagged[6] as usize) << 21)
            | ((tagged[7] as usize) << 14)
            | ((tagged[8] as usize) << 7)
            | (tagged[9] as usize);
        let tag_end = 10 + tag_body_size;
        assert_eq!(&tagged[tag_end..], audio_body);

        // Walk frames inside tag body
        let mut cursor = 10;
        let mut frame_ids = Vec::new();
        while cursor + 10 <= tag_end {
            let id = std::str::from_utf8(&tagged[cursor..cursor + 4]).unwrap().to_string();
            let size = u32::from_be_bytes([
                tagged[cursor + 4],
                tagged[cursor + 5],
                tagged[cursor + 6],
                tagged[cursor + 7],
            ]) as usize;
            let payload = &tagged[cursor + 10..cursor + 10 + size];
            if id == "APIC" {
                assert_eq!(payload[0], 0x00);
                assert!(payload[1..].starts_with(b"image/jpeg\x00\x03\x00"));
                assert!(payload.ends_with(&fake_jpeg));
            } else {
                // UTF-16LE + BOM
                assert_eq!(&payload[0..3], &[0x01, 0xFF, 0xFE]);
            }
            frame_ids.push(id);
            cursor += 10 + size;
        }
        assert_eq!(cursor, tag_end);
        assert_eq!(frame_ids, vec!["TIT2", "TPE1", "TALB", "APIC"]);
    }

    #[test]
    fn roundtrips_id3v23_tags_cover_and_estimates_mp3_duration() {
        let dir = std::env::temp_dir().join(format!(
            "alcyrel-id3-rt-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();

        // Build 10 seconds of valid MPEG1 Layer III 128 kbps 44100 Hz frames (frame_len = 417 bytes, 16000 bytes/sec).
        // 128 kbps = 16000 bytes/sec -> 160000 bytes => 10 seconds.
        let mut mp3_audio = Vec::with_capacity(160_000);
        let mut frame = vec![0u8; 417];
        frame[0] = 0xFF;
        frame[1] = 0xFB; // MPEG1 Layer III, no CRC
        frame[2] = 0x90; // 128 kbps (idx 9), 44100 Hz (idx 0), padding 0
        frame[3] = 0x00; // Stereo
        for _ in 0..384 {
            mp3_audio.extend_from_slice(&frame);
        }

        let fake_jpeg = [0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46];
        let tagged = embed_id3v23(
            &mp3_audio,
            "Группа крови",
            Some("Remaster"),
            "Кино",
            Some("Группа крови"),
            Some(("image/jpeg", &fake_jpeg)),
        );

        let file_path = dir.join("fallback_name.mp3");
        fs::write(&file_path, &tagged).unwrap();

        let meta = parse_local_audio_meta(&file_path);
        assert_eq!(meta.artist, "Кино");
        assert_eq!(meta.title, "Группа крови (Remaster)");
        assert_eq!(meta.album.as_deref(), Some("Группа крови"));
        assert_eq!(meta.duration, 10);
        assert_eq!(
            meta.cover,
            Some(("image/jpeg", fake_jpeg.to_vec()))
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_filename_stem_fallback_cleanly() {
        assert_eq!(
            parse_filename_artist_title("Кино - Группа крови"),
            ("Кино".to_string(), "Группа крови".to_string())
        );
        assert_eq!(
            parse_filename_artist_title("No Artist Track"),
            (String::new(), "No Artist Track".to_string())
        );
        assert_eq!(
            parse_filename_artist_title("Daft Punk — Aerodynamic"),
            ("Daft Punk".to_string(), "Aerodynamic".to_string())
        );
    }

    #[test]
    fn registry_cancel_sets_specific_and_global_flags_and_cleans_up_on_drop() {
        let reg = DownloadRegistry::default();
        let (flag1, guard1) = reg.register_cancel(Some("dl-1"));
        let (flag2, guard2) = reg.register_cancel(Some("dl-2"));
        let (flag_anon, guard_anon) = reg.register_cancel(None);

        assert!(!flag1.load(Ordering::Relaxed));
        assert!(!flag2.load(Ordering::Relaxed));
        assert_eq!(reg.cancel(Some("missing")), 0);

        // Specific cancel affects only dl-1
        assert_eq!(reg.cancel(Some("dl-1")), 1);
        assert!(flag1.load(Ordering::Relaxed));
        assert!(!flag2.load(Ordering::Relaxed));
        assert!(!flag_anon.load(Ordering::Relaxed));

        // Drop dl-1 guard -> removed from active map
        drop(guard1);
        assert_eq!(reg.cancel(Some("dl-1")), 0);

        // Global cancel sets all remaining active flags
        assert_eq!(reg.cancel(None), 2);
        assert!(flag2.load(Ordering::Relaxed));
        assert!(flag_anon.load(Ordering::Relaxed));

        drop(guard2);
        drop(guard_anon);
        assert_eq!(reg.cancel(None), 0);
    }

    #[test]
    fn parses_synthetic_flac_wav_m4a_and_skips_non_audio_in_dir_scan() {
        let dir = std::env::temp_dir().join(format!(
            "alcyrel-local-scan-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();

        // 1. Synthetic FLAC: sample_rate = 44100 Hz, total_samples = 44100 * 185 => 185s
        let mut flac = Vec::new();
        flac.extend_from_slice(b"fLaC");
        flac.extend_from_slice(&[0x80, 0x00, 0x00, 34]); // is_last=1, type=0 (STREAMINFO), len=34
        let mut si = [0u8; 34];
        let sr: u32 = 44100;
        let samples: u64 = 44100 * 185;
        si[10] = (sr >> 12) as u8;
        si[11] = (sr >> 4) as u8;
        si[12] = ((sr & 0x0F) << 4) as u8;
        si[13] = ((samples >> 32) & 0x0F) as u8;
        si[14] = ((samples >> 24) & 0xFF) as u8;
        si[15] = ((samples >> 16) & 0xFF) as u8;
        si[16] = ((samples >> 8) & 0xFF) as u8;
        si[17] = (samples & 0xFF) as u8;
        flac.extend_from_slice(&si);
        let flac_path = dir.join("Boards of Canada - Roygbiv.flac");
        fs::write(&flac_path, &flac).unwrap();
        let flac_meta = parse_local_audio_meta(&flac_path);
        assert_eq!(flac_meta.artist, "Boards of Canada");
        assert_eq!(flac_meta.title, "Roygbiv");
        assert_eq!(flac_meta.duration, 185);

        // 2. Synthetic WAV: PCM 44100 Hz, 2ch, 16-bit => byte_rate = 176400; 12s => data = 2_116_800
        let byte_rate: u32 = 44100 * 2 * 2;
        let data_len: u32 = byte_rate * 12;
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36u32 + data_len).to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&2u16.to_le_bytes()); // stereo
        wav.extend_from_slice(&44100u32.to_le_bytes());
        wav.extend_from_slice(&byte_rate.to_le_bytes());
        wav.extend_from_slice(&4u16.to_le_bytes()); // block align
        wav.extend_from_slice(&16u16.to_le_bytes()); // bits
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_len.to_le_bytes());
        wav.resize(wav.len() + data_len as usize, 0);
        let wav_path = dir.join("Demo Beat.wav");
        fs::write(&wav_path, &wav).unwrap();
        let wav_meta = parse_local_audio_meta(&wav_path);
        assert_eq!(wav_meta.artist, "");
        assert_eq!(wav_meta.title, "Demo Beat");
        assert_eq!(wav_meta.duration, 12);

        // 3. Synthetic M4A with moov/mvhd (95s) + udta/meta/ilst (title, artist, album, covr PNG)
        fn mp4_box(btype: &[u8; 4], body: &[u8]) -> Vec<u8> {
            let mut v = Vec::with_capacity(8 + body.len());
            v.extend_from_slice(&((8 + body.len()) as u32).to_be_bytes());
            v.extend_from_slice(btype);
            v.extend_from_slice(body);
            v
        }
        fn ilst_atom(btype: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let mut data_body = vec![0u8; 8];
            data_body.extend_from_slice(payload);
            mp4_box(btype, &mp4_box(b"data", &data_body))
        }
        let mut mvhd_body = vec![0u8; 20];
        mvhd_body[12..16].copy_from_slice(&1000u32.to_be_bytes()); // timescale = 1000
        mvhd_body[16..20].copy_from_slice(&95_000u32.to_be_bytes()); // duration = 95s
        let fake_png = [0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00];
        let mut ilst_body = Vec::new();
        ilst_body.extend_from_slice(&ilst_atom(b"\xa9nam", "Midnight".as_bytes()));
        ilst_body.extend_from_slice(&ilst_atom(b"\xa9ART", "M83".as_bytes()));
        ilst_body.extend_from_slice(&ilst_atom(b"\xa9alb", "Hurry Up".as_bytes()));
        ilst_body.extend_from_slice(&ilst_atom(b"covr", &fake_png));
        let mut meta_body = vec![0u8; 4]; // FullBox flags
        meta_body.extend_from_slice(&mp4_box(b"ilst", &ilst_body));
        let udta = mp4_box(b"udta", &mp4_box(b"meta", &meta_body));
        let mut moov_body = mp4_box(b"mvhd", &mvhd_body);
        moov_body.extend_from_slice(&udta);
        let mut m4a = mp4_box(b"ftyp", b"M4A \x00\x00\x00\x00");
        m4a.extend_from_slice(&mp4_box(b"moov", &moov_body));
        let m4a_path = dir.join("raw_m4a.m4a");
        fs::write(&m4a_path, &m4a).unwrap();
        let m4a_meta = parse_local_audio_meta(&m4a_path);
        assert_eq!(m4a_meta.artist, "M83");
        assert_eq!(m4a_meta.title, "Midnight");
        assert_eq!(m4a_meta.album.as_deref(), Some("Hurry Up"));
        assert_eq!(m4a_meta.duration, 95);
        assert_eq!(m4a_meta.cover, Some(("image/png", fake_png.to_vec())));

        // 4. Non-audio files must be ignored by scanner & mime allowlist
        fs::write(dir.join("notes.txt"), b"hello").unwrap();
        fs::write(dir.join(".alcyrel-123.part"), b"partial").unwrap();
        assert_eq!(audio_mime_for_ext("txt"), None);
        assert_eq!(audio_mime_for_ext("exe"), None);
        assert_eq!(audio_mime_for_ext("MP3"), Some("audio/mpeg"));

        let srv = StreamServer::new();
        let listed = list_local_tracks_in_dir(&dir, &srv).unwrap();
        assert_eq!(listed.len(), 3);
        let m4a_info = listed.iter().find(|t| t.format == "m4a").unwrap();
        assert_eq!(m4a_info.artist, "M83");
        assert_eq!(m4a_info.title, "Midnight");
        assert!(m4a_info.cover_url.as_deref().is_some_and(|u| u.contains("/local/cover/")));

        // Missing directory returns empty list without creating it
        let missing_dir = dir.join("does-not-exist");
        assert!(list_local_tracks_in_dir(&missing_dir, &srv).unwrap().is_empty());
        assert!(!missing_dir.exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
