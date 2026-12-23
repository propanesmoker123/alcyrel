use std::sync::{
    atomic::{AtomicU32, Ordering},
    Mutex,
};
use std::time::Duration;

use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use url::Url;

use super::{
    ensure_webview, eval, rules, script_error, spotify_webview_profile, SpotifyState,
};

const LABEL_PREFIX: &str = "spotify-sign-in-";
const POPUP_PREFIX: &str = "spotify-popup-";
const OPEN_ERROR: &str = "Не удалось открыть окно входа Spotify. Попробуйте снова.";
const RELOAD_ERROR: &str = "Spotify подтвердил вход. Плеер загружается, подождите немного.";
const GOOGLE_EMAIL_HELP: &str =
    "Google блокирует вход из сторонних плееров — введите вашу почту @gmail.com в поле «Электронная почта» в окне входа, Spotify пришлёт 6-значный код.";
const SIGNED_IN_PROBE: &str = r#"location.origin === 'https://open.spotify.com'
    && !document.querySelector('[data-testid="login-button"], [data-testid="signup-button"]')
    && !!document.querySelector('[data-testid="user-widget-link"], [data-testid="user-widget-avatar"]')"#;

const SHOW_GOOGLE_HINT_JS: &str = r#"(() => {
  try {
    const id = 'alcyrel-google-hint';
    let box = document.getElementById(id);
    if (!box) {
      box = document.createElement('div');
      box.id = id;
      box.setAttribute('role', 'status');
      box.style.cssText = 'position:fixed;bottom:10px;left:10px;right:10px;z-index:2147483647;max-width:440px;margin:0 auto;padding:9px 12px;border-radius:11px;background:rgba(24,24,29,0.96);border:1px solid rgba(255,255,255,0.14);box-shadow:0 10px 28px rgba(0,0,0,0.55);color:#f5f5f7;font:12px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;align-items:center;gap:10px;cursor:pointer;';
      const text = document.createElement('div');
      text.style.cssText = 'flex:1;min-width:0;color:rgba(235,235,245,0.88);';
      text.textContent = 'Впишите ваш @gmail.com в поле почты выше — Spotify пришлёт 6-значный код входа.';
      const close = document.createElement('button');
      close.type = 'button';
      close.setAttribute('aria-label', 'Закрыть подсказку');
      close.textContent = '×';
      close.style.cssText = 'background:transparent;border:0;color:rgba(235,235,245,0.65);font:600 17px/1 system-ui,sans-serif;padding:0 2px;cursor:pointer;flex:none;';
      box.onclick = () => box.remove();
      box.appendChild(text);
      box.appendChild(close);
      (document.body || document.documentElement).appendChild(box);
      setTimeout(() => document.getElementById(id)?.remove(), 8000);
    } else {
      box.animate?.([{ transform: 'scale(0.98)' }, { transform: 'scale(1)' }], { duration: 150 });
    }
    const focusEmail = () => {
      document.querySelectorAll('input[disabled], button[disabled]').forEach((el) => {
        if (el instanceof HTMLInputElement || el instanceof HTMLButtonElement) el.disabled = false;
      });
      const input = document.querySelector('#login-username, input[autocomplete="username"], input[type="email"], input[type="text"]');
      if (input instanceof HTMLElement) {
        input.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
        input.focus();
        input.addEventListener('input', () => document.getElementById(id)?.remove(), { once: true });
      }
    };
    focusEmail();
    setTimeout(focusEmail, 180);
  } catch {}
})()"#;

static POPUPS: AtomicU32 = AtomicU32::new(0);

fn current(st: &SpotifyState) -> Option<String> {
    st.login_window.lock().ok().and_then(|label| label.clone())
}

pub(super) fn is_open(st: &SpotifyState) -> bool {
    current(st).is_some()
}

fn popup_prefix(label: &str) -> String {
    format!(
        "{POPUP_PREFIX}{}-",
        label.strip_prefix(LABEL_PREFIX).unwrap_or(label)
    )
}

fn close_popups(app: &AppHandle, label: &str) {
    let prefix = popup_prefix(label);
    for (win_label, window) in app.webview_windows() {
        if win_label.starts_with(&prefix) {
            let _ = window.destroy();
        }
    }
}

fn forget_window(slot: &Mutex<Option<String>>, label: &str) -> bool {
    let Ok(mut current) = slot.lock() else {
        return false;
    };
    if current.as_deref() != Some(label) {
        return false;
    }
    *current = None;
    true
}

