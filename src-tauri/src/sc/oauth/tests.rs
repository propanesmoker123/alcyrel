use super::*;
use std::net::SocketAddr;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[test]
fn opens_the_registered_authorization_flow() {
    let pkce = auth::new_pkce();
    let url = authorize_url("test-client", &pkce);
    assert_eq!(url.host_str(), Some("secure.soundcloud.com"));
    assert_eq!(url.path(), "/authorize");
    let params: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(params["client_id"], "test-client");
    assert_eq!(
        params["redirect_uri"],
        "http://127.0.0.1:8766/soundcloud/callback"
    );
    assert_eq!(params["response_type"], "code");
    assert_eq!(params["code_challenge"], pkce.challenge);
    assert_eq!(params["code_challenge_method"], "S256");
    assert_eq!(params["state"], pkce.nonce);
    assert!(!url.as_str().contains(&pkce.verifier));
}

async fn request(addr: SocketAddr, head: String) -> String {
    timeout(Duration::from_secs(3), async {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(head.as_bytes()).await.unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        response
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn loopback_validates_the_browser_reply_and_closes_after_one_code() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(receive_callback(listener, "fixture"));
    for (method, path, host) in [
        (
            "POST",
            "/soundcloud/callback?state=fixture&code=fixture-code",
            address.to_string(),
        ),
        (
            "GET",
            "/soundcloud/callback?state=other&code=fixture-code",
            address.to_string(),
        ),
        (
            "GET",
            "/soundcloud/callback?state=fixture&state=fixture&code=fixture-code",
            address.to_string(),
        ),
        (
            "GET",
            "/soundcloud/callback?state=fixture&code=fixture-code&error=access_denied",
            address.to_string(),
        ),
        ("GET", "/favicon.ico", address.to_string()),
        (
            "GET",
            "/soundcloud/callback?state=fixture&code=fixture-code",
            "unrelated.invalid".into(),
        ),
    ] {
        let response = request(
            address,
            format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        )
        .await;
        assert!(response.starts_with("HTTP/1.1 400"));
    }

    let response = request(address, format!("GET /soundcloud/callback?state=fixture&code=fixture-code HTTP/1.1\r\nHost: {address}\r\n\r\n")).await;
    assert!(response.starts_with("HTTP/1.1 200"));
    assert!(response.contains("Cache-Control: no-store"));
    assert!(response.contains("Referrer-Policy: no-referrer"));
    assert!(response.contains("nocturne://auth/return?service=sc"));
    assert!(!response.contains("fixture-code"));
    assert!(
        matches!(server.await.unwrap().unwrap(), Callback::Code(code) if code == "fixture-code")
    );
    assert!(TcpStream::connect(address).await.is_err());
}

#[test]
fn a_denied_callback_requires_the_same_state() {
    let url =
        Url::parse("http://127.0.0.1:8766/soundcloud/callback?state=fixture&error=access_denied")
            .unwrap();
    assert!(matches!(
        parse_callback(&url, "fixture"),
        Some(Callback::Denied)
    ));
    assert!(parse_callback(&url, "old-state").is_none());
    for invalid in [
        "http://127.0.0.1:8766/soundcloud/callback?state=fixture&error=",
        "http://127.0.0.1:8766/soundcloud/callback?state=fixture&error=%20",
        "http://127.0.0.1:8766/soundcloud/callback?state=fixture&error=bad%0aerr",
        &format!("http://127.0.0.1:8766/soundcloud/callback?state=fixture&error={}", "e".repeat(257)),
    ] {
        assert!(parse_callback(&Url::parse(invalid).unwrap(), "fixture").is_none(), "{invalid}");
    }
    assert!(parse_callback(
        &Url::parse("http://127.0.0.1:8766/soundcloud/callback?state=&code=abc").unwrap(),
        ""
    )
    .is_none());
}

#[tokio::test]
async fn dropping_the_callback_wait_closes_its_listener() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    assert!(timeout(
        Duration::from_millis(20),
        receive_callback(listener, "fixture")
    )
    .await
    .is_err());
    assert!(TcpListener::bind(address).await.is_ok());
}

#[test]
fn redirect_mode_supports_fixed_loopback_and_soundcloud_deep_links_only() {
    assert_eq!(
        RedirectMode::parse("http://127.0.0.1:8766/soundcloud/callback"),
        Some(RedirectMode::Loopback {
            port: 8766,
            path: "/soundcloud/callback".into(),
        })
    );
    assert_eq!(
        RedirectMode::parse("nocturne://auth/sc/callback"),
        Some(RedirectMode::DeepLink("nocturne://auth/sc/callback".into()))
    );
    assert_eq!(
        RedirectMode::parse("nocturne://auth/soundcloud/callback"),
        Some(RedirectMode::DeepLink(
            "nocturne://auth/soundcloud/callback".into()
        ))
    );
    assert_eq!(
        RedirectMode::parse("NOCTURNE://AUTH/sc/callback"),
        Some(RedirectMode::DeepLink("nocturne://auth/sc/callback".into()))
    );
    for invalid in [
        "http://127.0.0.1/soundcloud/callback",
        "http://127.0.0.1:0/soundcloud/callback",
        "http://localhost:8766/soundcloud/callback",
        "nocturne://auth/vk/callback",
        "https://127.0.0.1:8766/soundcloud/callback",
    ] {
        assert_eq!(RedirectMode::parse(invalid), None, "{invalid}");
    }
}

#[tokio::test]
async fn denied_loopback_renders_cancelled_page_and_returns_to_nocturne() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(receive_callback(listener, "fixture"));
    let response = request(
        address,
        format!(
            "GET /soundcloud/callback?state=fixture&error=access_denied HTTP/1.1\r\nHost: {address}\r\n\r\n"
        ),
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 200"));
    assert!(response.contains("Вход в SoundCloud отменён"));
    assert!(!response.contains("завершён"));
    assert!(response.contains("nocturne://auth/return?service=sc"));
    assert!(matches!(server.await.unwrap().unwrap(), Callback::Denied));
}

#[tokio::test]
async fn cancel_and_wait_releases_fixed_port_listener_before_rebind() {
    let session = std::sync::Arc::new(BrowserSession::new());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (cancel_tx, cancelled) = oneshot::channel();
    let (release_guard, released) = oauth_loopback::release_channel();
    session.set_pending(Pending {
        state: "sc-attempt-1".into(),
        cancel: cancel_tx,
        released,
    });

    let waiter_task = tokio::spawn({
        let session = std::sync::Arc::clone(&session);
        async move {
            let _release = release_guard;
            tokio::select! {
                biased;
                _ = cancelled => {}
                _ = receive_callback(listener, "sc-attempt-1") => {}
            }
            let _ = session.take_if_current("sc-attempt-1");
            drop(_release);
        }
    });

    // Hold an active idle browser preconnect socket open while cancelling.
    let _idle_client = TcpStream::connect(addr).await.unwrap();
    tokio::task::yield_now().await;
    timeout(Duration::from_secs(1), session.cancel_and_wait())
        .await
        .expect("cancel_and_wait must complete promptly");
    assert!(!session.active());
    assert!(session.active_releasing().is_none());
    let rebound = TcpListener::bind(addr)
        .await
        .expect("same fixed port must be immediately rebindable after cancel_and_wait");
    drop(rebound);
    waiter_task.await.unwrap();
}
