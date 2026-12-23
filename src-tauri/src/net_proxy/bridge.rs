//! HTTP/1 proxy for the isolated WebViews. One ordinary request or one CONNECT tunnel per socket.

use std::io;
use std::net::IpAddr;
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::{lookup_host, TcpStream};
use tokio::time::timeout;
use tokio_rustls::{rustls, TlsConnector};

use super::{bridge_target, NetworkProxy, ServiceProxyTarget, Upstream};

const HEADER_LIMIT: u64 = 64 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(12);

trait Duplex: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Duplex for T {}
type Channel = BufReader<Box<dyn Duplex>>;

#[derive(Debug)]
enum Failure {
    Invalid,
    Forbidden,
    Gateway,
    Timeout,
}

impl From<io::Error> for Failure {
    fn from(_: io::Error) -> Self {
        Self::Gateway
    }
}

impl From<tokio::time::error::Elapsed> for Failure {
    fn from(_: tokio::time::error::Elapsed) -> Self {
        Self::Timeout
    }
}

// Keep any early TLS data or HTTP body bytes in the original BufReader.
async fn read_head<R: AsyncRead + Unpin>(socket: &mut BufReader<R>) -> io::Result<Vec<u8>> {
    let mut limited = socket.take(HEADER_LIMIT);
    let mut buf = Vec::new();
    loop {
        let size = limited.read_until(b'\n', &mut buf).await?;
        if size < 2 || !buf.ends_with(b"\r\n") {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if size == 2 {
            return Ok(buf);
        }
    }
}

struct Destination {
    host: String,
    port: u16,
    service: ServiceProxyTarget,
}

struct PlainRequest {
    method: String,
    path: String,
    headers: Vec<u8>,
    length: u64,
}

fn authority(value: &str, default: Option<u16>) -> Result<(&str, u16), Failure> {
    let (host, port) = match value.rsplit_once(':') {
        Some((host, "443")) => (host, 443),
        Some((host, "80")) => (host, 80),
        Some(_) => return Err(Failure::Forbidden),
        None => (value, default.ok_or(Failure::Invalid)?),
    };
    if !host
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'))
    {
        return Err(Failure::Forbidden);
    }
    Ok((host, port))
}

fn parse_request(head: &[u8]) -> Result<(Destination, Option<PlainRequest>), Failure> {
    let mut storage = [httparse::EMPTY_HEADER; 100];
    let mut request = httparse::Request::new(&mut storage);
    if request.parse(head).ok() != Some(httparse::Status::Complete(head.len())) {
        return Err(Failure::Invalid);
    }
    let method = request.method.ok_or(Failure::Invalid)?;
    let target = request.path.ok_or(Failure::Invalid)?;
    let tunnel = method == "CONNECT";
    let (host, port, path) = if tunnel {
        let (host, port) = authority(target, None)?;
        (host, port, String::new())
    } else {
        let (scheme, rest) = target.split_once("://").ok_or(Failure::Invalid)?;
        if !scheme.eq_ignore_ascii_case("http") || rest.contains(['#', '\\']) {
            return Err(Failure::Forbidden);
        }
        let (name, path) = rest.split_at(rest.find(['/', '?']).unwrap_or(rest.len()));
        let (host, port) = authority(name, Some(80))?;
        let path = if path.starts_with('/') {
            path.to_owned()
        } else {
            format!("/{path}")
        };
        (host, port, path)
    };
    let host = host.to_ascii_lowercase();
    let service = bridge_target(&host).ok_or(Failure::Forbidden)?;
    let destination = Destination { host, port, service };
    let mut saw_host = false;
    let mut length = None;
    let mut headers = Vec::new();
    let connection_flags = request
        .headers
        .iter()
        .filter(|h| h.name.eq_ignore_ascii_case("connection") || h.name.eq_ignore_ascii_case("proxy-connection"))
        .flat_map(|h| h.value.split(|&c| c == b','))
        .map(<[u8]>::trim_ascii)
        .collect::<Vec<_>>();
    for header in request.headers {
        let name = header.name.to_ascii_lowercase();
        match name.as_str() {
            "host" => {
                let raw = std::str::from_utf8(header.value).map_err(|_| Failure::Invalid)?;
                let (name, value) = authority(raw, Some(if tunnel { port } else { 80 }))?;
                if saw_host || !name.eq_ignore_ascii_case(&destination.host) || value != port {
                    return Err(Failure::Forbidden);
                }
                saw_host = true;
            }
            "content-length" => {
                if length.is_some() || !header.value.iter().all(u8::is_ascii_digit) {
                    return Err(Failure::Invalid);
                }
                let raw = std::str::from_utf8(header.value).map_err(|_| Failure::Invalid)?;
                length = Some(raw.parse::<u64>().map_err(|_| Failure::Invalid)?);
            }
            // Only a single, explicitly framed request may reach the forward proxy.
            "transfer-encoding" | "expect" | "upgrade" => return Err(Failure::Invalid),
            "connection" | "keep-alive" | "te" | "trailer" => {}
            _ if name.starts_with("proxy-") || tunnel => {}
            _ if connection_flags
                .iter()
                .any(|flag| flag.eq_ignore_ascii_case(name.as_bytes())) => {}
            _ => {
                headers.extend_from_slice(header.name.as_bytes());
                headers.extend_from_slice(b": ");
                headers.extend_from_slice(header.value);
                headers.extend_from_slice(b"\r\n");
            }
        }
    }
    if !saw_host || (tunnel && length.unwrap_or_default() != 0) {
        return Err(Failure::Invalid);
    }
    if tunnel {
        return Ok((destination, None));
    }
    if let Some(size) = length {
        headers.extend_from_slice(format!("Content-Length: {size}\r\n").as_bytes());
    }
    Ok((
        destination,
        Some(PlainRequest {
            method: method.to_owned(),
            path,
            headers,
            length: length.unwrap_or_default(),
        }),
    ))
}

fn public_address(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => {
            !v4.is_loopback()
                && !v4.is_unspecified()
                && !v4.is_private()
                && !v4.is_link_local()
                && !v4.is_multicast()
                && !v4.is_broadcast()
                && v4.octets()[0] != 0
                && !matches!(v4.octets(), [100, 64..=127, _, _])
        }
        IpAddr::V6(v6) => {
            !v6.is_loopback()
                && !v6.is_unspecified()
                && !v6.is_unique_local()
                && !v6.is_unicast_link_local()
                && !v6.is_multicast()
        }
    }
}

