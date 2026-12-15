//! `Alcyrel Мост` browser extension bridge over Chrome Native Messaging + authenticated Windows Named Pipe.
//!
//! Security properties:
//! 1. Zero local HTTP server and zero `http://127.0.0.1/*` permissions in the extension: no local
//!    process or webpage can spoof a pairing page or steal cookies over HTTP.
//! 2. Chrome launches `Alcyrel.exe` directly via the HKCU Native Messaging host manifest
//!    (`com.nocturne.player`), pinned strictly to the published Chrome Web Store extension ID
//!    (`jlpjgmlhbphfaicpehpkeonpemkkdjih`).
//! 3. The headless Native Messaging host child process connects to the running main `Alcyrel.exe`
//!    instance over a per-user Windows Named Pipe with an Owner-only DACL (`D:(A;;GA;;;OW)`) and
//!    `reject_remote_clients(true)`.
//! 4. BOTH ends verify peer identity via `GetNamedPipeServerProcessId` / `GetNamedPipeClientProcessId`
//!    and `QueryFullProcessImageNameW` == canonical `current_exe()`, defeating local pipe squatting
//!    and preventing other local processes from connecting to the pipe.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State, Webview};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};

use crate::deep_link::AuthService;

pub const EV_PAIR_RESULT: &str = "extension:pair-result";
pub const EV_PAIR_STATE: &str = "extension:pair-state";

pub const NATIVE_HOST_NAME: &str = "com.nocturne.player";
pub const CHROME_WEB_STORE_EXTENSION_ID: &str = "jlpjgmlhbphfaicpehpkeonpemkkdjih";

const NATIVE_HOST_DIR_NAME: &str = "native-host";
const PAIR_TIMEOUT: Duration = Duration::from_secs(240);
const MAX_FRAME_BYTES: usize = 512 * 1024;
const ALLOWED_PLATFORMS: &[&str] = &["youtube", "vk", "spotify", "sc"];
const SYNC_KEYRING_SERVICE: &str = "Nocturne";
const SYNC_KEYRING_ACCOUNT: &str = "youtube-bridge-sync";

#[cfg(windows)]
const NATIVE_HOST_REGISTRY_KEYS: &[&str] = &[
    r"Software\Google\Chrome\NativeMessagingHosts\com.nocturne.player",
    r"Software\Microsoft\Edge\NativeMessagingHosts\com.nocturne.player",
    r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.nocturne.player",
    r"Software\Yandex\YandexBrowser\NativeMessagingHosts\com.nocturne.player",
    r"Software\Vivaldi\NativeMessagingHosts\com.nocturne.player",
    r"Software\Chromium\NativeMessagingHosts\com.nocturne.player",
];

#[cfg(test)]
const EXT_MANIFEST: &str = include_str!("../../extension/alcyrel-bridge/manifest.json");

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformPairOutcome {
    pub platform: String,
    /// `"connected"` | `"not-signed-in"` | `"error"`
    pub status: String,
    pub account_name: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairBatchResult {
    pub results: Vec<PlatformPairOutcome>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionBridgeStatus {
    pub pairing: bool,
    pub extension_online: bool,
    pub host_registered: bool,
    pub browser_confirmation: bool,
    pub extension_installed: bool,
    pub extension_disabled: bool,
    pub extension_outdated: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActivePairSnapshot {
    pair_id: u64,
    platforms: Vec<String>,
    already_connected: Vec<String>,
}

struct ActivePair {
    id: u64,
    platforms: Vec<String>,
    already_connected: Vec<String>,
    claimed: bool,
    cancel: Option<oneshot::Sender<()>>,
}

struct ConnectedClient {
    id: u64,
    tx: mpsc::UnboundedSender<Value>,
}

pub struct ExtensionBridgeState {
    next_id: AtomicU64,
    next_client_id: AtomicU64,
    active: Mutex<Option<ActivePair>>,
    clients: Mutex<Vec<ConnectedClient>>,
    submit_in_flight: AtomicBool,
    yt_sync_paired: AtomicBool,
    yt_needs_sync: AtomicBool,
    host_registered: AtomicBool,
}

struct SubmitGuard<'a>(&'a AtomicBool);

impl Drop for SubmitGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

impl ExtensionBridgeState {
    pub fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            next_client_id: AtomicU64::new(1),
            active: Mutex::new(None),
            clients: Mutex::new(Vec::new()),
            submit_in_flight: AtomicBool::new(false),
            yt_sync_paired: AtomicBool::new(false),
            yt_needs_sync: AtomicBool::new(false),
            host_registered: AtomicBool::new(false),
        }
    }

    fn try_begin_submit(&self) -> Option<SubmitGuard<'_>> {
        self.submit_in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| SubmitGuard(&self.submit_in_flight))
    }

    fn take_and_signal(slot: &mut Option<ActivePair>) -> Option<u64> {
        let mut prev = slot.take()?;
        if let Some(tx) = prev.cancel.take() {
            let _ = tx.send(());
        }
        Some(prev.id)
    }

    fn cancel_active(&self) -> Option<u64> {
        let mut g = self.active.lock().unwrap_or_else(|p| p.into_inner());
        Self::take_and_signal(&mut g)
    }

    fn clear_if_id(&self, id: u64) -> bool {
        let mut g = self.active.lock().unwrap_or_else(|p| p.into_inner());
        if g.as_ref().is_some_and(|a| a.id == id) {
            Self::take_and_signal(&mut g).is_some()
        } else {
            false
        }
    }

    fn cancel_unclaimed(&self, id: Option<u64>) -> bool {
        let mut g = self.active.lock().unwrap_or_else(|p| p.into_inner());
        let matches = g
            .as_ref()
            .is_some_and(|a| !a.claimed && id.is_none_or(|pid| a.id == pid));
        if matches {
            Self::take_and_signal(&mut g).is_some()
        } else {
            false
        }
    }

    fn handle_pair_cancel(&self, pair_id: Option<&Value>) -> bool {
        match pair_id {
            None | Some(Value::Null) => self.cancel_unclaimed(None),
            Some(v) => v
                .as_u64()
                .is_some_and(|pid| self.cancel_unclaimed(Some(pid))),
        }
    }

    fn claim_pair(&self, pair_id: Option<u64>) -> Result<Option<u64>, &'static str> {
        let mut g = self.active.lock().unwrap_or_else(|p| p.into_inner());
        match (pair_id, g.as_mut()) {
            (Some(pid), Some(active)) if active.id == pid => {
                if active.claimed {
                    return Err("Этот сеанс подключения уже завершён.");
                }
                active.claimed = true;
                if let Some(tx) = active.cancel.take() {
                    let _ = tx.send(());
                }
                Ok(Some(pid))
            }
            (Some(_), _) => Err("Сеанс подключения устарел или был отменён."),
            (None, Some(active)) => {
                if !active.claimed {
                    active.claimed = true;
                    if let Some(tx) = active.cancel.take() {
                        let _ = tx.send(());
                    }
                    Ok(Some(active.id))
                } else {
                    Ok(None)
                }
            }
            // Direct user-initiated pairing from extension popup.html when Alcyrel is running.
            (None, None) => Ok(None),
        }
    }

    fn active_snapshot(&self) -> Option<ActivePairSnapshot> {
        let g = self.active.lock().unwrap_or_else(|p| p.into_inner());
        g.as_ref().filter(|a| !a.claimed).map(|a| ActivePairSnapshot {
            pair_id: a.id,
            platforms: a.platforms.clone(),
            already_connected: a.already_connected.clone(),
        })
    }

    fn is_pairing(&self) -> bool {
        self.active
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some()
    }

    fn register_client(&self, tx: mpsc::UnboundedSender<Value>) -> u64 {
        let id = self.next_client_id.fetch_add(1, Ordering::Relaxed);
        let mut g = self.clients.lock().unwrap_or_else(|p| p.into_inner());
        g.retain(|c| !c.tx.is_closed());
        g.push(ConnectedClient { id, tx });
        id
    }

    async fn disconnect_client(&self, id: u64, writer: tauri::async_runtime::JoinHandle<()>) {
        {
            let mut g = self.clients.lock().unwrap_or_else(|p| p.into_inner());
            g.retain(|c| c.id != id && !c.tx.is_closed());
        }
        // An in-flight submit can still own a sender. Stop the disconnected writer
        // explicitly instead of waiting for every outstanding response to finish.
        writer.abort();
        let _ = writer.await;
    }

    fn has_online_client(&self) -> bool {
        let mut g = self.clients.lock().unwrap_or_else(|p| p.into_inner());
        g.retain(|c| !c.tx.is_closed());
        !g.is_empty()
    }

    fn broadcast(&self, msg: Value) -> usize {
        let mut g = self.clients.lock().unwrap_or_else(|p| p.into_inner());
        let mut delivered = 0usize;
        g.retain(|c| {
            if c.tx.send(msg.clone()).is_ok() {
                delivered += 1;
                true
            } else {
                false
            }
        });
        delivered
    }

    pub fn is_youtube_sync_paired(&self) -> bool {
        self.yt_sync_paired.load(Ordering::Acquire)
    }

    fn set_youtube_sync_paired(&self, value: bool) {
        self.yt_sync_paired.store(value, Ordering::Release);
    }

    pub fn youtube_needs_sync(&self) -> bool {
        self.yt_needs_sync.load(Ordering::Acquire)
    }

    pub fn set_youtube_needs_sync(&self, value: bool) {
        self.yt_needs_sync.store(value, Ordering::Release);
    }
}

