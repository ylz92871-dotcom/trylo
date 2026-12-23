// Trylo Desktop — Tauri command: show_desktop_notification.
//
// Native OS toast for background task events (run finished, approval or
// question waiting). The webview decides what/when; this command delivers
// the toast, brings the main window back when the user clicks it, and echoes
// the request back on `trylo://notification-activated` so the renderer can
// jump to the originating conversation.

use notify_rust::Notification;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

pub const NOTIFICATION_ACTIVATED_EVENT: &str = "trylo://notification-activated";
const MAX_TITLE_CHARS: usize = 80;
const MAX_BODY_CHARS: usize = 240;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationTarget {
    pub project_key: String,
    pub conversation_id: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopNotificationRequest {
    pub id: String,
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<NotificationTarget>,
}

fn clamp_chars(text: &str, max: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max {
        return trimmed.to_string();
    }
    let mut clamped: String = trimmed.chars().take(max).collect();
    clamped.push('…');
    clamped
}

/// Presents one native toast and watches for a click on a helper thread.
/// Side-effect failures stay in the log: a missing toast must never break
/// the user flow that triggered it.
#[tauri::command]
pub fn show_desktop_notification(app: AppHandle, request: DesktopNotificationRequest) {
    let title = clamp_chars(&request.title, MAX_TITLE_CHARS);
    let body = clamp_chars(&request.body, MAX_BODY_CHARS);
    if title.is_empty() && body.is_empty() {
        return;
    }

    let spawn = std::thread::Builder::new()
        .name("trylo-notification".to_string())
        .spawn(move || {
            present_notification(&app, &request, &title, &body);
        });
    if let Err(error) = spawn {
        eprintln!("[notification] helper thread failed: {error}");
    }
}

fn present_notification(
    app: &AppHandle,
    request: &DesktopNotificationRequest,
    title: &str,
    body: &str,
) {
    #[cfg(target_os = "macos")]
    {
        let identifier = app.config().identifier.clone();
        let application = if tauri::is_dev() {
            "com.apple.Terminal"
        } else {
            identifier.as_str()
        };
        let _ = notify_rust::set_application(application);
    }

    let mut notification = Notification::new();
    notification.appname("Trylo").summary(title).body(body);
    #[cfg(target_os = "windows")]
    if !tauri::is_dev() {
        notification.app_id(&app.config().identifier);
    }

    match notification.show() {
        Ok(handle) => {
            let activated_app = app.clone();
            let payload = request.clone();
            wait_for_click(handle, move || {
                activate(&activated_app, &payload);
            });
        }
        Err(error) => eprintln!("[notification] show failed: {error}"),
    }
}

fn activate(app: &AppHandle, request: &DesktopNotificationRequest) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    if let Err(error) = app.emit(NOTIFICATION_ACTIVATED_EVENT, request) {
        eprintln!("[notification] activation emit failed: {error}");
    }
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn wait_for_click(handle: notify_rust::NotificationHandle, on_click: impl FnOnce()) {
    let _ = handle.wait_for_response(move |response: &notify_rust::NotificationResponse| {
        if matches!(
            response,
            notify_rust::NotificationResponse::Default
                | notify_rust::NotificationResponse::Action(_)
        ) {
            on_click();
        }
    });
}

#[cfg(all(unix, not(target_os = "macos")))]
fn wait_for_click(handle: notify_rust::NotificationHandle, on_click: impl FnOnce()) {
    handle.wait_for_action(move |action| {
        if action != "__closed" {
            on_click();
        }
    });
}
