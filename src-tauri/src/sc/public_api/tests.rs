use super::*;
use serde_json::json;

#[test]
fn only_supported_paths_can_receive_the_oauth_header() {
    assert!(request_url(
        &Method::GET,
        "/me/likes/tracks?linked_partitioning=true&limit=50"
    )
    .is_ok());
    assert!(request_url(&Method::POST, "/likes/tracks/soundcloud:tracks:101").is_ok());
    assert!(request_url(
        &Method::GET,
        "/users/soundcloud%3Ausers%3A7/followings?cursor=next"
    )
    .is_ok());
    for path in [
        "//evil.invalid/me",
        "/me?oauth_token=given",
        "/me/../resolve",
        "/resolve?url=https://example.invalid",
        "/tracks/soundcloud:tracks:1%2fstreams",
        "/me#test",
    ] {
        assert!(request_url(&Method::GET, path).is_err(), "{path}");
    }
    assert!(request_url(&Method::POST, "/tracks").is_err());
}

#[test]
fn normalizes_urns_and_drops_credentials_from_pagination_links() {
    let mut value = json!({
        "collection": [{ "urn": "soundcloud:tracks:42", "user": { "urn": "soundcloud:users:17" } }],
        "next_href": "https://api.soundcloud.com/me/likes/tracks?cursor=next&oauth_token=secret",
        "future_href": "https://api.soundcloud.com/me/feed?access_token=secret&cursor=future"
    });
    normalize(&mut value);
    assert_eq!(value["collection"][0]["id"], 42);
    assert_eq!(value["collection"][0]["user"]["id"], 17);
    assert_eq!(
        value["next_href"],
        "https://api.soundcloud.com/me/likes/tracks?cursor=next"
    );
    assert_eq!(
        value["future_href"],
        "https://api.soundcloud.com/me/feed?cursor=future"
    );
}

#[test]
fn an_authenticated_stream_redirect_stays_on_the_same_tracks_endpoint() {
    let path = "/tracks/soundcloud:tracks:123/streams/opaque/";
    assert!(expected_stream(
        &Url::parse(&format!("{API}{path}")).unwrap(),
        123
    ));
    assert!(!expected_stream(
        &Url::parse(&format!("https://example.invalid{path}")).unwrap(),
        123
    ));
    assert!(!expected_stream(
        &Url::parse(&format!("{API}{path}")).unwrap(),
        456
    ));
    assert!(!expected_stream(
        &Url::parse(&format!("{API}/tracks/soundcloud:tracks:123/preview")).unwrap(),
        123
    ));
}
