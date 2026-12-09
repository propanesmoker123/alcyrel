//! YouTube InnerTube authentication (`SAPISIDHASH`) and Windows Credential Manager storage.
//! Cookies stay strictly in Rust memory and Windows Credential Manager — never logged or exposed to JS.

use cookie::Cookie;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::parser::YtUser;

const KEYRING_SERVICE: &str = "Nocturne";
const KEYRING_ACCOUNT: &str = "youtube";
const KEYRING_PROFILE_ACCOUNT: &str = "youtube-profile";
const MAX_COOKIES: usize = 250;
const MAX_COOKIE_LIFETIME_SECS: i64 = 10 * 365 * 86_400;
/// Win32 `CredWriteW` caps `CRED_TYPE_GENERIC` credential blobs at 2560 bytes UTF-16LE (~1280 chars).
/// Keep each keyring entry <= 800 ASCII bytes (~1600 UTF-16LE bytes) for ample safety margin.
const MAX_KEYRING_CHUNK_BYTES: usize = 800;
const MAX_KEYRING_CHUNKS: usize = 32;

#[derive(Serialize, Deserialize)]
struct KeyringChunkManifest {
    v: u8,
    chunks: usize,
}

fn is_essential_youtube_cookie(name: &str) -> bool {
    name.starts_with("__Secure-")
        || name.starts_with("__Host-")
        || matches!(
            name,
            "SAPISID"
                | "APISID"
                | "HSID"
                | "SSID"
                | "SID"
                | "SIDCC"
                | "LOGIN_INFO"
                | "PREF"
                | "YSC"
                | "VISITOR_INFO1_LIVE"
                | "VISITOR_PRIVACY_METADATA"
                | "SOCS"
        )
}

pub fn compact_cookies_for_storage(cookies: &[YtStoredCookie]) -> Vec<YtStoredCookie> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(cookies.len());
    for c in cookies {
        if !is_essential_youtube_cookie(&c.name) {
            continue;
        }
        if seen.insert((c.name.as_str(), c.domain.as_str())) {
            out.push(c.clone());
        }
    }
    if out.is_empty() {
        cookies.to_vec()
    } else {
        out
    }
}

fn split_utf8_chunks(s: &str, max_bytes: usize) -> Vec<&str> {
    if s.len() <= max_bytes {
        return vec![s];
    }
    let mut chunks = Vec::with_capacity((s.len() / max_bytes) + 1);
    let mut start = 0;
    while start < s.len() {
        let mut end = (start + max_bytes).min(s.len());
        while end > start && !s.is_char_boundary(end) {
            end -= 1;
        }
        chunks.push(&s[start..end]);
        start = end;
    }
    chunks
}

const ALLOWED_YT_DOMAINS: &[&str] = &[
    "youtube.com",
    "www.youtube.com",
    "music.youtube.com",
    "m.youtube.com",
    "studio.youtube.com",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtStoredCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    pub expires: Option<i64>,
}

/// Pure RFC 3174 SHA-1 hex digest used solely for YouTube's `SAPISIDHASH` header.
/// Self-contained so `Cargo.lock` stays untouched under `--locked`.
pub fn sha1_hex(data: &[u8]) -> String {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let mut a = h0;
        let mut b = h1;
        let mut c = h2;
        let mut d = h3;
        let mut e = h4;

        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    format!("{h0:08x}{h1:08x}{h2:08x}{h3:08x}{h4:08x}")
}

fn sapisid_token(ts: i64, cookie_val: &str, origin: &str) -> String {
    let preimage = format!("{ts} {cookie_val} {origin}");
    format!("{ts}_{}", sha1_hex(preimage.as_bytes()))
}

