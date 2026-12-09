//! SoundCloud's public web client id (and its app id): not secrets, the site hands them to every
//! visitor in its scripts. Found there when needed, remembered in `sc-ids.json` with this
//! install's anonymous device id; a built-in pair covers a first start without soundcloud.com.

use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::http::Http;

pub const SAVED_FILE: &str = "sc-ids.json";
const SITE: &str = "https://soundcloud.com/";
const ASSETS: &str = "https://a-v2.sndcdn.com/assets/";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ids {
    pub client_id: String,
    pub app_id: String,
}

/// The site's pair on 18.10.2026.
pub fn fallback() -> Ids {
    Ids { client_id: "tHVbSbDP4TaoMbPppngv6Tdry83vNbMQ".to_string(), app_id: "46941".to_string() }
}

const MAX_SCRIPT_BYTES: usize = 6 * 1024 * 1024;
const DISCOVER_TIMEOUT: Duration = Duration::from_secs(25);

/// `client_application_id:<digits>,client_id:"<letters and digits>"` (or reversed key order,
/// with optional quotes around property names or numeric app_id) in one of the site's scripts.
pub fn find_ids(js: &str) -> Option<Ids> {
    const APP: &str = "client_application_id";
    const CLIENT: &str = "client_id";
    fn strip_opt_key_quote(s: &str) -> &str {
        let s = s.trim_start();
        s.strip_prefix('"').or_else(|| s.strip_prefix('\'')).unwrap_or(s)
    }
    fn strip_key<'a>(s: &'a str, key: &str) -> Option<&'a str> {
        let s = s.trim_start();
        if let Some(q) = s.chars().next().filter(|c| *c == '"' || *c == '\'') {
            let after_k = s[q.len_utf8()..].strip_prefix(key)?;
            return after_k.strip_prefix(q);
        }
        s.strip_prefix(key)
    }
    fn parse_quoted_alnum(s: &str) -> Option<(String, &str)> {
        let s = s.trim_start();
        let quote = s.chars().next().filter(|c| *c == '"' || *c == '\'')?;
        let id_part = &s[quote.len_utf8()..];
        let id: String = id_part.chars().take_while(char::is_ascii_alphanumeric).collect();
        let after = id_part[id.len()..].strip_prefix(quote)?;
        (!id.is_empty()).then_some((id, after))
    }
    fn parse_digits(s: &str) -> Option<(String, &str)> {
        let s = s.trim_start();
        if let Some(q) = s.chars().next().filter(|c| *c == '"' || *c == '\'') {
            let num_part = &s[q.len_utf8()..];
            let digits: String = num_part.chars().take_while(char::is_ascii_digit).collect();
            let after = num_part[digits.len()..].strip_prefix(q)?;
            return (!digits.is_empty()).then_some((digits, after));
        }
        let digits: String = s.chars().take_while(char::is_ascii_digit).collect();
        (!digits.is_empty()).then_some((digits.clone(), &s[digits.len()..]))
    }

    // Order 1: ["]client_application_id["]:<digits>,["]client_id["]:"<id>"
    let mut rest = js;
    while let Some(at) = rest.find(APP) {
        let after_app = strip_opt_key_quote(&rest[at + APP.len()..]).trim_start();
        let Some(after_colon) = after_app.strip_prefix(':') else {
            rest = after_app;
            continue;
        };
        if let Some((digits, tail)) = parse_digits(after_colon) {
            if let Some(after_comma) = tail.trim_start().strip_prefix(',') {
                if let Some(after_client) = strip_key(after_comma, CLIENT) {
                    if let Some(after_c_colon) = after_client.trim_start().strip_prefix(':') {
                        if let Some((id, _)) = parse_quoted_alnum(after_c_colon) {
                            return Some(Ids { client_id: id, app_id: digits });
                        }
                    }
                }
            }
        }
        rest = after_colon;
    }

    // Order 2: ["]client_id["]:"<id>",["]client_application_id["]:<digits>
    let mut rest = js;
    while let Some(at) = rest.find(CLIENT) {
        let after_client = strip_opt_key_quote(&rest[at + CLIENT.len()..]).trim_start();
        let Some(after_colon) = after_client.strip_prefix(':') else {
            rest = after_client;
            continue;
        };
        if let Some((id, tail)) = parse_quoted_alnum(after_colon) {
            if let Some(after_comma) = tail.trim_start().strip_prefix(',') {
                if let Some(after_app) = strip_key(after_comma, APP) {
                    if let Some(after_a_colon) = after_app.trim_start().strip_prefix(':') {
                        if let Some((digits, _)) = parse_digits(after_a_colon) {
                            return Some(Ids { client_id: id, app_id: digits });
                        }
                    }
                }
            }
        }
        rest = after_colon;
    }

    None
}

/// The site's own scripts, in page order, each once.
pub fn script_urls(html: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for part in html.split("src=\"").skip(1) {
        let Some(end) = part.find('"') else { continue };
        let url = &part[..end];
        if url.starts_with(ASSETS) && url.ends_with(".js") && !out.iter().any(|u| u == url) {
            out.push(url.to_string());
        }
    }
    out
}

