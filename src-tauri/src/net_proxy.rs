//! Per-service routing. Only the public policy and the active credential slot go to disk.
//! No request holds the routing lock over an await.
mod bridge;
mod storage;

use std::{
    collections::{HashMap, HashSet},
    net::TcpListener,
    sync::{Arc, Mutex, RwLock},
    time::{Duration, Instant},
};

use reqwest::{Client, Proxy};
use serde::{Deserialize, Serialize};
use tauri::Manager;
use tokio::sync::{watch, Semaphore};
use url::Url;

use crate::{http::Http, proxy::Origin as ServiceProxyTarget};
use ServiceProxyTarget::{Sc, Spotify, Vk, YouTube};

const TARGETS: [ServiceProxyTarget; 4] = [Vk, Sc, Spotify, YouTube];
const INVALID: &str = "Укажите адрес прокси со схемой, сервером и портом от 1 до 65535.";
const INVALID_AUTH: &str = "Проверьте логин и пароль прокси. Специальные символы нужно кодировать.";
const BRIDGE_ERROR: &str = "Не удалось запустить локальное подключение к прокси.";

fn key(service: ServiceProxyTarget) -> &'static str {
    match service {
        Vk => "vk",
        Sc => "sc",
        Spotify => "spotify",
        YouTube => "youtube",
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    #[default]
    System,
    Custom,
}

#[derive(Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
struct Services<T> {
    vk: T,
    sc: T,
    spotify: T,
    youtube: T,
}

impl<T> Services<T> {
    fn get(&self, service: ServiceProxyTarget) -> &T {
        match service {
            Vk => &self.vk,
            Sc => &self.sc,
            Spotify => &self.spotify,
            YouTube => &self.youtube,
        }
    }

    fn from_fn(mut f: impl FnMut(ServiceProxyTarget) -> T) -> Self {
        Self {
            vk: f(Vk),
            sc: f(Sc),
            spotify: f(Spotify),
            youtube: f(YouTube),
        }
    }
}

// This type is also sent to the trusted settings view. Never serialize it to a file or log.
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProxyConfig {
    mode: Mode,
    services: Services<bool>,
    url: String,
    overrides: Services<String>,
    #[serde(skip_deserializing)]
    restart_required: bool,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    load_error: Option<String>,
}

impl Default for ProxyConfig {
    fn default() -> Self {
        Self {
            mode: Mode::System,
            services: Services::from_fn(|s| s != Vk),
            url: String::new(),
            overrides: Services::default(),
            restart_required: false,
            load_error: None,
        }
    }
}

impl ProxyConfig {
    fn address(&self, service: ServiceProxyTarget) -> Option<&str> {
        if self.mode == Mode::System || !*self.services.get(service) {
            return None;
        }
        let value = self.overrides.get(service);
        Some(if value.is_empty() { &self.url } else { value })
    }

    fn validate(&self) -> Result<(), &'static str> {
        for value in std::iter::once(&self.url).chain(TARGETS.map(|s| self.overrides.get(s))) {
            if !value.is_empty() {
                parse_proxy(value)?;
            }
        }
        if TARGETS.into_iter().any(|s| self.address(s) == Some("")) {
            return Err("Укажите общий адрес или отдельный прокси для каждой выбранной площадки.");
        }
        Ok(())
    }

    /// Privacy-safe summary for diagnostics logs: mode + per-service schemes only, NEVER host/port/creds.
    pub(crate) fn diagnostic_summary(&self) -> String {
        let mut summary = if self.mode == Mode::System {
            "mode=system".to_string()
        } else {
            let parts: Vec<String> = TARGETS
                .into_iter()
                .filter_map(|s| {
                    let raw = self.address(s)?;
                    let scheme = if let Ok(upstream) = parse_proxy(raw) {
                        upstream.scheme
                    } else if raw.is_empty() {
                        "unset".into()
                    } else {
                        "invalid".into()
                    };
                    Some(format!("{}:{scheme}", key(s)))
                })
                .collect();
            format!("mode=custom services=[{}]", parts.join(","))
        };
        if self.load_error.is_some() {
            summary.push_str(" load_error=true");
        }
        summary
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct Upstream {
    scheme: String,
    host: String,
    port: u16,
    auth: Option<(String, String)>,
}

fn credential(raw: &str) -> Result<String, &'static str> {
    if raw.as_bytes().iter().enumerate().any(|(i, b)| {
        *b == b'%'
            && !raw
                .as_bytes()
                .get(i + 1..i + 3)
                .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
    }) {
        return Err(INVALID_AUTH);
    }
    let decoded = urlencoding::decode(raw).map_err(|_| INVALID_AUTH)?;
    if decoded.is_empty() || decoded.chars().any(char::is_control) {
        return Err(INVALID_AUTH);
    }
    Ok(decoded.into_owned())
}

