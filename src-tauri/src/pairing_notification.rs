//! Invitations and comparisons belong to this process. No names, URLs or digits go into Windows history.
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{ipc::Channel, Manager, WebviewWindow};
use windows::core::{Interface, HSTRING};
use windows::Data::Xml::Dom::XmlDocument;
use windows::Foundation::{DateTime, IReference, PropertyValue, TypedEventHandler};
use windows::UI::Notifications::{ToastNotification, ToastNotificationManager, ToastNotifier};

const GROUP: &str = "pairing";
const COMPARISON_XML: &str = r#"<toast><visual><binding template="ToastGeneric">
    <text>Слушать вместе</text>
    <text>Друг выбрал вас в Alcyrel. Нажмите, чтобы подтвердить код защиты.</text>
</binding></visual></toast>"#;
const INVITATION_XML: &str = r#"<toast><visual><binding template="ToastGeneric">
    <text>Слушать вместе</text>
    <text>Друг приглашает слушать вместе без кода. Нажмите, чтобы открыть в Alcyrel.</text>
</binding></visual></toast>"#;

fn notification_xml(invitation: Option<bool>) -> &'static str {
    if invitation.unwrap_or(false) {
        INVITATION_XML
    } else {
        COMPARISON_XML
    }
}

#[derive(Default)]
pub struct PairingNotification(Mutex<Option<Banner>>);

struct Banner {
    id: String,
    app_id: HSTRING,
    notifier: ToastNotifier,
    toast: ToastNotification,
    activated: i64,
}

impl Drop for Banner {
    fn drop(&mut self) {
        let _ = self.toast.RemoveActivated(self.activated);
        let _ = self.notifier.Hide(&self.toast);
        if let Ok(history) = ToastNotificationManager::History() {
            let _ = history.RemoveGroupedTagWithId(
                &self.id.as_str().into(),
                &GROUP.into(),
                &self.app_id,
            );
        }
    }
}

impl PairingNotification {
    pub fn clear(&self, id: Option<&str>) {
        let mut current = self.0.lock().unwrap_or_else(|e| e.into_inner());
        // A delayed IPC cleanup for the previous comparison must not remove its successor.
        if current
            .as_ref()
            .is_some_and(|b| id.is_none_or(|id| id == b.id))
        {
            let old = current.take();
            drop(current);
            drop(old);
        }
    }
}

fn expiration(now_ms: i64, expires_at: i64, invitation: bool) -> Option<DateTime> {
    // WinRT ticks are measured in 100 ns units since 1601.
    const EPOCH: i64 = 116_444_736_000_000_000;
    let lifetime_ms = if invitation { 300_000 } else { 120_000 };
    if expires_at <= now_ms || expires_at > now_ms + lifetime_ms {
        return None;
    }
    Some(DateTime {
        UniversalTime: EPOCH + expires_at * 10_000,
    })
}

fn make_banner(
    app_id: HSTRING,
    expires: DateTime,
    on_click: Channel<()>,
    invitation: Option<bool>,
) -> windows::core::Result<Banner> {
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&app_id)?;
    let document = XmlDocument::new()?;
    document.LoadXml(&notification_xml(invitation).into())?;
    let toast = ToastNotification::CreateToastNotification(&document)?;
    let id = uuid::Uuid::new_v4().simple().to_string()[..16].to_owned();
    toast.SetTag(&id.as_str().into())?;
    toast.SetGroup(&GROUP.into())?;
    toast.SetExpirationTime(
        &PropertyValue::CreateDateTime(expires)?.cast::<IReference<DateTime>>()?,
    )?;
    // Keep the handler alive after the banner disappears, for clicks from Notification Center.
    let activated = toast.Activated(&TypedEventHandler::new(move |_, _| {
        let _ = on_click.send(());
        Ok(())
    }))?;
    let banner = Banner {
        id,
        app_id,
        notifier,
        toast,
        activated,
    };
    banner.notifier.Show(&banner.toast)?;
    Ok(banner)
}

