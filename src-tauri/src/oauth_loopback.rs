//! One-shot HTTP callbacks on the user's computer for browser OAuth sign-in.

use std::{
    io,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use futures_util::{stream::FuturesUnordered, StreamExt};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::watch,
    time::timeout,
};
use url::Url;

use crate::deep_link::AuthService;

/// Signals waiting callers (such as cancel or an immediately retried fixed-port login)
/// only after the owning task has dropped its `TcpListener` / `DeepLinkGuard`.
pub(crate) struct ReleaseGuard(watch::Sender<bool>);

impl Drop for ReleaseGuard {
    fn drop(&mut self) {
        self.0.send_replace(true);
    }
}

pub(crate) fn release_channel() -> (ReleaseGuard, watch::Receiver<bool>) {
    let (tx, rx) = watch::channel(false);
    (ReleaseGuard(tx), rx)
}

pub(crate) async fn wait_released(mut rx: watch::Receiver<bool>) {
    let _ = rx.wait_for(|&done| done).await;
}

const MAX_CONCURRENT_CONNS: usize = 16;
const MAX_HEAD_BYTES: usize = 32 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CallbackOutcome {
    Success,
    Cancelled,
    Failed,
}

pub(crate) struct ParsedCallback<T> {
    pub(crate) value: T,
    pub(crate) outcome: CallbackOutcome,
}

pub(crate) fn callback_url(head: &str, address: &str, path: &str) -> Option<Url> {
    let mut lines = head.split("\r\n");
    let mut request = lines.next()?.split_whitespace();
    if request.next()? != "GET" {
        return None;
    }
    let target = request.next()?;
    if !matches!(request.next()?, "HTTP/1.0" | "HTTP/1.1") || request.next().is_some() {
        return None;
    }
    let mut hosts = lines
        .filter_map(|line| line.split_once(':'))
        .filter(|(name, _)| name.eq_ignore_ascii_case("Host"));
    if hosts.next()?.1.trim() != address || hosts.next().is_some() {
        return None;
    }
    if target.split_once('?')?.0 != path || target.contains('#') {
        return None;
    }
    Url::parse(&format!("http://{address}{target}")).ok()
}

