use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use acr_core::error::{CoreError, CoreRejection, RejectionCode};
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Monitor, PhysicalPosition,
    PhysicalSize, State, Url, WebviewWindow, Window, WindowEvent,
};

pub(crate) const DEFAULT_WINDOW_WIDTH: u32 = 1440;
pub(crate) const DEFAULT_WINDOW_HEIGHT: u32 = 900;
pub(crate) const MIN_WINDOW_WIDTH: u32 = 960;
pub(crate) const MIN_WINDOW_HEIGHT: u32 = 600;
pub(crate) const MAX_WINDOW_WIDTH: u32 = 7680;
pub(crate) const MAX_WINDOW_HEIGHT: u32 = 4320;
const WINDOW_STATE_SCHEMA_VERSION: u32 = 2;
const WINDOW_STATE_FILE: &str = "window-state.json";
const MAX_WINDOW_STATE_BYTES: u64 = 16 * 1024;
const SAVE_DEBOUNCE: Duration = Duration::from_millis(450);
pub(crate) const WINDOW_FULLSCREEN_EVENT: &str = "acr://window-fullscreen";

fn default_schema_version() -> u32 {
    WINDOW_STATE_SCHEMA_VERSION
}

/// Monitor work area in the platform's unified desktop coordinate space:
/// physical desktop pixels on Windows/Linux (`coords_are_physical = true`),
/// logical Cocoa desktop points on macOS (`coords_are_physical = false`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct DesktopWorkArea {
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) scale_factor: f64,
    pub(crate) coords_are_physical: bool,
}

impl DesktopWorkArea {
    fn safe_scale(&self) -> f64 {
        if self.scale_factor.is_finite() && self.scale_factor > 0.0 {
            self.scale_factor
        } else {
            1.0
        }
    }

    fn logical_width(&self) -> u32 {
        if self.coords_are_physical {
            (f64::from(self.width) / self.safe_scale()).floor().max(1.0) as u32
        } else {
            self.width.max(1)
        }
    }

    fn logical_height(&self) -> u32 {
        if self.coords_are_physical {
            (f64::from(self.height) / self.safe_scale())
                .floor()
                .max(1.0) as u32
        } else {
            self.height.max(1)
        }
    }

