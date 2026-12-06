use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use acr_core::error::{CoreError, CoreRejection, RejectionCode};
use serde::{Deserialize, Serialize};
use tauri::{State, Url, WebviewWindow};
use tauri_plugin_notification::NotificationExt;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DesktopNotificationKind {
    Approval,
    Question,
    TurnFinished,
    TurnFailed,
    CliLimit,
    LongChain,
    Mention,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Suppression {
    Focused,
    RateLimited,
}

#[derive(Serialize)]
pub(crate) struct DesktopNotificationResult {
    shown: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<Suppression>,
}

#[derive(Default)]
pub(crate) struct NotificationRate(Mutex<VecDeque<Instant>>);

impl NotificationRate {
    fn show(
        &self,
        focused: bool,
        now: Instant,
        send: impl FnOnce() -> Result<(), CoreRejection>,
    ) -> Result<DesktopNotificationResult, CoreRejection> {
        let reason = if focused {
            Some(Suppression::Focused)
        } else {
            let mut recent = self.0.lock().map_err(|_| unavailable())?;
            while recent
                .front()
                .is_some_and(|sent| now.saturating_duration_since(*sent) >= Duration::from_secs(60))
            {
                recent.pop_front();
            }
            if recent.len() >= 6 {
                Some(Suppression::RateLimited)
            } else {
                send()?;
                recent.push_back(now);
                None
            }
        };
        Ok(DesktopNotificationResult {
            shown: reason.is_none(),
            reason,
        })
    }
}

fn unavailable() -> CoreRejection {
    CoreError::rejected(
        RejectionCode::ServiceUnavailable,
        "Native window operation failed",
    )
    .to_wire_rejection()
}

fn require_main_window(label: &str) -> Result<(), CoreRejection> {
    if label == "main" {
        return Ok(());
    }
    Err(CoreError::rejected(
        RejectionCode::Forbidden,
        "This command is restricted to the main window",
    )
    .to_wire_rejection())
}

fn plain_text(value: &str, max: usize) -> String {
    value.chars().filter(|ch| {
        !ch.is_control()
            && !matches!(ch, '\u{061c}' | '\u{200e}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{206f}')
    }).take(max).collect()
}

#[tauri::command]
pub(crate) fn show_desktop_notification(
    window: WebviewWindow,
    rate: State<'_, NotificationRate>,
    kind: DesktopNotificationKind,
    title: String,
    body: String,
) -> Result<DesktopNotificationResult, CoreRejection> {
    require_main_window(window.label())?;
    let _ = kind;
    let focused = window.is_focused().map_err(|_| unavailable())?;
    rate.show(focused, Instant::now(), || {
        window
            .notification()
            .builder()
            .title(plain_text(&title, 80))
            .body(plain_text(&body, 200))
            .show()
            .map_err(|_| unavailable())
    })
}

#[tauri::command]
pub(crate) fn set_interface_scale(
    window: WebviewWindow,
    percent: f64,
) -> Result<(), CoreRejection> {
    require_main_window(window.label())?;
    window
        .set_zoom(interface_zoom(percent)?)
        .map_err(|_| unavailable())
}

fn interface_zoom(percent: f64) -> Result<f64, CoreRejection> {
    if !(80.0..=150.0).contains(&percent) || percent.fract() != 0.0 {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "Interface scale must be a whole number from 80 to 150",
        )
        .to_wire_rejection());
    }
    Ok(percent / 100.0)
}

fn validate_external_url(raw: &str) -> Result<Url, CoreRejection> {
    if raw.is_empty()
        || raw.len() > 2048
        || raw.chars().any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "External URL must be a compact https:// address",
        )
        .to_wire_rejection());
    }
    let parsed = Url::parse(raw).map_err(|_| {
        CoreError::rejected(RejectionCode::InvalidInput, "Invalid external URL").to_wire_rejection()
    })?;
    if parsed.scheme() != "https"
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "Only credential-free https:// URLs can be opened externally",
        )
        .to_wire_rejection());
    }
    Ok(parsed)
}

#[tauri::command]
pub(crate) fn open_external_url(window: WebviewWindow, url: String) -> Result<(), CoreRejection> {
    require_main_window(window.label())?;
    let parsed = validate_external_url(&url)?;
    #[cfg(windows)]
    let mut command = {
        let mut command = std::process::Command::new("rundll32.exe");
        command.arg("url.dll,FileProtocolHandler");
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = std::process::Command::new("open");
    #[cfg(all(not(windows), not(target_os = "macos")))]
    let mut command = std::process::Command::new("xdg-open");
    command
        .arg(parsed.as_str())
        .spawn()
        .map_err(|_| unavailable())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notification_text_uses_scalar_limits_and_strips_controls_and_bidi() {
        let text = format!(
            "\u{061c}\u{200e}\u{202e}\u{2067}\n\u{007f}{}",
            "😺".repeat(205)
        );
        assert_eq!(plain_text(&text, 80), "😺".repeat(80));
        assert_eq!(plain_text(&text, 200), "😺".repeat(200));
    }

    #[test]
    fn focused_and_rate_limited_notifications_never_reach_the_os() {
        let rate = NotificationRate::default();
        let now = Instant::now();
        assert_eq!(
            rate.show(true, now, || panic!()).unwrap().reason,
            Some(Suppression::Focused)
        );
        for _ in 0..6 {
            assert!(rate.show(false, now, || Ok(())).unwrap().shown);
        }
        assert_eq!(
            rate.show(false, now + Duration::from_secs(59), || panic!())
                .unwrap()
                .reason,
            Some(Suppression::RateLimited)
        );
        assert!(
            rate.show(false, now + Duration::from_secs(60), || Ok(()))
                .unwrap()
                .shown
        );
    }

    #[test]
    fn zoom_accepts_only_whole_percentages_in_range() {
        assert_eq!(interface_zoom(80.0).unwrap(), 0.8);
        assert_eq!(interface_zoom(150.0).unwrap(), 1.5);
        for percent in [79.0, 150.01, 105.5, f64::NAN] {
            assert_eq!(
                interface_zoom(percent).unwrap_err().code,
                RejectionCode::InvalidInput
            );
        }
    }

    #[test]
    fn native_window_commands_reject_other_windows() {
        assert!(require_main_window("main").is_ok());
        assert_eq!(
            require_main_window("preview").unwrap_err().code,
            RejectionCode::Forbidden
        );
    }

    #[test]
    fn external_url_allows_only_credential_free_https() {
        assert!(validate_external_url("https://github.com/KCFindstr/agent-connect").is_ok());
        assert!(validate_external_url("https://space.bilibili.com/4168597").is_ok());
        for bad in [
            "",
            "http://example.com",
            "file:///C:/Windows/System32/calc.exe",
            "javascript:alert(1)",
            "https://user:pass@github.com/KCFindstr/agent-connect",
            "https://github.com/KCFindstr/agent-connect\nnewline",
        ] {
            assert!(
                validate_external_url(bad).is_err(),
                "expected rejection for {bad:?}"
            );
        }
    }
}