pub fn sapisid_authorization_header(
    cookies: &[YtStoredCookie],
    origin: &str,
    now_secs: i64,
) -> Option<String> {
    let find = |name: &str| {
        cookies
            .iter()
            .find(|c| {
                c.name == name
                    && !c.value.is_empty()
                    && c.expires.is_none_or(|exp| exp > now_secs)
            })
            .map(|c| c.value.as_str())
    };
    let sapisid = find("SAPISID").or_else(|| find("__Secure-3PAPISID"));
    let p1 = find("__Secure-1PAPISID");
    let p3 = find("__Secure-3PAPISID");

    let mut parts = Vec::with_capacity(3);
    if let Some(v) = sapisid {
        parts.push(format!("SAPISIDHASH {}", sapisid_token(now_secs, v, origin)));
    }
    if let Some(v) = p1 {
        parts.push(format!(
            "SAPISID1PHASH {}",
            sapisid_token(now_secs, v, origin)
        ));
    }
    if let Some(v) = p3 {
        parts.push(format!(
            "SAPISID3PHASH {}",
            sapisid_token(now_secs, v, origin)
        ));
    }
    (!parts.is_empty()).then(|| parts.join(" "))
}

pub fn cookie_header(cookies: &[YtStoredCookie], now_secs: i64) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut pairs = Vec::with_capacity(cookies.len());
    for c in cookies {
        if c.expires.is_some_and(|exp| exp <= now_secs) {
            continue;
        }
        if seen.insert(c.name.as_str()) {
            pairs.push(format!("{}={}", c.name, c.value));
        }
    }
    pairs.join("; ")
}

fn valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#' | b'$' | b'%' | b'&' | b'\'' | b'*' | b'+' | b'-'
                        | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
                )
        })
}

fn valid_cookie_value(val: &str) -> bool {
    val.len() <= 4096
        && val
            .bytes()
            .all(|b| (0x21..=0x7E).contains(&b) && b != b'"' && b != b';' && b != b'\\')
}

fn valid_cookie_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 256
        && path.bytes().all(|b| (0x20..=0x7E).contains(&b) && b != b';')
}

pub fn allowed_youtube_domain(bare: &str) -> bool {
    ALLOWED_YT_DOMAINS.contains(&bare)
}

pub fn validate_youtube_cookies(raw: &[Value], now_secs: i64) -> Option<Vec<YtStoredCookie>> {
    if raw.is_empty() || raw.len() > MAX_COOKIES {
        return None;
    }
    let mut out = Vec::new();
    for item in raw {
        let Some(name) = item["name"].as_str() else {
            continue;
        };
        let Some(value) = item["value"].as_str() else {
            continue;
        };
        let Some(raw_domain) = item["domain"].as_str().map(str::trim) else {
            continue;
        };
        let path = item["path"].as_str().unwrap_or("/");
        if !valid_cookie_name(name) || !valid_cookie_value(value) || !valid_cookie_path(path) {
            continue;
        }
        let is_domain_cookie = raw_domain.starts_with('.');
        let bare = raw_domain.trim_start_matches('.').to_ascii_lowercase();
        if !allowed_youtube_domain(&bare) {
            continue;
        }
        let secure = item["secure"].as_bool().unwrap_or(false);
        let http_only = item["httpOnly"].as_bool().unwrap_or(false);
        if name.starts_with("__Host-") && (!secure || is_domain_cookie || path != "/") {
            continue;
        }
        if name.starts_with("__Secure-") && !secure {
            continue;
        }
        let explicit_session = item["session"].as_bool().unwrap_or(false);
        let expires_opt = item["expires"].as_f64();
        let is_session = explicit_session || expires_opt.is_none_or(|e| e < 0.0);
        let expires = if is_session {
            None
        } else {
            let exp = expires_opt?;
            if !exp.is_finite() || exp <= now_secs as f64 {
                continue;
            }
            Some((exp.trunc() as i64).min(now_secs.saturating_add(MAX_COOKIE_LIFETIME_SECS)))
        };
        out.push(YtStoredCookie {
            name: name.to_owned(),
            value: value.to_owned(),
            domain: if is_domain_cookie {
                format!(".{bare}")
            } else {
                bare
            },
            path: path.to_owned(),
            secure,
            http_only,
            expires,
        });
    }

    let has_sapisid = out.iter().any(|c| {
        matches!(
            c.name.as_str(),
            "SAPISID" | "__Secure-3PAPISID" | "__Secure-1PAPISID"
        ) && !c.value.is_empty()
    });
    let has_sid = out.iter().any(|c| {
        matches!(
            c.name.as_str(),
            "SID" | "__Secure-3PSID" | "__Secure-1PSID" | "LOGIN_INFO"
        ) && !c.value.is_empty()
    });
    (has_sapisid && has_sid).then_some(out)
}