fn parse_proxy(value: &str) -> Result<Upstream, &'static str> {
    if value.contains('\\') || value.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(INVALID);
    }
    if value.encode_utf16().count() > 1280 {
        return Err("Адрес слишком длинный для хранилища учётных данных Windows.");
    }
    let (scheme, tail) = value.split_once("://").ok_or(INVALID)?;
    let scheme = match scheme.to_ascii_lowercase().as_str() {
        "http" => "http",
        "https" => "https",
        // DNS for target domains must be performed by the SOCKS server.
        "socks5" | "socks5h" => "socks5h",
        _ => return Err(INVALID),
    };
    let authority = tail.strip_suffix('/').unwrap_or(tail);
    if authority.contains(['/', '?', '#']) {
        return Err(INVALID);
    }
    let (auth, server) = if let Some((info, server)) = authority.rsplit_once('@') {
        if info.contains('@') {
            return Err(INVALID_AUTH);
        }
        let (user, pass) = info.split_once(':').ok_or(INVALID_AUTH)?;
        let (user, pass) = (credential(user)?, credential(pass)?);
        if (scheme == "socks5h" && (user.len() > 255 || pass.len() > 255))
            || (scheme != "socks5h" && user.contains(':'))
        {
            return Err(INVALID_AUTH);
        }
        (Some((user, pass)), server)
    } else {
        (None, authority)
    };
    // URL parsers drop explicit default ports such as :80 and :443.
    let (host, raw_port) = server.rsplit_once(':').ok_or(INVALID)?;
    let port = raw_port.parse::<u16>().map_err(|_| INVALID)?;
    if port == 0 || !raw_port.bytes().all(|b| b.is_ascii_digit()) || host.is_empty() || host.contains('%') {
        return Err(INVALID);
    }
    let host = match url::Host::parse(host).map_err(|_| INVALID)? {
        url::Host::Domain(name) if valid_domain(name.trim_end_matches('.')) => name,
        url::Host::Domain(_) => return Err(INVALID),
        url::Host::Ipv4(addr) => addr.to_string(),
        url::Host::Ipv6(addr) => addr.to_string(),
    };
    Ok(Upstream {
        scheme: scheme.into(),
        host,
        port,
        auth,
    })
}

fn redact_proxy_url(proxy: &Upstream) -> String {
    let host = if proxy.host.contains(':') {
        format!("[{}]", proxy.host)
    } else {
        proxy.host.clone()
    };
    format!("{}://{host}:{}", proxy.scheme, proxy.port)
}

impl Upstream {
    fn proxy(&self) -> Result<Proxy, &'static str> {
        let mut address = redact_proxy_url(self);
        if let Some((user, pass)) = &self.auth {
            let info = format!("{}:{}@", urlencoding::encode(user), urlencoding::encode(pass));
            address.insert_str(self.scheme.len() + 3, &info);
        }
        Proxy::all(address).map_err(|_| INVALID)
    }
}

pub(crate) fn valid_domain(host: &str) -> bool {
    host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn under(host: &str, suffix: &str) -> bool {
    host == suffix || host.strip_suffix(suffix).is_some_and(|s| s.ends_with('.'))
}

fn service_for_host(host: &str) -> Option<ServiceProxyTarget> {
    let host = host.strip_suffix('.').unwrap_or(host);
    if !valid_domain(host) {
        return None;
    }
    if under(host, "soundcloud.com") {
        Some(Sc)
    } else if under(host, "spotify.com") || under(host, "spotify.net") {
        Some(Spotify)
    } else if ["youtube.com", "youtube-nocookie.com", "youtu.be", "gstatic.com"]
        .iter()
        .any(|s| under(host, s))
    {
        Some(YouTube)
    } else {
        crate::proxy::origin_for_host(host)
    }
}

// Extra destinations needed only by the interactive login, challenge and media WebViews.
fn bridge_target(host: &str) -> Option<ServiceProxyTarget> {
    let name = host.to_ascii_lowercase();
    let host = name.strip_suffix('.').unwrap_or(&name);
    if !valid_domain(host) {
        return None;
    }
    service_for_host(host).or_else(|| match host {
        "accounts.google.com"
        | "accounts.youtube.com"
        | "consent.google.com"
        | "consent.youtube.com"
        | "oauth2.googleapis.com"
        | "youtubei.googleapis.com"
        | "youtube.googleapis.com"
        | "jnn-pa.googleapis.com"
        | "www.googleapis.com"
        | "www.google.com"
        | "apis.google.com"
        | "ogs.google.com"
        | "play.google.com"
        | "fonts.googleapis.com"
        | "recaptcha.google.com"
        | "content-autofill.googleapis.com" => Some(YouTube),
        "appleid.apple.com"
        | "idmsa.apple.com"
        | "appleid.cdn-apple.com"
        | "facebook.com"
        | "www.facebook.com"
        | "m.facebook.com"
        | "mbasic.facebook.com"
        | "web.facebook.com"
        | "connect.facebook.net"
        | "static.xx.fbcdn.net"
        | "update.googleapis.com"
        | "dl.google.com" => Some(Spotify),
        "challenges.cloudflare.com" => Some(Sc),
        _ if under(host, "clients6.google.com") || under(host, "recaptcha.net") => Some(YouTube),
        _ if under(host, "widevine.com")
            || under(host, "spotifycdn.net")
            || under(host, "gvt1.com")
            || host.ends_with("-spotify-com.akamaized.net")
            || host.ends_with("-spotify.akamaized.net")
            || under(host, "spotify.akamaized.net") =>
        {
            Some(Spotify)
        }
        _ if ["datadome.co", "captcha-delivery.com", "arkoselabs.com", "funcaptcha.com"]
            .iter()
            .any(|s| under(host, s)) =>
        {
            Some(Sc)
        }
        _ => None,
    })
}

struct Clients {
    normal: Client,
    stream: Client,
}

enum Route<'a> {
    System,
    Direct,
    Upstream(&'a Upstream),
}

impl Clients {
    fn new(route: Route<'_>) -> Result<Self, &'static str> {
        let build = |stream: bool| -> Result<Client, &'static str> {
            let mut builder = Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(10))
                .read_timeout(Duration::from_secs(if stream { 25 } else { 20 }));
            if !stream {
                builder = builder.gzip(true).timeout(Duration::from_secs(120));
            }
            builder = match route {
                Route::System => builder,
                Route::Direct => builder.no_proxy(),
                Route::Upstream(endpoint) => builder.proxy(endpoint.proxy()?),
            };
            builder.build().map_err(|_| "Не удалось создать сетевой клиент.")
        };
        Ok(Self {
            normal: build(false)?,
            stream: build(true)?,
        })
    }
}