fn load_yt_sync_enabled() -> bool {
    let _guard = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let Ok(entry) = keyring::Entry::new(SYNC_KEYRING_SERVICE, SYNC_KEYRING_ACCOUNT) else {
        return false;
    };
    let Ok(raw) = entry.get_password() else {
        return false;
    };
    let trimmed = raw.trim();
    if trimmed == "native-v1" {
        return true;
    }
    // Backwards-compatible migration from pre-Native Messaging JSON entry.
    serde_json::from_str::<Value>(trimmed)
        .ok()
        .and_then(|v| v.get("token").and_then(Value::as_str).map(|s| !s.is_empty()))
        .unwrap_or(false)
}

fn save_yt_sync_enabled() -> Result<(), String> {
    let _guard = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let entry =
        keyring::Entry::new(SYNC_KEYRING_SERVICE, SYNC_KEYRING_ACCOUNT).map_err(|e| e.to_string())?;
    entry.set_password("native-v1").map_err(|e| e.to_string())
}

fn clear_yt_sync_enabled() {
    let _guard = crate::KEYRING_IO_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    if let Ok(entry) = keyring::Entry::new(SYNC_KEYRING_SERVICE, SYNC_KEYRING_ACCOUNT) {
        let _ = entry.delete_credential();
    }
}

fn emit_pair_state(app: &AppHandle) {
    let st = app.state::<ExtensionBridgeState>();
    let _ = app.emit_to(
        "main",
        EV_PAIR_STATE,
        json!({
            "pairing": st.is_pairing(),
            "extensionOnline": st.has_online_client(),
        }),
    );
}

pub fn is_youtube_sync_paired(app: &AppHandle) -> bool {
    app.state::<ExtensionBridgeState>().is_youtube_sync_paired()
}

pub fn request_youtube_sync(app: &AppHandle) {
    let st = app.state::<ExtensionBridgeState>();
    if st.is_youtube_sync_paired() {
        st.set_youtube_needs_sync(true);
        st.broadcast(json!({ "type": "request_sync" }));
    }
}

pub fn clear_youtube_needs_sync(app: &AppHandle) {
    app.state::<ExtensionBridgeState>().set_youtube_needs_sync(false);
}

pub fn revoke_youtube_sync(app: &AppHandle) {
    let st = app.state::<ExtensionBridgeState>();
    st.set_youtube_sync_paired(false);
    st.set_youtube_needs_sync(false);
    clear_yt_sync_enabled();
    st.broadcast(json!({ "type": "sync_revoked" }));
}

fn enable_youtube_sync(app: &AppHandle) -> bool {
    let st = app.state::<ExtensionBridgeState>();
    if let Err(err) = save_yt_sync_enabled() {
        crate::journal::write("auth", &format!("failed to persist YouTube sync flag: {err}"));
        return false;
    }
    st.set_youtube_sync_paired(true);
    st.set_youtube_needs_sync(false);
    true
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn sanitize_platforms(input: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for &p in ALLOWED_PLATFORMS {
        if input.iter().any(|s| s.eq_ignore_ascii_case(p)) {
            out.push(p.to_owned());
        }
    }
    out
}

fn is_valid_extension_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| matches!(b, b'a'..=b'p'))
}

fn dev_extension_id() -> Option<String> {
    #[cfg(debug_assertions)]
    {
        if let Ok(dev_id) = std::env::var("ALCYREL_DEV_EXTENSION_ID") {
            let trimmed = dev_id.trim();
            if is_valid_extension_id(trimmed) && trimmed != CHROME_WEB_STORE_EXTENSION_ID {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

fn allowed_extension_origins() -> Vec<String> {
    let mut origins = vec![format!("chrome-extension://{CHROME_WEB_STORE_EXTENSION_ID}/")];
    if let Some(dev_id) = dev_extension_id() {
        origins.push(format!("chrome-extension://{dev_id}/"));
    }
    origins
}

fn is_allowed_native_origin_with_dev(arg: &str, dev_id: Option<&str>) -> bool {
    if arg == format!("chrome-extension://{CHROME_WEB_STORE_EXTENSION_ID}/") {
        return true;
    }
    if let Some(raw_dev) = dev_id {
        let dev = raw_dev.trim();
        if is_valid_extension_id(dev) && arg == format!("chrome-extension://{dev}/") {
            return true;
        }
    }
    false
}

/// Strictly validates the `chrome-extension://<id>/` argument passed by Chrome when spawning a
/// Native Messaging host. In release builds ONLY the official Chrome Web Store ID is accepted.
#[cfg(test)]
fn is_allowed_native_origin(arg: &str) -> bool {
    is_allowed_native_origin_with_dev(arg, dev_extension_id().as_deref())
}

fn is_valid_parent_window_arg(arg: &str) -> bool {
    let Some(hwnd) = arg.strip_prefix("--parent-window=") else {
        return false;
    };
    !hwnd.is_empty() && hwnd.len() <= 20 && hwnd.bytes().all(|b| b.is_ascii_digit())
}

fn is_native_host_invocation_with_dev(args: &[String], dev_id: Option<&str>) -> bool {
    if !(2..=3).contains(&args.len()) {
        return false;
    }
    let mut seen_origin = false;
    let mut seen_parent_window = false;
    for arg in &args[1..] {
        if is_allowed_native_origin_with_dev(arg, dev_id) {
            if seen_origin {
                return false;
            }
            seen_origin = true;
        } else if is_valid_parent_window_arg(arg) {
            if seen_parent_window {
                return false;
            }
            seen_parent_window = true;
        } else {
            return false;
        }
    }
    seen_origin
}

fn is_native_host_invocation(args: &[String]) -> bool {
    is_native_host_invocation_with_dev(args, dev_extension_id().as_deref())
}

fn clean_windows_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_owned()
}

pub fn build_native_host_manifest(exe_path: &Path, allowed_origins: &[String]) -> Value {
    json!({
        "name": NATIVE_HOST_NAME,
        "description": "Alcyrel local bridge for secure session sign-in and YouTube keepalive",
        "path": clean_windows_path(exe_path),
        "type": "stdio",
        "allowed_origins": allowed_origins,
    })
}

fn write_native_host_manifest(manifest_dir: &Path, exe_path: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(manifest_dir)
        .map_err(|e| format!("failed to create native-host dir: {e}"))?;
    let manifest_path = manifest_dir.join(format!("{NATIVE_HOST_NAME}.json"));
    let payload = serde_json::to_string_pretty(&build_native_host_manifest(
        exe_path,
        &allowed_extension_origins(),
    ))
    .map_err(|e| format!("failed to serialize native-host manifest: {e}"))?;
    let unchanged = std::fs::read_to_string(&manifest_path)
        .ok()
        .is_some_and(|existing| existing == payload);
    if !unchanged {
        std::fs::write(&manifest_path, payload.as_bytes())
            .map_err(|e| format!("failed to write native-host manifest: {e}"))?;
    }
    Ok(manifest_path)
}

#[cfg(windows)]
fn register_native_host(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("app_local_data_dir failed: {e}"))?;
    let exe = std::env::current_exe().map_err(|e| format!("current_exe failed: {e}"))?;
    let manifest_path = write_native_host_manifest(&base.join(NATIVE_HOST_DIR_NAME), &exe)?;
    let manifest_str = clean_windows_path(&manifest_path);
    let mut registered_any = false;
    let mut last_err = None;
    for &key in NATIVE_HOST_REGISTRY_KEYS {
        let res = unsafe { crate::deep_link::set_reg_sz(key, None, &manifest_str) };
        match res {
            Ok(()) => registered_any = true,
            Err(err) => {
                crate::journal::write("auth", &format!("native messaging key skipped ({key}): {err}"));
                last_err = Some(err);
            }
        }
    }
    if registered_any {
        Ok(manifest_path)
    } else {
        Err(last_err.unwrap_or_else(|| "no native messaging registry keys registered".into()))
    }
}

#[cfg(not(windows))]
fn register_native_host(_app: &AppHandle) -> Result<PathBuf, String> {
    Err("native messaging registration is Windows-only".into())
}

fn user_pipe_scope_hash() -> String {
    let mut hasher = Sha256::new();
    for var in ["USERDOMAIN", "USERNAME", "LOCALAPPDATA"] {
        if let Ok(val) = std::env::var(var) {
            hasher.update(val.to_ascii_lowercase().as_bytes());
        }
        hasher.update(b"|");
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

#[cfg(windows)]
fn pipe_name() -> String {
    format!(r"\\.\pipe\alcyrel-native-bridge-v1-{}", user_pipe_scope_hash())
}

// ── Native Messaging / Pipe 4-byte LE length-prefixed JSON framing ───────────

fn read_frame_sync<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid native frame length: {len}"),
        ));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload)?;
    Ok(Some(payload))
}