fn is_root_auth_cookie(name: &str) -> bool {
    matches!(
        name,
        "SAPISID"
            | "__Secure-1PAPISID"
            | "__Secure-3PAPISID"
            | "SID"
            | "__Secure-1PSID"
            | "__Secure-3PSID"
            | "HSID"
            | "SSID"
            | "APISID"
            | "LOGIN_INFO"
    )
}

/// Strips short-lived rotating `*PSIDTS` and `*SIDCC` cookies so a session resumed after hours of
/// PC sleep/shutdown can authenticate via long-lived `SID`/`SAPISID` cookies when rotating tokens expired.
pub fn without_rotating_tokens(cookies: &[YtStoredCookie]) -> Vec<YtStoredCookie> {
    cookies
        .iter()
        .filter(|c| {
            !matches!(
                c.name.as_str(),
                "__Secure-1PSIDTS"
                    | "__Secure-3PSIDTS"
                    | "SIDCC"
                    | "__Secure-1PSIDCC"
                    | "__Secure-3PSIDCC"
            )
        })
        .cloned()
        .collect()
}

/// Applies `Set-Cookie` headers returned by `https://www.youtube.com` responses so rotated
/// `__Secure-1PSIDTS`, `__Secure-3PSIDTS`, `SIDCC`, and `__Secure-*PSIDCC` tokens stay fresh.
/// Returns `Some(updated)` only when at least one stored cookie changed.
pub fn merge_set_cookie_headers(
    existing: &[YtStoredCookie],
    set_cookie_headers: &[String],
    now_secs: i64,
) -> Option<Vec<YtStoredCookie>> {
    if existing.is_empty() || set_cookie_headers.is_empty() {
        return None;
    }
    let mut next = existing.to_vec();
    let mut changed = false;

    for raw_hdr in set_cookie_headers {
        let Ok(parsed) = Cookie::parse(raw_hdr.as_str()) else {
            continue;
        };
        let name = parsed.name().trim();
        let value = parsed.value().trim();
        if !valid_cookie_name(name) || !is_essential_youtube_cookie(name) {
            continue;
        }
        let path = parsed.path().unwrap_or("/");
        if !valid_cookie_path(path) {
            continue;
        }

        let (domain, is_domain_cookie) = match parsed.domain() {
            Some(raw_dom) => {
                let trimmed = raw_dom.trim();
                let bare = trimmed.trim_start_matches('.').to_ascii_lowercase();
                if !allowed_youtube_domain(&bare) {
                    continue;
                }
                (format!(".{bare}"), true)
            }
            None => ("www.youtube.com".to_owned(), false),
        };

        let secure = parsed.secure().unwrap_or(name.starts_with("__Secure-") || name.starts_with("__Host-"));
        let http_only = parsed.http_only().unwrap_or(false);
        if name.starts_with("__Host-") && (!secure || is_domain_cookie || path != "/") {
            continue;
        }
        if name.starts_with("__Secure-") && !secure {
            continue;
        }

        let max_age_secs = parsed.max_age().map(|d| d.whole_seconds());
        let dt_secs = parsed.expires_datetime().map(|dt| dt.unix_timestamp());
        let expired_or_deleted = value.is_empty()
            || value.eq_ignore_ascii_case("DELETED")
            || max_age_secs.is_some_and(|s| s <= 0)
            || dt_secs.is_some_and(|ts| ts <= now_secs);

        if expired_or_deleted {
            // Never let a transient guest/challenge Set-Cookie wipe long-lived root auth cookies.
            if !is_root_auth_cookie(name) {
                let before = next.len();
                next.retain(|c| c.name != name);
                if next.len() != before {
                    changed = true;
                }
            }
            continue;
        }

        if !valid_cookie_value(value) {
            continue;
        }

        let expires = if let Some(age) = max_age_secs {
            Some(now_secs.saturating_add(age.min(MAX_COOKIE_LIFETIME_SECS)))
        } else {
            dt_secs.map(|ts| ts.min(now_secs.saturating_add(MAX_COOKIE_LIFETIME_SECS)))
        };

        let updated_cookie = YtStoredCookie {
            name: name.to_owned(),
            value: value.to_owned(),
            domain: domain.clone(),
            path: path.to_owned(),
            secure,
            http_only,
            expires,
        };

        let idx_opt = next
            .iter()
            .position(|c| c.name == name && c.domain == domain)
            .or_else(|| next.iter().position(|c| c.name == name));
        if let Some(idx) = idx_opt {
            if next[idx].value != updated_cookie.value || next[idx].expires != updated_cookie.expires {
                next[idx] = updated_cookie;
                changed = true;
            }
        } else {
            next.push(updated_cookie);
            changed = true;
        }
    }

    changed.then(|| compact_cookies_for_storage(&next))
}

