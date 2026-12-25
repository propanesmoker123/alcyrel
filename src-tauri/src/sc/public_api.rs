//! Requests made with a token from a registered SoundCloud client.

use reqwest::{header, Method};
use serde_json::Value;
use tauri::{AppHandle, Manager};
use url::Url;

use super::{api::ScError, oauth, ScState};
use crate::{
    http::{is_redirect_status, Http},
    proxy::{origin_for, Origin},
};

const API: &str = "https://api.soundcloud.com";
const QUERY: &[&str] = &[
    "access",
    "cursor",
    "limit",
    "linked_partitioning",
    "offset",
    "page_size",
    "q",
    "show_tracks",
    "urns",
];

fn invalid(message: &str) -> ScError {
    ScError::Invalid {
        message: message.into(),
    }
}

fn is_api(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some("api.soundcloud.com")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}

fn resource_id(segment: &str, kind: &str) -> Option<u64> {
    let segment = segment
        .strip_prefix("soundcloud:")
        .and_then(|value| value.split_once(':'))
        .filter(|(family, _)| *family == kind)
        .map_or(segment, |(_, id)| id);
    if segment.is_empty() || !segment.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    segment
        .parse()
        .ok()
        .filter(|id| (1..=9_007_199_254_740_991).contains(id))
}

fn segments(url: &Url) -> Option<Vec<std::borrow::Cow<'_, str>>> {
    url.path_segments()?
        .map(|value| urlencoding::decode(value).ok())
        .collect()
}

fn system_playlist(urn: &str) -> bool {
    urn.strip_prefix("soundcloud:system-playlists:")
        .is_some_and(|rest| {
            !rest.is_empty()
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b":_-".contains(&b))
        })
}

fn request_url(method: &Method, path: &str) -> Result<Url, ScError> {
    let bad = || invalid("SoundCloud API request not allowed");
    if !path.starts_with('/') || path.starts_with("//") || path.len() > 4096 {
        return Err(bad());
    }
    let url = Url::parse(&format!("{API}{path}")).map_err(|_| bad())?;
    if !is_api(&url)
        || !url
            .query_pairs()
            .all(|(key, _)| QUERY.contains(&key.as_ref()))
        || (*method != Method::GET && url.query().is_some())
    {
        return Err(bad());
    }
    let segments = segments(&url).ok_or_else(bad)?;
    let parts: Vec<&str> = segments.iter().map(|value| value.as_ref()).collect();
    let allowed = match (method, parts.as_slice()) {
        (&Method::GET, ["me" | "tracks" | "playlists" | "users"]) => true,
        (&Method::GET, ["me", "feed" | "playlists" | "followings"]) => true,
        (
            &Method::GET,
            ["me", "recently-played", "tracks"]
            | ["me", "likes", "tracks" | "playlists" | "system-playlists"],
        ) => true,
        (&Method::GET, ["tracks", id] | ["tracks", id, "comments" | "related" | "streams"]) => {
            resource_id(id, "tracks").is_some()
        }
        (&Method::GET, ["playlists", id] | ["playlists", id, "tracks"]) => {
            resource_id(id, "playlists").is_some()
        }
        (
            &Method::GET,
            ["users", id]
            | ["users", id, "followings" | "tracks" | "playlists"]
            | ["users", id, "reposts" | "likes", "tracks" | "playlists"],
        ) => resource_id(id, "users").is_some(),
        (&Method::GET, ["system-playlists", urn]) => system_playlist(urn),
        (&Method::PUT | &Method::DELETE, ["me", "followings", id]) => {
            resource_id(id, "users").is_some()
        }
        (&Method::POST | &Method::DELETE, ["likes", kind @ ("tracks" | "playlists"), id]) => {
            resource_id(id, kind).is_some() || (*kind == "playlists" && system_playlist(id))
        }
        _ => false,
    };
    if allowed {
        Ok(url)
    } else {
        Err(bad())
    }
}

fn normalize(value: &mut Value) {
    match value {
        Value::Object(record) => {
            if !record.get("id").is_some_and(Value::is_number) {
                if let Some((kind, id)) = record
                    .get("urn")
                    .and_then(Value::as_str)
                    .and_then(|urn| urn.strip_prefix("soundcloud:"))
                    .and_then(|urn| urn.split_once(':'))
                {
                    if matches!(kind, "users" | "tracks" | "playlists" | "comments") {
                        if let Some(id) = resource_id(id, kind) {
                            record.insert("id".into(), id.into());
                        }
                    }
                }
            }
            if record.get("kind").and_then(Value::as_str) == Some("comment") {
                if let Some(time) = record
                    .get("timestamp")
                    .and_then(Value::as_str)
                    .and_then(|value| value.parse::<u64>().ok())
                {
                    record.insert("timestamp".into(), time.into());
                }
            }
            for (key, value) in record.iter_mut() {
                if matches!(key.as_str(), "next_href" | "future_href") {
                    let Some(mut url) = value
                        .as_str()
                        .and_then(|href| Url::parse(href).ok())
                        .filter(is_api)
                    else {
                        *value = Value::Null;
                        continue;
                    };
                    let parameters: Vec<_> = url
                        .query_pairs()
                        .filter(|(name, _)| QUERY.contains(&name.as_ref()))
                        .map(|(name, value)| (name.into_owned(), value.into_owned()))
                        .collect();
                    url.set_query(None);
                    if !parameters.is_empty() {
                        url.query_pairs_mut().extend_pairs(parameters);
                    }
                    *value = url.to_string().into();
                } else {
                    normalize(value);
                }
            }
        }
        Value::Array(list) => list.iter_mut().for_each(normalize),
        _ => {}
    }
}