fn write_frame_sync<W: Write>(writer: &mut W, payload: &[u8]) -> io::Result<()> {
    if payload.is_empty() || payload.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "native frame out of bounds",
        ));
    }
    let len = (payload.len() as u32).to_le_bytes();
    writer.write_all(&len)?;
    writer.write_all(payload)?;
    writer.flush()
}

async fn read_frame_async<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid pipe frame length: {len}"),
        ));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload).await?;
    Ok(Some(payload))
}

async fn write_frame_async<W: AsyncWrite + Unpin>(writer: &mut W, payload: &[u8]) -> io::Result<()> {
    if payload.is_empty() || payload.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "pipe frame out of bounds",
        ));
    }
    let len = (payload.len() as u32).to_le_bytes();
    writer.write_all(&len).await?;
    writer.write_all(payload).await?;
    writer.flush().await
}

// ── Windows Named Pipe Owner-Only Security & Peer Executable Verification ────

#[cfg(windows)]
mod win_pipe {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::PathBuf;

    use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions};
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::System::Pipes::{
        GetNamedPipeClientProcessId, GetNamedPipeServerProcessId,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    fn normalize_exe_path(path: &std::path::Path) -> Option<String> {
        let canon = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let s = canon.to_string_lossy();
        let stripped = s.strip_prefix(r"\\?\").unwrap_or(&s);
        (!stripped.is_empty()).then(|| stripped.to_ascii_lowercase())
    }

    pub fn current_exe_normalized() -> Option<String> {
        let exe = std::env::current_exe().ok()?;
        normalize_exe_path(&exe)
    }

    pub fn process_image_path_normalized(pid: u32) -> Option<String> {
        if pid == 0 {
            return None;
        }
        unsafe {
            let proc_handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if proc_handle.is_null() {
                return None;
            }
            let mut buf = vec![0u16; 1024];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(proc_handle, 0, buf.as_mut_ptr(), &mut len);
            CloseHandle(proc_handle);
            if ok == 0 || len == 0 {
                return None;
            }
            let path = PathBuf::from(OsString::from_wide(&buf[..len as usize]));
            normalize_exe_path(&path)
        }
    }

    pub fn verify_client_is_self(server: &NamedPipeServer) -> bool {
        let Some(expected) = current_exe_normalized() else {
            return false;
        };
        let mut pid: u32 = 0;
        let ok = unsafe {
            GetNamedPipeClientProcessId(server.as_raw_handle() as HANDLE, &mut pid)
        };
        if ok == 0 {
            return false;
        }
        process_image_path_normalized(pid).is_some_and(|peer| peer == expected)
    }

    pub fn verify_server_is_self(client: &NamedPipeClient) -> bool {
        let Some(expected) = current_exe_normalized() else {
            return false;
        };
        let mut pid: u32 = 0;
        let ok = unsafe {
            GetNamedPipeServerProcessId(client.as_raw_handle() as HANDLE, &mut pid)
        };
        if ok == 0 {
            return false;
        }
        process_image_path_normalized(pid).is_some_and(|peer| peer == expected)
    }

    /// Creates a Named Pipe server with a protected Owner-only DACL (`D:P(A;;GA;;;OW)`) and remote clients rejected.
    pub fn create_owner_only_pipe_server(
        name: &str,
        first_instance: bool,
    ) -> std::io::Result<NamedPipeServer> {
        // Owner (current user) gets Generic All; protected DACL blocks inherited ACEs.
        let sddl: Vec<u16> = "D:P(A;;GA;;;OW)".encode_utf16().chain(std::iter::once(0)).collect();
        let mut sd = std::ptr::null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let mut sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        };
        let mut opts = ServerOptions::new();
        opts.first_pipe_instance(first_instance)
            .reject_remote_clients(true);
        let result = unsafe {
            opts.create_with_security_attributes_raw(
                name,
                (&mut sa as *mut SECURITY_ATTRIBUTES).cast(),
            )
        };
        unsafe {
            LocalFree(sd);
        }
        result
    }

    const ERROR_PIPE_BUSY: i32 = 231;

    pub fn open_pipe_client(name: &str) -> std::io::Result<NamedPipeClient> {
        ClientOptions::new().read(true).write(true).open(name)
    }

    /// Opens the Named Pipe, retrying briefly on transient `ERROR_PIPE_BUSY` while the server
    /// spins up the next listening instance after accepting another browser connection.
    pub async fn open_pipe_client_with_retry(name: &str) -> std::io::Result<NamedPipeClient> {
        for attempt in 0..15 {
            match open_pipe_client(name) {
                Ok(client) => return Ok(client),
                Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY) && attempt < 14 => {
                    tokio::time::sleep(std::time::Duration::from_millis(40)).await;
                }
                Err(err) => return Err(err),
            }
        }
        open_pipe_client(name)
    }
}

// ── Headless Native Messaging Host (spawned directly by Chrome) ──────────────

pub fn maybe_run_native_host() -> bool {
    let args: Vec<String> = std::env::args().collect();
    if !is_native_host_invocation(&args) {
        return false;
    }
    #[cfg(windows)]
    {
        run_native_host_stdio();
    }
    true
}

#[cfg(windows)]
fn run_native_host_stdio() {
    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return;
    };
    rt.block_on(async {
        let name = pipe_name();
        let client = match win_pipe::open_pipe_client_with_retry(&name).await {
            Ok(c) => c,
            Err(_) => {
                let offline = json!({ "type": "app_offline" }).to_string();
                let _ = write_frame_sync(&mut io::stdout().lock(), offline.as_bytes());
                return;
            }
        };

        // Defeat local pipe squatting: refuse to talk unless the pipe server is the exact same Alcyrel.exe.
        if !win_pipe::verify_server_is_self(&client) {
            let rejected = json!({
                "type": "bridge_rejected",
                "error": "untrusted_peer",
            })
            .to_string();
            let _ = write_frame_sync(&mut io::stdout().lock(), rejected.as_bytes());
            return;
        }

        let (mut pipe_reader, mut pipe_writer) = tokio::io::split(client);
        let (stdin_tx, mut stdin_rx) = mpsc::channel::<Vec<u8>>(32);

        // Blocking OS thread for Chrome's anonymous stdin pipe (exits cleanly on EOF).
        std::thread::spawn(move || {
            let mut stdin = io::stdin().lock();
            while let Ok(Some(frame)) = read_frame_sync(&mut stdin) {
                if stdin_tx.blocking_send(frame).is_err() {
                    break;
                }
            }
        });

        let to_pipe = async {
            while let Some(frame) = stdin_rx.recv().await {
                if write_frame_async(&mut pipe_writer, &frame).await.is_err() {
                    break;
                }
            }
        };

        let to_chrome = async {
            while let Ok(Some(frame)) = read_frame_async(&mut pipe_reader).await {
                let write_res = {
                    let mut stdout = io::stdout().lock();
                    write_frame_sync(&mut stdout, &frame)
                };
                if write_res.is_err() {
                    break;
                }
            }
        };

        tokio::select! {
            _ = to_pipe => {}
            _ = to_chrome => {}
        }
    });
}

// ── Main GUI App Named Pipe Server & Message Dispatcher ─────────────────────

pub fn init_in_background(app: &AppHandle) {
    let st = app.state::<ExtensionBridgeState>();
    if load_yt_sync_enabled() {
        st.set_youtube_sync_paired(true);
    }

    let app_reg = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        match register_native_host(&app_reg) {
            Ok(_) => {
                app_reg
                    .state::<ExtensionBridgeState>()
                    .host_registered
                    .store(true, Ordering::Release);
            }
            Err(err) => {
                crate::journal::write("auth", &format!("native messaging registration skipped: {err}"));
            }
        }
    });

    #[cfg(windows)]
    {
        let app_pipe = app.clone();
        tauri::async_runtime::spawn(async move {
            run_pipe_server_loop(app_pipe).await;
        });
    }
}

