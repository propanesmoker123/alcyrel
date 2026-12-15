//! Windows documentation build. Do not initialize the app, plugins, data stores
//! or registered IPC commands. Capture only this WebView2, never the desktop.
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{webview::NewWindowResponse, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use webview2_com::{
    take_pwstr, CapturePreviewCompletedHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment7, ICoreWebView2_8, COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
    },
};
use windows::{
    core::{Interface, PWSTR},
    Win32::{
        Foundation::HGLOBAL,
        System::Com::{StructuredStorage::CreateStreamOnHGlobal, STREAM_SEEK_SET},
    },
};

const ORIGIN: &str = "http://tauri.localhost/";
const SHOTS: &[&str] = &[
    "lyrics",
    "queue",
    "home",
    "soundcloud",
    "equalizer",
    "settings",
];

fn capture(window: WebviewWindow, file: PathBuf) {
    let app = window.app_handle().clone();
    window
        .with_webview(move |view| {
            // SAFETY: WebView2 and its callback run on the owning UI thread. The
            // stream lives through completion and owns its own memory.
            let result = (|| -> windows::core::Result<()> {
                let core = unsafe { view.controller().CoreWebView2()? };
                let stream = unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true)? };
                let data = stream.clone();
                let finished = app.clone();
                let cb = CapturePreviewCompletedHandler::create(Box::new(move |status| {
                    let saved = (|| -> Result<(), Box<dyn std::error::Error>> {
                        status?;
                        let mut buf = vec![0_u8; 16 * 1024 * 1024];
                        let mut len = 0;
                        unsafe {
                            data.Seek(0, STREAM_SEEK_SET, None)?;
                            data.Read(buf.as_mut_ptr().cast(), buf.len() as u32, Some(&mut len))
                                .ok()?;
                        }
                        let bytes = &buf[..len as usize];
                        if !bytes.ends_with(b"IEND\xaeB\x60\x82") {
                            return Err("incomplete capture".into());
                        }
                        fs::File::create_new(file)?.write_all(bytes)?;
                        Ok(())
                    })();
                    if saved.is_err() {
                        finished.exit(8);
                    }
                    Ok(())
                }));
                unsafe {
                    core.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &cb)
                }
            })();
            if result.is_err() {
                app.exit(7);
            }
        })
        .expect("capture dispatcher");
}

fn scratch() -> Option<PathBuf> {
    let root = env::temp_dir();
    if !root.is_absolute() || !root.file_name()?.to_str()?.starts_with("alcyrel-showcase-") {
        return None;
    }
    for key in ["APPDATA", "LOCALAPPDATA", "USERPROFILE", "TMP", "TEMP"] {
        if Path::new(&env::var_os(key)?) != root {
            return None;
        }
    }
    let profile = root.join("WebView2");
    if Path::new(&env::var_os("WEBVIEW2_USER_DATA_FOLDER")?) != profile {
        return None;
    }
    fs::create_dir(&profile).ok()?;
    fs::create_dir(root.join("images")).ok()?;
    Some(root)
}

pub fn run() {
    let context = tauri::generate_context!();
    let config = context.config();
    if config.identifier != "com.alcyrel.offline-showcase"
        || !config.app.windows.is_empty()
        || config.app.security.asset_protocol.enable
        || config.build.dev_url.is_some()
    {
        std::process::exit(2);
    }
    let Some(root) = scratch() else {
        std::process::exit(3)
    };
    tauri::Builder::default()
        .setup(move |app| {
            let images = root.join("images");
            let profile = root.join("WebView2");
            let window = WebviewWindowBuilder::new(
                app,
                "showcase",
                WebviewUrl::External("about:blank".parse()?),
            )
            .title("Alcyrel")
            .data_directory(profile.clone())
            .additional_browser_args(
                "--mute-audio --disable-background-networking --disable-sync --no-first-run",
            )
            .disable_drag_drop_handler()
            .on_navigation(|url| matches!(url.as_str(), "about:blank" | ORIGIN))
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .inner_size(1360., 860.)
            .decorations(false)
            .visible(false)
            .focused(false)
            .skip_taskbar(true)
            .on_document_title_changed(move |win, title| {
                if let Some(shot) = title.strip_prefix("Alcyrel:") {
                    if SHOTS.contains(&shot) {
                        capture(win, images.join(format!("{shot}.png")));
                    } else if shot == "done" {
                        let complete = SHOTS
                            .iter()
                            .all(|s| images.join(format!("{s}.png")).is_file());
                        if !complete || win.close().is_err() {
                            win.app_handle().exit(9);
                        }
                    } else if shot == "error" {
                        win.app_handle().exit(6);
                    }
                }
            })
            .build()?;
            let win = window.clone();
            window.with_webview(move |view| {
                let verified = (|| -> Result<(), Box<dyn std::error::Error>> {
                    // SAFETY: these calls and the out parameter are used on the UI
                    // thread. take_pwstr releases WebView2's allocated string.
                    let mut actual = PWSTR::null();
                    unsafe {
                        view.environment()
                            .cast::<ICoreWebView2Environment7>()?
                            .UserDataFolder(&mut actual)?;
                    }
                    if Path::new(&take_pwstr(actual)).canonicalize()? != profile.canonicalize()? {
                        return Err("unexpected WebView2 directory".into());
                    }
                    unsafe {
                        let controller = view.controller();
                        controller
                            .CoreWebView2()?
                            .cast::<ICoreWebView2_8>()?
                            .SetIsMuted(true)?;
                        controller.SetIsVisible(true)?;
                    }
                    win.navigate(ORIGIN.parse()?)?;
                    Ok(())
                })();
                if verified.is_err() {
                    win.app_handle().exit(4);
                }
            })?;
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(55));
                handle.exit(5);
            });
            Ok(())
        })
        .run(context)
        .expect("offline documentation window");
}