async fn direct(dest: &Destination) -> Result<TcpStream, Failure> {
    // Pin the checked DNS results. No second resolution between validation and connect.
    let addresses: Vec<_> = lookup_host((dest.host.as_str(), dest.port)).await?.collect();
    if addresses.iter().any(|addr| !public_address(addr.ip())) {
        return Err(Failure::Forbidden);
    }
    Ok(TcpStream::connect(&addresses[..]).await?)
}

fn tls_connector() -> Result<&'static TlsConnector, Failure> {
    static TLS: LazyLock<Option<TlsConnector>> = LazyLock::new(|| {
        // Use the same provider as reqwest, regardless of features enabled by other dependencies.
        #[expect(deprecated, reason = "rustls 0.23.48 marks its ring provider as non-PQ")]
        let provider = rustls::crypto::ring::default_provider();
        let roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let config = rustls::ClientConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .ok()?
            .with_root_certificates(roots)
            .with_no_client_auth();
        Some(TlsConnector::from(Arc::new(config)))
    });
    TLS.as_ref().ok_or(Failure::Gateway)
}

async fn open_proxy(proxy: &Upstream) -> Result<Channel, Failure> {
    let socket = TcpStream::connect((proxy.host.as_str(), proxy.port)).await?;
    let stream: Box<dyn Duplex> = match proxy.scheme.as_str() {
        "https" => {
            let identity = rustls::pki_types::ServerName::try_from(proxy.host.clone()).map_err(|_| Failure::Gateway)?;
            Box::new(tls_connector()?.connect(identity, socket).await?)
        }
        "http" | "socks5h" | "socks5" => Box::new(socket),
        _ => return Err(Failure::Gateway),
    };
    Ok(BufReader::new(stream))
}