async fn authenticated(
    http: &Http,
    method: Method,
    url: Url,
    token: &str,
) -> Result<reqwest::Response, ScError> {
    http.client_for_url(&url)
        .request(method, url)
        .timeout(oauth::HTTP_LIMIT)
        .header(header::ACCEPT, "application/json")
        .header(header::AUTHORIZATION, format!("OAuth {token}"))
        .send()
        .await
        .map_err(|_| ScError::Network {
            message: super::api::UNREACHABLE.into(),
        })
}

pub(super) async fn send(
    http: &Http,
    method: Method,
    path: &str,
    token: &str,
) -> Result<Value, ScError> {
    let url = request_url(&method, path)?;
    let reply = authenticated(http, method, url, token).await?;
    let status = reply.status();
    if !status.is_success() {
        return Err(ScError::Http {
            status: status.as_u16(),
        });
    }
    let bytes = super::api::read_bounded_bytes(reply).await.map_err(|err| match err {
        ScError::Network { .. } => ScError::Network {
            message: super::api::UNREACHABLE.into(),
        },
        other => other,
    })?;
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(Value::Null);
    }
    let mut value: Value =
        serde_json::from_slice(&bytes).map_err(|_| invalid("invalid SoundCloud response"))?;
    normalize(&mut value);
    Ok(value)
}

pub(super) async fn request(
    app: &AppHandle,
    method: Method,
    path: &str,
    generation: u64,
) -> Result<Value, ScError> {
    // Validate the renderer's request before renewing a credential.
    request_url(&method, path)?;
    let http = app.state::<Http>();
    let token = oauth::access(app, generation, None).await?;
    let mut value = send(&http, method.clone(), path, &token).await;
    if matches!(value, Err(ScError::Http { status: 401 })) {
        let token = oauth::access(app, generation, Some(&token)).await?;
        value = send(&http, method, path, &token).await;
    }
    if app.state::<ScState>().session_generation() != generation {
        return Err(ScError::SignedOut);
    }
    value
}

fn expected_stream(url: &Url, track_id: u64) -> bool {
    if !is_api(url) {
        return false;
    }
    let Some(parts) = segments(url) else {
        return false;
    };
    let parts: Vec<&str> = parts.iter().map(|value| value.as_ref()).collect();
    matches!(parts.as_slice(), ["tracks", id, "streams", key] | ["tracks", id, "streams", key, ""]
        if resource_id(id, "tracks") == Some(track_id) && !key.is_empty() && key.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)))
}

async fn stream_location(
    http: &Http,
    value: &str,
    track_id: u64,
    token: &str,
) -> Result<String, ScError> {
    let mut url = Url::parse(value).map_err(|_| invalid("unexpected stream address"))?;
    for _ in 0..3 {
        if origin_for(url.as_str()) == Some(Origin::Sc) {
            return Ok(url.to_string());
        }
        if !expected_stream(&url, track_id) {
            return Err(invalid("unexpected stream address"));
        }
        let reply = authenticated(http, Method::GET, url.clone(), token).await?;
        if !is_redirect_status(reply.status()) {
            return Err(ScError::Http {
                status: reply.status().as_u16(),
            });
        }
        let location = reply
            .headers()
            .get(header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| invalid("missing stream redirect"))?;
        url = url
            .join(location)
            .map_err(|_| invalid("unexpected stream address"))?;
    }
    Err(invalid("too many stream redirects"))
}

async fn stream_with_order(
    app: &AppHandle,
    track_id: u64,
    generation: u64,
    order: &[&str],
) -> Result<String, ScError> {
    let path = format!("/tracks/soundcloud:tracks:{track_id}/streams");
    let streams = request(app, Method::GET, &path, generation).await?;
    let token = oauth::access(app, generation, None).await?;
    let http = app.state::<Http>();
    let mut last = invalid("no stream");
    for &key in order {
        if let Some(value) = streams.get(key).and_then(Value::as_str) {
            match stream_location(&http, value, track_id, &token).await {
                Ok(url) if app.state::<ScState>().session_generation() == generation => {
                    return Ok(url)
                }
                Ok(_) => return Err(ScError::SignedOut),
                Err(error) => last = error,
            }
        }
    }
    Err(last)
}

pub(super) async fn stream(
    app: &AppHandle,
    track_id: u64,
    generation: u64,
) -> Result<String, ScError> {
    stream_with_order(
        app,
        track_id,
        generation,
        &[
            "hls_aac_160_url",
            "hls_mp3_128_url",
            "http_mp3_128_url",
            "hls_opus_64_url",
        ],
    )
    .await
}

pub(super) async fn download_stream(
    app: &AppHandle,
    track_id: u64,
    generation: u64,
) -> Result<String, ScError> {
    stream_with_order(
        app,
        track_id,
        generation,
        &["http_mp3_128_url", "hls_mp3_128_url", "hls_aac_160_url"],
    )
    .await
}

#[cfg(test)]
mod tests;