#[derive(Default)]
struct Routes(HashMap<ServiceProxyTarget, Arc<(Upstream, Clients)>>);

impl Routes {
    fn build(config: &ProxyConfig) -> Result<Self, &'static str> {
        config.validate()?;
        let mut routes = Self::default();
        for service in TARGETS {
            if let Some(value) = config.address(service) {
                let upstream = parse_proxy(value)?;
                let existing = routes.0.values().find(|pair| pair.0 == upstream).cloned();
                let pair = match existing {
                    Some(pair) => pair,
                    None => {
                        let clients = Clients::new(Route::Upstream(&upstream))?;
                        Arc::new((upstream, clients))
                    }
                };
                routes.0.insert(service, pair);
            }
        }
        Ok(routes)
    }
}

struct Bridge {
    port: u16,
    changes: watch::Sender<Services<u64>>,
}

struct Active {
    config: ProxyConfig,
    routes: Routes,
    bridge: Option<Bridge>,
    // A client pointed at our own rejecting bridge while custom credentials are unavailable.
    unavailable: Option<Clients>,
    webviews: HashSet<Option<u16>>,
    vk_webviews: HashSet<Option<u16>>,
}

impl Active {
    fn port(&self) -> Option<u16> {
        if self.config.mode == Mode::System {
            None
        } else {
            self.bridge.as_ref().map(|b| b.port)
        }
    }

    fn vk_port(&self) -> Option<u16> {
        if self.config.mode == Mode::Custom && self.config.services.vk {
            self.port()
        } else {
            None
        }
    }

    fn snapshot(&self) -> ProxyConfig {
        let mut config = self.config.clone();
        config.restart_required = self.webviews.iter().any(|port| *port != self.port())
            || self.vk_webviews.iter().any(|port| *port != self.vk_port());
        config
    }

    fn format_args(port: Option<u16>, existing: &str) -> Option<String> {
        match port {
            None if existing.is_empty() => None,
            None => Some(existing.to_owned()),
            Some(port) => Some(format!(
                "{}--proxy-server=http://127.0.0.1:{port} --proxy-bypass-list=<-loopback>;localhost;127.0.0.1;*.localhost",
                if existing.is_empty() { String::new() } else { format!("{existing} ") }
            )),
        }
    }

    fn webview_args(&mut self, existing: &str) -> Option<String> {
        let port = self.port();
        self.webviews.insert(port);
        Self::format_args(port, existing)
    }

    fn vk_webview_args(&mut self) -> Option<String> {
        let port = self.vk_port();
        self.vk_webviews.insert(port);
        Self::format_args(port, "")
    }
}

struct Inner {
    system: Clients,
    direct: Clients,
    active: RwLock<Active>,
    // Writing credentials and swapping the configuration are one serialized transaction.
    update: Mutex<()>,
}

#[derive(Clone)]
pub struct NetworkProxy(Arc<Inner>);

fn loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback()),
        Some(url::Host::Domain(host)) => under(host.trim_end_matches('.'), "localhost"),
        None => false,
    }
}

impl NetworkProxy {
    pub fn new() -> Self {
        Self(Arc::new(Inner {
            system: Clients::new(Route::System).expect("system HTTP client"),
            direct: Clients::new(Route::Direct).expect("direct HTTP client"),
            active: RwLock::new(Active {
                config: ProxyConfig::default(),
                routes: Routes::default(),
                bridge: None,
                unavailable: None,
                webviews: HashSet::new(),
                vk_webviews: HashSet::new(),
            }),
            update: Mutex::new(()),
        }))
    }

