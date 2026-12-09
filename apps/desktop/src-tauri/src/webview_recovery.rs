//! Windows WebView2 surface & process-crash recovery for the main desktop window.
//!
//! Guards against two Windows WebView2 blank-window failure modes:
//! 1. Renderer/GPU process exits after a force-kill relaunch or display-mode resize
//!    (`ICoreWebView2::add_ProcessFailed`), automatically reloading the WebView with a
//!    bounded retry window.
//! 2. DirectComposition / controller bounds desync after title-bar double-click maximize
//!    or restoring a maximized window at startup (`SetBounds` + `SetIsVisible` +
//!    `NotifyParentWindowPositionChanged`).

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::WebviewWindow;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
    COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED,
};
use webview2_com::ProcessFailedEventHandler;
use windows::Win32::Foundation::RECT;

const RELOAD_WINDOW: Duration = Duration::from_secs(30);
const MAX_RELOADS_PER_WINDOW: usize = 3;

#[derive(Default)]
struct ReloadBudget {
    recent: VecDeque<Instant>,
}

impl ReloadBudget {
    fn allow(&mut self, now: Instant) -> bool {
        while self
            .recent
            .front()
            .is_some_and(|at| now.saturating_duration_since(*at) >= RELOAD_WINDOW)
        {
            self.recent.pop_front();
        }
        if self.recent.len() >= MAX_RELOADS_PER_WINDOW {
            return false;
        }
        self.recent.push_back(now);
        true
    }
}

fn should_reload_on_failure(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> bool {
    matches!(
        kind,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
            | COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED
            | COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED
            | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE
            | COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED
    )
}

pub(crate) fn install(window: &WebviewWindow) -> tauri::Result<()> {
    let budget = Arc::new(Mutex::new(ReloadBudget::default()));
    window.with_webview(move |view| {
        let result = unsafe {
            view.controller().CoreWebView2().and_then(|webview| {
                let budget = budget.clone();
                let handler =
                    ProcessFailedEventHandler::create(Box::new(move |sender, args| {
                        let Some(webview) = sender else {
                            return Ok(());
                        };
                        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND(0);
                        if let Some(args) = args {
                            let _ = args.ProcessFailedKind(&mut kind);
                        }
                        if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
                            tracing::warn!("WebView2 browser process exited unexpectedly");
                            return Ok(());
                        }
                        if should_reload_on_failure(kind) {
                            let allowed = budget
                                .lock()
                                .map(|mut state| state.allow(Instant::now()))
                                .unwrap_or(false);
                            if allowed {
                                tracing::warn!(
                                    kind = kind.0,
                                    "WebView2 process failed; reloading main window"
                                );
                                let _ = webview.Reload();
                            } else {
                                tracing::error!(
                                    kind = kind.0,
                                    "WebView2 process failed repeatedly; reload budget exhausted"
                                );
                            }
                        }
                        Ok(())
                    }));
                let mut token = 0;
                webview.add_ProcessFailed(&handler, &mut token)
            })
        };
        if let Err(error) = result {
            tracing::warn!(%error, "Could not register WebView2 ProcessFailed recovery handler");
        }
    })
}

/// Ensures WebView2's controller bounds and visibility match the host window after maximize,
/// restore, or initial window-state reconciliation so the DirectComposition surface stays painted.
pub(crate) fn sync_surface(window: &WebviewWindow) {
    if !window.is_visible().unwrap_or(true) || window.is_minimized().unwrap_or(false) {
        return;
    }
    let Ok(inner) = window.inner_size() else {
        return;
    };
    if inner.width == 0 || inner.height == 0 {
        return;
    }
    let expected = RECT {
        left: 0,
        top: 0,
        right: inner.width.min(i32::MAX as u32) as i32,
        bottom: inner.height.min(i32::MAX as u32) as i32,
    };
    let _ = window.with_webview(move |view| unsafe {
        let controller = view.controller();
        let mut current = RECT::default();
        if controller.Bounds(&mut current).is_ok() && current != expected {
            let _ = controller.SetBounds(expected);
        }
        let _ = controller.SetIsVisible(true);
        let _ = controller.NotifyParentWindowPositionChanged();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reload_budget_caps_bursts_and_recovers_after_window() {
        let mut budget = ReloadBudget::default();
        let start = Instant::now();
        assert!(budget.allow(start));
        assert!(budget.allow(start + Duration::from_secs(1)));
        assert!(budget.allow(start + Duration::from_secs(2)));
        assert!(!budget.allow(start + Duration::from_secs(3)));
        assert!(budget.allow(start + RELOAD_WINDOW));
    }
}
