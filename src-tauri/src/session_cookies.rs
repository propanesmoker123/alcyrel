//! Preserve host-only versus parent-domain cookie scope across Chromium browsers and WebView2.

#[derive(Clone, Debug, PartialEq)]
pub struct SessionCookie {
    pub cookie: cookie::Cookie<'static>,
    pub domain: String,
}

pub fn read_for_urls(view: &tauri::Webview, urls: &[&str]) -> Vec<SessionCookie> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::<(String, String, String)>::new();
    for &target_url in urls {
        let Ok(url) = target_url.parse::<url::Url>() else {
            continue;
        };
        let fallback_host = url.host_str().unwrap_or_default().to_owned();
        let Ok(jar) = view.cookies_for_url(url) else {
            continue;
        };
        for c in jar {
            let name = c.name().to_owned();
            if name.is_empty() {
                continue;
            }
            let raw_dom = c.domain().unwrap_or(&fallback_host).to_ascii_lowercase();
            let domain = if raw_dom.is_empty() {
                fallback_host.clone()
            } else if raw_dom.starts_with('.') || raw_dom.eq_ignore_ascii_case("spotify.com") {
                if raw_dom.starts_with('.') { raw_dom } else { format!(".{raw_dom}") }
            } else {
                raw_dom
            };
            let path = c.path().unwrap_or("/").to_owned();
            let key = (name.clone(), domain.clone(), path.clone());
            if !seen.insert(key) {
                continue;
            }
            let mut owned = cookie::Cookie::new(name, c.value().to_owned());
            owned.set_path(path);
            if let Some(sec) = c.secure() {
                owned.set_secure(sec);
            }
            if let Some(http_only) = c.http_only() {
                owned.set_http_only(http_only);
            }
            if let Some(dt) = c.expires_datetime() {
                owned.set_expires(dt);
            }
            if let Some(ss) = c.same_site() {
                owned.set_same_site(ss);
            }
            out.push(SessionCookie {
                cookie: owned,
                domain,
            });
        }
    }
    out
}

/// True when `cookie_domain` (with or without leading/trailing dots) belongs to one of
/// `base_domains` or any of their subdomains, strictly respecting dot boundaries.
pub fn cookie_domain_matches(cookie_domain: &str, base_domains: &[&str]) -> bool {
    let dom = cookie_domain.trim().trim_matches('.').to_ascii_lowercase();
    if dom.is_empty() {
        return false;
    }
    base_domains.iter().any(|&raw_base| {
        let base = raw_base.trim().trim_matches('.').to_ascii_lowercase();
        !base.is_empty()
            && (dom == base
                || (dom.len() > base.len()
                    && dom.ends_with(&base)
                    && dom.as_bytes()[dom.len() - base.len() - 1] == b'.'))
    })
}