#[cfg(windows)]
async fn run_pipe_server_loop(app: AppHandle) {
    let name = pipe_name();
    let mut server = match win_pipe::create_owner_only_pipe_server(&name, true) {
        Ok(s) => s,
        Err(err) => {
            crate::journal::write("auth", &format!("failed to create native bridge pipe: {err}"));
            return;
        }
    };

    loop {
        if let Err(err) = server.connect().await {
            crate::journal::write("auth", &format!("native bridge pipe accept failed: {err}"));
            tokio::time::sleep(Duration::from_millis(200)).await;
            match win_pipe::create_owner_only_pipe_server(&name, false) {
                Ok(next) => {
                    server = next;
                    continue;
                }
                Err(_) => return,
            }
        }

        let connected = server;
        server = match win_pipe::create_owner_only_pipe_server(&name, false) {
            Ok(next) => next,
            Err(err) => {
                crate::journal::write("auth", &format!("failed to recreate native bridge pipe: {err}"));
                return;
            }
        };

        if !win_pipe::verify_client_is_self(&connected) {
            crate::journal::write("auth", "rejected untrusted native bridge pipe client");
            continue;
        }

        let app_conn = app.clone();
        tauri::async_runtime::spawn(async move {
            handle_pipe_client(app_conn, connected).await;
        });
    }
}

async fn handle_pipe_client<S>(app: AppHandle, stream: S)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (mut reader, mut writer) = tokio::io::split(stream);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();

    let st = app.state::<ExtensionBridgeState>();
    let client_id = st.register_client(out_tx.clone());
    emit_pair_state(&app);

    let hello = json!({
        "type": "hello",
        "version": "1.2.0",
        "pairing": st.active_snapshot(),
        "alreadyConnected": collect_already_connected(&app, None),
        "syncActive": st.is_youtube_sync_paired(),
        "needSync": st.youtube_needs_sync(),
    });
    let _ = out_tx.send(hello);

    let write_task = tauri::async_runtime::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            let Ok(bytes) = serde_json::to_vec(&msg) else {
                continue;
            };
            if write_frame_async(&mut writer, &bytes).await.is_err() {
                break;
            }
        }
    });

    while let Ok(Some(raw)) = read_frame_async(&mut reader).await {
        let Ok(msg) = serde_json::from_slice::<Value>(&raw) else {
            continue;
        };
        let app_msg = app.clone();
        let tx_msg = out_tx.clone();
        tauri::async_runtime::spawn(async move {
            if let Some(reply) = dispatch_extension_message(&app_msg, msg).await {
                let _ = tx_msg.send(reply);
            }
        });
    }

    drop(out_tx);
    app.state::<ExtensionBridgeState>()
        .disconnect_client(client_id, write_task)
        .await;
    emit_pair_state(&app);
}

#[derive(Deserialize)]
struct PairSubmitMsg {
    #[serde(rename = "reqId")]
    req_id: Option<String>,
    #[serde(rename = "pairId")]
    pair_id: Option<u64>,
    platforms: HashMap<String, Vec<Value>>,
}

async fn dispatch_extension_message(app: &AppHandle, msg: Value) -> Option<Value> {
    let kind = msg.get("type").and_then(Value::as_str)?;
    let req_id = msg.get("reqId").and_then(Value::as_str).map(str::to_owned);

    match kind {
        "ping" | "get_state" => {
            let st = app.state::<ExtensionBridgeState>();
            Some(json!({
                "type": "state",
                "reqId": req_id,
                "ok": true,
                "version": "1.2.0",
                "pairing": st.active_snapshot(),
                "alreadyConnected": collect_already_connected(app, None),
                "syncActive": st.is_youtube_sync_paired(),
                "needSync": st.youtube_needs_sync(),
            }))
        }
        "focus_app" => {
            crate::tray::show_main(app);
            Some(json!({
                "type": "focus_ack",
                "reqId": req_id,
                "ok": true,
            }))
        }
        "pair_cancel" => {
            let st = app.state::<ExtensionBridgeState>();
            if st.handle_pair_cancel(msg.get("pairId")) {
                emit_pair_state(app);
            }
            Some(json!({
                "type": "pair_cancel_ack",
                "reqId": req_id,
                "ok": true,
            }))
        }
        "sync_status" => {
            let st = app.state::<ExtensionBridgeState>();
            let active = st.is_youtube_sync_paired();
            Some(json!({
                "type": "sync_status_reply",
                "reqId": req_id,
                "ok": true,
                "syncActive": active,
                "needSync": active && st.youtube_needs_sync(),
                "revoked": !active,
            }))
        }
        "sync_push" => {
            let st = app.state::<ExtensionBridgeState>();
            if !st.is_youtube_sync_paired() {
                return Some(json!({
                    "type": "sync_push_reply",
                    "reqId": req_id,
                    "ok": false,
                    "revoked": true,
                }));
            }
            let Some(cookies) = msg.get("youtube").and_then(Value::as_array) else {
                return Some(json!({
                    "type": "sync_push_reply",
                    "reqId": req_id,
                    "ok": false,
                    "error": "missing_youtube_cookies",
                }));
            };
            match crate::youtube::apply_background_sync_cookies(app, cookies).await {
                Ok(synced) => Some(json!({
                    "type": "sync_push_reply",
                    "reqId": req_id,
                    "ok": true,
                    "synced": synced,
                })),
                Err(_) => Some(json!({
                    "type": "sync_push_reply",
                    "reqId": req_id,
                    "ok": false,
                    "error": "youtube_sync_failed",
                })),
            }
        }
        "pair_submit" => {
            let parsed: PairSubmitMsg = match serde_json::from_value(msg) {
                Ok(p) => p,
                Err(_) => {
                    return Some(json!({
                        "type": "pair_result",
                        "reqId": req_id,
                        "ok": false,
                        "error": "Некорректный формат данных подключения.",
                    }));
                }
            };
            let mut ordered_batches = Vec::new();
            for &p in ALLOWED_PLATFORMS {
                if let Some(cookies) = parsed.platforms.get(p) {
                    ordered_batches.push((p.to_owned(), cookies.clone()));
                }
            }
            if ordered_batches.is_empty() {
                return Some(json!({
                    "type": "pair_result",
                    "reqId": parsed.req_id,
                    "ok": false,
                    "error": "Выберите хотя бы одну площадку.",
                }));
            }

            let st = app.state::<ExtensionBridgeState>();
            let Some(_submit_guard) = st.try_begin_submit() else {
                return Some(json!({
                    "type": "pair_result",
                    "reqId": parsed.req_id,
                    "ok": false,
                    "error": "Подключение уже выполняется. Подождите пару секунд.",
                }));
            };
            let claimed_pair_id = match st.claim_pair(parsed.pair_id) {
                Ok(id) => id,
                Err(err) => {
                    return Some(json!({
                        "type": "pair_result",
                        "reqId": parsed.req_id,
                        "ok": false,
                        "error": err,
                    }));
                }
            };

            let outcomes = apply_platform_batches(app, ordered_batches).await;
            let yt_connected = outcomes
                .iter()
                .any(|o| o.platform == "youtube" && o.status == "connected");
            let sync_active = if yt_connected {
                enable_youtube_sync(app)
            } else {
                st.is_youtube_sync_paired()
            };

            if let Some(pid) = claimed_pair_id {
                st.clear_if_id(pid);
            }

            let connected_count = outcomes.iter().filter(|o| o.status == "connected").count();
            let summary = outcomes
                .iter()
                .map(|o| format!("{}={}", o.platform, o.status))
                .collect::<Vec<_>>()
                .join(", ");
            crate::journal::write(
                "auth",
                &format!(
                    "Alcyrel native bridge pairing completed ({connected_count} connected: {summary})"
                ),
            );
            if connected_count > 0 {
                crate::tray::show_main(app);
            }
            let _ = app.emit_to("main", EV_PAIR_RESULT, PairBatchResult { results: outcomes.clone() });
            emit_pair_state(app);

            Some(json!({
                "type": "pair_result",
                "reqId": parsed.req_id,
                "ok": true,
                "results": outcomes,
                "syncActive": sync_active,
            }))
        }
        _ => None,
    }
}