    fn size_to_desktop_units(&self, logical_w: u32, logical_h: u32) -> (u32, u32) {
        if self.coords_are_physical {
            let scale = self.safe_scale();
            let w = (f64::from(logical_w) * scale).round().max(1.0) as u32;
            let h = (f64::from(logical_h) * scale).round().max(1.0) as u32;
            (w, h)
        } else {
            (logical_w.max(1), logical_h.max(1))
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DesktopRect {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NormalWindowBounds {
    pub(crate) width: u32,
    pub(crate) height: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) x: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) y: Option<i32>,
}

impl Default for NormalWindowBounds {
    fn default() -> Self {
        Self {
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            x: None,
            y: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PersistedWindowState {
    #[serde(default = "default_schema_version")]
    pub(crate) schema_version: u32,
    #[serde(default)]
    pub(crate) normal: NormalWindowBounds,
    #[serde(default)]
    pub(crate) maximized: bool,
    #[serde(default)]
    pub(crate) fullscreen: bool,
}

impl Default for PersistedWindowState {
    fn default() -> Self {
        Self {
            schema_version: WINDOW_STATE_SCHEMA_VERSION,
            normal: NormalWindowBounds::default(),
            maximized: false,
            fullscreen: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct FullscreenEventPayload {
    fullscreen: bool,
}

pub(crate) fn window_state_path(data_dir: &Path) -> PathBuf {
    data_dir.join(WINDOW_STATE_FILE)
}

pub(crate) fn effective_min_size(
    work_area: Option<DesktopWorkArea>,
    frame_overhead: (u32, u32),
) -> (u32, u32) {
    match work_area {
        Some(area) => {
            let avail_w = area.logical_width().saturating_sub(frame_overhead.0).max(1);
            let avail_h = area
                .logical_height()
                .saturating_sub(frame_overhead.1)
                .max(1);
            (
                MIN_WINDOW_WIDTH.min(avail_w),
                MIN_WINDOW_HEIGHT.min(avail_h),
            )
        }
        None => (MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT),
    }
}

fn intersection_area(a: DesktopRect, b: DesktopRect) -> u64 {
    let a_left = i64::from(a.x);
    let a_top = i64::from(a.y);
    let a_right = a_left + i64::from(a.width);
    let a_bottom = a_top + i64::from(a.height);

    let b_left = i64::from(b.x);
    let b_top = i64::from(b.y);
    let b_right = b_left + i64::from(b.width);
    let b_bottom = b_top + i64::from(b.height);

    let overlap_w = (a_right.min(b_right) - a_left.max(b_left)).max(0) as u64;
    let overlap_h = (a_bottom.min(b_bottom) - a_top.max(b_top)).max(0) as u64;
    overlap_w.saturating_mul(overlap_h)
}

pub(crate) fn select_target_work_area(
    bounds: NormalWindowBounds,
    monitors: &[DesktopWorkArea],
    fallback: Option<DesktopWorkArea>,
) -> Option<DesktopWorkArea> {
    if let (Some(x), Some(y)) = (bounds.x, bounds.y) {
        let clamped_w = bounds.width.clamp(1, MAX_WINDOW_WIDTH);
        let clamped_h = bounds.height.clamp(1, MAX_WINDOW_HEIGHT);
        if let Some((best, area)) = monitors
            .iter()
            .copied()
            .map(|monitor| {
                let (cand_w, cand_h) = monitor.size_to_desktop_units(clamped_w, clamped_h);
                let candidate = DesktopRect {
                    x,
                    y,
                    width: cand_w,
                    height: cand_h,
                };
                let monitor_rect = DesktopRect {
                    x: monitor.x,
                    y: monitor.y,
                    width: monitor.width,
                    height: monitor.height,
                };
                (monitor, intersection_area(candidate, monitor_rect))
            })
            .max_by_key(|(_, area)| *area)
        {
            if area > 0 {
                return Some(best);
            }
        }
    }
    fallback.or_else(|| monitors.first().copied())
}

pub(crate) fn clamp_normal_bounds(
    bounds: NormalWindowBounds,
    work_area: Option<DesktopWorkArea>,
    frame_overhead: (u32, u32),
) -> NormalWindowBounds {
    let Some(area) = work_area else {
        let width = bounds.width.clamp(MIN_WINDOW_WIDTH, MAX_WINDOW_WIDTH);
        let height = bounds.height.clamp(MIN_WINDOW_HEIGHT, MAX_WINDOW_HEIGHT);
        let (x, y) = match (bounds.x, bounds.y) {
            (Some(px), Some(py))
                if (-16_384..=16_384).contains(&px) && (-16_384..=16_384).contains(&py) =>
            {
                (Some(px), Some(py))
            }
            _ => (None, None),
        };
        return NormalWindowBounds {
            width,
            height,
            x,
            y,
        };
    };

    let avail_inner_w = area.logical_width().saturating_sub(frame_overhead.0).max(1);
    let avail_inner_h = area
        .logical_height()
        .saturating_sub(frame_overhead.1)
        .max(1);
    let max_w = avail_inner_w.min(MAX_WINDOW_WIDTH).max(1);
    let max_h = avail_inner_h.min(MAX_WINDOW_HEIGHT).max(1);
    let (min_w, min_h) = effective_min_size(Some(area), frame_overhead);
    let width = bounds.width.clamp(min_w.min(max_w), max_w);
    let height = bounds.height.clamp(min_h.min(max_h), max_h);

    let (outer_w_units, outer_h_units) = area.size_to_desktop_units(
        width.saturating_add(frame_overhead.0),
        height.saturating_add(frame_overhead.1),
    );
    let outer_w = outer_w_units.min(area.width);
    let outer_h = outer_h_units.min(area.height);
    let max_x = i64::from(area.x) + i64::from(area.width.saturating_sub(outer_w));
    let max_y = i64::from(area.y) + i64::from(area.height.saturating_sub(outer_h));
    let min_x = i64::from(area.x);
    let min_y = i64::from(area.y);

    let (x, y) = match (bounds.x, bounds.y) {
        (Some(px), Some(py)) => {
            let cx = i64::from(px).clamp(min_x, max_x) as i32;
            let cy = i64::from(py).clamp(min_y, max_y) as i32;
            (Some(cx), Some(cy))
        }
        _ => (None, None),
    };

    NormalWindowBounds {
        width,
        height,
        x,
        y,
    }
}

fn load_window_state_from_path(path: &Path) -> Option<PersistedWindowState> {
    let meta = std::fs::metadata(path).ok()?;
    if meta.len() > MAX_WINDOW_STATE_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    let parsed: PersistedWindowState = serde_json::from_slice(&bytes).ok()?;
    if parsed.schema_version != WINDOW_STATE_SCHEMA_VERSION {
        return None;
    }
    Some(parsed)
}

fn save_window_state_to_path(path: &Path, state: &PersistedWindowState) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut bytes = serde_json::to_vec_pretty(state)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    bytes.push(b'\n');

    let tmp_path = path.with_extension("json.tmp");
    std::fs::write(&tmp_path, &bytes)?;
    if std::fs::rename(&tmp_path, path).is_err() {
        let write_result = std::fs::write(path, &bytes);
        let _ = std::fs::remove_file(&tmp_path);
        write_result?;
    }
    Ok(())
}

fn monitor_work_area(monitor: &Monitor) -> DesktopWorkArea {
    let scale = monitor.scale_factor();
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let area = monitor.work_area();
    #[cfg(target_os = "macos")]
    {
        let pos = area.position.to_logical::<f64>(scale);
        let size = area.size.to_logical::<f64>(scale);
        DesktopWorkArea {
            x: pos.x.round() as i32,
            y: pos.y.round() as i32,
            width: size.width.floor().max(1.0) as u32,
            height: size.height.floor().max(1.0) as u32,
            scale_factor: scale,
            coords_are_physical: false,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        DesktopWorkArea {
            x: area.position.x,
            y: area.position.y,
            width: area.size.width.max(1),
            height: area.size.height.max(1),
            scale_factor: scale,
            coords_are_physical: true,
        }
    }
}

fn collect_monitor_areas(
    window: &WebviewWindow,
) -> (Vec<DesktopWorkArea>, Option<DesktopWorkArea>) {
    let monitors = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(monitor_work_area)
        .collect::<Vec<_>>();
    let fallback = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
        .map(|monitor| monitor_work_area(&monitor));
    (monitors, fallback)
}

fn safe_scale_factor(window: &WebviewWindow) -> f64 {
    window
        .scale_factor()
        .ok()
        .filter(|scale| scale.is_finite() && *scale > 0.0)
        .unwrap_or(1.0)
}

fn frame_overhead_logical(window: &WebviewWindow) -> (u32, u32) {
    let scale = safe_scale_factor(window);
    let Ok(outer) = window.outer_size() else {
        return (0, 0);
    };
    let Ok(inner) = window.inner_size() else {
        return (0, 0);
    };
    let outer_l = outer.to_logical::<f64>(scale);
    let inner_l = inner.to_logical::<f64>(scale);
    let dw = (outer_l.width - inner_l.width).max(0.0).ceil() as u32;
    let dh = (outer_l.height - inner_l.height).max(0.0).ceil() as u32;
    (dw.min(64), dh.min(120))
}

fn capture_live_normal_bounds(window: &WebviewWindow) -> Option<NormalWindowBounds> {
    if !window.is_visible().unwrap_or(true) || window.is_minimized().unwrap_or(false) {
        return None;
    }
    let scale = safe_scale_factor(window);
    let inner = window.inner_size().ok()?.to_logical::<f64>(scale);
    let width = inner.width.round();
    let height = inner.height.round();
    if !width.is_finite() || !height.is_finite() || width < 320.0 || height < 240.0 {
        return None;
    }
    let (x, y) = window
        .outer_position()
        .ok()
        .and_then(|pos| {
            #[cfg(target_os = "macos")]
            let (rx, ry) = {
                let logical = pos.to_logical::<f64>(scale);
                (logical.x.round() as i32, logical.y.round() as i32)
            };
            #[cfg(not(target_os = "macos"))]
            let (rx, ry) = (pos.x, pos.y);
            // Ignore Win32 iconic/minimized sentinel coordinates (-32000).
            if rx <= -16_000 || ry <= -16_000 {
                None
            } else {
                Some((Some(rx), Some(ry)))
            }
        })
        .unwrap_or((None, None));
    Some(NormalWindowBounds {
        width: (width as u32).clamp(1, MAX_WINDOW_WIDTH),
        height: (height as u32).clamp(1, MAX_WINDOW_HEIGHT),
        x,
        y,
    })
}

fn apply_min_size(
    window: &WebviewWindow,
    work_area: Option<DesktopWorkArea>,
    overhead: (u32, u32),
) {
    let (min_w, min_h) = effective_min_size(work_area, overhead);
    let _ = window.set_min_size(Some(LogicalSize::new(f64::from(min_w), f64::from(min_h))));
}

fn apply_normal_bounds(
    window: &WebviewWindow,
    bounds: NormalWindowBounds,
    target_area: Option<DesktopWorkArea>,
    center_if_unpositioned: bool,
) {
    let use_physical = target_area
        .map(|area| area.coords_are_physical)
        .unwrap_or(!cfg!(target_os = "macos"));
    if use_physical {
        // Move in unified physical desktop coordinates first so mixed-DPI Windows moves land
        // on the intended monitor without current-monitor scale distortion, then size using the
        // target monitor's scale factor directly.
        if let (Some(x), Some(y)) = (bounds.x, bounds.y) {
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
        let target_scale = target_area
            .map(|area| area.safe_scale())
            .unwrap_or_else(|| safe_scale_factor(window));
        let phys_w = (f64::from(bounds.width) * target_scale).round().max(1.0) as u32;
        let phys_h = (f64::from(bounds.height) * target_scale).round().max(1.0) as u32;
        let _ = window.set_size(PhysicalSize::new(phys_w, phys_h));
        if (bounds.x.is_none() || bounds.y.is_none()) && center_if_unpositioned {
            let _ = window.center();
        }
    } else {
        let _ = window.set_size(LogicalSize::new(
            f64::from(bounds.width),
            f64::from(bounds.height),
        ));
        if let (Some(x), Some(y)) = (bounds.x, bounds.y) {
            let _ = window.set_position(LogicalPosition::new(f64::from(x), f64::from(y)));
        } else if center_if_unpositioned {
            let _ = window.center();
        }
    }
}

struct WindowStateInner {
    path: Option<PathBuf>,
    state: PersistedWindowState,
    has_persisted_file: bool,
    last_emitted_fullscreen: Option<bool>,
    save_generation: u64,
    dirty: bool,
    reconciling: bool,
}

pub(crate) struct WindowStateManager {
    inner: Mutex<WindowStateInner>,
    /// Serializes disk writes so an earlier debounced save can never overwrite a newer flush
    /// or contend on the `.json.tmp` staging file.
    write_lock: Mutex<()>,
}

struct ReconcileGuard<'a>(&'a WindowStateManager);

impl Drop for ReconcileGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut inner) = self.0.inner.lock() {
            inner.reconciling = false;
        }
    }
}

impl WindowStateManager {
    pub(crate) fn load(path: PathBuf) -> Self {
        let loaded = load_window_state_from_path(&path);
        let has_persisted_file = loaded.is_some();
        let state = loaded.unwrap_or_default();
        Self {
            inner: Mutex::new(WindowStateInner {
                path: Some(path),
                state,
                has_persisted_file,
                last_emitted_fullscreen: None,
                save_generation: 0,
                dirty: false,
                reconciling: false,
            }),
            write_lock: Mutex::new(()),
        }
    }

    #[cfg(test)]
    fn in_memory(state: PersistedWindowState) -> Self {
        Self {
            inner: Mutex::new(WindowStateInner {
                path: None,
                state,
                has_persisted_file: true,
                last_emitted_fullscreen: None,
                save_generation: 0,
                dirty: false,
                reconciling: false,
            }),
            write_lock: Mutex::new(()),
        }
    }

    fn begin_reconcile(&self) -> Option<ReconcileGuard<'_>> {
        let mut inner = self.inner.lock().ok()?;
        inner.reconciling = true;
        Some(ReconcileGuard(self))
    }

    fn is_reconciling(&self) -> bool {
        self.inner
            .lock()
            .map(|inner| inner.reconciling)
            .unwrap_or(false)
    }

    fn record_windowed_geometry(
        &self,
        maximized: bool,
        normal_bounds: Option<NormalWindowBounds>,
    ) -> Option<u64> {
        let mut inner = self.inner.lock().ok()?;
        if inner.state.fullscreen {
            return None;
        }
        let mut changed = false;
        if inner.state.maximized != maximized {
            inner.state.maximized = maximized;
            changed = true;
        }
        if !maximized {
            if let Some(bounds) = normal_bounds {
                if inner.state.normal != bounds {
                    inner.state.normal = bounds;
                    changed = true;
                }
            }
        }
        if !changed {
            return None;
        }
        inner.dirty = true;
        inner.save_generation = inner.save_generation.wrapping_add(1);
        Some(inner.save_generation)
    }

    fn reconcile_external_fullscreen(&self, live_fullscreen: bool) -> Option<bool> {
        let mut inner = self.inner.lock().ok()?;
        let changed_state = inner.state.fullscreen != live_fullscreen;
        let changed_emit = inner.last_emitted_fullscreen != Some(live_fullscreen);
        if !changed_state && !changed_emit {
            return None;
        }
        if changed_state {
            inner.state.fullscreen = live_fullscreen;
            inner.dirty = true;
            inner.save_generation = inner.save_generation.wrapping_add(1);
        }
        inner.last_emitted_fullscreen = Some(live_fullscreen);
        Some(live_fullscreen)
    }

    fn flush_locked(&self, expected_generation: Option<u64>) {
        let Ok(_write_guard) = self.write_lock.lock() else {
            return;
        };
        let payload = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            if !inner.dirty {
                return;
            }
            if let Some(gen) = expected_generation {
                if inner.save_generation != gen {
                    return;
                }
            }
            let Some(path) = inner.path.clone() else {
                inner.dirty = false;
                return;
            };
            inner.dirty = false;
            (path, inner.state.clone())
        };
        let _ = save_window_state_to_path(&payload.0, &payload.1);
    }

    fn flush_if_generation(&self, generation: u64) {
        self.flush_locked(Some(generation));
    }

    fn flush_now(&self) {
        self.flush_locked(None);
    }

    pub(crate) fn set_fullscreen(
        &self,
        window: &WebviewWindow,
        target: bool,
    ) -> Result<bool, CoreRejection> {
        let currently_fullscreen = window.is_fullscreen().map_err(|_| unavailable())?;
        if target == currently_fullscreen {
            if let Some(emitted) = self.reconcile_external_fullscreen(currently_fullscreen) {
                self.flush_now();
                let _ = window.emit(
                    WINDOW_FULLSCREEN_EVENT,
                    FullscreenEventPayload {
                        fullscreen: emitted,
                    },
                );
            }
            return Ok(currently_fullscreen);
        }

        if target {
            let was_maximized = window.is_maximized().unwrap_or(false);
            let captured = if was_maximized {
                None
            } else {
                capture_live_normal_bounds(window)
            };
            let _ = self.record_windowed_geometry(was_maximized, captured);
        }

        let _guard = self.begin_reconcile().ok_or_else(unavailable)?;
        window.set_fullscreen(target).map_err(|_| unavailable())?;
        let actual = window.is_fullscreen().unwrap_or(target);

        if !actual {
            let overhead = frame_overhead_logical(window);
            let (monitors, fallback) = collect_monitor_areas(window);
            let (saved_normal, should_maximize) = {
                let inner = self.inner.lock().map_err(|_| unavailable())?;
                (inner.state.normal, inner.state.maximized)
            };
            let target_area = select_target_work_area(saved_normal, &monitors, fallback);
            apply_min_size(window, target_area, overhead);

            if should_maximize {
                let _ = window.maximize();
            } else {
                if window.is_maximized().unwrap_or(false) {
                    let _ = window.unmaximize();
                }
                let restored = clamp_normal_bounds(saved_normal, target_area, overhead);
                apply_normal_bounds(window, restored, target_area, false);
                if let Ok(mut inner) = self.inner.lock() {
                    inner.state.normal = restored;
                }
            }
        }

        {
            let mut inner = self.inner.lock().map_err(|_| unavailable())?;
            inner.state.fullscreen = actual;
            inner.last_emitted_fullscreen = Some(actual);
            inner.dirty = true;
            inner.save_generation = inner.save_generation.wrapping_add(1);
        }
        drop(_guard);

        self.flush_now();
        let _ = window.emit(
            WINDOW_FULLSCREEN_EVENT,
            FullscreenEventPayload { fullscreen: actual },
        );
        Ok(actual)
    }
}

pub(crate) fn init_main_window(window: &WebviewWindow) {
    let Some(manager) = window.try_state::<WindowStateManager>() else {
        return;
    };
    let Some(_guard) = manager.begin_reconcile() else {
        return;
    };
    let (saved, has_persisted) = {
        let Ok(inner) = manager.inner.lock() else {
            return;
        };
        (inner.state.clone(), inner.has_persisted_file)
    };

    let overhead = frame_overhead_logical(window);
    let (monitors, fallback) = collect_monitor_areas(window);
    let target_area = select_target_work_area(saved.normal, &monitors, fallback);
    apply_min_size(window, target_area, overhead);

    let clamped = clamp_normal_bounds(saved.normal, target_area, overhead);
    let size_differs_from_default =
        clamped.width != DEFAULT_WINDOW_WIDTH || clamped.height != DEFAULT_WINDOW_HEIGHT;
    if has_persisted || size_differs_from_default {
        apply_normal_bounds(window, clamped, target_area, size_differs_from_default);
    }

    if saved.fullscreen {
        let _ = window.set_fullscreen(true);
    } else if saved.maximized {
        let _ = window.maximize();
    }

    let live_fullscreen = window.is_fullscreen().unwrap_or(saved.fullscreen);
    if let Ok(mut inner) = manager.inner.lock() {
        inner.state.normal = clamped;
        inner.state.fullscreen = live_fullscreen;
        inner.last_emitted_fullscreen = Some(live_fullscreen);
    };
}

pub(crate) fn handle_main_window_event(window: &Window, event: &WindowEvent) {
    let Some(manager) = window.try_state::<WindowStateManager>() else {
        return;
    };
    match event {
        WindowEvent::CloseRequested { .. }
        | WindowEvent::Destroyed
        | WindowEvent::Focused(false) => {
            manager.flush_now();
            return;
        }
        WindowEvent::Resized(_)
        | WindowEvent::Moved(_)
        | WindowEvent::Focused(true)
        | WindowEvent::ScaleFactorChanged { .. } => {}
        _ => return,
    }

    if manager.is_reconciling() {
        return;
    }

    let Some(webview) = window.app_handle().get_webview_window("main") else {
        return;
    };
    #[cfg(windows)]
    if matches!(
        event,
        WindowEvent::Resized(_)
            | WindowEvent::ScaleFactorChanged { .. }
            | WindowEvent::Focused(true)
    ) {
        crate::webview_recovery::sync_surface(&webview);
    }
    if matches!(event, WindowEvent::ScaleFactorChanged { .. }) {
        let overhead = frame_overhead_logical(&webview);
        let (_, fallback) = collect_monitor_areas(&webview);
        apply_min_size(&webview, fallback, overhead);
    }

    let live_fullscreen = webview.is_fullscreen().unwrap_or(false);
    if let Some(emitted) = manager.reconcile_external_fullscreen(live_fullscreen) {
        if !emitted {
            let overhead = frame_overhead_logical(&webview);
            let (_, fallback) = collect_monitor_areas(&webview);
            apply_min_size(&webview, fallback, overhead);
        }
        manager.flush_now();
        let _ = webview.emit(
            WINDOW_FULLSCREEN_EVENT,
            FullscreenEventPayload {
                fullscreen: emitted,
            },
        );
        return;
    }

    if live_fullscreen
        || !webview.is_visible().unwrap_or(true)
        || webview.is_minimized().unwrap_or(false)
    {
        return;
    }

    let live_maximized = webview.is_maximized().unwrap_or(false);
    let captured = if live_maximized {
        None
    } else {
        capture_live_normal_bounds(&webview)
    };
    if let Some(generation) = manager.record_windowed_geometry(live_maximized, captured) {
        let app_handle = window.app_handle().clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(SAVE_DEBOUNCE).await;
            if let Some(state_manager) = app_handle.try_state::<WindowStateManager>() {
                state_manager.flush_if_generation(generation);
            }
        });
    }
}

pub(crate) const DESKTOP_NOTICE_CLICKED_EVENT: &str = "acr://desktop-notice-clicked";
#[cfg(any(target_os = "windows", all(unix, not(target_os = "macos"))))]
const NOTIFICATION_APP_DISPLAY_NAME: &str = "Agent Connect: Re:Code";
#[cfg(target_os = "windows")]
const WINDOWS_APP_USER_MODEL_ID: &str = "com.rabimimi.acr";
#[cfg(target_os = "windows")]
const WINDOWS_AUMID_REGISTRY_PREFIX: &str = r"Software\Classes\AppUserModelId";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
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
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct DesktopNotificationResult {
    shown: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<Suppression>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopNoticeClickPayload {
    kind: DesktopNotificationKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    seat_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    approval_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thread_key: Option<String>,
}

fn evaluate_desktop_notification(
    focused: bool,
    force: bool,
    send: impl FnOnce() -> Result<(), CoreRejection>,
) -> Result<DesktopNotificationResult, CoreRejection> {
    if !force && focused {
        return Ok(DesktopNotificationResult {
            shown: false,
            reason: Some(Suppression::Focused),
        });
    }
    send()?;
    Ok(DesktopNotificationResult {
        shown: true,
        reason: None,
    })
}

fn unavailable() -> CoreRejection {
    CoreError::rejected(
        RejectionCode::ServiceUnavailable,
        "Native window operation failed",
    )
    .to_wire_rejection()
}

pub(crate) fn require_main_window(label: &str) -> Result<(), CoreRejection> {
    if label == "main" {
        return Ok(());
    }
    Err(CoreError::rejected(
        RejectionCode::Forbidden,
        "This command is restricted to the main window",
    )
    .to_wire_rejection())
}

const MAX_ROUTING_ID_CHARS: usize = 128;
const MAX_THREAD_KEY_CHARS: usize = 512;

fn is_disallowed_notification_char(ch: char) -> bool {
    ch.is_control()
        || matches!(
            ch,
            '\u{061c}' | '\u{200e}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{206f}'
        )
}

fn plain_text(value: &str, max: usize) -> String {
    value
        .chars()
        .filter(|ch| !is_disallowed_notification_char(*ch))
        .take(max)
        .collect()
}

fn sanitize_optional_routing_id(value: Option<String>) -> Option<String> {
    value
        .map(|raw| plain_text(&raw, MAX_ROUTING_ID_CHARS))
        .map(|clean| clean.trim().to_string())
        .filter(|clean| !clean.is_empty())
}

/// Validates a composite notification `thread_key` (e.g. `child:<seatId>:<childId>` or
/// `pod:<projectId>`). Rejects/omits keys with control/bidi characters or exceeding
/// `MAX_THREAD_KEY_CHARS` instead of silently truncating them into a wrong target.
fn sanitize_optional_thread_key(value: Option<String>) -> Option<String> {
    let raw = value?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut scalar_count = 0usize;
    for ch in trimmed.chars() {
        if is_disallowed_notification_char(ch) {
            return None;
        }
        scalar_count += 1;
        if scalar_count > MAX_THREAD_KEY_CHARS {
            return None;
        }
    }
    Some(trimmed.to_owned())
}

fn build_click_payload(
    kind: DesktopNotificationKind,
    seat_id: Option<String>,
    approval_id: Option<String>,
    thread_key: Option<String>,
) -> DesktopNoticeClickPayload {
    DesktopNoticeClickPayload {
        kind,
        seat_id: sanitize_optional_routing_id(seat_id),
        approval_id: sanitize_optional_routing_id(approval_id),
        thread_key: sanitize_optional_thread_key(thread_key),
    }
}

#[cfg(any(target_os = "windows", unix))]
fn emit_desktop_notice_clicked(app: &AppHandle, payload: DesktopNoticeClickPayload) {
    let app_handle = app.clone();
    let emit_app = app.clone();
    let _ = app.run_on_main_thread(move || {
        crate::tray::show_main_window(&app_handle);
        if let Err(err) = emit_app.emit_to("main", DESKTOP_NOTICE_CLICKED_EVENT, &payload) {
            tracing::warn!(%err, "failed to emit desktop notice click event");
        }
    });
}

#[cfg(target_os = "windows")]
fn windows_aumid_subkey(aumid: &str) -> String {
    format!(r"{WINDOWS_AUMID_REGISTRY_PREFIX}\{aumid}")
}

#[cfg(target_os = "windows")]
fn normalize_windows_icon_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    raw.strip_prefix(r"\\?\")
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| raw.into_owned())
}

#[cfg(target_os = "windows")]
fn resolve_windows_notification_icon(app: &AppHandle) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join("icons").join("128x128.png"));
        candidates.push(resource_dir.join("icons").join("icon.ico"));
        candidates.push(resource_dir.join("icon.ico"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("icons").join("128x128.png"));
            candidates.push(dir.join("icons").join("icon.ico"));
            candidates.push(dir.join("icon.ico"));
        }
    }
    if tauri::is_dev() {
        let manifest_icons = Path::new(env!("CARGO_MANIFEST_DIR")).join("icons");
        candidates.push(manifest_icons.join("128x128.png"));
        candidates.push(manifest_icons.join("icon.ico"));
    }
    candidates.into_iter().find(|path| path.is_file())
}