#[cfg(windows)]
fn chunk_account_name(account_base: &str, index: usize) -> String {
    format!("{account_base}.{index}")
}

#[cfg(windows)]
fn load_cookies_for_account(account_base: &str) -> Option<Vec<YtStoredCookie>> {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let raw = keyring::Entry::new(KEYRING_SERVICE, account_base)
        .ok()?
        .get_password()
        .ok()
        .filter(|s| !s.is_empty())?;
    let payload = if let Ok(manifest) = serde_json::from_str::<KeyringChunkManifest>(&raw) {
        if manifest.v != 2 || manifest.chunks == 0 || manifest.chunks > MAX_KEYRING_CHUNKS {
            return None;
        }
        let mut joined = String::with_capacity(manifest.chunks * MAX_KEYRING_CHUNK_BYTES);
        for idx in 1..=manifest.chunks {
            let part = keyring::Entry::new(KEYRING_SERVICE, &chunk_account_name(account_base, idx))
                .ok()?
                .get_password()
                .ok()
                .filter(|s| !s.is_empty())?;
            joined.push_str(&part);
        }
        joined
    } else {
        raw
    };
    let parsed: Vec<YtStoredCookie> = serde_json::from_str(&payload).ok()?;
    (!parsed.is_empty()).then_some(parsed)
}

#[cfg(windows)]
fn save_cookies_for_account(account_base: &str, cookies: &[YtStoredCookie]) -> Result<(), String> {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let compacted = compact_cookies_for_storage(cookies);
    let serialized = serde_json::to_string(&compacted).map_err(|e| e.to_string())?;
    let chunks = split_utf8_chunks(&serialized, MAX_KEYRING_CHUNK_BYTES);
    if chunks.len() > MAX_KEYRING_CHUNKS {
        return Err("too many cookie chunks".into());
    }
    if chunks.len() <= 1 {
        keyring::Entry::new(KEYRING_SERVICE, account_base)
            .and_then(|e| e.set_password(&serialized))
            .map_err(|e| e.to_string())?;
        for idx in 1..=MAX_KEYRING_CHUNKS {
            if let Ok(entry) =
                keyring::Entry::new(KEYRING_SERVICE, &chunk_account_name(account_base, idx))
            {
                let _ = entry.delete_credential();
            }
        }
        return Ok(());
    }

    for (i, part) in chunks.iter().enumerate() {
        let idx = i + 1;
        keyring::Entry::new(KEYRING_SERVICE, &chunk_account_name(account_base, idx))
            .and_then(|e| e.set_password(part))
            .map_err(|e| e.to_string())?;
    }
    let manifest = serde_json::to_string(&KeyringChunkManifest {
        v: 2,
        chunks: chunks.len(),
    })
    .map_err(|e| e.to_string())?;
    keyring::Entry::new(KEYRING_SERVICE, account_base)
        .and_then(|e| e.set_password(&manifest))
        .map_err(|e| e.to_string())?;

    for idx in (chunks.len() + 1)..=MAX_KEYRING_CHUNKS {
        if let Ok(entry) =
            keyring::Entry::new(KEYRING_SERVICE, &chunk_account_name(account_base, idx))
        {
            let _ = entry.delete_credential();
        }
    }
    Ok(())
}

