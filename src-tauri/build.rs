// An app ACL manifest makes every custom command require an explicit permission,
// so remote pages (the vk.ru session window) can never invoke them.
const COMMANDS: &[&str] = &[
    "vk_api",
    "proxy_fetch",
    "lyrics_fetch",
    "lyrics_ai",
    "whisper_probe_asset",
    "whisper_fetch_asset",
    "whisper_model_status",
    "whisper_model_clear",
    "session_status",
    "session_login",
    "session_browser_login",
    "session_browser_cancel",
    "session_logout",
    "browser_login_status",
    "browser_login_reset",
    "deep_link_take_return",
    "sc_status",
    "sc_login",
    "sc_browser_login",
    "sc_browser_cancel",
    "sc_logout",
    "sc_api",
    "sc_stream",
    "spotify_open",
    "spotify_bounds",
    "spotify_filter",
    "spotify_close",
    "spotify_control",
    "spotify_status",
    "spotify_browser",
    "extension_bridge_dir",
    "extension_bridge_open_dir",
    "extension_bridge_status",
    "extension_bridge_pair_start",
    "extension_bridge_pair_cancel",
    "yt_status",
    "yt_logout",
    "yt_home",
    "yt_search",
    "yt_section",
    "yt_stream",
    "yt_captions",
    "yt_like",
    "yt_watch_later_edit",
    "yt_subscribe",
    "audio_stream_register",
    "set_user_agent",
    "island_set_hit_rect",
    "island_configure",
    "search_open",
    "search_hide",
    "clipboard_invite_code",
    "media_update",
    "set_close_to_tray",
    "tray_hide",
    "tray_show_main",
    "tray_open_search",
    "import_wallpaper",
    "list_wallpapers",
    "delete_wallpaper",
    "journal_write",
    "journal_tail",
    "journal_open_dir",
    "send_feedback",
    "fetch_notifications",
    "window_fullscreen",
    "window_is_fullscreen",
    "app_quit",
];

fn main() {
    println!("cargo:rerun-if-changed=../extension/alcyrel-bridge");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    println!("cargo:rerun-if-changed=icons/32x32.png");
    println!("cargo:rerun-if-changed=icons/128x128.png");
    println!("cargo:rerun-if-env-changed=NOCTURNE_VK_CLIENT_ID");
    println!("cargo:rerun-if-env-changed=NOCTURNE_VK_REDIRECT_URI");
    println!("cargo:rerun-if-env-changed=NOCTURNE_VK_SCOPE");
    println!("cargo:rerun-if-env-changed=NOCTURNE_SPOTIFY_CLIENT_ID");
    println!("cargo:rerun-if-env-changed=NOCTURNE_SPOTIFY_REDIRECT_URI");
    println!("cargo:rerun-if-env-changed=NOCTURNE_SOUNDCLOUD_CLIENT_ID");
    println!("cargo:rerun-if-env-changed=NOCTURNE_SOUNDCLOUD_OAUTH_ENDPOINT");
    println!("cargo:rerun-if-env-changed=NOCTURNE_SOUNDCLOUD_REDIRECT_URI");
    // Native fixture executables need the same common-controls activation as the app binary.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rustc-link-arg-examples=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg-examples=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
    }
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