#[cfg(target_os = "windows")]
fn register_windows_aumid_at(
    subkey_path: &str,
    display_name: &str,
    icon_uri: Option<&str>,
) -> std::io::Result<()> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu.create_subkey(subkey_path)?;
    key.set_value("DisplayName", &display_name)?;
    if let Some(icon) = icon_uri.filter(|value| !value.is_empty()) {
        key.set_value("IconUri", &icon)?;
    }
    Ok(())
}

/// Ensures Windows 10/11 has a registered HKCU AppUserModelId for Agent Connect so native toasts
/// are never silently dropped in dev, portable, or unpacked builds. Idempotent and non-fatal.
#[cfg(target_os = "windows")]
pub(crate) fn ensure_windows_aumid_registered(app: &AppHandle) {
    use std::sync::atomic::{AtomicBool, Ordering};

    static REGISTERED: AtomicBool = AtomicBool::new(false);
    if REGISTERED.load(Ordering::Relaxed) {
        return;
    }

    let aumid = app.config().identifier.as_str();
    let aumid = if aumid.is_empty() {
        WINDOWS_APP_USER_MODEL_ID
    } else {
        aumid
    };
    let subkey = windows_aumid_subkey(aumid);
    let icon_uri = resolve_windows_notification_icon(app).map(|p| normalize_windows_icon_path(&p));
    match register_windows_aumid_at(&subkey, NOTIFICATION_APP_DISPLAY_NAME, icon_uri.as_deref()) {
        Ok(()) => {
            REGISTERED.store(true, Ordering::Relaxed);
        }
        Err(err) => {
            tracing::warn!(%err, %subkey, "failed to register Windows notification AUMID in HKCU");
        }
    }
}