async fn apply_single_platform(
    app: AppHandle,
    platform: String,
    raw_cookies: Vec<Value>,
    now: i64,
) -> Option<PlatformPairOutcome> {
    let outcome = match platform.as_str() {
        "youtube" => match crate::youtube::apply_extension_cookies(&app, &raw_cookies).await {
            Ok(Some(user)) => PlatformPairOutcome {
                platform,
                status: "connected".into(),
                account_name: Some(user.name),
                error: None,
            },
            Ok(None) => PlatformPairOutcome {
                platform,
                status: "not-signed-in".into(),
                account_name: None,
                error: None,
            },
            Err(err) => PlatformPairOutcome {
                platform,
                status: "error".into(),
                account_name: None,
                error: Some(err),
            },
        },
        "vk" => match crate::browser_login::validate_service_cookies(
            AuthService::Vk,
            &raw_cookies,
            now,
        ) {
            None => PlatformPairOutcome {
                platform,
                status: "not-signed-in".into(),
                account_name: None,
                error: None,
            },
            Some(validated) => {
                match crate::session::apply_extension_cookies(&app, validated.cookies).await {
                    Ok(true) => PlatformPairOutcome {
                        platform,
                        status: "connected".into(),
                        account_name: Some("VK Музыка".into()),
                        error: None,
                    },
                    Ok(false) => PlatformPairOutcome {
                        platform,
                        status: "not-signed-in".into(),
                        account_name: None,
                        error: None,
                    },
                    Err(err) => PlatformPairOutcome {
                        platform,
                        status: "error".into(),
                        account_name: None,
                        error: Some(err),
                    },
                }
            }
        },
        "spotify" => match crate::browser_login::validate_service_cookies(
            AuthService::Spotify,
            &raw_cookies,
            now,
        ) {
            None => PlatformPairOutcome {
                platform,
                status: "not-signed-in".into(),
                account_name: None,
                error: None,
            },
            Some(validated) => {
                match crate::spotify::apply_extension_cookies(&app, validated.cookies).await {
                    Ok(Some(name)) => PlatformPairOutcome {
                        platform,
                        status: "connected".into(),
                        account_name: Some(name),
                        error: None,
                    },
                    Ok(None) => PlatformPairOutcome {
                        platform,
                        status: "not-signed-in".into(),
                        account_name: None,
                        error: None,
                    },
                    Err(err) => PlatformPairOutcome {
                        platform,
                        status: "error".into(),
                        account_name: None,
                        error: Some(err),
                    },
                }
            }
        },
        "sc" => match crate::browser_login::validate_sc_extension_cookies(&raw_cookies, now) {
            None => PlatformPairOutcome {
                platform,
                status: "not-signed-in".into(),
                account_name: None,
                error: None,
            },
            Some(validated) => {
                match crate::sc::login::apply_extension_cookies(&app, validated).await {
                    Ok(Some(user)) => PlatformPairOutcome {
                        platform,
                        status: "connected".into(),
                        account_name: Some(user.name),
                        error: None,
                    },
                    Ok(None) => PlatformPairOutcome {
                        platform,
                        status: "not-signed-in".into(),
                        account_name: None,
                        error: None,
                    },
                    Err(err) => PlatformPairOutcome {
                        platform,
                        status: "error".into(),
                        account_name: None,
                        error: Some(err),
                    },
                }
            }
        },
        _ => return None,
    };
    Some(outcome)
}

async fn apply_platform_batches(
    app: &AppHandle,
    batches: Vec<(String, Vec<Value>)>,
) -> Vec<PlatformPairOutcome> {
    let now = now_secs();
    let mut handles = Vec::with_capacity(batches.len());
    for (platform, raw_cookies) in batches {
        let app_cl = app.clone();
        handles.push(tauri::async_runtime::spawn(async move {
            apply_single_platform(app_cl, platform, raw_cookies, now).await
        }));
    }
    let mut results = Vec::with_capacity(handles.len());
    for handle in handles {
        if let Ok(Some(outcome)) = handle.await {
            results.push(outcome);
        }
    }
    results
}

fn collect_already_connected(app: &AppHandle, client_reported: Option<&[String]>) -> Vec<String> {
    let mut raw = Vec::new();
    if let Some(list) = client_reported {
        raw.extend_from_slice(list);
    }
    if app.state::<crate::youtube::YouTubeState>().status().state == crate::youtube::YtPhase::SignedIn {
        raw.push("youtube".into());
    }
    if app.state::<crate::session::SessionState>().status().state == crate::session::Phase::Ready {
        raw.push("vk".into());
    }
    if app.state::<crate::spotify::SpotifyState>().is_signed_in() {
        raw.push("spotify".into());
    }
    if app.state::<crate::sc::ScState>().status().state == crate::sc::ScPhase::SignedIn {
        raw.push("sc".into());
    }
    sanitize_platforms(&raw)
}