#[cfg(windows)]
pub async fn clear_for_domains(
    view: &tauri::Webview,
    base_domains: &[&str],
    error_msg: &'static str,
) -> Result<(), String> {
    use webview2_com::{take_pwstr, GetCookiesCompletedHandler, Microsoft::Web::WebView2::Win32::*};
    use windows::core::{Interface, HSTRING, PWSTR};

    let targets: Vec<String> = base_domains.iter().map(|s| (*s).to_owned()).collect();
    let (tx, rx) = tokio::sync::oneshot::channel();
    view.with_webview(move |platform| {
        let _ = (|| -> windows::core::Result<()> {
            unsafe {
                let core = platform.controller().CoreWebView2()?.cast::<ICoreWebView2_2>()?;
                let manager = core.CookieManager()?;
                let manager_for_cb = manager.clone();
                let handler = GetCookiesCompletedHandler::create(Box::new(move |hr, list| {
                    let ok = hr.is_ok();
                    if ok {
                        let refs: Vec<&str> = targets.iter().map(String::as_str).collect();
                        if let Some(list) = list {
                            let mut count = 0u32;
                            if list.Count(&mut count).is_ok() {
                                for idx in 0..count {
                                    if let Ok(cookie) = list.GetValueAtIndex(idx) {
                                        let mut raw_dom = PWSTR::null();
                                        if cookie.Domain(&mut raw_dom).is_ok() {
                                            let dom = take_pwstr(raw_dom);
                                            if cookie_domain_matches(&dom, &refs) {
                                                let _ = manager_for_cb.DeleteCookie(&cookie);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    let _ = tx.send(ok);
                    Ok(())
                }));
                // Empty URI enumerates every cookie in the profile so no subdomain cookie can escape.
                manager.GetCookies(&HSTRING::new(), &handler)?;
            }
            Ok(())
        })();
    })
    .map_err(|_| error_msg.to_owned())?;

    match tokio::time::timeout(std::time::Duration::from_secs(4), rx).await {
        Ok(Ok(true)) => Ok(()),
        _ => Err(error_msg.into()),
    }
}

#[cfg(not(windows))]
pub async fn clear_for_domains(
    _view: &tauri::Webview,
    _base_domains: &[&str],
    error_msg: &'static str,
) -> Result<(), String> {
    Err(error_msg.into())
}

#[cfg(windows)]
pub async fn clear_for_urls(
    view: &tauri::Webview,
    urls: &[&str],
    error_msg: &'static str,
) -> Result<(), String> {
    use webview2_com::{GetCookiesCompletedHandler, Microsoft::Web::WebView2::Win32::*};
    use windows::core::{Interface, HSTRING};

    for &target_url in urls {
        let uri = target_url.to_owned();
        let (tx, rx) = tokio::sync::oneshot::channel();
        view.with_webview(move |platform| {
            let _ = (|| -> windows::core::Result<()> {
                unsafe {
                    let core = platform.controller().CoreWebView2()?.cast::<ICoreWebView2_2>()?;
                    let manager = core.CookieManager()?;
                    let manager_for_cb = manager.clone();
                    let handler = GetCookiesCompletedHandler::create(Box::new(move |hr, list| {
                        let ok = hr.is_ok();
                        if ok {
                            if let Some(list) = list {
                                let mut count = 0u32;
                                if list.Count(&mut count).is_ok() {
                                    for idx in 0..count {
                                        if let Ok(cookie) = list.GetValueAtIndex(idx) {
                                            let _ = manager_for_cb.DeleteCookie(&cookie);
                                        }
                                    }
                                }
                            }
                        }
                        let _ = tx.send(ok);
                        Ok(())
                    }));
                    manager.GetCookies(&HSTRING::from(uri), &handler)?;
                }
                Ok(())
            })();
        })
        .map_err(|_| error_msg.to_owned())?;

        match tokio::time::timeout(std::time::Duration::from_secs(4), rx).await {
            Ok(Ok(true)) => {}
            _ => return Err(error_msg.into()),
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub async fn clear_for_urls(
    _view: &tauri::Webview,
    _urls: &[&str],
    error_msg: &'static str,
) -> Result<(), String> {
    Err(error_msg.into())
}

#[cfg(windows)]
pub async fn write(
    view: &tauri::Webview,
    cookies: Vec<SessionCookie>,
    error_msg: &'static str,
) -> Result<(), String> {
    write_with_default_ttl(view, cookies, None, error_msg).await
}

#[cfg(windows)]
pub async fn write_with_default_ttl(
    view: &tauri::Webview,
    cookies: Vec<SessionCookie>,
    default_ttl_secs: Option<i64>,
    error_msg: &'static str,
) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use windows::core::{Interface, HSTRING};

    let fallback_expires = default_ttl_secs.and_then(|ttl| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .map(|d| (d.as_secs() as i64).saturating_add(ttl) as f64)
    });

    let (tx, rx) = tokio::sync::oneshot::channel();
    view.with_webview(move |platform| {
        let result = (|| -> windows::core::Result<bool> {
            unsafe {
                let core = platform.controller().CoreWebView2()?.cast::<ICoreWebView2_2>()?;
                let manager = core.CookieManager()?;
                let total = cookies.len();
                let mut written = 0usize;
                for session in cookies {
                    let cookie = session.cookie;
                    // Tauri's generic Cookie API strips leading dots; WebView2 uses leading '.' for domain cookies.
                    let Ok(item) = manager.CreateCookie(
                        &HSTRING::from(cookie.name()),
                        &HSTRING::from(cookie.value()),
                        &HSTRING::from(session.domain),
                        &HSTRING::from(cookie.path().unwrap_or("/")),
                    ) else {
                        continue;
                    };
                    if item.SetIsSecure(cookie.secure().unwrap_or(false)).is_err() {
                        continue;
                    }
                    if item.SetIsHttpOnly(cookie.http_only().unwrap_or(false)).is_err() {
                        continue;
                    }
                    if let Some(expires) = cookie.expires_datetime() {
                        let _ = item.SetExpires(expires.unix_timestamp() as f64);
                    } else if let Some(exp) = fallback_expires {
                        let _ = item.SetExpires(exp);
                    }
                    if let Some(site) = cookie.same_site() {
                        let _ = item.SetSameSite(match site {
                            cookie::SameSite::Strict => COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT,
                            cookie::SameSite::Lax => COREWEBVIEW2_COOKIE_SAME_SITE_KIND_LAX,
                            cookie::SameSite::None => COREWEBVIEW2_COOKIE_SAME_SITE_KIND_NONE,
                        });
                    }
                    if manager.AddOrUpdateCookie(&item).is_ok() {
                        written += 1;
                    }
                }
                Ok(total == 0 || written > 0)
            }
        })();
        let _ = tx.send(matches!(result, Ok(true)));
    })
    .map_err(|_| error_msg.to_owned())?;
    match tokio::time::timeout(std::time::Duration::from_secs(4), rx).await {
        Ok(Ok(true)) => Ok(()),
        _ => Err(error_msg.into()),
    }
}

/// Promotes session-only cookies (`IsSession == TRUE`) on `urls` to persistent cookies so WebView2
/// preserves SSO sessions across application restarts.
#[cfg(windows)]
#[allow(dead_code)]
pub async fn promote_session_cookies_for_urls(
    view: &tauri::Webview,
    urls: &[&str],
    ttl_secs: i64,
) {
    use webview2_com::{GetCookiesCompletedHandler, Microsoft::Web::WebView2::Win32::*};
    use windows::core::{Interface, HSTRING};

    let Some(target_expires) = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| (d.as_secs() as i64).saturating_add(ttl_secs) as f64)
    else {
        return;
    };

    for &target_url in urls {
        let uri = target_url.to_owned();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let scheduled = view.with_webview(move |platform| {
            let _ = (|| -> windows::core::Result<()> {
                unsafe {
                    let core = platform.controller().CoreWebView2()?.cast::<ICoreWebView2_2>()?;
                    let manager = core.CookieManager()?;
                    let manager_for_cb = manager.clone();
                    let handler = GetCookiesCompletedHandler::create(Box::new(move |hr, list| {
                        if hr.is_ok() {
                            if let Some(list) = list {
                                let mut count = 0u32;
                                if list.Count(&mut count).is_ok() {
                                    for idx in 0..count {
                                        if let Ok(cookie) = list.GetValueAtIndex(idx) {
                                            let mut is_session = windows::core::BOOL::default();
                                            if cookie.IsSession(&mut is_session).is_ok() && is_session.as_bool() {
                                                let _ = cookie.SetExpires(target_expires);
                                                let _ = manager_for_cb.AddOrUpdateCookie(&cookie);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        let _ = tx.send(());
                        Ok(())
                    }));
                    manager.GetCookies(&HSTRING::from(uri), &handler)?;
                }
                Ok(())
            })();
        });
        if scheduled.is_ok() {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(3), rx).await;
        }
    }
}

#[cfg(not(windows))]
pub async fn write(
    _view: &tauri::Webview,
    _cookies: Vec<SessionCookie>,
    error_msg: &'static str,
) -> Result<(), String> {
    Err(error_msg.into())
}

#[cfg(not(windows))]
pub async fn write_with_default_ttl(
    _view: &tauri::Webview,
    _cookies: Vec<SessionCookie>,
    _default_ttl_secs: Option<i64>,
    error_msg: &'static str,
) -> Result<(), String> {
    Err(error_msg.into())
}

#[cfg(not(windows))]
#[allow(dead_code)]
pub async fn promote_session_cookies_for_urls(
    _view: &tauri::Webview,
    _urls: &[&str],
    _ttl_secs: i64,
) {
}

#[cfg(test)]
mod tests {
    use super::cookie_domain_matches;

    #[test]
    fn cookie_domain_matching_covers_all_subdomains_and_rejects_foreign_hosts() {
        let vk = &["vk.ru", "vk.com", "vk.me"];
        for allowed in [
            "vk.ru",
            ".vk.ru",
            "login.vk.ru",
            "id.vk.ru",
            "api.vk.ru",
            "m.vk.ru",
            "oauth.vk.ru",
            "VK.COM",
            ".vk.com",
            "api.vk.com",
            "oauth.vk.com",
            "vk.me",
            ".vk.me",
            "sub.vk.me",
        ] {
            assert!(cookie_domain_matches(allowed, vk), "should match VK cookie domain: {allowed}");
        }
        for foreign in [
            "",
            ".",
            "notvk.ru",
            "evilvk.com",
            "vk.ru.evil.com",
            "vk.com.attacker.test",
            "open.spotify.com",
            ".spotify.com",
            "soundcloud.com",
            "youtube.com",
            "tauri.localhost",
            "localhost",
        ] {
            assert!(!cookie_domain_matches(foreign, vk), "must not match foreign domain: {foreign}");
        }
    }
}