/// Applies the `desktop.autostart` setting to the current user's OS login-item configuration.
/// No-ops cleanly if already in the requested state to avoid unnecessary writes.
pub(crate) fn apply_autostart(enabled: bool) {
    #[cfg(target_os = "windows")]
    {
        const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
        const VALUE_NAME: &str = "AgentConnectReCode";
        use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE};
        use winreg::RegKey;

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if enabled {
            let Ok(exe) = std::env::current_exe() else {
                return;
            };
            let desired = format!("\"{}\"", normalize_windows_icon_path(&exe));
            let existing: Option<String> = hkcu
                .open_subkey_with_flags(RUN_KEY, KEY_READ)
                .ok()
                .and_then(|key| key.get_value(VALUE_NAME).ok());
            if existing.as_deref() == Some(desired.as_str()) {
                return;
            }
            match hkcu.create_subkey(RUN_KEY) {
                Ok((key, _)) => {
                    if let Err(err) = key.set_value(VALUE_NAME, &desired) {
                        tracing::warn!(%err, "failed to register desktop.autostart Run entry");
                    }
                }
                Err(err) => {
                    tracing::warn!(%err, "failed to open Windows Run key for desktop.autostart");
                }
            }
        } else if let Ok(key) = hkcu.open_subkey_with_flags(RUN_KEY, KEY_READ | KEY_SET_VALUE) {
            if key.get_value::<String, _>(VALUE_NAME).is_ok() {
                if let Err(err) = key.delete_value(VALUE_NAME) {
                    tracing::warn!(%err, "failed to remove desktop.autostart Run entry");
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let Some(home) = std::env::var_os("HOME") else {
            return;
        };
        let plist = PathBuf::from(home)
            .join("Library")
            .join("LaunchAgents")
            .join("com.rabimimi.acr.plist");
        if enabled {
            let Ok(exe) = std::env::current_exe() else {
                return;
            };
            let exe_xml = exe
                .to_string_lossy()
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            let body = format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n  <key>Label</key><string>com.rabimimi.acr</string>\n  <key>ProgramArguments</key><array><string>{exe_xml}</string></array>\n  <key>RunAtLoad</key><true/>\n</dict></plist>\n"
            );
            if std::fs::read_to_string(&plist).ok().as_deref() == Some(body.as_str()) {
                return;
            }
            if let Some(parent) = plist.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Err(err) = std::fs::write(&plist, body) {
                tracing::warn!(%err, "failed to write macOS LaunchAgent plist for desktop.autostart");
            }
        } else if plist.exists() {
            if let Err(err) = std::fs::remove_file(&plist) {
                tracing::warn!(%err, "failed to remove macOS LaunchAgent plist for desktop.autostart");
            }
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let config_dir = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")));
        let Some(config_dir) = config_dir else {
            return;
        };
        let desktop_file = config_dir.join("autostart").join("com.rabimimi.acr.desktop");
        if enabled {
            let Ok(exe) = std::env::current_exe() else {
                return;
            };
            let body = format!(
                "[Desktop Entry]\nType=Application\nName=Agent Connect! Re: Code\nExec=\"{}\"\nX-GNOME-Autostart-enabled=true\n",
                exe.to_string_lossy().replace('"', "\\\"")
            );
            if std::fs::read_to_string(&desktop_file).ok().as_deref() == Some(body.as_str()) {
                return;
            }
            if let Some(parent) = desktop_file.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Err(err) = std::fs::write(&desktop_file, body) {
                tracing::warn!(%err, "failed to write XDG autostart desktop entry");
            }
        } else if desktop_file.exists() {
            if let Err(err) = std::fs::remove_file(&desktop_file) {
                tracing::warn!(%err, "failed to remove XDG autostart desktop entry");
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn deliver_platform_notification(
    app: &AppHandle,
    title: &str,
    body: &str,
    click_payload: DesktopNoticeClickPayload,
) -> Result<(), CoreRejection> {
    ensure_windows_aumid_registered(app);
    let app_id = app.config().identifier.as_str();
    let app_id = if app_id.is_empty() {
        WINDOWS_APP_USER_MODEL_ID
    } else {
        app_id
    };
    let app_for_click = app.clone();
    let mut toast = tauri_winrt_notification::Toast::new(app_id).title(title);
    if !body.is_empty() {
        toast = toast.text1(body);
    }
    toast = toast.on_activated(move |_action| {
        emit_desktop_notice_clicked(&app_for_click, click_payload.clone());
        Ok(())
    });
    toast.show().map_err(|err| {
        tracing::warn!(%err, app_id, "failed to deliver Windows toast notification");
        CoreError::rejected(
            RejectionCode::ServiceUnavailable,
            format!("Windows notification failed: {err}"),
        )
        .to_wire_rejection()
    })
}

#[cfg(target_os = "macos")]
fn ensure_macos_notification_app(app: &AppHandle) {
    static MACOS_APP_SET: std::sync::Once = std::sync::Once::new();
    MACOS_APP_SET.call_once(|| {
        let bundle_id = if tauri::is_dev() {
            "com.apple.Terminal"
        } else {
            app.config().identifier.as_str()
        };
        if let Err(err) = notify_rust::set_application(bundle_id) {
            tracing::debug!(
                %err,
                bundle_id,
                "macOS notification application identifier already set or unavailable"
            );
        }
    });
}

#[cfg(target_os = "macos")]
fn deliver_platform_notification(
    app: &AppHandle,
    title: &str,
    body: &str,
    click_payload: DesktopNoticeClickPayload,
) -> Result<(), CoreRejection> {
    ensure_macos_notification_app(app);
    let mut notification = notify_rust::Notification::new();
    notification.summary(title);
    if !body.is_empty() {
        notification.body(body);
    }
    let handle = notification.show().map_err(|err| {
        tracing::warn!(%err, "failed to deliver macOS desktop notification");
        CoreError::rejected(
            RejectionCode::ServiceUnavailable,
            format!("macOS notification failed: {err}"),
        )
        .to_wire_rejection()
    })?;
    let app_for_click = app.clone();
    std::thread::spawn(move || {
        if let Err(err) = handle.wait_for_response(|response: &notify_rust::NotificationResponse| {
            if matches!(
                response,
                &notify_rust::NotificationResponse::Default
                    | &notify_rust::NotificationResponse::Action(_)
            ) {
                emit_desktop_notice_clicked(&app_for_click, click_payload);
            }
        }) {
            tracing::warn!(%err, "failed while delivering or waiting on macOS desktop notification");
        }
    });
    Ok(())
}

/// Maximum number of concurrent Linux desktop notification response waiters kept alive.
/// When exceeded, the oldest waiter is cancelled and its notification handle is closed cleanly.
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
const MAX_LINUX_NOTIFICATION_WAITERS: usize = 8;

/// Maximum lifetime of a Linux notification action listener if the D-Bus daemon drops close signals.
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
const LINUX_NOTIFICATION_WAIT_TIMEOUT: Duration = Duration::from_secs(300);

#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
struct BoundedNotificationWaiterQueue {
    cap: usize,
    next_id: u64,
    waiters: std::collections::VecDeque<(u64, tokio::sync::oneshot::Sender<()>)>,
}

#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
impl BoundedNotificationWaiterQueue {
    fn new(cap: usize) -> Self {
        Self {
            cap: cap.max(1),
            next_id: 1,
            waiters: std::collections::VecDeque::new(),
        }
    }

    /// Registers a new waiter, cancelling and evicting the oldest waiter(s) if at capacity.
    fn register(&mut self) -> (u64, tokio::sync::oneshot::Receiver<()>) {
        while self.waiters.len() >= self.cap {
            if let Some((_, oldest_tx)) = self.waiters.pop_front() {
                let _ = oldest_tx.send(());
            }
        }
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.waiters.push_back((id, tx));
        (id, rx)
    }

    /// Removes a settled waiter without signalling cancellation.
    fn remove(&mut self, id: u64) {
        if let Some(pos) = self.waiters.iter().position(|(entry_id, _)| *entry_id == id) {
            self.waiters.remove(pos);
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.waiters.len()
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn linux_notification_waiters() -> &'static Mutex<BoundedNotificationWaiterQueue> {
    static WAITERS: std::sync::OnceLock<Mutex<BoundedNotificationWaiterQueue>> =
        std::sync::OnceLock::new();
    WAITERS.get_or_init(|| Mutex::new(BoundedNotificationWaiterQueue::new(MAX_LINUX_NOTIFICATION_WAITERS)))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn deliver_platform_notification(
    app: &AppHandle,
    title: &str,
    body: &str,
    click_payload: DesktopNoticeClickPayload,
) -> Result<(), CoreRejection> {
    let mut notification = notify_rust::Notification::new();
    notification
        .appname(NOTIFICATION_APP_DISPLAY_NAME)
        .summary(title)
        .auto_icon()
        .action("default", "Open");
    if !body.is_empty() {
        notification.body(body);
    }
    let handle = notification.show().map_err(|err| {
        tracing::warn!(%err, "failed to deliver Linux desktop notification");
        CoreError::rejected(
            RejectionCode::ServiceUnavailable,
            format!("Desktop notification failed: {err}"),
        )
        .to_wire_rejection()
    })?;
    let (waiter_id, cancel_rx) = linux_notification_waiters()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .register();
    let app_for_click = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::select! {
            _ = handle.wait_for_action_async(|response: &notify_rust::NotificationResponse| {
                if matches!(
                    response,
                    &notify_rust::NotificationResponse::Default
                        | &notify_rust::NotificationResponse::Action(_)
                ) {
                    emit_desktop_notice_clicked(&app_for_click, click_payload);
                }
            }) => {}
            _ = cancel_rx => {
                handle.close_async().await;
            }
            _ = tokio::time::sleep(LINUX_NOTIFICATION_WAIT_TIMEOUT) => {}
        }
        linux_notification_waiters()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(waiter_id);
    });
    Ok(())
}

#[cfg(not(any(target_os = "windows", unix)))]
fn deliver_platform_notification(
    _app: &AppHandle,
    _title: &str,
    _body: &str,
    _click_payload: DesktopNoticeClickPayload,
) -> Result<(), CoreRejection> {
    Err(unavailable())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn show_desktop_notification(
    window: WebviewWindow,
    kind: DesktopNotificationKind,
    title: String,
    body: String,
    force: Option<bool>,
    seat_id: Option<String>,
    approval_id: Option<String>,
    thread_key: Option<String>,
) -> Result<DesktopNotificationResult, CoreRejection> {
    require_main_window(window.label())?;
    let forced = force.unwrap_or(false);
    let focused = if forced {
        false
    } else {
        let visible = window.is_visible().unwrap_or(true);
        let minimized = window.is_minimized().unwrap_or(false);
        let has_focus = window.is_focused().map_err(|err| {
            tracing::warn!(%err, "failed to read main window focus for desktop notification");
            unavailable()
        })?;
        visible && !minimized && has_focus
    };
    if !forced && focused {
        let result = DesktopNotificationResult {
            shown: false,
            reason: Some(Suppression::Focused),
        };
        tracing::debug!(?kind, reason = ?result.reason, "desktop notification suppressed");
        return Ok(result);
    }
    let clean_title = plain_text(&title, 80);
    let clean_body = plain_text(&body, 200);
    let click_payload = build_click_payload(kind, seat_id, approval_id, thread_key);
    let app = window.app_handle().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        evaluate_desktop_notification(focused, forced, || {
            deliver_platform_notification(&app, &clean_title, &clean_body, click_payload)
        })
    })
    .await
    .map_err(|err| {
        tracing::warn!(%err, "desktop notification worker task failed");
        unavailable()
    })??;
    if !result.shown {
        tracing::debug!(?kind, reason = ?result.reason, "desktop notification suppressed");
    }
    Ok(result)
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

#[tauri::command]
pub(crate) fn get_window_fullscreen(window: WebviewWindow) -> Result<bool, CoreRejection> {
    require_main_window(window.label())?;
    window.is_fullscreen().map_err(|_| unavailable())
}

#[tauri::command]
pub(crate) fn set_window_fullscreen(
    window: WebviewWindow,
    window_state: State<'_, WindowStateManager>,
    fullscreen: bool,
) -> Result<bool, CoreRejection> {
    require_main_window(window.label())?;
    window_state.set_fullscreen(&window, fullscreen)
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
            "External URL must be a compact https://, http://, or mailto: address",
        )
        .to_wire_rejection());
    }
    let parsed = Url::parse(raw).map_err(|_| {
        CoreError::rejected(RejectionCode::InvalidInput, "Invalid external URL").to_wire_rejection()
    })?;
    let allowed = match parsed.scheme() {
        "https" | "http" => {
            parsed.host_str().is_some_and(|host| !host.is_empty())
                && parsed.username().is_empty()
                && parsed.password().is_none()
        }
        "mailto" => {
            !parsed.path().is_empty()
                && parsed.host_str().is_none()
                && parsed.username().is_empty()
                && parsed.password().is_none()
        }
        _ => false,
    };
    if !allowed {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "Only credential-free https://, http://, and mailto: URLs can be opened externally",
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
    fn notification_payload_sanitizes_optional_routing_fields() {
        let payload = build_click_payload(
            DesktopNotificationKind::Approval,
            Some("  seat-\n\u{202e}alpha  ".to_string()),
            Some("   \n\t ".to_string()),
            Some("child:seat-alpha:sub-1".to_string()),
        );
        assert_eq!(payload.kind, DesktopNotificationKind::Approval);
        assert_eq!(payload.seat_id.as_deref(), Some("seat-alpha"));
        assert_eq!(payload.approval_id, None);
        assert_eq!(payload.thread_key.as_deref(), Some("child:seat-alpha:sub-1"));

        let json = serde_json::to_value(&payload).unwrap();
        assert_eq!(json["kind"], "approval");
        assert_eq!(json["seatId"], "seat-alpha");
        assert!(json.get("approvalId").is_none());
        assert_eq!(json["threadKey"], "child:seat-alpha:sub-1");

        // Long composite `child:<128-char-seat>:<128-char-child>` key is preserved verbatim.
        let long_seat = "s".repeat(128);
        let long_child = "c".repeat(128);
        let composite_key = format!("child:{long_seat}:{long_child}");
        let long_payload = build_click_payload(
            DesktopNotificationKind::TurnFinished,
            Some(long_seat.clone()),
            None,
            Some(composite_key.clone()),
        );
        assert_eq!(long_payload.thread_key.as_deref(), Some(composite_key.as_str()));

        // Overlong keys (>512 chars) and keys with control/bidi chars return None instead of silently truncating.
        let overlong = format!("child:{}", "x".repeat(MAX_THREAD_KEY_CHARS));
        let overlong_payload = build_click_payload(
            DesktopNotificationKind::TurnFinished,
            None,
            None,
            Some(overlong),
        );
        assert_eq!(overlong_payload.thread_key, None);

        let dirty_key_payload = build_click_payload(
            DesktopNotificationKind::TurnFinished,
            None,
            None,
            Some("child:seat-1:\u{202e}sub-1".to_string()),
        );
        assert_eq!(dirty_key_payload.thread_key, None);
    }

    #[test]
    fn focused_notifications_suppress_unless_forced_and_never_rate_limit() {
        assert_eq!(
            evaluate_desktop_notification(true, false, || panic!("should not send while focused"))
                .unwrap(),
            DesktopNotificationResult {
                shown: false,
                reason: Some(Suppression::Focused),
            }
        );

        // Explicit force delivers even while focused (Settings test button).
        assert_eq!(
            evaluate_desktop_notification(true, true, || Ok(())).unwrap(),
            DesktopNotificationResult {
                shown: true,
                reason: None,
            }
        );

        // Busy sessions bypass the legacy 6/min cap and deliver every notification.
        let mut delivered = 0usize;
        for _ in 0..12 {
            let result = evaluate_desktop_notification(false, false, || {
                delivered += 1;
                Ok(())
            })
            .unwrap();
            assert!(result.shown);
            assert_eq!(result.reason, None);
        }
        assert_eq!(delivered, 12);

        // Real delivery errors propagate honestly instead of reporting Ok(shown=true).
        let err = evaluate_desktop_notification(false, true, || Err(unavailable())).unwrap_err();
        assert_eq!(err.code, RejectionCode::ServiceUnavailable);
    }

    #[test]
    fn bounded_notification_waiter_queue_evicts_and_cancels_oldest() {
        let mut queue = BoundedNotificationWaiterQueue::new(MAX_LINUX_NOTIFICATION_WAITERS);
        let mut receivers = Vec::new();
        for _ in 0..MAX_LINUX_NOTIFICATION_WAITERS {
            let (id, rx) = queue.register();
            receivers.push((id, rx));
        }
        assert_eq!(queue.len(), MAX_LINUX_NOTIFICATION_WAITERS);
        assert!(receivers[0].1.try_recv().is_err());

        // Pushing past capacity evicts and signals cancellation to the oldest waiter.
        let (extra_id, mut extra_rx) = queue.register();
        assert_eq!(queue.len(), MAX_LINUX_NOTIFICATION_WAITERS);
        assert!(
            receivers[0].1.try_recv().is_ok(),
            "evicted oldest waiter must receive cancellation signal"
        );
        assert!(receivers[1].1.try_recv().is_err());

        // Removing a settled waiter shrinks the queue without signalling remaining waiters.
        queue.remove(extra_id);
        assert_eq!(queue.len(), MAX_LINUX_NOTIFICATION_WAITERS - 1);
        assert!(extra_rx.try_recv().is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_aumid_helpers_register_and_normalize_paths() {
        assert_eq!(
            windows_aumid_subkey("com.rabimimi.acr"),
            r"Software\Classes\AppUserModelId\com.rabimimi.acr"
        );
        assert_eq!(
            normalize_windows_icon_path(Path::new(r"\\?\C:\Program Files\ACR\icon.ico")),
            r"C:\Program Files\ACR\icon.ico"
        );
        assert_eq!(
            normalize_windows_icon_path(Path::new(r"D:\Project\icon.png")),
            r"D:\Project\icon.png"
        );

        let test_aumid = format!("com.rabimimi.acr.test.{}", uuid::Uuid::new_v4());
        let subkey = windows_aumid_subkey(&test_aumid);
        let icon_uri = r"C:\Program Files\Agent Connect\icons\128x128.png";
        register_windows_aumid_at(&subkey, NOTIFICATION_APP_DISPLAY_NAME, Some(icon_uri)).unwrap();

        let hkcu = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
        let key = hkcu.open_subkey(&subkey).unwrap();
        let display_name: String = key.get_value("DisplayName").unwrap();
        let stored_icon: String = key.get_value("IconUri").unwrap();
        assert_eq!(display_name, NOTIFICATION_APP_DISPLAY_NAME);
        assert_eq!(stored_icon, icon_uri);
        drop(key);

        let _ = hkcu.delete_subkey_all(&subkey);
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
    fn external_url_allows_only_credential_free_http_https_and_mailto() {
        assert!(validate_external_url("https://github.com/KCFindstr/agent-connect").is_ok());
        assert!(validate_external_url("https://space.bilibili.com/4168597").is_ok());
        assert!(validate_external_url("http://example.com/docs").is_ok());
        assert!(validate_external_url("mailto:support@example.com").is_ok());
        assert!(validate_external_url("mailto:support@example.com?subject=Hello").is_ok());
        for bad in [
            "",
            "mailto:",
            "mailto:?subject=Empty",
            "file:///C:/Windows/System32/calc.exe",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "https://user:pass@github.com/KCFindstr/agent-connect",
            "http://user:pass@example.com/path",
            "https://github.com/KCFindstr/agent-connect\nnewline",
            "mailto:user@example.com with space",
        ] {
            assert!(
                validate_external_url(bad).is_err(),
                "expected rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn tauri_conf_main_window_matches_safe_bounds() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let main = conf["app"]["windows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|win| win["label"] == "main")
            .expect("main window config");
        assert_eq!(main["resizable"], serde_json::json!(true));
        assert_eq!(main["width"], serde_json::json!(DEFAULT_WINDOW_WIDTH));
        assert_eq!(main["height"], serde_json::json!(DEFAULT_WINDOW_HEIGHT));
        assert_eq!(main["minWidth"], serde_json::json!(MIN_WINDOW_WIDTH));
        assert_eq!(main["minHeight"], serde_json::json!(MIN_WINDOW_HEIGHT));
    }

    fn logical_area(x: i32, y: i32, width: u32, height: u32) -> DesktopWorkArea {
        DesktopWorkArea {
            x,
            y,
            width,
            height,
            scale_factor: 1.0,
            coords_are_physical: false,
        }
    }

    #[test]
    fn clamp_normal_bounds_respects_safe_min_max_and_work_area() {
        let fhd = logical_area(0, 0, 1920, 1040);
        let overhead = (16, 39);

        let too_small = clamp_normal_bounds(
            NormalWindowBounds {
                width: 320,
                height: 200,
                x: Some(100),
                y: Some(80),
            },
            Some(fhd),
            overhead,
        );
        assert_eq!(too_small.width, MIN_WINDOW_WIDTH);
        assert_eq!(too_small.height, MIN_WINDOW_HEIGHT);
        assert_eq!((too_small.x, too_small.y), (Some(100), Some(80)));

        let too_large = clamp_normal_bounds(
            NormalWindowBounds {
                width: 4000,
                height: 3000,
                x: Some(500),
                y: Some(500),
            },
            Some(fhd),
            overhead,
        );
        assert_eq!(too_large.width, 1920 - 16);
        assert_eq!(too_large.height, 1040 - 39);
        assert_eq!((too_large.x, too_large.y), (Some(0), Some(0)));

        // Common 1080p laptop at 150% DPI scaling (1280x720 logical, 48px taskbar -> 1280x672).
        let laptop_720 = logical_area(0, 0, 1280, 672);
        let laptop_default =
            clamp_normal_bounds(NormalWindowBounds::default(), Some(laptop_720), overhead);
        assert_eq!(laptop_default.width, 1280 - 16);
        assert_eq!(laptop_default.height, 672 - 39);
        assert!(laptop_default.width >= MIN_WINDOW_WIDTH);
        assert!(laptop_default.height >= MIN_WINDOW_HEIGHT);

        // Extreme coordinates and sizes never overflow or push the titlebar off-screen.
        let extreme = clamp_normal_bounds(
            NormalWindowBounds {
                width: u32::MAX,
                height: u32::MAX,
                x: Some(i32::MIN),
                y: Some(i32::MAX),
            },
            Some(logical_area(-1920, 0, 10_000, 6_000)),
            overhead,
        );
        assert_eq!(extreme.width, MAX_WINDOW_WIDTH);
        assert_eq!(extreme.height, MAX_WINDOW_HEIGHT);
        assert_eq!(extreme.x, Some(-1920));
        assert_eq!(extreme.y, Some((6_000 - (MAX_WINDOW_HEIGHT + 39)) as i32));

        // Partial coordinates reset cleanly to None.
        let partial = clamp_normal_bounds(
            NormalWindowBounds {
                width: 1200,
                height: 800,
                x: Some(50),
                y: None,
            },
            Some(fhd),
            overhead,
        );
        assert_eq!((partial.x, partial.y), (None, None));
    }

    #[test]
    fn effective_min_size_shrinks_gracefully_for_tiny_displays() {
        let tiny = logical_area(0, 0, 800, 552);
        assert_eq!(effective_min_size(Some(tiny), (16, 39)), (784, 513));
        assert_eq!(
            effective_min_size(Some(logical_area(0, 0, 1920, 1040)), (16, 39)),
            (MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)
        );
        assert_eq!(
            effective_min_size(None, (16, 39)),
            (MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)
        );
    }

    #[test]
    fn select_target_work_area_picks_largest_overlap_or_fallback() {
        let primary = logical_area(0, 0, 1920, 1040);
        let secondary = logical_area(1920, 0, 2560, 1400);
        let monitors = [primary, secondary];

        let on_secondary = NormalWindowBounds {
            width: 1400,
            height: 900,
            x: Some(2100),
            y: Some(120),
        };
        assert_eq!(
            select_target_work_area(on_secondary, &monitors, Some(primary)),
            Some(secondary)
        );

        let disconnected = NormalWindowBounds {
            width: 1200,
            height: 800,
            x: Some(6000),
            y: Some(100),
        };
        assert_eq!(
            select_target_work_area(disconnected, &monitors, Some(primary)),
            Some(primary)
        );
    }

    #[test]
    fn mixed_dpi_windows_physical_coords_restore_to_intended_monitor() {
        // Primary monitor: 1920x1040 at 100% scale; secondary monitor to the right: 2560x1400 at 150%.
        let primary_100 = DesktopWorkArea {
            x: 0,
            y: 0,
            width: 1920,
            height: 1040,
            scale_factor: 1.0,
            coords_are_physical: true,
        };
        let secondary_150 = DesktopWorkArea {
            x: 1920,
            y: 0,
            width: 2560,
            height: 1400,
            scale_factor: 1.5,
            coords_are_physical: true,
        };
        let monitors = [primary_100, secondary_150];

        // Window saved on secondary (150%) monitor at physical (2040, 120), logical inner 1200x800.
        let saved = NormalWindowBounds {
            width: 1200,
            height: 800,
            x: Some(2040),
            y: Some(120),
        };
        let selected = select_target_work_area(saved, &monitors, Some(primary_100));
        assert_eq!(selected, Some(secondary_150));

        // Clamping uses secondary_150's logical dimensions (1706x933) for size and physical rect
        // [1920..4480) for position, so the window stays on secondary_150 without drifting left.
        let clamped = clamp_normal_bounds(saved, selected, (16, 39));
        assert_eq!(clamped.width, 1200);
        assert_eq!(clamped.height, 800);
        assert_eq!((clamped.x, clamped.y), (Some(2040), Some(120)));

        // Pushing past the right edge of secondary_150 clamps inside [1920, 4480 - round(1216 * 1.5)].
        let pushed_right = clamp_normal_bounds(
            NormalWindowBounds {
                width: 1200,
                height: 800,
                x: Some(4300),
                y: Some(900),
            },
            selected,
            (16, 39),
        );
        let expected_max_x = 1920 + 2560 - ((1200 + 16) as f64 * 1.5).round() as i32;
        let expected_max_y = 1400 - ((800 + 39) as f64 * 1.5).round() as i32;
        assert_eq!(pushed_right.x, Some(expected_max_x));
        assert_eq!(pushed_right.y, Some(expected_max_y));
        assert!(pushed_right.x.unwrap() >= 1920);
    }

    #[test]
    fn window_state_persists_and_rejects_corrupt_files() {
        let dir =
            std::env::temp_dir().join(format!("acr-window-state-test-{}", uuid::Uuid::new_v4()));
        let path = window_state_path(&dir);
        let state = PersistedWindowState {
            schema_version: WINDOW_STATE_SCHEMA_VERSION,
            normal: NormalWindowBounds {
                width: 1280,
                height: 760,
                x: Some(120),
                y: Some(64),
            },
            maximized: false,
            fullscreen: true,
        };
        save_window_state_to_path(&path, &state).unwrap();
        assert_eq!(load_window_state_from_path(&path), Some(state));

        // Corrupt JSON falls back cleanly.
        std::fs::write(&path, b"{not valid json").unwrap();
        assert_eq!(load_window_state_from_path(&path), None);

        // Unsupported schema version falls back cleanly.
        std::fs::write(&path, br#"{"schemaVersion":99,"fullscreen":true}"#).unwrap();
        assert_eq!(load_window_state_from_path(&path), None);

        // Oversized file is ignored before deserialization.
        let huge = vec![b' '; (MAX_WINDOW_STATE_BYTES as usize) + 16];
        std::fs::write(&path, huge).unwrap();
        assert_eq!(load_window_state_from_path(&path), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn window_state_manager_preserves_normal_bounds_across_maximize_and_fullscreen() {
        let initial_normal = NormalWindowBounds {
            width: 1280,
            height: 760,
            x: Some(120),
            y: Some(90),
        };
        let mgr = WindowStateManager::in_memory(PersistedWindowState {
            schema_version: WINDOW_STATE_SCHEMA_VERSION,
            normal: initial_normal,
            maximized: false,
            fullscreen: false,
        });

        // Maximizing must keep the prior normal bounds intact.
        let gen1 = mgr.record_windowed_geometry(
            true,
            Some(NormalWindowBounds {
                width: 1920,
                height: 1040,
                x: Some(0),
                y: Some(0),
            }),
        );
        assert!(gen1.is_some());
        {
            let inner = mgr.inner.lock().unwrap();
            assert!(inner.state.maximized);
            assert_eq!(inner.state.normal, initial_normal);
        }

        // Entering fullscreen externally must ignore windowed geometry updates while fullscreen.
        assert_eq!(mgr.reconcile_external_fullscreen(true), Some(true));
        assert_eq!(mgr.reconcile_external_fullscreen(true), None);
        assert_eq!(
            mgr.record_windowed_geometry(
                false,
                Some(NormalWindowBounds {
                    width: 1920,
                    height: 1080,
                    x: Some(0),
                    y: Some(0),
                })
            ),
            None
        );
        {
            let inner = mgr.inner.lock().unwrap();
            assert!(inner.state.fullscreen);
            assert!(inner.state.maximized);
            assert_eq!(inner.state.normal, initial_normal);
        }

        // Exiting fullscreen preserves both saved normal bounds and prior maximized flag.
        assert_eq!(mgr.reconcile_external_fullscreen(false), Some(false));
        {
            let inner = mgr.inner.lock().unwrap();
            assert!(!inner.state.fullscreen);
            assert!(inner.state.maximized);
            assert_eq!(inner.state.normal, initial_normal);
        }
    }

    #[test]
    fn debounced_flush_writes_only_latest_generation() {
        let dir =
            std::env::temp_dir().join(format!("acr-window-debounce-test-{}", uuid::Uuid::new_v4()));
        let path = window_state_path(&dir);
        let mgr = WindowStateManager::load(path.clone());

        let gen1 = mgr
            .record_windowed_geometry(
                false,
                Some(NormalWindowBounds {
                    width: 1100,
                    height: 700,
                    x: Some(40),
                    y: Some(40),
                }),
            )
            .unwrap();
        let gen2 = mgr
            .record_windowed_geometry(
                false,
                Some(NormalWindowBounds {
                    width: 1320,
                    height: 820,
                    x: Some(60),
                    y: Some(50),
                }),
            )
            .unwrap();

        // Stale generation does not touch disk.
        mgr.flush_if_generation(gen1);
        assert!(!path.exists());

        // Latest generation flushes the final geometry.
        mgr.flush_if_generation(gen2);
        let reloaded = load_window_state_from_path(&path).unwrap();
        assert_eq!(reloaded.normal.width, 1320);
        assert_eq!(reloaded.normal.height, 820);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_flushes_serialize_and_never_revert_newer_state() {
        use std::sync::Arc;

        let dir = std::env::temp_dir().join(format!(
            "acr-window-serial-flush-test-{}",
            uuid::Uuid::new_v4()
        ));
        let path = window_state_path(&dir);
        let mgr = Arc::new(WindowStateManager::load(path.clone()));

        let gen1 = mgr
            .record_windowed_geometry(
                false,
                Some(NormalWindowBounds {
                    width: 1111,
                    height: 700,
                    x: Some(10),
                    y: Some(10),
                }),
            )
            .unwrap();

        // Hold the write_lock to simulate an active flush, queue a debounced gen1 flush behind it,
        // then advance state to gen2 and flush immediately once released.
        let guard = mgr.write_lock.lock().unwrap();
        let mgr_bg = Arc::clone(&mgr);
        let handle = std::thread::spawn(move || {
            mgr_bg.flush_if_generation(gen1);
        });

        // Give the background thread a brief moment to block on write_lock.
        std::thread::sleep(Duration::from_millis(20));

        let _gen2 = mgr
            .record_windowed_geometry(
                false,
                Some(NormalWindowBounds {
                    width: 1400,
                    height: 860,
                    x: Some(80),
                    y: Some(60),
                }),
            )
            .unwrap();
        drop(guard);

        handle.join().unwrap();
        mgr.flush_now();

        let reloaded = load_window_state_from_path(&path).unwrap();
        assert_eq!(reloaded.normal.width, 1400);
        assert_eq!(reloaded.normal.height, 860);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