fn main_only(window: &Webview) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("Команда доступна только из главного окна.".into())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum InstalledExtensionState {
    NotInstalled,
    Outdated,
    Disabled,
    Enabled {
        exe: PathBuf,
        user_data_dir: PathBuf,
        profile_dir: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PrefExtensionStatus {
    Enabled,
    Disabled,
    Outdated,
}

fn is_version_at_least_1_2(raw: &str) -> bool {
    let mut parts = raw.trim().split('.');
    let major: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let minor: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    major > 1 || (major == 1 && minor >= 2)
}

fn parse_extension_pref_state(prefs_json: &str, ext_id: &str) -> Option<PrefExtensionStatus> {
    let root: Value = serde_json::from_str(prefs_json).ok()?;
    let entry = root
        .get("extensions")?
        .get("settings")?
        .get(ext_id)?;

    let version = entry
        .get("manifest")
        .and_then(|m| m.get("version"))
        .and_then(Value::as_str);
    if let Some(ver) = version {
        if !is_version_at_least_1_2(ver) {
            return Some(PrefExtensionStatus::Outdated);
        }
    }

    let has_disable_reasons = entry
        .get("disable_reasons")
        .and_then(Value::as_array)
        .is_some_and(|arr| !arr.is_empty());
    let explicitly_disabled = entry
        .get("state")
        .and_then(Value::as_u64)
        .is_some_and(|v| v == 0);

    if has_disable_reasons || explicitly_disabled {
        Some(PrefExtensionStatus::Disabled)
    } else {
        Some(PrefExtensionStatus::Enabled)
    }
}

#[cfg(windows)]
fn browser_user_data_dir(kind: crate::browser_login::BrowserKind) -> Option<PathBuf> {
    use crate::browser_login::BrowserKind;
    match kind {
        BrowserKind::Opera => std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .map(|p| p.join(r"Opera Software\Opera Stable")),
        _ => {
            let local = PathBuf::from(std::env::var_os("LOCALAPPDATA")?);
            let rel = match kind {
                BrowserKind::Chrome => r"Google\Chrome\User Data",
                BrowserKind::Edge => r"Microsoft\Edge\User Data",
                BrowserKind::Brave => r"BraveSoftware\Brave-Browser\User Data",
                BrowserKind::Yandex => r"Yandex\YandexBrowser\User Data",
                BrowserKind::Vivaldi => r"Vivaldi\User Data",
                BrowserKind::Chromium => r"Chromium\User Data",
                BrowserKind::Opera => unreachable!(),
            };
            Some(local.join(rel))
        }
    }
}

#[cfg(windows)]
fn read_pref_extension_status(profile_path: &Path) -> Option<PrefExtensionStatus> {
    const MAX_PREFS_BYTES: u64 = 16 * 1024 * 1024;
    for filename in ["Secure Preferences", "Preferences"] {
        let p = profile_path.join(filename);
        let Ok(meta) = std::fs::metadata(&p) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_PREFS_BYTES {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&p) else {
            continue;
        };
        if let Some(st) = parse_extension_pref_state(&raw, CHROME_WEB_STORE_EXTENSION_ID) {
            return Some(st);
        }
    }
    None
}

#[cfg(windows)]
fn folder_has_v12_extension(ext_dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(ext_dir) else {
        return false;
    };
    entries.flatten().any(|e| {
        e.path().is_dir()
            && e.file_name()
                .to_str()
                .is_some_and(|name| is_version_at_least_1_2(name.split('_').next().unwrap_or(name)))
    })
}

#[cfg(windows)]
fn inspect_extension_install() -> InstalledExtensionState {
    let browsers = crate::browser_login::detect_chromium_browsers();
    let mut best = InstalledExtensionState::NotInstalled;

    for cand in browsers {
        let Some(user_data_dir) = browser_user_data_dir(cand.kind) else {
            continue;
        };
        if !user_data_dir.is_dir() {
            continue;
        }

        let mut profile_dirs: Vec<(PathBuf, Option<String>)> = Vec::new();
        if cand.kind == crate::browser_login::BrowserKind::Opera {
            profile_dirs.push((user_data_dir.clone(), None));
        } else if let Ok(entries) = std::fs::read_dir(&user_data_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_dir() {
                    continue;
                }
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if name == "Default" || name.starts_with("Profile ") {
                    profile_dirs.push((path, Some(name)));
                }
            }
        }

        for (profile_path, profile_name) in profile_dirs {
            let ext_dir = profile_path
                .join("Extensions")
                .join(CHROME_WEB_STORE_EXTENSION_ID);
            if !ext_dir.is_dir() {
                continue;
            }

            let pref_status = read_pref_extension_status(&profile_path).unwrap_or_else(|| {
                if folder_has_v12_extension(&ext_dir) {
                    PrefExtensionStatus::Enabled
                } else {
                    PrefExtensionStatus::Outdated
                }
            });

            match pref_status {
                PrefExtensionStatus::Enabled => {
                    return InstalledExtensionState::Enabled {
                        exe: cand.exe,
                        user_data_dir,
                        profile_dir: profile_name,
                    };
                }
                PrefExtensionStatus::Disabled => {
                    best = InstalledExtensionState::Disabled;
                }
                PrefExtensionStatus::Outdated => {
                    if matches!(best, InstalledExtensionState::NotInstalled) {
                        best = InstalledExtensionState::Outdated;
                    }
                }
            }
        }
    }

    best
}

#[cfg(not(windows))]
fn inspect_extension_install() -> InstalledExtensionState {
    InstalledExtensionState::NotInstalled
}

#[cfg(windows)]
fn is_user_data_locked(user_data_dir: &Path) -> bool {
    let lockfile = user_data_dir.join("lockfile");
    if !lockfile.exists() {
        return false;
    }
    std::fs::OpenOptions::new()
        .write(true)
        .open(&lockfile)
        .is_err()
}

#[cfg(windows)]
fn try_wake_closed_extension_browser(state: &InstalledExtensionState) -> bool {
    let InstalledExtensionState::Enabled {
        exe,
        user_data_dir,
        profile_dir,
    } = state
    else {
        return false;
    };
    if is_user_data_locked(user_data_dir) {
        return false;
    }
    let mut cmd = std::process::Command::new(exe);
    if let Some(profile) = profile_dir.as_deref() {
        if !profile.is_empty()
            && !profile.contains('\\')
            && !profile.contains('/')
            && !profile.chars().any(char::is_control)
        {
            cmd.arg(format!("--profile-directory={profile}"));
        }
    }
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    match cmd.spawn() {
        Ok(_) => {
            crate::journal::write(
                "auth",
                "woke closed Chromium browser so Alcyrel bridge 1.2 can open pairing window",
            );
            true
        }
        Err(err) => {
            crate::journal::write("auth", &format!("failed to wake Chromium browser: {err}"));
            false
        }
    }
}

#[cfg(not(windows))]
fn try_wake_closed_extension_browser(_state: &InstalledExtensionState) -> bool {
    false
}

#[tauri::command]
pub async fn extension_bridge_status(
    window: Webview,
    st: State<'_, ExtensionBridgeState>,
) -> Result<ExtensionBridgeStatus, String> {
    main_only(&window)?;
    let online = st.has_online_client();
    let install = if online {
        None
    } else {
        tauri::async_runtime::spawn_blocking(inspect_extension_install)
            .await
            .ok()
    };
    let (installed, disabled, outdated) = if online {
        (true, false, false)
    } else {
        match install {
            Some(InstalledExtensionState::Enabled { .. }) => (true, false, false),
            Some(InstalledExtensionState::Disabled) => (true, true, false),
            Some(InstalledExtensionState::Outdated) => (true, false, true),
            _ => (false, false, false),
        }
    };
    Ok(ExtensionBridgeStatus {
        pairing: st.is_pairing(),
        extension_online: online,
        host_registered: st.host_registered.load(Ordering::Acquire),
        browser_confirmation: online && st.is_pairing(),
        extension_installed: installed,
        extension_disabled: disabled,
        extension_outdated: outdated,
    })
}

#[tauri::command]
pub fn extension_bridge_pair_cancel(
    app: AppHandle,
    window: Webview,
    st: State<'_, ExtensionBridgeState>,
) -> Result<(), String> {
    main_only(&window)?;
    if let Some(pid) = st.cancel_active() {
        st.broadcast(json!({ "type": "cancel_pair", "pairId": pid }));
        emit_pair_state(&app);
    }
    Ok(())
}

#[tauri::command]
pub async fn extension_bridge_pair_start(
    app: AppHandle,
    window: Webview,
    st: State<'_, ExtensionBridgeState>,
    platforms: Vec<String>,
    already_connected: Option<Vec<String>>,
) -> Result<ExtensionBridgeStatus, String> {
    main_only(&window)?;
    let chosen = sanitize_platforms(&platforms);
    if chosen.is_empty() {
        return Err("Выберите хотя бы одну площадку для подключения.".into());
    }

    if !st.host_registered.load(Ordering::Acquire) {
        let app_reg = app.clone();
        let registered = tauri::async_runtime::spawn_blocking(move || register_native_host(&app_reg).is_ok())
            .await
            .unwrap_or(false);
        if registered {
            st.host_registered.store(true, Ordering::Release);
        }
    }

    if let Some(prev_id) = st.cancel_active() {
        st.broadcast(json!({ "type": "cancel_pair", "pairId": prev_id }));
    }

    let already_in_alcyrel = collect_already_connected(&app, already_connected.as_deref());
    let (cancel_tx, cancel_rx) = oneshot::channel();
    let pair_id = st.next_id.fetch_add(1, Ordering::Relaxed);
    {
        let mut g = st.active.lock().unwrap_or_else(|p| p.into_inner());
        *g = Some(ActivePair {
            id: pair_id,
            platforms: chosen.clone(),
            already_connected: already_in_alcyrel.clone(),
            claimed: false,
            cancel: Some(cancel_tx),
        });
    }

    let pushed = st.broadcast(json!({
        "type": "open_pair",
        "pairId": pair_id,
        "platforms": chosen,
        "alreadyConnected": already_in_alcyrel,
    }));
    crate::journal::write(
        "auth",
        &format!("started Alcyrel native bridge pairing (online_clients={pushed})"),
    );
    emit_pair_state(&app);

    let app_timer = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::select! {
            _ = cancel_rx => {}
            _ = tokio::time::sleep(PAIR_TIMEOUT) => {
                let st = app_timer.state::<ExtensionBridgeState>();
                if st.cancel_unclaimed(Some(pair_id)) {
                    st.broadcast(json!({ "type": "cancel_pair", "pairId": pair_id }));
                    emit_pair_state(&app_timer);
                }
            }
        }
    });

    let online = pushed > 0 || st.has_online_client();
    let (browser_confirmation, installed, disabled, outdated) = if online {
        (true, true, false, false)
    } else {
        tauri::async_runtime::spawn_blocking(|| {
            let install = inspect_extension_install();
            let woke = try_wake_closed_extension_browser(&install);
            match install {
                InstalledExtensionState::Enabled { .. } => (woke, true, false, false),
                InstalledExtensionState::Disabled => (false, true, true, false),
                InstalledExtensionState::Outdated => (false, true, false, true),
                InstalledExtensionState::NotInstalled => (false, false, false, false),
            }
        })
        .await
        .unwrap_or((false, false, false, false))
    };

    Ok(ExtensionBridgeStatus {
        pairing: st.is_pairing(),
        extension_online: online,
        host_registered: st.host_registered.load(Ordering::Acquire),
        browser_confirmation,
        extension_installed: installed,
        extension_disabled: disabled,
        extension_outdated: outdated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_origin_is_strictly_pinned_to_official_extension_id() {
        assert!(is_allowed_native_origin(
            "chrome-extension://jlpjgmlhbphfaicpehpkeonpemkkdjih/"
        ));
        assert!(!is_allowed_native_origin(
            "chrome-extension://jlpjgmlhbphfaicpehpkeonpemkkdjih"
        ));
        assert!(!is_allowed_native_origin(
            "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
        ));
        assert!(!is_allowed_native_origin("http://127.0.0.1:47831/"));
        assert!(!is_allowed_native_origin("https://evil.example/"));
        assert!(!is_allowed_native_origin(""));
        assert!(!is_allowed_native_origin(
            " chrome-extension://jlpjgmlhbphfaicpehpkeonpemkkdjih/ "
        ));

        let ok_args = vec![
            r"C:\Program Files\Alcyrel\Alcyrel.exe".into(),
            "chrome-extension://jlpjgmlhbphfaicpehpkeonpemkkdjih/".into(),
            "--parent-window=123".into(),
        ];
        assert!(is_native_host_invocation(&ok_args));

        let bad_args = vec![
            r"C:\Program Files\Alcyrel\Alcyrel.exe".into(),
            "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/".into(),
        ];
        assert!(!is_native_host_invocation(&bad_args));

        let misplaced_args = vec![
            r"C:\Program Files\Alcyrel\Alcyrel.exe".into(),
            "--unrelated".into(),
            "chrome-extension://jlpjgmlhbphfaicpehpkeonpemkkdjih/".into(),
        ];
        assert!(!is_native_host_invocation(&misplaced_args));

        let extra_flag_args = vec![
            r"C:\Program Files\Alcyrel\Alcyrel.exe".into(),
            "chrome-extension://jlpjgmlhbphfaicpehpkeonpemkkdjih/".into(),
            "--unexpected-flag".into(),
        ];
        assert!(!is_native_host_invocation(&extra_flag_args));

        let bad_hwnd_args = vec![
            r"C:\Program Files\Alcyrel\Alcyrel.exe".into(),
            "chrome-extension://jlpjgmlhbphfaicpehpkeonpemkkdjih/".into(),
            "--parent-window=notanumber".into(),
        ];
        assert!(!is_native_host_invocation(&bad_hwnd_args));

        let empty_hwnd_args = vec![
            r"C:\Program Files\Alcyrel\Alcyrel.exe".into(),
            "chrome-extension://jlpjgmlhbphfaicpehpkeonpemkkdjih/".into(),
            "--parent-window=".into(),
        ];
        assert!(!is_native_host_invocation(&empty_hwnd_args));
    }

    #[test]
    fn native_host_invocation_accepts_both_argument_orders_and_rejects_duplicates() {
        let exe = r"C:\Program Files\Alcyrel\Alcyrel.exe".to_owned();
        let origin = format!("chrome-extension://{CHROME_WEB_STORE_EXTENSION_ID}/");

        // Origin only
        assert!(is_native_host_invocation(&[exe.clone(), origin.clone()]));
        // Origin followed by --parent-window
        assert!(is_native_host_invocation(&[
            exe.clone(),
            origin.clone(),
            "--parent-window=12345".into(),
        ]));
        // --parent-window followed by origin (reversed order)
        assert!(is_native_host_invocation(&[
            exe.clone(),
            "--parent-window=12345".into(),
            origin.clone(),
        ]));
        // Boundary digit counts (1 and 20 digits) in reversed order
        assert!(is_native_host_invocation(&[
            exe.clone(),
            "--parent-window=0".into(),
            origin.clone(),
        ]));
        assert!(is_native_host_invocation(&[
            exe.clone(),
            "--parent-window=12345678901234567890".into(),
            origin.clone(),
        ]));

        // Reject >20 digits, empty, negative, non-digit
        assert!(!is_native_host_invocation(&[
            exe.clone(),
            "--parent-window=123456789012345678901".into(),
            origin.clone(),
        ]));
        assert!(!is_native_host_invocation(&[
            exe.clone(),
            "--parent-window=".into(),
            origin.clone(),
        ]));
        assert!(!is_native_host_invocation(&[
            exe.clone(),
            "--parent-window=-12".into(),
            origin.clone(),
        ]));
        assert!(!is_native_host_invocation(&[
            exe.clone(),
            "--parent-window=12abc".into(),
            origin.clone(),
        ]));

        // Reject missing origin, duplicates, extra args, empty args
        assert!(!is_native_host_invocation(&[]));
        assert!(!is_native_host_invocation(std::slice::from_ref(&exe)));
        assert!(!is_native_host_invocation(&[
            exe.clone(),
            "--parent-window=12345".into(),
        ]));
        assert!(!is_native_host_invocation(&[
            exe.clone(),
            origin.clone(),
            origin.clone(),
        ]));
        assert!(!is_native_host_invocation(&[
            exe.clone(),
            "--parent-window=1".into(),
            "--parent-window=2".into(),
        ]));
        assert!(!is_native_host_invocation(&[
            exe.clone(),
            origin.clone(),
            "--parent-window=1".into(),
            "--parent-window=2".into(),
        ]));
        assert!(!is_native_host_invocation(&[
            exe,
            "--parent-window=1".into(),
            origin,
            "--extra".into(),
        ]));
    }

    #[test]
    fn native_host_invocation_handles_dev_origin_and_rejects_mixed_duplicate_origins() {
        let exe = r"C:\Program Files\Alcyrel\Alcyrel.exe".to_owned();
        let official = format!("chrome-extension://{CHROME_WEB_STORE_EXTENSION_ID}/");
        let dev_id = "abcdefghijklmnopabcdefghijklmnop";
        let dev_origin = format!("chrome-extension://{dev_id}/");

        // Valid dev ID accepted in either order with --parent-window
        assert!(is_native_host_invocation_with_dev(
            &[exe.clone(), dev_origin.clone()],
            Some(dev_id)
        ));
        assert!(is_native_host_invocation_with_dev(
            &[exe.clone(), "--parent-window=98765".into(), dev_origin.clone()],
            Some(dev_id)
        ));

        // Passing BOTH official and dev origins simultaneously must be rejected as duplicate origins
        assert!(!is_native_host_invocation_with_dev(
            &[exe.clone(), official.clone(), dev_origin.clone()],
            Some(dev_id)
        ));
        assert!(!is_native_host_invocation_with_dev(
            &[exe.clone(), dev_origin.clone(), official],
            Some(dev_id)
        ));

        // Invalid dev ID is ignored
        assert!(!is_native_host_invocation_with_dev(
            &[exe, dev_origin],
            Some("not-a-valid-32-char-id")
        ));
    }

    #[test]
    fn direct_popup_claim_none_claims_unclaimed_pair_and_signals_timer() {
        let st = ExtensionBridgeState::new();
        // No active pair -> Ok(None)
        assert_eq!(st.claim_pair(None), Ok(None));

        let (tx, mut rx) = oneshot::channel();
        {
            let mut g = st.active.lock().unwrap();
            *g = Some(ActivePair {
                id: 21,
                platforms: vec!["youtube".into()],
                already_connected: vec![],
                claimed: false,
                cancel: Some(tx),
            });
        }
        // Direct submit (pair_id: None) claims the pending pair and stops its 240s timer
        assert_eq!(st.claim_pair(None), Ok(Some(21)));
        assert_eq!(rx.try_recv(), Ok(()));
        assert!(st.is_pairing());
        // Already-claimed pair cannot be cancelled by pair_cancel or reclaimed as active snapshot
        assert!(st.active_snapshot().is_none());
        assert!(!st.handle_pair_cancel(Some(&json!(21))));
        assert_eq!(st.claim_pair(None), Ok(None));
        assert!(st.clear_if_id(21));
        assert!(!st.is_pairing());
    }

    #[test]
    fn clear_if_id_signals_cancel_timer_instead_of_dropping_silently() {
        let st = ExtensionBridgeState::new();
        let (tx, mut rx) = oneshot::channel();
        {
            let mut g = st.active.lock().unwrap();
            *g = Some(ActivePair {
                id: 7,
                platforms: vec!["youtube".into()],
                already_connected: vec![],
                claimed: false,
                cancel: Some(tx),
            });
        }
        assert!(!st.clear_if_id(99));
        assert!(st.is_pairing());
        assert!(matches!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));

        assert!(st.clear_if_id(7));
        assert!(!st.is_pairing());
        assert_eq!(
            rx.try_recv(),
            Ok(()),
            "clear_if_id must signal cancel oneshot instead of silently dropping it"
        );
    }

    #[test]
    fn pair_cancel_ignores_claimed_pair_and_signals_timer_for_unclaimed_pair() {
        let st = ExtensionBridgeState::new();
        let (tx1, mut rx1) = oneshot::channel();
        {
            let mut g = st.active.lock().unwrap();
            *g = Some(ActivePair {
                id: 10,
                platforms: vec!["youtube".into()],
                already_connected: vec![],
                claimed: false,
                cancel: Some(tx1),
            });
        }

        // Wrong pairId or malformed pairId does not cancel unclaimed pair.
        assert!(!st.handle_pair_cancel(Some(&json!(999))));
        assert!(!st.handle_pair_cancel(Some(&json!("not-a-number"))));
        assert!(st.is_pairing());
        assert!(matches!(
            rx1.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));

        // Matching pairId cancels unclaimed pair and signals timer oneshot.
        assert!(st.handle_pair_cancel(Some(&json!(10))));
        assert!(!st.is_pairing());
        assert_eq!(rx1.try_recv(), Ok(()));

        // Now start a second pair and claim it (simulating in-flight pair_submit).
        let (tx2, mut rx2) = oneshot::channel();
        {
            let mut g = st.active.lock().unwrap();
            *g = Some(ActivePair {
                id: 11,
                platforms: vec!["vk".into()],
                already_connected: vec![],
                claimed: false,
                cancel: Some(tx2),
            });
        }
        assert_eq!(st.claim_pair(Some(11)), Ok(Some(11)));
        assert!(st.is_pairing());
        assert!(
            st.active_snapshot().is_none(),
            "claimed pair should not be advertised as pending snapshot"
        );
        // Claiming immediately stops the 240s idle timeout timer.
        assert_eq!(rx2.try_recv(), Ok(()));

        // Dismissing pair.html while submit is in flight (with id or null) MUST NOT clear claimed pair.
        assert!(!st.handle_pair_cancel(Some(&json!(11))));
        assert!(!st.handle_pair_cancel(Some(&Value::Null)));
        assert!(!st.handle_pair_cancel(None));
        assert!(!st.cancel_unclaimed(Some(11)));
        assert!(st.is_pairing());

        // When apply_platform_batches finishes, clear_if_id clears the claimed pair.
        assert!(st.clear_if_id(11));
        assert!(!st.is_pairing());
    }

    #[test]
    fn serializes_concurrent_pair_submits() {
        let st = ExtensionBridgeState::new();
        let first = st.try_begin_submit();
        assert!(first.is_some());
        assert!(st.try_begin_submit().is_none());
        drop(first);
        assert!(st.try_begin_submit().is_some());
    }

    #[tokio::test]
    async fn disconnected_client_releases_writer_with_pending_reply_and_allows_reconnect() {
        let st = ExtensionBridgeState::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let client_id = st.register_client(tx.clone());
        let pending_reply = tx.clone();
        let (writer_started_tx, writer_started_rx) = oneshot::channel();
        let (writer_dropped_tx, writer_dropped_rx) = oneshot::channel::<()>();
        let writer = tauri::async_runtime::spawn(async move {
            let _drop_signal = writer_dropped_tx;
            let _ = writer_started_tx.send(());
            while rx.recv().await.is_some() {}
        });
        writer_started_rx.await.unwrap();
        drop(tx);
        assert!(st.has_online_client());

        tokio::time::timeout(Duration::from_secs(2), st.disconnect_client(client_id, writer))
            .await
            .expect("disconnect must finish while a pending reply still owns a sender");
        assert!(!st.has_online_client());
        assert!(pending_reply.is_closed());
        assert!(writer_dropped_rx.await.is_err());
        assert_eq!(st.broadcast(json!({ "type": "open_pair" })), 0);

        let (next_tx, mut next_rx) = mpsc::unbounded_channel();
        st.register_client(next_tx);
        assert!(st.has_online_client());
        assert_eq!(st.broadcast(json!({ "type": "open_pair", "pairId": 2 })), 1);
        assert_eq!(next_rx.try_recv().unwrap()["pairId"], 2);
    }

    #[test]
    fn native_frame_roundtrips_and_enforces_size_bounds() {
        let msg = br#"{"type":"ping","ok":true}"#;
        let mut wire = Vec::new();
        write_frame_sync(&mut wire, msg).unwrap();
        assert_eq!(wire.len(), 4 + msg.len());

        let mut cursor = std::io::Cursor::new(wire);
        let decoded = read_frame_sync(&mut cursor).unwrap().unwrap();
        assert_eq!(decoded, msg);
        assert!(read_frame_sync(&mut cursor).unwrap().is_none());

        // Reject zero-length and oversized frames.
        let mut zero_cursor = std::io::Cursor::new(0u32.to_le_bytes().to_vec());
        assert!(read_frame_sync(&mut zero_cursor).is_err());

        let mut huge_cursor =
            std::io::Cursor::new(((MAX_FRAME_BYTES as u32) + 1).to_le_bytes().to_vec());
        assert!(read_frame_sync(&mut huge_cursor).is_err());
    }

    #[test]
    fn builds_clean_native_host_manifest_with_pinned_origin() {
        let exe = Path::new(r"\\?\C:\Program Files\Alcyrel\Alcyrel.exe");
        let origins = vec![format!("chrome-extension://{CHROME_WEB_STORE_EXTENSION_ID}/")];
        let manifest = build_native_host_manifest(exe, &origins);
        assert_eq!(manifest["name"].as_str(), Some(NATIVE_HOST_NAME));
        assert_eq!(manifest["type"].as_str(), Some("stdio"));
        assert_eq!(
            manifest["path"].as_str(),
            Some(r"C:\Program Files\Alcyrel\Alcyrel.exe")
        );
        assert_eq!(
            manifest["allowed_origins"].as_array().unwrap(),
            &[Value::String(format!(
                "chrome-extension://{CHROME_WEB_STORE_EXTENSION_ID}/"
            ))]
        );
    }

    #[test]
    fn extension_manifest_uses_native_messaging_without_loopback_http_or_content_scripts() {
        let v: Value = serde_json::from_str(EXT_MANIFEST).expect("valid manifest.json");
        assert_eq!(v["manifest_version"].as_u64(), Some(3));
        let desc = v["description"].as_str().expect("description");
        assert!(
            desc.chars().count() <= 132,
            "Chrome Web Store caps manifest description at 132 chars, got {}",
            desc.chars().count()
        );
        let perms = v["permissions"].as_array().expect("permissions");
        assert_eq!(
            perms,
            &[
                Value::String("cookies".into()),
                Value::String("storage".into()),
                Value::String("alarms".into()),
                Value::String("nativeMessaging".into()),
            ]
        );
        let hosts: Vec<&str> = v["host_permissions"]
            .as_array()
            .expect("host_permissions")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(!hosts.iter().any(|h| h.contains("google.com")));
        assert!(!hosts.iter().any(|h| h.contains("127.0.0.1")));
        assert!(!hosts.contains(&"<all_urls>"));
        assert!(hosts.contains(&"https://*.youtube.com/*"));
        assert!(
            v.get("content_scripts").is_none(),
            "extension must not inject content scripts into any webpage or 127.0.0.1"
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn owner_only_named_pipe_verifies_self_executable_on_both_ends() {
        let name = format!(r"\\.\pipe\alcyrel-test-pipe-{}", uuid::Uuid::new_v4().simple());
        let server = win_pipe::create_owner_only_pipe_server(&name, true).unwrap();
        let name_cl = name.clone();
        let client_task = tokio::spawn(async move {
            let mut client = win_pipe::open_pipe_client_with_retry(&name_cl).await.unwrap();
            assert!(
                win_pipe::verify_server_is_self(&client),
                "client must verify pipe server executable matches current_exe"
            );
            write_frame_async(&mut client, br#"{"type":"ping"}"#)
                .await
                .unwrap();
            let reply = read_frame_async(&mut client).await.unwrap().unwrap();
            assert_eq!(reply, br#"{"type":"pong"}"#);
        });

        server.connect().await.unwrap();
        assert!(
            win_pipe::verify_client_is_self(&server),
            "server must verify pipe client executable matches current_exe"
        );
        let mut srv = server;
        let req = read_frame_async(&mut srv).await.unwrap().unwrap();
        assert_eq!(req, br#"{"type":"ping"}"#);
        write_frame_async(&mut srv, br#"{"type":"pong"}"#)
            .await
            .unwrap();
        client_task.await.unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn pipe_client_retries_transient_pipe_busy_until_next_instance_is_ready() {
        let name = format!(r"\\.\pipe\alcyrel-test-busy-{}", uuid::Uuid::new_v4().simple());
        let first_server = win_pipe::create_owner_only_pipe_server(&name, true).unwrap();
        let _first_client = win_pipe::open_pipe_client(&name).unwrap();
        first_server.connect().await.unwrap();

        // No listening instance exists right now -> immediate open fails with ERROR_PIPE_BUSY (231).
        let immediate_err = win_pipe::open_pipe_client(&name).unwrap_err();
        assert_eq!(immediate_err.raw_os_error(), Some(231));

        let name_srv = name.clone();
        let server_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            let second_server = win_pipe::create_owner_only_pipe_server(&name_srv, false).unwrap();
            second_server.connect().await.unwrap();
            assert!(win_pipe::verify_client_is_self(&second_server));
        });

        let second_client = win_pipe::open_pipe_client_with_retry(&name).await.unwrap();
        assert!(win_pipe::verify_server_is_self(&second_client));
        server_task.await.unwrap();
    }

    #[test]
    fn parses_chrome_extension_pref_states_and_versions() {
        assert!(is_version_at_least_1_2("1.2.0"));
        assert!(is_version_at_least_1_2("1.2.1"));
        assert!(is_version_at_least_1_2("1.10.0"));
        assert!(is_version_at_least_1_2("2.0.0"));
        assert!(!is_version_at_least_1_2("1.1.0"));
        assert!(!is_version_at_least_1_2("1.1.9"));
        assert!(!is_version_at_least_1_2("0.9.5"));

        let id = CHROME_WEB_STORE_EXTENSION_ID;
        let enabled = format!(
            r#"{{"extensions":{{"settings":{{"{id}":{{"manifest":{{"version":"1.2.0"}}}}}}}}}}"#
        );
        assert_eq!(
            parse_extension_pref_state(&enabled, id),
            Some(PrefExtensionStatus::Enabled)
        );

        let disabled_after_update = format!(
            r#"{{"extensions":{{"settings":{{"{id}":{{"manifest":{{"version":"1.2.0"}},"disable_reasons":[2]}}}}}}}}"#
        );
        assert_eq!(
            parse_extension_pref_state(&disabled_after_update, id),
            Some(PrefExtensionStatus::Disabled)
        );

        let disabled_by_state = format!(
            r#"{{"extensions":{{"settings":{{"{id}":{{"manifest":{{"version":"1.2.0"}},"state":0}}}}}}}}"#
        );
        assert_eq!(
            parse_extension_pref_state(&disabled_by_state, id),
            Some(PrefExtensionStatus::Disabled)
        );

        let outdated = format!(
            r#"{{"extensions":{{"settings":{{"{id}":{{"manifest":{{"version":"1.1.0"}}}}}}}}}}"#
        );
        assert_eq!(
            parse_extension_pref_state(&outdated, id),
            Some(PrefExtensionStatus::Outdated)
        );

        assert_eq!(parse_extension_pref_state(r#"{"extensions":{"settings":{}}}"#, id), None);
    }
}