#[cfg(windows)]
fn clear_cookies_for_account(account_base: &str) {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, account_base) {
        let _ = entry.delete_credential();
    }
    for idx in 1..=MAX_KEYRING_CHUNKS {
        if let Ok(entry) =
            keyring::Entry::new(KEYRING_SERVICE, &chunk_account_name(account_base, idx))
        {
            let _ = entry.delete_credential();
        }
    }
}

#[cfg(windows)]
pub fn load_cookies() -> Option<Vec<YtStoredCookie>> {
    load_cookies_for_account(KEYRING_ACCOUNT)
}

#[cfg(windows)]
pub fn save_cookies(cookies: &[YtStoredCookie]) -> Result<(), String> {
    save_cookies_for_account(KEYRING_ACCOUNT, cookies)
}

#[cfg(windows)]
pub fn clear_cookies() {
    clear_cookies_for_account(KEYRING_ACCOUNT);
    clear_profile();
}

#[cfg(windows)]
fn load_profile_for_account(account: &str) -> Option<YtUser> {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let raw = keyring::Entry::new(KEYRING_SERVICE, account)
        .ok()?
        .get_password()
        .ok()
        .filter(|s| !s.is_empty())?;
    serde_json::from_str::<YtUser>(&raw).ok()
}

#[cfg(windows)]
fn save_profile_for_account(account: &str, user: &YtUser) -> Result<(), String> {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let serialized = serde_json::to_string(user).map_err(|e| e.to_string())?;
    if serialized.len() > MAX_KEYRING_CHUNK_BYTES {
        // Trim overly long avatar URL if needed so it always fits in 1 Win32 credential slot
        let slim = YtUser {
            channel_id: user.channel_id.clone(),
            name: user.name.chars().take(120).collect(),
            handle: user.handle.clone(),
            avatar: None,
        };
        let s2 = serde_json::to_string(&slim).map_err(|e| e.to_string())?;
        return keyring::Entry::new(KEYRING_SERVICE, account)
            .and_then(|e| e.set_password(&s2))
            .map_err(|e| e.to_string());
    }
    keyring::Entry::new(KEYRING_SERVICE, account)
        .and_then(|e| e.set_password(&serialized))
        .map_err(|e| e.to_string())
}

#[cfg(windows)]
pub fn load_profile() -> Option<YtUser> {
    load_profile_for_account(KEYRING_PROFILE_ACCOUNT)
}

#[cfg(windows)]
pub fn save_profile(user: &YtUser) {
    let _ = save_profile_for_account(KEYRING_PROFILE_ACCOUNT, user);
}

#[cfg(windows)]
pub fn clear_profile() {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_PROFILE_ACCOUNT) {
        let _ = entry.delete_credential();
    }
}

#[cfg(not(windows))]
pub fn load_cookies() -> Option<Vec<YtStoredCookie>> {
    None
}

#[cfg(not(windows))]
pub fn save_cookies(_cookies: &[YtStoredCookie]) -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
pub fn clear_cookies() {}

#[cfg(not(windows))]
pub fn load_profile() -> Option<YtUser> {
    None
}

#[cfg(not(windows))]
pub fn save_profile(_user: &YtUser) {}

