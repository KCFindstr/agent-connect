use std::collections::HashMap;
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use acr_core::attachments::PROMPT_FILE_LIMIT;
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use serde::Deserialize;
use tauri::Url;
use tokio::sync::Notify;
use uuid::Uuid;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2, ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs,
    ICoreWebView2WebMessageReceivedEventArgs2,
};
use webview2_com::{CoTaskMemPWSTR, WebMessageReceivedEventHandler};
use windows::core::{Interface, PWSTR};

const DROP_TTL: Duration = Duration::from_secs(30);
const WAIT_FOR_DROP: Duration = Duration::from_secs(2);
const PENDING_LIMIT: usize = 8;
const ID_LIMIT: usize = 128;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DropMessage {
    #[serde(rename = "acr")]
    _kind: DropKind,
    drop_id: Uuid,
}

#[derive(Deserialize)]
enum DropKind {
    #[serde(rename = "prompt-drop")]
    PromptDrop,
}

fn accepted_drop(source: &str, current: &str, json: &str, count: u32) -> Option<Uuid> {
    if !(1..=PROMPT_FILE_LIMIT as u32).contains(&count) || json.len() > 256 {
        return None;
    }
    let source = Url::parse(source).ok()?.origin();
    let current = Url::parse(current).ok()?.origin();
    if current.ascii_serialization() == "null" || source != current {
        return None;
    }
    Some(serde_json::from_str::<DropMessage>(json).ok()?.drop_id)
}

#[derive(Default)]
struct Drops {
    pending: HashMap<Uuid, (Vec<PathBuf>, Instant)>,
    used: HashMap<Uuid, Instant>,
}

impl Drops {
    fn expire(&mut self, now: Instant) {
        self.pending
            .retain(|_, (_, at)| now.saturating_duration_since(*at) < DROP_TTL);
        self.used
            .retain(|_, at| now.saturating_duration_since(*at) < DROP_TTL);
    }

    fn insert(&mut self, id: Uuid, paths: Vec<PathBuf>, now: Instant) -> bool {
        self.expire(now);
        if self.pending.len() >= PENDING_LIMIT
            || self.pending.len() + self.used.len() >= ID_LIMIT
            || self.pending.contains_key(&id)
            || self.used.contains_key(&id)
        {
            return false;
        }
        self.pending.insert(id, (paths, now));
        true
    }

    fn take(&mut self, id: Uuid, now: Instant) -> CoreResult<Option<Vec<PathBuf>>> {
        let entry = self.pending.remove(&id);
        self.expire(now);
        if let Some((paths, at)) = entry {
            if now.saturating_duration_since(at) < DROP_TTL {
                self.used.insert(id, at);
                return Ok(Some(paths));
            }
            return Err(invalid_drop());
        }
        if self.used.contains_key(&id) {
            return Err(invalid_drop());
        }
        Ok(None)
    }
}

#[derive(Clone, Default)]
pub(crate) struct DropInbox {
    drops: Arc<Mutex<Drops>>,
    ready: Arc<Notify>,
}

impl DropInbox {
    fn offer(&self, id: Uuid, paths: Vec<PathBuf>) {
        let Ok(mut drops) = self.drops.lock() else {
            return;
        };
        if drops.insert(id, paths, Instant::now()) {
            self.ready.notify_waiters();
            let drops = self.drops.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(DROP_TTL).await;
                if let Ok(mut drops) = drops.lock() {
                    drops.expire(Instant::now());
                }
            });
        }
    }

    pub(crate) async fn take(&self, id: &str) -> CoreResult<Vec<PathBuf>> {
        let id = Uuid::parse_str(id).map_err(|_| invalid_drop())?;
        tokio::time::timeout(WAIT_FOR_DROP, async {
            loop {
                let ready = self.ready.notified();
                tokio::pin!(ready);
                ready.as_mut().enable();
                if let Some(paths) = self
                    .drops
                    .lock()
                    .map_err(|_| invalid_drop())?
                    .take(id, Instant::now())?
                {
                    return Ok(paths);
                }
                ready.await;
            }
        })
        .await
        .map_err(|_| invalid_drop())?
    }
}

fn invalid_drop() -> CoreError {
    CoreError::rejected(
        RejectionCode::InvalidInput,
        "Unknown, used or expired prompt drop",
    )
}

pub(crate) fn install(window: &tauri::WebviewWindow, inbox: DropInbox) -> tauri::Result<()> {
    window.with_webview(move |view| {
        // The controller and its callbacks are used on this webview's UI thread.
        let result = unsafe {
            view.controller().CoreWebView2().and_then(|webview| {
                let handler =
                    WebMessageReceivedEventHandler::create(Box::new(move |sender, args| {
                        if let (Some(webview), Some(args)) = (sender, args) {
                            if let Some((id, paths)) = received_drop(&webview, &args) {
                                inbox.offer(id, paths);
                            }
                        }
                        Ok(())
                    }));
                let mut token = 0;
                webview.add_WebMessageReceived(&handler, &mut token)
            })
        };
        if let Err(error) = result {
            tracing::warn!(%error, "Could not register the native prompt drop handler");
        }
    })
}