pub(crate) fn return_html(service: AuthService, outcome: CallbackOutcome) -> String {
    let return_url = service.return_url();
    let provider = service.display_name();
    let heading = match outcome {
        CallbackOutcome::Success => format!("Вход в {provider} завершён"),
        CallbackOutcome::Cancelled => format!("Вход в {provider} отменён"),
        CallbackOutcome::Failed => format!("Не удалось завершить вход в {provider}"),
    };
    format!(
        r#"<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="data:,">
<title>Возврат в Alcyrel</title>
<noscript><meta http-equiv="refresh" content="0;url={return_url}"></noscript>
<style>
:root{{color-scheme:dark}}
body{{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0d10;color:#f5f5f7;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}}
main{{max-width:420px;padding:32px;border-radius:18px;background:#18181c;border:1px solid rgba(255,255,255,.08);text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.45)}}
h1{{margin:0 0 8px;font-size:20px;font-weight:600}}
p{{margin:0 0 20px;color:#a1a1aa}}
a{{display:inline-block;padding:10px 20px;border-radius:10px;background:#fff;color:#0d0d10;font-weight:600;text-decoration:none}}
a:hover{{opacity:.9}}
</style>
</head>
<body>
<main>
<h1>{heading}</h1>
<p>Возвращаемся в Alcyrel. Если приложение не открылось автоматически, нажмите кнопку ниже — эту вкладку можно закрыть.</p>
<a href="{return_url}">Открыть Alcyrel</a>
</main>
<script>
window.location.href = "{return_url}";
setTimeout(function () {{ try {{ window.close(); }} catch (e) {{}} }}, 1500);
</script>
</body>
</html>"#
    )
}

async fn request_head(stream: &mut TcpStream) -> Option<String> {
    let mut received = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    while received.len() < MAX_HEAD_BYTES {
        let max_read = (MAX_HEAD_BYTES - received.len()).min(chunk.len());
        let count = stream.read(&mut chunk[..max_read]).await.ok()?;
        if count == 0 {
            break;
        }
        let prev_len = received.len();
        received.extend_from_slice(&chunk[..count]);
        let search_start = prev_len.saturating_sub(3);
        if let Some(rel) = received[search_start..]
            .windows(4)
            .position(|bytes| bytes == b"\r\n\r\n")
        {
            return String::from_utf8(received[..search_start + rel].to_vec()).ok();
        }
    }
    None
}

async fn handle_connection<T>(
    mut stream: TcpStream,
    service: AuthService,
    address: &str,
    parse: &(impl Fn(&str, &str) -> Option<ParsedCallback<T>> + ?Sized),
    invalid_message: &str,
    claimed: &AtomicBool,
) -> Option<T> {
    let parsed = timeout(Duration::from_secs(2), request_head(&mut stream))
        .await
        .ok()
        .flatten()
        .and_then(|head| parse(&head, address));
    let accepted = match parsed {
        Some(item) if !claimed.swap(true, Ordering::AcqRel) => Some(item),
        _ => None,
    };
    let response = if let Some(ref item) = accepted {
        let body = return_html(service, item.outcome);
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    } else {
        format!(
            "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{invalid_message}",
            invalid_message.len()
        )
    };
    let _ = timeout(
        Duration::from_secs(1),
        stream.write_all(response.as_bytes()),
    )
    .await;
    let _ = timeout(Duration::from_secs(1), stream.shutdown()).await;
    accepted.map(|item| item.value)
}

/// Owns the listener until the first recognized response or until the caller cancels the wait.
/// Handles connections concurrently (bounded) so idle browser preconnect sockets never stall the callback.
pub(crate) async fn receive<T>(
    listener: TcpListener,
    service: AuthService,
    parse: impl Fn(&str, &str) -> Option<ParsedCallback<T>>,
    invalid_message: &str,
) -> io::Result<T> {
    let address = listener.local_addr()?.to_string();
    let claimed = AtomicBool::new(false);
    let mut active = FuturesUnordered::new();

    loop {
        tokio::select! {
            accepted = listener.accept(), if active.len() < MAX_CONCURRENT_CONNS => {
                let (stream, _) = accepted?;
                active.push(handle_connection(
                    stream,
                    service,
                    &address,
                    &parse,
                    invalid_message,
                    &claimed,
                ));
            }
            Some(done) = active.next(), if !active.is_empty() => {
                if let Some(value) = done {
                    return Ok(value);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn success_response_redirects_back_to_nocturne_without_leaking_secrets() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(receive(
            listener,
            AuthService::Vk,
            |head, address| {
                let url = callback_url(head, address, "/vk/callback")?;
                let code = url
                    .query_pairs()
                    .find(|(k, _)| k == "code")
                    .map(|(_, v)| v.into_owned())?;
                Some(ParsedCallback {
                    value: code,
                    outcome: CallbackOutcome::Success,
                })
            },
            "invalid",
        ));

        let mut stream = TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "GET /vk/callback?code=SECRET_CODE&state=SECRET_STATE HTTP/1.1\r\nHost: {addr}\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut resp = String::new();
        stream.read_to_string(&mut resp).await.unwrap();

        assert!(resp.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(resp.contains("Content-Type: text/html; charset=utf-8\r\n"));
        assert!(resp.contains("Cache-Control: no-store\r\n"));
        assert!(resp.contains("Referrer-Policy: no-referrer\r\n"));
        assert!(resp.contains("X-Content-Type-Options: nosniff\r\n"));
        assert!(resp.contains("Content-Security-Policy:"));
        assert!(resp.contains("nocturne://auth/return?service=vk"));
        assert!(resp.contains("Вход в VK завершён"));
        assert!(!resp.contains("SECRET_CODE"));
        assert!(!resp.contains("SECRET_STATE"));
        assert_eq!(server.await.unwrap().unwrap(), "SECRET_CODE");
    }

    #[tokio::test]
    async fn idle_preconnect_socket_does_not_stall_real_callback_and_large_cookies_work() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(receive(
            listener,
            AuthService::Spotify,
            |head, address| {
                let url = callback_url(head, address, "/spotify/callback")?;
                let code = url
                    .query_pairs()
                    .find(|(k, _)| k == "code")
                    .map(|(_, v)| v.into_owned())?;
                Some(ParsedCallback {
                    value: code,
                    outcome: CallbackOutcome::Success,
                })
            },
            "invalid",
        ));

        // Open an idle speculative preconnect socket and hold it open without sending bytes.
        let _idle_preconnect = TcpStream::connect(addr).await.unwrap();

        // Send a real callback with a >10 KiB localhost dev Cookie header on a second socket;
        // it must complete well under the 2-second idle socket timeout.
        let big_cookie = "a".repeat(10 * 1024);
        let result = timeout(Duration::from_millis(600), async {
            let mut stream = TcpStream::connect(addr).await.unwrap();
            let req = format!(
                "GET /spotify/callback?code=FAST_OK HTTP/1.1\r\nHost: {addr}\r\nCookie: dev={big_cookie}\r\n\r\n"
            );
            stream.write_all(req.as_bytes()).await.unwrap();
            let mut resp = String::new();
            stream.read_to_string(&mut resp).await.unwrap();
            resp
        })
        .await
        .expect("callback must not stall behind idle preconnect socket");

        assert!(result.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(result.contains("nocturne://auth/return?service=spotify"));
        assert_eq!(server.await.unwrap().unwrap(), "FAST_OK");
    }

    #[test]
    fn cancelled_and_failed_outcomes_do_not_claim_sign_in_succeeded() {
        let cancelled = return_html(AuthService::SoundCloud, CallbackOutcome::Cancelled);
        assert!(cancelled.contains("Вход в SoundCloud отменён"));
        assert!(!cancelled.contains("завершён"));
        assert!(cancelled.contains("nocturne://auth/return?service=sc"));

        let failed = return_html(AuthService::Vk, CallbackOutcome::Failed);
        assert!(failed.contains("Не удалось завершить вход в VK"));
        assert!(failed.contains("nocturne://auth/return?service=vk"));
    }

    #[tokio::test]
    async fn release_guard_notifies_all_waiters_and_resolves_immediately_after_drop() {
        let (guard, rx1) = release_channel();
        let rx2 = rx1.clone();
        let rx3 = rx1.clone();

        let w1 = tokio::spawn(wait_released(rx1));
        let w2 = tokio::spawn(wait_released(rx2));
        tokio::task::yield_now().await;
        assert!(!w1.is_finished());
        assert!(!w2.is_finished());

        drop(guard);
        timeout(Duration::from_millis(200), w1).await.unwrap().unwrap();
        timeout(Duration::from_millis(200), w2).await.unwrap().unwrap();
        // Waiting after drop resolves immediately without blocking.
        timeout(Duration::from_millis(200), wait_released(rx3))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn fixed_port_is_immediately_rebindable_after_completed_callback_response() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(receive(
            listener,
            AuthService::Vk,
            |head, address| {
                let url = callback_url(head, address, "/vk/callback")?;
                let err = url
                    .query_pairs()
                    .find(|(k, _)| k == "error")
                    .map(|(_, v)| v.into_owned())?;
                Some(ParsedCallback {
                    value: err,
                    outcome: CallbackOutcome::Cancelled,
                })
            },
            "invalid",
        ));

        let mut stream = TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "GET /vk/callback?error=access_denied&state=s1 HTTP/1.1\r\nHost: {addr}\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut resp = String::new();
        stream.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 200 OK\r\n"));
        assert_eq!(server.await.unwrap().unwrap(), "access_denied");

        // Rebind the exact same fixed port immediately while the prior client socket is still in scope.
        let rebound = TcpListener::bind(addr)
            .await
            .expect("fixed port must be rebindable immediately after callback completes");
        drop(rebound);
        drop(stream);
    }
}