    fn active(&self) -> std::sync::RwLockReadGuard<'_, Active> {
        self.0.active.read().unwrap_or_else(|e| e.into_inner())
    }

    fn upstream(&self, service: ServiceProxyTarget) -> Result<Option<Upstream>, ()> {
        let state = self.active();
        if state.config.mode != Mode::Custom {
            return Err(());
        }
        if state.config.address(service).is_none() {
            return Ok(None);
        }
        state.routes.0.get(&service).map(|p| Some(p.0.clone())).ok_or(())
    }

    fn client(&self, url: &Url, stream: bool) -> Client {
        let state = self.active();
        let clients = if loopback(url) {
            &self.0.direct
        } else if state.config.mode == Mode::System {
            &self.0.system
        } else if let Some(target) = url.host_str().and_then(service_for_host) {
            match state.routes.0.get(&target) {
                Some(pair) => &pair.1,
                None if state.config.address(target).is_some() => state.unavailable.as_ref().expect("blocked route"),
                None => &self.0.direct,
            }
        } else {
            // Unrelated destinations (e.g. feedback and lyrics providers) retain system behavior.
            &self.0.system
        };
        if stream {
            clients.stream.clone()
        } else {
            clients.normal.clone()
        }
    }

    pub fn client_for_url(&self, url: &Url) -> Client {
        self.client(url, false)
    }

    pub fn stream_client_for_url(&self, url: &Url) -> Client {
        self.client(url, true)
    }

    fn listen(&self) -> Result<Bridge, &'static str> {
        let socket = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).map_err(|_| BRIDGE_ERROR)?;
        socket.set_nonblocking(true).map_err(|_| BRIDGE_ERROR)?;
        let port = socket.local_addr().map_err(|_| BRIDGE_ERROR)?.port();
        let (changes, mut rx) = watch::channel(Services::<u64>::default());
        let weak = Arc::downgrade(&self.0);
        tauri::async_runtime::spawn(async move {
            let Ok(listener) = tokio::net::TcpListener::from_std(socket) else {
                return;
            };
            let capacity = Arc::new(Semaphore::new(256));
            loop {
                tokio::select! {
                    update = rx.changed() => if update.is_err() { break },
                    result = listener.accept() => {
                        let Ok((stream, addr)) = result else {
                            tokio::time::sleep(Duration::from_millis(100)).await;
                            continue;
                        };
                        if !addr.ip().is_loopback() { continue; }
                        let Ok(permit) = capacity.clone().try_acquire_owned() else { continue };
                        let Some(inner) = weak.upgrade() else { break };
                        let signal = rx.clone();
                        tokio::spawn(async move {
                            let _permit = permit;
                            bridge::serve(stream, NetworkProxy(inner), signal).await;
                        });
                    }
                }
            }
        });
        Ok(Bridge { port, changes })
    }

    fn configure(
        &self,
        config: ProxyConfig,
        persist: impl FnOnce(&ProxyConfig) -> Result<(), &'static str>,
    ) -> Result<ProxyConfig, &'static str> {
        let _guard = self.0.update.lock().unwrap_or_else(|e| e.into_inner());
        let unavailable = config.mode == Mode::Custom && config.load_error.is_some();
        let routes = if unavailable {
            Routes::default()
        } else {
            Routes::build(&config)?
        };
        let needs_listener = config.mode == Mode::Custom && self.active().bridge.is_none();
        let listener = if needs_listener { Some(self.listen()?) } else { None };
        let blocker = if unavailable {
            // Fail closed on a missing Windows credential without locking the user out of Settings.
            let port = listener
                .as_ref()
                .map(|b| b.port)
                .or_else(|| self.active().port())
                .ok_or(BRIDGE_ERROR)?;
            Some(Clients::new(Route::Upstream(&Upstream {
                scheme: "http".into(),
                host: "127.0.0.1".into(),
                port,
                auth: None,
            }))?)
        } else {
            None
        };
        persist(&config)?;
        let mut state = self.0.active.write().unwrap_or_else(|e| e.into_inner());
        if let Some(bridge) = listener {
            state.bridge = Some(bridge);
        } else if config.mode == Mode::System {
            // Dropping the sender also stops the accept loop and outstanding CONNECT tunnels.
            state.bridge = None;
        } else if let Some(bridge) = &state.bridge {
            bridge.changes.send_if_modified(|versions| {
                let next = Services::from_fn(|s| {
                    let changed = config.address(s) != state.config.address(s);
                    versions.get(s).wrapping_add(u64::from(changed))
                });
                let changed = next != *versions;
                *versions = next;
                changed
            });
        }
        state.routes = routes;
        state.config = config;
        state.unavailable = blocker;
        Ok(state.snapshot())
    }

    pub(crate) fn initialize(&self, app: &tauri::AppHandle) -> Result<(), &'static str> {
        let directory = app
            .path()
            .app_local_data_dir()
            .map_err(|_| "Нет доступа к каталогу настроек.")?;
        self.configure(storage::load(&directory), |_| Ok(())).map(|_| ())
    }

    pub(crate) fn diagnostic_summary(&self) -> String {
        self.active().config.diagnostic_summary()
    }
}

pub(crate) fn browser_args(app: &tauri::AppHandle, existing: &str) -> Option<String> {
    let http = app.state::<Http>();
    let mut state = http.network.0.active.write().unwrap_or_else(|e| e.into_inner());
    state.webview_args(existing)
}

/// Only route the VK session WebView through a dedicated proxy profile when VK proxy is enabled,
/// so CIS users enabling proxy for Spotify/SoundCloud/YouTube keep their existing VK session intact.
pub(crate) fn vk_browser_args(app: &tauri::AppHandle) -> Option<String> {
    let http = app.state::<Http>();
    let mut state = http.network.0.active.write().unwrap_or_else(|e| e.into_inner());
    state.vk_webview_args()
}

pub(crate) fn service_window<'a>(
    app: &tauri::AppHandle,
    builder: tauri::WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle>,
) -> tauri::WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle> {
    match browser_args(app, "") {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    }
}

fn require_main(window: &tauri::Webview) -> Result<(), &'static str> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("Команда доступна только в главном окне.")
    }
}