/// Suppress the Windows toast only when the user is already looking at the focused main window.
fn should_suppress_banner(visible: bool, minimized: bool, focused: bool) -> bool {
    visible && !minimized && focused
}

#[tauri::command]
pub fn show_pairing_notification(
    window: WebviewWindow,
    expires_at: i64,
    on_click: Channel<()>,
    invitation: Option<bool>,
) -> Result<Option<String>, String> {
    // Read the real window state at delivery, including minimize/restore or backgrounded behind a browser/game.
    let visible = window.is_visible().unwrap_or(true);
    let minimized = window.is_minimized().unwrap_or(false);
    let focused = window.is_focused().unwrap_or(true);
    if window.label() != "main"
        || crate::QUITTING.load(std::sync::atomic::Ordering::Acquire)
        || should_suppress_banner(visible, minimized, focused)
    {
        return Ok(None);
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    let Some(expires) = expiration(now, expires_at, invitation.unwrap_or(false)) else {
        return Ok(None);
    };
    let app_id = &window.config().identifier;
    // A standalone EXE has no NSIS Start menu shortcut. Give it the same per-user identity.
    let key = format!(r"Software\Classes\AppUserModelId\{app_id}");
    // SAFETY: set_reg_sz owns its UTF-16 buffers and closes the per-user registry handle.
    unsafe { crate::deep_link::set_reg_sz(&key, Some("DisplayName"), "Alcyrel")? };
    let banner = make_banner(app_id.as_str().into(), expires, on_click, invitation)
        .map_err(|e| e.to_string())?;
    let id = banner.id.clone();
    let state = window.state::<PairingNotification>();
    let old = state
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .replace(banner);
    drop(old);
    Ok(Some(id))
}

#[tauri::command]
pub fn clear_pairing_notification(window: WebviewWindow, id: String) {
    if window.label() == "main" {
        window.state::<PairingNotification>().clear(Some(&id));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notifications_expire_with_the_invitation_or_comparison() {
        let now = 1_800_000_000_000;
        assert!(expiration(now, now - 1, true).is_none());
        assert!(expiration(now, now, false).is_none());
        assert!(expiration(now, now + 120_001, false).is_none());
        assert!(expiration(now, now + 300_000, true).is_some());
        assert!(expiration(now, now + 300_001, true).is_none());
        assert!(expiration(now, i64::MAX, false).is_none());
        assert_eq!(
            expiration(now, now + 120_000, false).unwrap().UniversalTime,
            134_444_737_200_000_000
        );
    }

    #[test]
    fn invitations_are_opt_in_and_the_default_remains_a_comparison() {
        assert_eq!(notification_xml(None), notification_xml(Some(false)));
        assert!(notification_xml(None).contains("Друг выбрал вас"));
        assert!(notification_xml(Some(true)).contains("Друг приглашает"));
    }

    #[test]
    fn both_notifications_are_static_and_contain_no_digits_or_launch_arguments() {
        for xml in [COMPARISON_XML, INVITATION_XML] {
            let document = XmlDocument::new().unwrap();
            document.LoadXml(&xml.into()).unwrap();
            assert_eq!(
                document
                    .GetElementsByTagName(&"text".into())
                    .unwrap()
                    .Length()
                    .unwrap(),
                2
            );
            assert!(!xml.contains("launch="));
            assert!(!xml.contains("arguments="));
            assert!(!xml.chars().any(|c| c.is_ascii_digit()));
        }
    }

    #[test]
    fn suppresses_banner_only_when_main_window_is_visible_unminimized_and_focused() {
        assert!(should_suppress_banner(true, false, true));
        // Hidden in tray, minimized to taskbar, or covered by another window (game/browser) -> show toast.
        assert!(!should_suppress_banner(false, false, false));
        assert!(!should_suppress_banner(false, false, true));
        assert!(!should_suppress_banner(true, true, false));
        assert!(!should_suppress_banner(true, true, true));
        assert!(!should_suppress_banner(true, false, false));
    }
}