fn publish_closed(app: &AppHandle, label: &str) {
    close_popups(app, label);
    if forget_window(&app.state::<SpotifyState>().login_window, label) {
        let _ = app.emit_to("main", "spotify:page", ());
    }
}

// The caller holds the player gate so a concurrent close, sign-out or completed
// sign-in cannot race with creation of another sign-in window.
pub(super) fn close(app: &AppHandle, st: &SpotifyState) -> Result<(), String> {
    let Some(label) = current(st) else {
        return Ok(());
    };
    close_popups(app, &label);
    if let Some(window) = app.get_webview_window(&label) {
        window.destroy().map_err(script_error)?;
    }
    publish_closed(app, &label);
    Ok(())
}

/// Google blocks both embedded WebView2 and CDP-debugged browser windows (`signin/rejected`).
/// Keep the Spotify sign-in window open, close any transient Google popup, focus the email input,
/// and show a clear inline banner explaining how to sign in with the same `@gmail.com` via 6-digit code.
fn show_google_email_hint(app: &AppHandle, parent_label: &str, source_label: Option<&str>) {
    let app = app.clone();
    let parent_label = parent_label.to_owned();
    let popup_to_close = source_label
        .filter(|src| *src != parent_label)
        .map(str::to_owned);
    tauri::async_runtime::spawn(async move {
        if let Some(popup_label) = popup_to_close {
            if let Some(popup) = app.get_webview_window(&popup_label) {
                let _ = popup.destroy();
            }
        }
        let _ = app.emit_to("main", "spotify:login-help", GOOGLE_EMAIL_HELP);
        if let Some(window) = app.get_webview_window(&parent_label) {
            let _ = window.unminimize();
            let _ = window.set_focus();
            let _ = window.eval(SHOW_GOOGLE_HINT_JS);
        }
    });
}

fn handle_navigation(
    app: &AppHandle,
    parent_label: &str,
    source_label: &str,
    url: &Url,
    allow_blank: bool,
) -> bool {
    if rules::is_google_login(url) {
        show_google_email_hint(app, parent_label, Some(source_label));
        return false;
    }
    if allow_blank && url.as_str() == "about:blank" {
        return true;
    }
    rules::player_login_allowed_navigation(url)
}

pub(super) fn open(app: &AppHandle, st: &SpotifyState) -> Result<(), String> {
    if let Some(label) = current(st) {
        let windows = app.webview_windows();
        let prefix = popup_prefix(&label);
        let target = windows
            .iter()
            .find(|(key, w)| key.starts_with(&prefix) && w.is_visible().unwrap_or(false))
            .map(|(_, w)| w)
            .or_else(|| windows.get(&label));
        if let Some(window) = target {
            let _ = window.unminimize();
            window.show().map_err(|_| OPEN_ERROR)?;
            return window.set_focus().map_err(|_| OPEN_ERROR.into());
        }
    }

    let label = format!("{LABEL_PREFIX}{}", uuid::Uuid::new_v4().simple());
    let url = Url::parse(rules::PLAYER_LOGIN_URL).map_err(script_error)?;
    let profile = spotify_webview_profile(app)?;
    let navigation_app = app.clone();
    let navigation_label = label.clone();
    let popup_app = app.clone();
    let popup_label = label.clone();
    let popup_dir = profile.clone();
    let popup_prefix_str = popup_prefix(&label);
    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url));
    let window = crate::net_proxy::service_window(app, builder)
        .data_directory(profile)
        .title("Вход в Spotify — Alcyrel")
        .inner_size(600.0, 760.0)
        .center()
        .visible(false)
        .on_navigation(move |url| {
            handle_navigation(
                &navigation_app,
                &navigation_label,
                &navigation_label,
                url,
                false,
            )
        })
        .on_new_window(move |url, features| {
            if rules::is_google_login(&url) {
                show_google_email_hint(&popup_app, &popup_label, None);
                return NewWindowResponse::Deny;
            }
            if url.as_str() != "about:blank" && !rules::player_login_allowed_navigation(&url) {
                return NewWindowResponse::Deny;
            }
            if popup_app
                .webview_windows()
                .keys()
                .filter(|l| l.starts_with(POPUP_PREFIX))
                .count()
                >= 3
            {
                return NewWindowResponse::Deny;
            }
            let n = POPUPS.fetch_add(1, Ordering::Relaxed);
            let child_label = format!("{popup_prefix_str}{n}");
            let blank: Url = "about:blank".parse().expect("about:blank");
            let child_nav_app = popup_app.clone();
            let child_parent_label = popup_label.clone();
            let child_source_label = child_label.clone();
            let nested_app = popup_app.clone();
            let nested_parent_label = popup_label.clone();
            let nested_source_label = child_label.clone();
            let builder = WebviewWindowBuilder::new(&popup_app, child_label, WebviewUrl::External(blank));
            match crate::net_proxy::service_window(&popup_app, builder)
                .window_features(features)
                .data_directory(popup_dir.clone())
                .title("Вход — Spotify (Alcyrel)")
                .on_navigation(move |nav_url| {
                    handle_navigation(
                        &child_nav_app,
                        &child_parent_label,
                        &child_source_label,
                        nav_url,
                        true,
                    )
                })
                .on_new_window(move |nested, _| {
                    if rules::is_google_login(&nested) {
                        show_google_email_hint(
                            &nested_app,
                            &nested_parent_label,
                            Some(&nested_source_label),
                        );
                    }
                    NewWindowResponse::Deny
                })
                .on_download(|_, _| false)
                .build()
            {
                Ok(window) => NewWindowResponse::Create { window },
                Err(_) => NewWindowResponse::Deny,
            }
        })
        .on_download(|_, _| false)
        .build()
        .map_err(|_| OPEN_ERROR)?;
    {
        let mut active = st.login_window.lock().map_err(|_| OPEN_ERROR)?;
        *active = Some(label.clone());
    }
    let closed_app = app.clone();
    let closed_label = label.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            publish_closed(&closed_app, &closed_label);
        }
    });
    if window.show().and_then(|_| window.set_focus()).is_err() {
        let _ = close(app, st);
        return Err(OPEN_ERROR.into());
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        watch_sign_in(app, label).await;
    });
    Ok(())
}