#[tauri::command]
pub(crate) fn proxy_get_config(
    window: tauri::Webview,
    http: tauri::State<'_, Http>,
    routing_only: Option<bool>,
) -> Result<ProxyConfig, &'static str> {
    require_main(&window)?;
    let mut config = http.network.active().snapshot();
    if routing_only == Some(true) {
        config.url.clear();
        config.overrides = Services::default();
    }
    Ok(config)
}

#[tauri::command]
pub(crate) async fn proxy_set_config(
    window: tauri::Webview,
    http: tauri::State<'_, Http>,
    config: ProxyConfig,
) -> Result<ProxyConfig, &'static str> {
    require_main(&window)?;
    let dir = window
        .path()
        .app_local_data_dir()
        .map_err(|_| "Нет доступа к каталогу настроек.")?;
    let network = http.network.clone();
    let res = tokio::task::spawn_blocking(move || network.configure(config, |cfg| storage::save(&dir, cfg)))
        .await
        .map_err(|_| "Не удалось сохранить настройки прокси.")?;
    match &res {
        Ok(saved) => crate::journal::write("proxy", &format!("updated: {}", saved.diagnostic_summary())),
        Err(err) => crate::journal::write("proxy", &format!("save failed: {err}")),
    }
    res
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TestResult {
    service: &'static str,
    latency_ms: Option<u64>,
    error: Option<&'static str>,
}

async fn probe(target: ServiceProxyTarget, client: Client) -> TestResult {
    let url = match target {
        Vk => "https://vk.ru/",
        Sc => "https://soundcloud.com/",
        Spotify => "https://open.spotify.com/",
        YouTube => "https://www.youtube.com/generate_204",
    };
    let start = Instant::now();
    let result = tokio::time::timeout(
        Duration::from_secs(7),
        client
            .get(url)
            .header(reqwest::header::USER_AGENT, crate::http::DEFAULT_UA)
            .send(),
    )
    .await;
    let error = match result {
        Ok(Ok(response)) if response.status().is_success() || response.status().is_redirection() => None,
        Ok(Ok(response)) if response.status() == reqwest::StatusCode::PROXY_AUTHENTICATION_REQUIRED => {
            Some("Проверьте логин и пароль прокси.")
        }
        Ok(Ok(_)) => Some("Площадка отклонила запрос."),
        Err(_) => Some("Нет ответа за 7 секунд."),
        Ok(Err(_)) => Some("Не удалось подключиться. Проверьте адрес и данные входа."),
    };
    TestResult {
        service: key(target),
        latency_ms: error.is_none().then(|| start.elapsed().as_millis() as u64),
        error,
    }
}

