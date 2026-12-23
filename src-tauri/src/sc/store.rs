//! Where the SoundCloud key lives between runs: Windows Credential Manager (protected by the
//! user's Windows account). Elsewhere nothing is kept yet — the Android fork brings its own.

use cookie::{time::OffsetDateTime, Cookie, SameSite};
use serde::{Deserialize, Serialize};

use crate::session_cookies::SessionCookie;

pub const SERVICE: &str = "Nocturne";
pub const ACCOUNT: &str = "soundcloud";
const BROWSER_ACCOUNT: &str = "soundcloud-oauth";
const REFRESH_ACCOUNT: &str = "soundcloud-refresh";
const COOKIES_ACCOUNT: &str = "soundcloud-cookies";
const MAX_CHUNK_BYTES: usize = 800;
const MAX_CHUNKS: usize = 24;

#[derive(Serialize, Deserialize)]
struct ChunkManifest {
    v: u8,
    chunks: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredScCookie {
    name: String,
    value: String,
    domain: String,
    path: String,
    secure: bool,
    http_only: bool,
    same_site: Option<String>,
    expires: Option<i64>,
}

pub(super) fn load_browser() -> Option<String> {
    load_in(BROWSER_ACCOUNT)
}

pub(super) fn save_browser(receipt: &str) -> Result<(), String> {
    save_in(BROWSER_ACCOUNT, receipt)
}

pub(super) fn clear_browser() {
    clear_in(BROWSER_ACCOUNT);
}

pub fn load_token() -> Option<String> {
    load_in(ACCOUNT)
}

pub fn save_token(t: &str) -> Result<(), String> {
    save_in(ACCOUNT, t)
}

pub fn clear_token() {
    clear_in(ACCOUNT)
}

pub fn load_refresh_token() -> Option<String> {
    load_in(REFRESH_ACCOUNT)
}

pub fn save_refresh_token(t: &str) -> Result<(), String> {
    save_in(REFRESH_ACCOUNT, t)
}

pub fn clear_refresh_token() {
    clear_in(REFRESH_ACCOUNT);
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

fn chunk_account(base: &str, idx: usize) -> String {
    format!("{base}.{idx}")
}

fn to_stored(sc: &SessionCookie) -> StoredScCookie {
    let c = &sc.cookie;
    let same_site = c.same_site().map(|s| match s {
        SameSite::Strict => "Strict".to_owned(),
        SameSite::Lax => "Lax".to_owned(),
        SameSite::None => "None".to_owned(),
    });
    StoredScCookie {
        name: c.name().to_owned(),
        value: c.value().to_owned(),
        domain: sc.domain.clone(),
        path: c.path().unwrap_or("/").to_owned(),
        secure: c.secure().unwrap_or(false),
        http_only: c.http_only().unwrap_or(false),
        same_site,
        expires: c.expires_datetime().map(|dt| dt.unix_timestamp()),
    }
}

fn from_stored(item: StoredScCookie) -> Option<SessionCookie> {
    let mut cookie = Cookie::new(item.name, item.value);
    cookie.set_domain(item.domain.clone());
    cookie.set_path(item.path);
    cookie.set_secure(item.secure);
    cookie.set_http_only(item.http_only);
    if let Some(ref site) = item.same_site {
        match site.as_str() {
            "Strict" => cookie.set_same_site(SameSite::Strict),
            "Lax" => cookie.set_same_site(SameSite::Lax),
            "None" if item.secure => cookie.set_same_site(SameSite::None),
            _ => {}
        }
    }
    if let Some(ts) = item.expires {
        cookie.set_expires(OffsetDateTime::from_unix_timestamp(ts).ok()?);
    }
    Some(SessionCookie {
        cookie,
        domain: item.domain,
    })
}

fn save_cookies_for(base: &str, cookies: &[SessionCookie]) -> Result<(), String> {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let items: Vec<StoredScCookie> = cookies.iter().map(to_stored).collect();
    let serialized = serde_json::to_string(&items).map_err(|e| e.to_string())?;
    let chunks = split_utf8_chunks(&serialized, MAX_CHUNK_BYTES);
    if chunks.len() > MAX_CHUNKS {
        return Err("too many cookie chunks".into());
    }
    if chunks.len() <= 1 {
        save_in_unlocked(base, &serialized)?;
        for idx in 1..=MAX_CHUNKS {
            clear_in_unlocked(&chunk_account(base, idx));
        }
        return Ok(());
    }
    for (i, part) in chunks.iter().enumerate() {
        save_in_unlocked(&chunk_account(base, i + 1), part)?;
    }
    let manifest = serde_json::to_string(&ChunkManifest {
        v: 1,
        chunks: chunks.len(),
    })
    .map_err(|e| e.to_string())?;
    save_in_unlocked(base, &manifest)?;
    for idx in (chunks.len() + 1)..=MAX_CHUNKS {
        clear_in_unlocked(&chunk_account(base, idx));
    }
    Ok(())
}

fn load_cookies_for(base: &str) -> Option<Vec<SessionCookie>> {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let raw = load_in_unlocked(base)?;
    let payload = if let Ok(manifest) = serde_json::from_str::<ChunkManifest>(&raw) {
        if manifest.v != 1 || manifest.chunks == 0 || manifest.chunks > MAX_CHUNKS {
            return None;
        }
        let mut joined = String::with_capacity(manifest.chunks * MAX_CHUNK_BYTES);
        for idx in 1..=manifest.chunks {
            joined.push_str(&load_in_unlocked(&chunk_account(base, idx))?);
        }
        joined
    } else {
        raw
    };
    let parsed: Vec<StoredScCookie> = serde_json::from_str(&payload).ok()?;
    let out: Vec<SessionCookie> = parsed.into_iter().filter_map(from_stored).collect();
    (!out.is_empty()).then_some(out)
}

fn clear_cookies_for(base: &str) {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    clear_in_unlocked(base);
    for idx in 1..=MAX_CHUNKS {
        clear_in_unlocked(&chunk_account(base, idx));
    }
}

pub fn save_cookies(cookies: &[SessionCookie]) {
    let _ = save_cookies_for(COOKIES_ACCOUNT, cookies);
}

pub fn load_cookies() -> Option<Vec<SessionCookie>> {
    load_cookies_for(COOKIES_ACCOUNT)
}

pub fn clear_cookies() {
    clear_cookies_for(COOKIES_ACCOUNT);
}

#[cfg(windows)]
fn load_in_unlocked(account: &str) -> Option<String> {
    keyring::Entry::new(SERVICE, account)
        .ok()?
        .get_password()
        .ok()
        .filter(|t| !t.is_empty())
}

#[cfg(windows)]
fn save_in_unlocked(account: &str, t: &str) -> Result<(), String> {
    keyring::Entry::new(SERVICE, account)
        .and_then(|e| e.set_password(t))
        .map_err(|e| e.to_string())
}

#[cfg(windows)]
fn clear_in_unlocked(account: &str) {
    if let Ok(e) = keyring::Entry::new(SERVICE, account) {
        let _ = e.delete_credential();
    }
}

#[cfg(windows)]
fn load_in(account: &str) -> Option<String> {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    load_in_unlocked(account)
}

#[cfg(windows)]
fn save_in(account: &str, t: &str) -> Result<(), String> {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    save_in_unlocked(account, t)
}

#[cfg(windows)]
fn clear_in(account: &str) {
    let _kr = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    clear_in_unlocked(account);
}

#[cfg(not(windows))]
fn load_in_unlocked(_account: &str) -> Option<String> {
    None
}

#[cfg(not(windows))]
fn save_in_unlocked(_account: &str, _t: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
fn clear_in_unlocked(_account: &str) {}

#[cfg(not(windows))]
fn load_in(_account: &str) -> Option<String> {
    None
}

#[cfg(not(windows))]
fn save_in(_account: &str, _t: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
fn clear_in(_account: &str) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn token_round_trip_in_credential_manager() {
        const TEST: &str = "soundcloud-test";
        clear_in(TEST);
        assert_eq!(load_in(TEST), None);
        save_in(TEST, "k-123").unwrap();
        assert_eq!(load_in(TEST), Some("k-123".to_string()));
        clear_in(TEST);
        assert_eq!(load_in(TEST), None);
    }

    #[cfg(windows)]
    #[test]
    fn chunked_soundcloud_cookie_jar_roundtrips_in_credential_manager() {
        const TEST_COOKIES: &str = "soundcloud-cookies-test";
        clear_cookies_for(TEST_COOKIES);
        assert!(load_cookies_for(TEST_COOKIES).is_none());

        let mut jar = Vec::new();
        for i in 0..8 {
            let mut c = Cookie::new(format!("sc_sess_{i}"), "xY9_aB-2".repeat(32));
            c.set_domain("secure.soundcloud.com");
            c.set_path("/");
            c.set_secure(true);
            c.set_http_only(true);
            c.set_same_site(SameSite::Lax);
            jar.push(SessionCookie {
                cookie: c,
                domain: "secure.soundcloud.com".into(),
            });
        }

        save_cookies_for(TEST_COOKIES, &jar).expect("save chunked sc cookies");
        let loaded = load_cookies_for(TEST_COOKIES).expect("load chunked sc cookies");
        assert_eq!(loaded.len(), jar.len());
        assert_eq!(loaded[0].cookie.value(), jar[0].cookie.value());
        assert_eq!(loaded[0].domain, "secure.soundcloud.com");

        clear_cookies_for(TEST_COOKIES);
        assert!(load_cookies_for(TEST_COOKIES).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn concurrent_keyring_reads_and_writes_do_not_race_or_deadlock() {
        let handles: Vec<_> = (0..4)
            .map(|worker| {
                std::thread::spawn(move || {
                    let key = format!("soundcloud-race-test-{worker}");
                    clear_in(&key);
                    for i in 0..5 {
                        let val = format!("v-{worker}-{i}");
                        save_in(&key, &val).expect("save_in under lock");
                        assert_eq!(load_in(&key), Some(val));
                    }
                    clear_in(&key);
                    assert_eq!(load_in(&key), None);
                })
            })
            .collect();
        for h in handles {
            h.join().expect("worker thread panicked");
        }
    }
}