// SOCKS5 always carries the platform domain (ATYP=3). Only the proxy endpoint is resolved locally.
async fn socks_connect(socket: &mut Channel, proxy: &Upstream, dest: &Destination) -> Result<(), Failure> {
    let method = if proxy.auth.is_some() { 2 } else { 0 };
    socket.write_all(&[5, 1, method]).await?;
    let mut reply = [0; 2];
    socket.read_exact(&mut reply).await?;
    if reply != [5, method] {
        return Err(Failure::Gateway);
    }
    if let Some((user, password)) = &proxy.auth {
        let mut credentials = vec![1];
        for field in [user, password] {
            let len = u8::try_from(field.len()).map_err(|_| Failure::Gateway)?;
            if len == 0 {
                return Err(Failure::Gateway);
            }
            credentials.push(len);
            credentials.extend_from_slice(field.as_bytes());
        }
        socket.write_all(&credentials).await?;
        socket.read_exact(&mut reply).await?;
        if reply != [1, 0] {
            return Err(Failure::Gateway);
        }
    }
    let len = u8::try_from(dest.host.len()).map_err(|_| Failure::Gateway)?;
    let mut connect = vec![5, 1, 0, 3, len];
    connect.extend_from_slice(dest.host.as_bytes());
    connect.extend_from_slice(&dest.port.to_be_bytes());
    socket.write_all(&connect).await?;
    let mut result = [0; 4];
    socket.read_exact(&mut result).await?;
    let address_len = match result {
        [5, 0, 0, 1] => 4,
        [5, 0, 0, 3] => usize::from(socket.read_u8().await?),
        [5, 0, 0, 4] => 16,
        _ => return Err(Failure::Gateway),
    };
    let mut bound = [0; 257];
    socket.read_exact(&mut bound[..address_len + 2]).await?;
    Ok(())
}

fn auth_header(proxy: Option<&Upstream>) -> String {
    if let Some((user, pass)) = proxy.and_then(|p| p.auth.as_ref()) {
        let encoded = STANDARD.encode(format!("{user}:{pass}"));
        return format!("Proxy-Authorization: Basic {encoded}\r\n");
    }
    String::new()
}

async fn response_head(socket: &mut Channel) -> Result<(u16, Vec<u8>), Failure> {
    loop {
        let head = read_head(socket).await?;
        let mut storage = [httparse::EMPTY_HEADER; 100];
        let mut response = httparse::Response::new(&mut storage);
        if response.parse(&head).ok() != Some(httparse::Status::Complete(head.len())) {
            return Err(Failure::Gateway);
        }
        match response.code {
            Some(101 | 407) | None => return Err(Failure::Gateway),
            Some(100..=199) => continue,
            Some(status) => return Ok((status, head)),
        }
    }
}

async fn open(dest: &Destination, proxy: Option<&Upstream>, tunnel: bool) -> Result<Channel, Failure> {
    let Some(proxy) = proxy else {
        return Ok(BufReader::new(Box::new(direct(dest).await?)));
    };
    let mut socket = open_proxy(proxy).await?;
    if matches!(proxy.scheme.as_str(), "socks5" | "socks5h") {
        socks_connect(&mut socket, proxy, dest).await?;
    } else if tunnel {
        let name = format!("{}:{}", dest.host, dest.port);
        let auth = auth_header(Some(proxy));
        let request = format!("CONNECT {name} HTTP/1.1\r\nHost: {name}\r\n{auth}\r\n");
        socket.write_all(request.as_bytes()).await?;
        socket.flush().await?;
        let (status, _) = response_head(&mut socket).await?;
        if !(200..300).contains(&status) {
            return Err(Failure::Gateway);
        }
    }
    Ok(socket)
}

async fn forward(
    client: &mut BufReader<TcpStream>,
    remote: &mut Channel,
    dest: &Destination,
    proxy: Option<&Upstream>,
    request: PlainRequest,
) -> Result<Vec<u8>, Failure> {
    let http_proxy = proxy.filter(|proxy| matches!(proxy.scheme.as_str(), "http" | "https"));
    let authority = if dest.port == 80 {
        dest.host.clone()
    } else {
        format!("{}:{}", dest.host, dest.port)
    };
    let prefix = if http_proxy.is_some() {
        format!("http://{authority}")
    } else {
        String::new()
    };
    let auth = auth_header(http_proxy);
    let target = format!(
        "{} {prefix}{} HTTP/1.1\r\nHost: {authority}\r\n{auth}",
        request.method, request.path
    );
    remote.write_all(target.as_bytes()).await?;
    remote.write_all(&request.headers).await?;
    remote.write_all(b"Connection: close\r\n\r\n").await?;
    if tokio::io::copy(&mut client.take(request.length), remote).await? != request.length {
        return Err(Failure::Invalid);
    }
    remote.flush().await?;
    let (_, head) = response_head(remote).await?;
    Ok(head)
}