#[tauri::command]
pub(crate) async fn proxy_test(window: tauri::Webview, config: ProxyConfig) -> Result<Vec<TestResult>, &'static str> {
    require_main(&window)?;
    let routes = Routes::build(&config)?;
    if routes.0.is_empty() {
        return Err("Выберите хотя бы одну площадку для проверки.");
    }
    let checks = TARGETS
        .into_iter()
        .filter_map(|s| routes.0.get(&s).map(|p| probe(s, p.1.normal.clone())));
    let results = futures_util::future::join_all(checks).await;
    let summary: Vec<String> = results
        .iter()
        .map(|r| match (r.latency_ms, r.error) {
            (Some(ms), None) => format!("{}={}ms", r.service, ms),
            (_, Some(err)) => format!("{}=err({})", r.service, err),
            _ => format!("{}=unknown", r.service),
        })
        .collect();
    crate::journal::write("proxy", &format!("test: {}", summary.join(" ")));
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::youtube::stream_server::{image_content_type, image_target};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn custom(endpoint: &str) -> ProxyConfig {
        ProxyConfig {
            mode: Mode::Custom,
            url: endpoint.into(),
            ..Default::default()
        }
    }

    #[test]
    fn parses_explicit_ports_and_decodes_credentials_without_exposing_them() {
        let proxy = parse_proxy("socks5://my%40name:a%3Ab%23c@[::1]:10808/").unwrap();
        assert_eq!(proxy.scheme, "socks5h");
        assert_eq!(proxy.host, "::1");
        assert_eq!(proxy.port, 10808);
        assert!(matches!(proxy.auth.as_ref(), Some((u,p)) if u == "my@name" && p == "a:b#c"));
        assert_eq!(redact_proxy_url(&proxy), "socks5h://[::1]:10808");
        for (input, expected) in [
            ("HTTP://host:80", "http://host:80"),
            ("https://login:password@proxy.local:443", "https://proxy.local:443"),
            ("socks5h://localhost:65535", "socks5h://localhost:65535"),
            ("socks5://127.0.0.1:1", "socks5h://127.0.0.1:1"),
        ] {
            let parsed = parse_proxy(input).unwrap();
            assert_eq!(redact_proxy_url(&parsed), expected);
            assert!(parsed.proxy().is_ok());
        }
    }

    #[test]
    fn malformed_addresses_never_escape_in_errors() {
        for input in [
            "",
            "http://",
            "ftp://host:1",
            "http://host",
            "http://host:0",
            "http://host:65536",
            "https://host:443/x",
            "http://host:1#",
            "http://host:1?query",
            "https://:443",
            "socks5://host:xx",
            "socks5://invalid host:80",
            "https://host:+12",
            "socks5://login:password@host:80\\other",
            "socks5://login:password@host:80/../",
            "https://login:password@host:443\r\n",
            "http://login@host:80",
            "http://:password@host:80",
            "https://login:p%0ass@host:80",
            "socks5://login:password%zz@host:80",
            "socks5://user:x@other@host:80",
            "http://host:123:456",
            "http://@host:80",
        ] {
            assert!(matches!(parse_proxy(input), Err(INVALID | INVALID_AUTH)));
        }
        assert!(parse_proxy(&format!("socks5://u:{}@host:1", "a".repeat(256))).is_err());
    }

    #[test]
    fn all_platforms_match_only_at_label_boundaries() {
        for (service, names) in [
            (Vk, "vk.ru vk.com vk.me vkuseraudio.ru vkuseraudio.net vkuseraudio.com vkuserphoto.ru vkuserphoto.net vkuserphoto.com userapi.com vk-cdn.net vk-cdn.me vkuser.net mycdn.me okcdn.ru"),
            (Sc, "soundcloud.com sndcdn.com soundcloud.cloud"),
            (Spotify, "spotify.com spotify.net scdn.co spotifycdn.com"),
            (YouTube, "youtube.com youtu.be googlevideo.com ytimg.com ggpht.com googleusercontent.com youtube-nocookie.com gstatic.com"),
        ] {
            for name in names.split_whitespace() {
                assert_eq!(service_for_host(name), Some(service));
                assert_eq!(service_for_host(&format!("cdn.{name}.")), Some(service));
                assert_eq!(bridge_target(&format!("WWW.{}", name.to_uppercase())), Some(service));
                assert_eq!(service_for_host(&format!("not{name}")), None);
                assert_eq!(bridge_target(&format!("{name}.example.org")), None);
            }
        }
        assert_eq!(bridge_target("accounts.google.com"), Some(YouTube));
        assert_eq!(bridge_target("widevine.com"), Some(Spotify));
        for host in [
            "localhost",
            "ytstream.localhost",
            "example.com",
            ".vk.com",
            "x..vk.com",
            "vk.com@evil.com",
            "127.0.0.1",
            "127.0.0.23",
            "[::1]",
            "::1",
            "10.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "192.168.1.1",
            "[fc00::1]",
        ] {
            assert_eq!(bridge_target(host), None);
        }
        for host in [
            "localhost",
            "ytstream.localhost",
            "127.0.0.1",
            "127.9.9.9",
            "[::1]",
            "[::ffff:127.0.0.1]",
        ] {
            assert!(loopback(&Url::parse(&format!("http://{host}/")).unwrap()));
        }
    }

    #[test]
    fn shared_addresses_reuse_pool_and_only_selected_services_require_an_endpoint() {
        let mut cfg = custom("socks5://localhost:8080");
        cfg.overrides.sc = "https://localhost:8443".into();
        let routes = Routes::build(&cfg).unwrap();
        assert_eq!(routes.0.len(), 3);
        assert!(!routes.0.contains_key(&Vk));
        assert!(Arc::ptr_eq(&routes.0[&YouTube], &routes.0[&Spotify]));
        assert!(!Arc::ptr_eq(&routes.0[&Sc], &routes.0[&Spotify]));
        cfg.url.clear();
        assert!(cfg.validate().is_err());
        cfg.services.spotify = false;
        cfg.services.youtube = false;
        assert!(cfg.validate().is_ok());
    }

    #[test]
    fn system_uses_no_extra_flags_and_restart_depends_on_existing_profiles() {
        let network = NetworkProxy::new();
        let autoplay = "--autoplay-policy=no-user-gesture-required";
        {
            let mut active = network.0.active.write().unwrap();
            assert!(active.bridge.is_none());
            assert!(active.webview_args("").is_none());
            assert_eq!(active.webview_args(autoplay).as_deref(), Some(autoplay));
        }
        let saved = network.configure(custom("http://localhost:80"), |_| Ok(())).unwrap();
        assert!(saved.restart_required);
        assert!(
            !network
                .configure(ProxyConfig::default(), |_| Ok(()))
                .unwrap()
                .restart_required
        );
        assert!(network.active().bridge.is_none());
    }

    #[test]
    fn new_custom_profiles_preserve_autoplay_and_hot_swaps_are_transactional() {
        let network = NetworkProxy::new();
        let first = network.configure(custom("socks5://a:b@host:91"), |_| Ok(())).unwrap();
        assert!(!first.restart_required);
        let port = network.active().port().unwrap();
        let args = network
            .0
            .active
            .write()
            .unwrap()
            .webview_args("--autoplay-policy=no-user-gesture-required")
            .unwrap();
        assert_eq!(args, format!("--autoplay-policy=no-user-gesture-required --proxy-server=http://127.0.0.1:{port} --proxy-bypass-list=<-loopback>;localhost;127.0.0.1;*.localhost"));
        assert!(network
            .configure(custom("http://localhost:77"), |_| Err("write failed"))
            .is_err());
        assert_eq!(network.upstream(Sc).unwrap().unwrap().port, 91);
        let mut updated = custom("socks5h://localhost:90");
        updated.services.sc = false;
        let result = network.configure(updated, |_| Ok(())).unwrap();
        assert!(network.upstream(Sc).unwrap().is_none());
        assert_eq!(network.upstream(Spotify).unwrap().unwrap().port, 90);
        assert_eq!(network.active().port(), Some(port));
        assert!(!result.restart_required);
        assert!(
            network
                .configure(ProxyConfig::default(), |_| Ok(()))
                .unwrap()
                .restart_required
        );
    }

    #[tokio::test]
    async fn missing_credentials_cannot_send_selected_requests_directly() {
        let network = NetworkProxy::new();
        let mut cfg = custom("");
        cfg.load_error = Some("missing".into());
        network.configure(cfg, |_| Ok(())).unwrap();
        assert!(network.upstream(Sc).is_err());
        assert!(network.upstream(Vk).unwrap().is_none());
        let target = Url::parse("http://api.soundcloud.com/").unwrap();
        let response = network
            .client_for_url(&target)
            .get(target)
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 502);
    }

    #[tokio::test]
    async fn http_client_and_stream_follow_overrides_and_new_settings() {
        async fn mock() -> (String, tokio::task::JoinHandle<String>) {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://user:p%40ss@{}", listener.local_addr().unwrap());
            let task = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") && head.len() < 4096 {
                    head.push(socket.read_u8().await.unwrap());
                }
                socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                    .await
                    .unwrap();
                String::from_utf8(head).unwrap()
            });
            (endpoint, task)
        }
        let network = NetworkProxy::new();
        let (first, call) = mock().await;
        network.configure(custom(&first), |_| Ok(())).unwrap();
        let url = Url::parse("http://i.ytimg.com/test").unwrap();
        let response = network
            .client_for_url(&url)
            .get(url.clone())
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .unwrap();
        assert_eq!(response.text().await.unwrap(), "ok");
        let head = call.await.unwrap();
        assert!(head.starts_with("GET http://i.ytimg.com/test HTTP/1.1"));
        assert!(head.contains("Basic dXNlcjpwQHNz"));
        let (second, call) = mock().await;
        let mut changed = custom(&first);
        changed.overrides.youtube = second;
        network.configure(changed, |_| Ok(())).unwrap();
        let response = network
            .stream_client_for_url(&url)
            .get(url)
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .unwrap();
        assert_eq!(response.text().await.unwrap(), "ok");
        assert!(call.await.unwrap().starts_with("GET http://i.ytimg.com/test HTTP/1.1"));
    }

    #[tokio::test]
    async fn bridge_reconnects_only_changed_services_and_stops_in_system_mode() {
        async fn connect(
            port: u16,
            host: &str,
            proxy: &tokio::net::TcpListener,
        ) -> (tokio::net::TcpStream, tokio::net::TcpStream) {
            let mut webview = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            let request = format!("CONNECT {host}:443 HTTP/1.1\r\nHost: {host}:443\r\n\r\n");
            webview.write_all(request.as_bytes()).await.unwrap();
            let (mut upstream, _) = proxy.accept().await.unwrap();
            let mut received = vec![0; request.len()];
            upstream.read_exact(&mut received).await.unwrap();
            assert_eq!(received, request.as_bytes());
            let response = b"HTTP/1.1 200 Connection Established\r\n\r\n";
            upstream.write_all(response).await.unwrap();
            let mut ack = vec![0; response.len()];
            webview.read_exact(&mut ack).await.unwrap();
            assert_eq!(ack, response);
            (webview, upstream)
        }

        tokio::time::timeout(Duration::from_secs(5), async {
            let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let network = NetworkProxy::new();
            let mut config = custom(&format!("http://{}", server.local_addr().unwrap()));
            network.configure(config.clone(), |_| Ok(())).unwrap();
            let port = network.active().port().unwrap();
            let (mut spotify, _sp_server) = connect(port, "open.spotify.com", &server).await;
            let (mut youtube, mut yt_server) = connect(port, "www.youtube.com", &server).await;
            config.services.spotify = false;
            network.configure(config, |_| Ok(())).unwrap();
            assert_eq!(spotify.read(&mut [0]).await.unwrap(), 0);
            yt_server.write_all(b"y").await.unwrap();
            assert_eq!(youtube.read_u8().await.unwrap(), b'y');
            network.configure(ProxyConfig::default(), |_| Ok(())).unwrap();
            assert!(network.active().bridge.is_none());
            assert_eq!(youtube.read(&mut [0]).await.unwrap(), 0);
        })
        .await
        .expect("bridge should promptly apply a new policy");
    }

    #[tokio::test]
    async fn reqwest_socks5_uses_domain_address_and_decoded_credentials() {
        let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let routes = Routes::build(&custom(&format!("socks5://u:p%40ss@{}", proxy.local_addr().unwrap()))).unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = proxy.accept().await.unwrap();
            assert_eq!(sock.read_u8().await.unwrap(), 5);
            let mut methods = vec![0; sock.read_u8().await.unwrap() as usize];
            sock.read_exact(&mut methods).await.unwrap();
            assert!(methods.contains(&2));
            sock.write_all(&[5, 2]).await.unwrap();
            let mut credentials = [0; 8];
            sock.read_exact(&mut credentials).await.unwrap();
            assert!(&credentials == b"\x01\x01u\x04p@ss");
            sock.write_all(&[1, 0]).await.unwrap();
            let mut start = [0; 4];
            sock.read_exact(&mut start).await.unwrap();
            assert_eq!(start, [5, 1, 0, 3]);
            let mut name = vec![0; sock.read_u8().await.unwrap() as usize];
            sock.read_exact(&mut name).await.unwrap();
            assert_eq!(name, b"i.ytimg.com");
            assert_eq!(sock.read_u16().await.unwrap(), 80);
            sock.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 1]).await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") && head.len() < 4096 {
                head.push(sock.read_u8().await.unwrap());
            }
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await
                .unwrap();
        });
        let result = routes.0[&YouTube]
            .1
            .normal
            .get("http://i.ytimg.com/test")
            .timeout(Duration::from_secs(4))
            .send()
            .await;
        assert!(result.unwrap().status().is_success());
        server.await.unwrap();
    }

    #[test]
    fn artwork_accepts_only_known_https_origins_and_image_mime_types() {
        let target = |url: &str| image_target(&format!("u={}", urlencoding::encode(url)));
        for (url, service) in [
            ("https://sun.userapi.com/test.jpg", Vk),
            ("https://i1.sndcdn.com/test.png", Sc),
            ("https://i.scdn.co/image/test", Spotify),
            ("https://i.ytimg.com/test", YouTube),
        ] {
            assert_eq!(target(url).unwrap().1, service);
        }
        for url in [
            "https://localhost/",
            "https://127.0.0.1/",
            "https://192.168.0.1/",
            "https://[::1]/",
            "http://i.ytimg.com/",
            "https://user:pass@i.ytimg.com/",
            "https://i.ytimg.com:443/",
            "https://i.ytimg.com.evil.example/",
            "https://127.0.0.1@i.ytimg.com/x",
        ] {
            assert!(target(url).is_none());
        }
        assert!(image_target("u=https://i.ytimg.com&u=https://localhost").is_none());
        assert_eq!(image_content_type("Image/WebP; x=y").as_deref(), Some("image/webp"));
        for mime in [
            "text/plain",
            "image/",
            "application/json",
            "text/html; image/jpeg",
            "image/x\r\ny",
        ] {
            assert!(image_content_type(mime).is_none());
        }
    }

    #[test]
    fn bridge_allowlist_covers_spotify_akamai_widevine_youtube_botguard_and_sc_challenges() {
        for host in [
            "audio-ak-spotify-com.akamaized.net",
            "audio4-ak-spotify-com.akamaized.net",
            "heads-ak-spotify-com.akamaized.net",
            "audio-akp-quic-spotify-com.akamaized.net",
            "edgedl.me.gvt1.com",
            "redirector.gvt1.com",
        ] {
            assert_eq!(bridge_target(host), Some(Spotify), "{host}");
        }
        for host in [
            "jnn-pa.googleapis.com",
            "scone-pa.clients6.google.com",
            "waa-pa.clients6.google.com",
            "consent.youtube.com",
            "ogs.google.com",
        ] {
            assert_eq!(bridge_target(host), Some(YouTube), "{host}");
        }
        for host in ["api.captcha-delivery.com", "challenges.cloudflare.com"] {
            assert_eq!(bridge_target(host), Some(Sc), "{host}");
        }
        for blocked in ["evil.akamaized.net", "random.cloudflare.com", "example.com"] {
            assert_eq!(bridge_target(blocked), None, "{blocked}");
        }
    }

    #[test]
    fn vk_session_keeps_default_profile_when_vk_proxy_is_disabled_in_custom_mode() {
        let mut active = Active {
            config: ProxyConfig::default(),
            routes: Routes::default(),
            bridge: None,
            unavailable: None,
            webviews: HashSet::new(),
            vk_webviews: HashSet::new(),
        };
        assert_eq!(active.vk_webview_args(), None);
        assert!(!active.snapshot().restart_required);

        // Enable Custom mode with default services (vk=false, sc/spotify/youtube=true).
        let (tx, _rx) = watch::channel(Services::<u64>::default());
        active.bridge = Some(Bridge { port: 41234, changes: tx });
        active.config.mode = Mode::Custom;
        assert_eq!(active.vk_webview_args(), None);
        assert!(!active.snapshot().restart_required);

        // Enabling VK proxy explicitly after vk-session was created in direct mode requires restart.
        active.config.services.vk = true;
        assert!(active.snapshot().restart_required);
        let args = active.vk_webview_args().expect("vk proxy args");
        assert!(args.contains("127.0.0.1:41234"));
    }

    #[test]
    fn diagnostic_summary_omits_hosts_ports_and_credentials() {
        let default_cfg = ProxyConfig::default();
        assert_eq!(default_cfg.diagnostic_summary(), "mode=system");

        let custom_cfg = ProxyConfig {
            mode: Mode::Custom,
            services: Services {
                vk: false,
                sc: true,
                spotify: false,
                youtube: true,
            },
            url: "socks5://alice:secretpass@198.51.100.7:10808".into(),
            overrides: Services {
                vk: String::new(),
                sc: String::new(),
                spotify: String::new(),
                youtube: "https://bob:pw123@proxy.internal:8443".into(),
            },
            restart_required: false,
            load_error: None,
        };
        let summary = custom_cfg.diagnostic_summary();
        assert_eq!(summary, "mode=custom services=[sc:socks5h,youtube:https]");
        for forbidden in ["alice", "secretpass", "198.51.100.7", "10808", "bob", "pw123", "proxy.internal", "8443"] {
            assert!(!summary.contains(forbidden), "leaked {forbidden} in {summary}");
        }

        let errored = ProxyConfig {
            load_error: Some("cred missing".into()),
            ..custom_cfg
        };
        assert!(errored.diagnostic_summary().contains("load_error=true"));
    }
}