async fn watch_sign_in(app: AppHandle, label: String) {
    let st = app.state::<SpotifyState>();
    let mut warned = false;
    while current(&st).as_deref() == Some(label.as_str()) {
        let Some(window) = app.get_webview_window(&label) else {
            publish_closed(&app, &label);
            return;
        };
        let at_player = window.url().is_ok_and(|url| {
            rules::allowed_navigation(&url) && url.host_str() == Some("open.spotify.com")
        });
        if at_player
            && eval(window.as_ref(), SIGNED_IN_PROBE)
                .await
                .is_ok_and(|value| value == "true")
        {
            let _gate = st.gate.lock().await;
            if current(&st).as_deref() != Some(label.as_str()) {
                return;
            }
            if reload_player(&app, &st)
                .and_then(|_| close(&app, &st))
                .is_ok()
            {
                crate::tray::show_main(&app);
                return;
            }
            if !warned {
                warned = true;
                let _ = app.emit_to("main", "spotify:login-help", RELOAD_ERROR);
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

fn reload_player(app: &AppHandle, st: &SpotifyState) -> Result<(), String> {
    st.ready.store(false, Ordering::Relaxed);
    st.harmony_ready.store(false, Ordering::Relaxed);
    st.cookie_checked.store(false, Ordering::Relaxed);
    st.has_cookie.store(false, Ordering::Relaxed);
    let home = rules::target_url("home", None)?;
    let (view, created) = ensure_webview(app, st, home.clone())?;
    if !created {
        view.navigate(home).map_err(script_error)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_current_sign_in_window_can_clear_its_status() {
        let slot = Mutex::new(Some("spotify-sign-in-active".to_owned()));
        assert!(!forget_window(&slot, "spotify-sign-in-obsolete"));
        assert_eq!(
            slot.lock().unwrap().as_deref(),
            Some("spotify-sign-in-active")
        );
        assert!(forget_window(&slot, "spotify-sign-in-active"));
        assert!(!forget_window(&slot, "spotify-sign-in-active"));
        assert!(slot.lock().unwrap().is_none());
    }

    #[test]
    fn popup_prefix_scopes_popups_to_their_parent_sign_in_attempt() {
        assert_eq!(popup_prefix("spotify-sign-in-abc123"), "spotify-popup-abc123-");
        assert!("spotify-popup-abc123-0".starts_with(&popup_prefix("spotify-sign-in-abc123")));
        assert!(!"spotify-popup-other-0".starts_with(&popup_prefix("spotify-sign-in-abc123")));
    }
}