#[cfg(not(windows))]
pub fn clear_profile() {}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sha1_matches_fips_180_4_test_vectors() {
        assert_eq!(sha1_hex(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(sha1_hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(
            sha1_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "84983e441c3bd26ebaae4aa1f95129e5e54670f1"
        );
    }

    #[test]
    fn builds_sapisidhash_authorization_header_deterministically() {
        let cookies = vec![
            YtStoredCookie {
                name: "SAPISID".into(),
                value: "test_sapisid/123".into(),
                domain: ".youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: false,
                expires: None,
            },
            YtStoredCookie {
                name: "__Secure-3PAPISID".into(),
                value: "test_3p/456".into(),
                domain: ".youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: false,
                expires: None,
            },
        ];
        let hdr = sapisid_authorization_header(&cookies, "https://www.youtube.com", 1_700_000_000)
            .expect("header");
        let expected_main = sha1_hex(b"1700000000 test_sapisid/123 https://www.youtube.com");
        let expected_3p = sha1_hex(b"1700000000 test_3p/456 https://www.youtube.com");
        assert_eq!(
            hdr,
            format!("SAPISIDHASH 1700000000_{expected_main} SAPISID3PHASH 1700000000_{expected_3p}")
        );
    }

    #[test]
    fn rejects_google_accounts_cookies_and_accepts_valid_youtube_session() {
        let now = 1_700_000_000;
        // Must strictly reject accounts.google.com cookies even if named SAPISID/SID
        let google_only = vec![
            json!({ "name": "SAPISID", "value": "abc", "domain": ".google.com", "path": "/", "secure": true, "session": true }),
            json!({ "name": "SID", "value": "def", "domain": "accounts.google.com", "path": "/", "secure": true, "session": true }),
        ];
        assert!(validate_youtube_cookies(&google_only, now).is_none());

        // Mixed payload: strips google.com and keeps only valid youtube.com cookies
        let valid = vec![
            json!({ "name": "SAPISID", "value": "sap1", "domain": ".youtube.com", "path": "/", "secure": true, "expires": now + 3600 }),
            json!({ "name": "__Secure-3PSID", "value": "sid1", "domain": ".youtube.com", "path": "/", "secure": true, "httpOnly": true, "expires": now + 3600 }),
            json!({ "name": "LSID", "value": "never_keep", "domain": "accounts.google.com", "path": "/", "secure": true, "session": true }),
        ];
        let parsed = validate_youtube_cookies(&valid, now).expect("valid youtube cookies");
        assert_eq!(parsed.len(), 2);
        assert!(parsed.iter().all(|c| c.domain == ".youtube.com"));
        assert!(!parsed.iter().any(|c| c.name == "LSID"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_keyring_roundtrips_oversized_youtube_cookie_jar() {
        const TEST_ACCOUNT: &str = "youtube-test-chunked-jar";
        struct CleanupGuard;
        impl Drop for CleanupGuard {
            fn drop(&mut self) {
                clear_cookies_for_account(TEST_ACCOUNT);
            }
        }
        let _guard = CleanupGuard;
        clear_cookies_for_account(TEST_ACCOUNT);

        // Realistic 28-cookie YouTube jar (> 5500 bytes JSON, > 2x Win32 2560-byte UTF-16LE limit)
        let mut big_jar = Vec::new();
        for (i, name) in [
            "SAPISID",
            "__Secure-1PAPISID",
            "__Secure-3PAPISID",
            "SID",
            "__Secure-1PSID",
            "__Secure-3PSID",
            "HSID",
            "SSID",
            "APISID",
            "__Secure-1PSIDTS",
            "__Secure-3PSIDTS",
            "__Secure-1PSIDCC",
            "__Secure-3PSIDCC",
            "SIDCC",
            "LOGIN_INFO",
            "PREF",
            "VISITOR_INFO1_LIVE",
            "VISITOR_PRIVACY_METADATA",
        ]
        .iter()
        .enumerate()
        {
            big_jar.push(YtStoredCookie {
                name: (*name).to_owned(),
                value: format!("v{i}_{}", "aB9_xZ-7".repeat(28)),
                domain: ".youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: name.contains("SID") && !name.contains("APISID"),
                expires: Some(1_900_000_000 + i as i64),
            });
        }
        // Non-essential cookies must be stripped during storage compaction
        big_jar.push(YtStoredCookie {
            name: "ST-12345".into(),
            value: "ephemeral_bloat".repeat(20),
            domain: ".youtube.com".into(),
            path: "/".into(),
            secure: true,
            http_only: false,
            expires: None,
        });

        let expected = compact_cookies_for_storage(&big_jar);
        assert!(serde_json::to_string(&expected).unwrap().len() > 3500);

        save_cookies_for_account(TEST_ACCOUNT, &big_jar)
            .expect("oversized YouTube cookie jar must save across chunked keyring entries");
        let loaded = load_cookies_for_account(TEST_ACCOUNT)
            .expect("oversized YouTube cookie jar must load back intact");
        assert_eq!(loaded, expected);
        assert!(!loaded.iter().any(|c| c.name == "ST-12345"));

        // Shrinking back to a single chunk must clean up old chunk entries cleanly
        let small_jar = vec![expected[0].clone()];
        save_cookies_for_account(TEST_ACCOUNT, &small_jar).expect("small jar save");
        let loaded_small = load_cookies_for_account(TEST_ACCOUNT).expect("small jar load");
        assert_eq!(loaded_small, small_jar);

        clear_cookies_for_account(TEST_ACCOUNT);
        assert!(load_cookies_for_account(TEST_ACCOUNT).is_none());
    }

    #[test]
    fn merges_rotated_youtube_set_cookie_headers_safely() {
        let now = 1_750_000_000;
        let base = vec![
            YtStoredCookie {
                name: "SAPISID".into(),
                value: "root_sap".into(),
                domain: ".youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: false,
                expires: Some(now + 86_400 * 30),
            },
            YtStoredCookie {
                name: "__Secure-1PSID".into(),
                value: "root_sid".into(),
                domain: ".youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: true,
                expires: Some(now + 86_400 * 30),
            },
            YtStoredCookie {
                name: "__Secure-1PSIDTS".into(),
                value: "sidts-old".into(),
                domain: ".youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: true,
                expires: Some(now + 600),
            },
        ];

        let headers = vec![
            "__Secure-1PSIDTS=sidts-fresh-rotated; Domain=.youtube.com; Path=/; Secure; HttpOnly; Max-Age=31536000".to_owned(),
            "SIDCC=AJi4QfFreshSidcc; Domain=.youtube.com; Path=/; Secure; Max-Age=31536000".to_owned(),
            // Attempt to delete root SAPISID must be ignored so transient responses never wipe root auth
            "SAPISID=DELETED; Domain=.youtube.com; Path=/; Secure; Max-Age=0".to_owned(),
            // Foreign domain must be rejected
            "__Secure-1PSIDTS=evil; Domain=.google.com; Path=/; Secure; HttpOnly; Max-Age=3600".to_owned(),
        ];

        let merged = merge_set_cookie_headers(&base, &headers, now).expect("should detect rotation");
        assert_eq!(
            merged.iter().find(|c| c.name == "__Secure-1PSIDTS").map(|c| c.value.as_str()),
            Some("sidts-fresh-rotated")
        );
        assert_eq!(
            merged.iter().find(|c| c.name == "SIDCC").map(|c| c.value.as_str()),
            Some("AJi4QfFreshSidcc")
        );
        assert_eq!(
            merged.iter().find(|c| c.name == "SAPISID").map(|c| c.value.as_str()),
            Some("root_sap")
        );

        let stripped = without_rotating_tokens(&merged);
        assert!(!stripped.iter().any(|c| c.name == "__Secure-1PSIDTS"));
        assert!(!stripped.iter().any(|c| c.name == "SIDCC"));
        assert!(stripped.iter().any(|c| c.name == "SAPISID"));
    }
}