async fn relay(
    client: &mut BufReader<TcpStream>,
    route: impl FnOnce(ServiceProxyTarget) -> Result<Option<Upstream>, ()>,
) -> Result<(), Failure> {
    let head = timeout(CONNECT_TIMEOUT, read_head(client))
        .await?
        .map_err(|_| Failure::Invalid)?;
    let (dest, request) = parse_request(&head)?;
    let proxy = route(dest.service).map_err(|_| Failure::Gateway)?;
    let mut remote = timeout(CONNECT_TIMEOUT, open(&dest, proxy.as_ref(), request.is_none())).await??;
    if let Some(request) = request {
        let head = timeout(
            Duration::from_secs(60),
            forward(client, &mut remote, &dest, proxy.as_ref(), request),
        )
        .await??;
        if client.write_all(&head).await.is_ok() {
            let _ = timeout(Duration::from_secs(120), tokio::io::copy(&mut remote, client)).await;
        }
    } else if client
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await
        .is_ok()
    {
        let _ = tokio::io::copy_bidirectional(client, &mut remote).await;
    }
    Ok(())
}

async fn serve_with(stream: TcpStream, route: impl FnOnce(ServiceProxyTarget) -> Result<Option<Upstream>, ()>) {
    let mut client = BufReader::new(stream);
    if let Err(error) = relay(&mut client, route).await {
        let status = match error {
            Failure::Invalid => "400 Bad Request",
            Failure::Forbidden => "403 Forbidden",
            Failure::Gateway => "502 Bad Gateway",
            Failure::Timeout => "504 Gateway Timeout",
        };
        let response = format!("HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        let _ = client.write_all(response.as_bytes()).await;
    }
}

pub(super) async fn serve(
    stream: TcpStream,
    network: NetworkProxy,
    mut changes: tokio::sync::watch::Receiver<super::Services<u64>>,
) {
    // Keep an unrelated service's long-lived media or WSS connection intact on save.
    let start = changes.borrow_and_update().clone();
    let target = OnceLock::new();
    let serving = serve_with(stream, |service| {
        let _ = target.set(service);
        network.upstream(service)
    });
    tokio::select! {
        _ = serving => (),
        _ = changes.wait_for(|now| target.get().is_some_and(|&s| now.get(s) != start.get(s))) => (),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    const CONNECT: &[u8] = b"CONNECT open.spotify.com:443 HTTP/1.1\r\nHost: open.spotify.com:443\r\n\r\n";

    async fn pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        (client, listener.accept().await.unwrap().0)
    }

    async fn exchange(
        request: &[u8],
        route: impl FnOnce(ServiceProxyTarget) -> Result<Option<Upstream>, ()>,
    ) -> String {
        let (mut client, socket) = pair().await;
        let client_io = async {
            client.write_all(request).await.unwrap();
            client.shutdown().await.unwrap();
            let mut answer = String::new();
            client.read_to_string(&mut answer).await.unwrap();
            answer
        };
        timeout(Duration::from_secs(5), async {
            tokio::join!(client_io, serve_with(socket, route)).0
        })
        .await
        .unwrap()
    }

    async fn proxy(scheme: &str) -> (TcpListener, Upstream) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        (
            listener,
            Upstream {
                scheme: scheme.into(),
                host: "127.0.0.1".into(),
                port,
                auth: Some(("user".into(), "pass".into())),
            },
        )
    }

    #[tokio::test]
    async fn denies_non_service_and_local_targets_before_opening_a_route() {
        for host in [
            "localhost",
            "ytstream.localhost",
            "127.0.0.1",
            "127.11.22.33",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.10.1",
            "169.254.169.254",
            "[::1]",
            "[::ffff:127.0.0.1]",
            "outside.invalid",
            "spotify.com.outside.invalid",
            "localhost@spotify.com",
        ] {
            for target in [format!("CONNECT {host}:443"), format!("GET http://{host}/")] {
                let raw = format!("{target} HTTP/1.1\r\nHost: {host}\r\n\r\n");
                let response = exchange(raw.as_bytes(), |_| panic!("unexpected route")).await;
                assert!(response.starts_with("HTTP/1.1 403 "), "{host}: {response}");
            }
        }
    }

    #[test]
    fn direct_connections_refuse_private_dns_results_including_mapped_ipv4() {
        for ip in [
            "127.0.0.2",
            "10.2.3.4",
            "172.31.0.1",
            "192.168.2.3",
            "169.254.1.2",
            "::1",
            "::ffff:192.168.2.2",
            "fe80::1",
            "fd00::1",
        ] {
            assert!(!public_address(ip.parse().unwrap()), "{ip}");
        }
        assert!(public_address("8.8.8.8".parse().unwrap()));
    }

    #[test]
    fn rejects_ambiguous_request_framing_and_authorities() {
        for raw in [
            "CONNECT open.spotify.com:25 HTTP/1.1\r\nHost: open.spotify.com:25",
            "GET http://spotify.com/ HTTP/1.1\r\nHost: localhost",
            "GET http://user@spotify.com/ HTTP/1.1\r\nHost: spotify.com",
            "GET http://spotify.com/ HTTP/1.1\r\nHost: spotify.com\r\nHost: spotify.com",
            "POST http://spotify.com/ HTTP/1.1\r\nHost: spotify.com\r\nContent-Length: 1\r\nContent-Length: 2",
            "POST http://spotify.com/ HTTP/1.1\r\nHost: spotify.com\r\nContent-Length: 1\r\nTransfer-Encoding: chunked",
        ] {
            assert!(parse_request(format!("{raw}\r\n\r\n").as_bytes()).is_err());
        }
    }

    #[tokio::test]
    async fn http_connect_authenticates_and_preserves_early_bytes_in_both_directions() {
        let (listener, upstream) = proxy("http").await;
        let mock = tokio::spawn(async move {
            let mut socket = BufReader::new(listener.accept().await.unwrap().0);
            let head = String::from_utf8(read_head(&mut socket).await.unwrap()).unwrap();
            assert!(head.starts_with("CONNECT open.spotify.com:443 HTTP/1.1\r\n"));
            assert!(head.contains("\r\nProxy-Authorization: Basic dXNlcjpwYXNz\r\n"));
            socket.write_all(b"HTTP/1.1 200 OK\r\n\r\nserver").await.unwrap();
            let mut ping = [0; 6];
            socket.read_exact(&mut ping).await.unwrap();
            assert_eq!(&ping, b"client");
        });
        let answer = exchange(&[CONNECT, b"client"].concat(), |_| Ok(Some(upstream))).await;
        mock.await.unwrap();
        assert!(answer.starts_with("HTTP/1.1 200 "));
        assert!(answer.ends_with("\r\n\r\nserver"));
    }

    #[tokio::test]
    async fn http_forwarding_strips_local_auth_and_ignores_pipelined_requests() {
        let (listener, upstream) = proxy("http").await;
        let mock = tokio::spawn(async move {
            let mut socket = BufReader::new(listener.accept().await.unwrap().0);
            let head = String::from_utf8(read_head(&mut socket).await.unwrap()).unwrap();
            assert!(head.starts_with("POST http://spotify.com/path?x=1 HTTP/1.1\r\n"));
            assert!(head.contains("\r\nProxy-Authorization: Basic dXNlcjpwYXNz\r\n"));
            assert!(!head.contains("untrusted"));
            let mut body = [0; 4];
            socket.read_exact(&mut body).await.unwrap();
            assert_eq!(&body, b"data");
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .await
                .unwrap();
            socket.shutdown().await.unwrap();
            let mut extra = Vec::new();
            socket.read_to_end(&mut extra).await.unwrap();
            assert!(extra.is_empty());
        });
        let raw = b"POST http://spotify.com/path?x=1 HTTP/1.1\r\nHost: spotify.com\r\nProxy-Authorization: untrusted\r\nContent-Length: 4\r\n\r\ndataGET http://localhost/ HTTP/1.1\r\n\r\n";
        let answer = exchange(raw, |_| Ok(Some(upstream))).await;
        mock.await.unwrap();
        assert!(answer.ends_with("\r\n\r\nok"));
    }

    #[tokio::test]
    async fn proxy_challenge_is_not_passed_to_webview() {
        for raw in [
            CONNECT,
            b"GET http://spotify.com/ HTTP/1.1\r\nHost: spotify.com\r\n\r\n",
        ] {
            let (listener, upstream) = proxy("http").await;
            let mock = tokio::spawn(async move {
                let mut socket = BufReader::new(listener.accept().await.unwrap().0);
                read_head(&mut socket).await.unwrap();
                socket
                    .write_all(
                        b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=test\r\n\r\n",
                    )
                    .await
                    .unwrap();
            });
            let response = exchange(raw, |_| Ok(Some(upstream))).await;
            mock.await.unwrap();
            assert!(response.starts_with("HTTP/1.1 502 "));
            assert!(!response.contains("Proxy-Authenticate"));
        }
    }

    #[tokio::test]
    async fn socks5_auth_and_remote_dns_then_tunnel() {
        let (listener, upstream) = proxy("socks5h").await;
        let mock = tokio::spawn(async move {
            let mut socket = listener.accept().await.unwrap().0;
            let mut greeting = [0; 3];
            socket.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [5, 1, 2]);
            socket.write_all(&[5, 2]).await.unwrap();
            let mut auth = [0; 11];
            socket.read_exact(&mut auth).await.unwrap();
            assert_eq!(&auth, b"\x01\x04user\x04pass");
            socket.write_all(&[1, 0]).await.unwrap();
            let mut req = [0; 23];
            socket.read_exact(&mut req).await.unwrap();
            assert_eq!(&req, b"\x05\x01\x00\x03\x10open.spotify.com\x01\xbb");
            socket.write_all(b"\x05\x00\x00\x03\x03abc\x00\x50hello").await.unwrap();
        });
        let answer = exchange(CONNECT, |_| Ok(Some(upstream))).await;
        mock.await.unwrap();
        assert!(answer.starts_with("HTTP/1.1 200 "));
        assert!(answer.ends_with("\r\n\r\nhello"));
    }

    #[tokio::test]
    async fn missing_proxy_credentials_do_not_fall_back_to_direct() {
        let answer = exchange(CONNECT, |_| Err(())).await;
        assert!(answer.starts_with("HTTP/1.1 502 "));
    }

    #[tokio::test]
    async fn https_proxy_refuses_plaintext_before_sending_auth() {
        let (listener, upstream) = proxy("https").await;
        let mock = tokio::spawn(async move {
            let mut socket = listener.accept().await.unwrap().0;
            let mut prefix = [0; 2];
            socket.read_exact(&mut prefix).await.unwrap();
            assert_eq!(prefix, [0x16, 0x03]); // TLS handshake
            socket.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await.unwrap();
        });
        let answer = exchange(CONNECT, |_| Ok(Some(upstream))).await;
        mock.await.unwrap();
        assert!(answer.starts_with("HTTP/1.1 502 "));
    }

    #[tokio::test]
    async fn socks5_no_auth_plain_http_sends_only_origin_form() {
        let (listener, mut upstream) = proxy("socks5h").await;
        upstream.auth = None;
        let mock = tokio::spawn(async move {
            let mut socket = BufReader::new(listener.accept().await.unwrap().0);
            let mut greeting = [0; 3];
            socket.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [5, 1, 0]);
            socket.write_all(&[5, 0]).await.unwrap();
            let mut req = [0; 23];
            socket.read_exact(&mut req).await.unwrap();
            assert_eq!(&req, b"\x05\x01\x00\x03\x10open.spotify.com\x00\x50");
            socket.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 80]).await.unwrap();
            let head = String::from_utf8(read_head(&mut socket).await.unwrap()).unwrap();
            assert!(head.starts_with("GET /list?x HTTP/1.1\r\nHost: open.spotify.com\r\n"));
            assert!(!head.to_ascii_lowercase().contains("proxy-authorization"));
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .await
                .unwrap();
        });
        let raw = b"GET http://open.spotify.com/list?x HTTP/1.1\r\nHost: open.spotify.com\r\nProxy-Authorization: untrusted\r\n\r\n";
        let answer = exchange(raw, |_| Ok(Some(upstream))).await;
        mock.await.unwrap();
        assert!(answer.ends_with("\r\n\r\nok"));
    }
}