fn sc_asset_url_allowed(u: &url::Url) -> bool {
    u.scheme() == "https"
        && u.port().is_none()
        && u.username().is_empty()
        && u.password().is_none()
        && matches!(u.host_str(), Some("soundcloud.com" | "www.soundcloud.com" | "a-v2.sndcdn.com"))
}

async fn get_text(http: &Http, url: &str) -> Result<String, String> {
    let ua = http.user_agent();
    let mut resp = http
        .send_with_validated_redirects(url, 3, sc_asset_url_allowed, move |client, target| {
            client
                .get(target.clone())
                .header(reqwest::header::USER_AGENT, ua.clone())
                .timeout(Duration::from_secs(12))
        })
        .await?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    if resp.content_length().is_some_and(|len| len > MAX_SCRIPT_BYTES as u64) {
        return Err("script too large".to_string());
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.without_url().to_string())? {
        if buf.len() + chunk.len() > MAX_SCRIPT_BYTES {
            return Err("script too large".to_string());
        }
        buf.extend_from_slice(&chunk);
    }
    String::from_utf8(buf).map_err(|_| "invalid utf-8".to_string())
}

/// Reads the pair off soundcloud.com (it sat near the end of the script list in October 2026).
pub async fn discover(http: &Http) -> Result<Ids, String> {
    tokio::time::timeout(DISCOVER_TIMEOUT, async {
        let html = get_text(http, SITE).await?;
        for url in script_urls(&html).iter().rev() {
            if let Ok(js) = get_text(http, url).await {
                if let Some(ids) = find_ids(&js) {
                    return Ok(ids);
                }
            }
        }
        Err("client_id not found".to_string())
    })
    .await
    .map_err(|_| "discover timeout".to_string())?
}

#[derive(Serialize, Deserialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub ids: Option<Ids>,
    pub device_id: Option<String>,
}

pub fn load_saved(path: &Path) -> Saved {
    std::fs::read(path).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default()
}

pub fn save_saved(path: &Path, s: &Saved) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(path, serde_json::to_vec_pretty(s).map_err(std::io::Error::other)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_ids_in_the_sites_script() {
        let js = r#"…,o={},client_application_id:46941,client_id:"AbC123xyz",x=1"#;
        assert_eq!(find_ids(js), Some(Ids { client_id: "AbC123xyz".to_string(), app_id: "46941".to_string() }));
        let spaced = r#"client_application_id : 99123 , client_id : 'ZxY987abc'"#;
        assert_eq!(find_ids(spaced), Some(Ids { client_id: "ZxY987abc".to_string(), app_id: "99123".to_string() }));
        let reversed = r#"o={client_id:"RevId789",client_application_id:54321}"#;
        assert_eq!(find_ids(reversed), Some(Ids { client_id: "RevId789".to_string(), app_id: "54321".to_string() }));
        let reversed_spaced = r#"client_id : 'RevSpaced1' , client_application_id : 11223"#;
        assert_eq!(find_ids(reversed_spaced), Some(Ids { client_id: "RevSpaced1".to_string(), app_id: "11223".to_string() }));
        let json_style = r#"{"client_id":"JsonId123","client_application_id":"77889"}"#;
        assert_eq!(find_ids(json_style), Some(Ids { client_id: "JsonId123".to_string(), app_id: "77889".to_string() }));
        let json_style_app_first = r#"{"client_application_id":46941,"client_id":"JsonId456"}"#;
        assert_eq!(find_ids(json_style_app_first), Some(Ids { client_id: "JsonId456".to_string(), app_id: "46941".to_string() }));
    }

    #[test]
    fn no_ids_without_both_parts() {
        assert_eq!(find_ids(r#"x,client_id:"x",y"#), None);
        assert_eq!(find_ids(r#"client_application_id:46941,client_id:"a-b""#), None);
    }

    #[test]
    fn script_urls_keep_page_order() {
        let html = r#"<script crossorigin src="https://a-v2.sndcdn.com/assets/0-a.js"></script>
<script src="https://a-v2.sndcdn.com/assets/50-b.js"></script>
<script src="https://evil.com/x.js"></script>
<script src="https://a-v2.sndcdn.com/assets/0-a.js"></script>"#;
        assert_eq!(script_urls(html), ["https://a-v2.sndcdn.com/assets/0-a.js", "https://a-v2.sndcdn.com/assets/50-b.js"]);
    }

    #[test]
    fn fallback_is_the_known_pair() {
        assert_eq!(fallback(), Ids { client_id: "tHVbSbDP4TaoMbPppngv6Tdry83vNbMQ".to_string(), app_id: "46941".to_string() });
    }

    #[test]
    fn saved_round_trip() {
        let dir = std::env::temp_dir().join(format!("nocturne-sc-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(SAVED_FILE);
        assert_eq!(load_saved(&path), Saved::default());
        let s = Saved { ids: Some(fallback()), device_id: Some("111111-222222-333333-444444".to_string()) };
        save_saved(&path, &s).unwrap();
        assert_eq!(load_saved(&path), s);
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(load_saved(&path), Saved::default());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