fn com_text(
    read: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>,
) -> Option<CoTaskMemPWSTR<'static>> {
    let mut ptr = PWSTR::null();
    let result = read(&mut ptr);
    let value = CoTaskMemPWSTR::from(ptr);
    result.ok()?;
    (!ptr.is_null()).then_some(value)
}

fn received_drop(
    webview: &ICoreWebView2,
    args: &ICoreWebView2WebMessageReceivedEventArgs,
) -> Option<(Uuid, Vec<PathBuf>)> {
    // The callback owns these COM out strings. A failed COM read or cast rejects the whole drop.
    unsafe {
        let source = com_text(|ptr| args.Source(ptr))?;
        let current = com_text(|ptr| webview.Source(ptr))?;
        let json = com_text(|ptr| args.WebMessageAsJson(ptr))?;
        let objects = args
            .cast::<ICoreWebView2WebMessageReceivedEventArgs2>()
            .ok()?
            .AdditionalObjects()
            .ok()?;
        let mut count = 0;
        objects.Count(&mut count).ok()?;
        let id = accepted_drop(
            &source.as_ref().as_pcwstr().to_string().ok()?,
            &current.as_ref().as_pcwstr().to_string().ok()?,
            &json.as_ref().as_pcwstr().to_string().ok()?,
            count,
        )?;
        let mut paths = Vec::with_capacity(count as usize);
        for index in 0..count {
            let file = objects
                .GetValueAtIndex(index)
                .ok()?
                .cast::<ICoreWebView2File>()
                .ok()?;
            let name = com_text(|ptr| file.Path(ptr))?;
            let path = OsString::from_wide(name.as_ref().as_pcwstr().as_wide());
            if path.is_empty() {
                return None;
            }
            paths.push(PathBuf::from(path));
        }
        Some((id, paths))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drop_message_requires_exact_object_uuid_same_origin_and_valid_count() {
        let current = "http://tauri.localhost/current";
        let source = "http://tauri.localhost/source";
        let id = Uuid::new_v4();
        let json = serde_json::json!({"acr": "prompt-drop", "dropId": id}).to_string();
        assert_eq!(accepted_drop(source, current, &json, 1), Some(id));
        assert_eq!(accepted_drop(source, current, &json, 20), Some(id));
        for invalid in [
            serde_json::to_string(&json).unwrap(),
            json.replace("prompt-drop", "other"),
            json.replace(&id.to_string(), "invalid"),
            serde_json::json!({"acr": "prompt-drop", "dropId": id, "paths": ["elsewhere"]})
                .to_string(),
            format!(r#"{{"acr":"prompt-drop","dropId":"{id}","dropId":"{id}"}}"#),
            r#"{"acr":"prompt-drop"}"#.to_owned(),
        ] {
            assert_eq!(accepted_drop(source, current, &invalid, 1), None);
        }
        for origin in [
            "https://tauri.localhost",
            "http://tauri.localhost:42",
            "http://tauri.localhost.example",
            "about:blank",
        ] {
            assert_eq!(accepted_drop(origin, current, &json, 1), None);
        }
        assert_eq!(accepted_drop("about:blank", "about:blank", &json, 1), None);
        assert_eq!(accepted_drop(source, current, &json, 0), None);
        assert_eq!(accepted_drop(source, current, &json, 21), None);
    }

    #[tokio::test]
    async fn drop_take_waits_for_message_and_refuses_used_and_expired_ids() {
        let inbox = DropInbox::default();
        let id = Uuid::new_v4();
        let other = inbox.clone();
        let path = PathBuf::from("sample.txt");
        let paths = vec![path.clone()];
        let id_text = id.to_string();
        let (received, _) = tokio::join!(inbox.take(&id_text), async {
            tokio::task::yield_now().await;
            other.offer(id, paths);
        });
        assert_eq!(received.unwrap().as_slice(), std::slice::from_ref(&path));
        other.offer(id, vec![path.clone()]);
        assert_eq!(
            inbox
                .take(&id.to_string())
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::InvalidInput
        );
        let now = Instant::now();
        let expired = Uuid::new_v4();
        assert!(inbox
            .drops
            .lock()
            .unwrap()
            .insert(expired, vec![path.clone()], now - DROP_TTL));
        assert_eq!(
            inbox
                .take(&expired.to_string())
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::InvalidInput
        );
        let mut drops = inbox.drops.lock().unwrap();
        for _ in 0..PENDING_LIMIT {
            assert!(drops.insert(Uuid::new_v4(), vec![path.clone()], now));
        }
        assert!(!drops.insert(Uuid::new_v4(), vec![path], now));
    }
}
