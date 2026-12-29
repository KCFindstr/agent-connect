//! In-memory developer-mode log buffer, `tracing` capture layer, and HTTP request logger (`d56c988f`).
//!
//! Guarantees:
//! - Bounded in-memory ring buffer (`MAX_DEV_LOG_BUFFER` entries) with monotonic per-process `seq`
//! - Sensitive text and field-name redaction before storage (never stores message bodies, keys, cookies)
//! - HTTP request logging records ONLY method, Axum route template (no IDs, no queries), status,
//!   duration ms, response completion flag (`finished`), HTTP version, and a per-process number
//!   (`http_request_id`) that the daemon's entries for the same request carry too
//! - Zero capture when `dev.enabled == false`

use std::collections::{BTreeMap, VecDeque};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::task::{Context, Poll};
use std::time::Instant;

use acr_core::dev_log::{
    ClientLogEntry, DevLogEntry, DevLogFieldValue, DevLogLevel, DevLogPage, DevLogQuery,
    DevLogSource, MAX_CLIENT_LOG_ENTRIES,
};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::redaction::redact_sensitive_text;
use acr_core::settings::GuildSettings;
use axum::body::{Body, Bytes};
use axum::extract::{MatchedPath, Request};
use axum::http::Version;
use axum::middleware::Next;
use axum::response::Response;
use chrono::Utc;
use http_body::{Body as HttpBody, Frame, SizeHint};
use tracing::Instrument;

mod search;
use search::Search;

const MAX_DEV_LOG_BUFFER: usize = 2000;
const DEFAULT_READ_LIMIT: u32 = 200;
const MAX_READ_LIMIT: u32 = 500;
const MAX_TARGET_CHARS: usize = 160;
const MAX_MESSAGE_CHARS: usize = 1024;
const MAX_FIELDS: usize = 24;
const MAX_FIELD_KEY_CHARS: usize = 64;
const MAX_FIELD_VALUE_CHARS: usize = 512;

static GLOBAL_DEV_LOG: OnceLock<Mutex<Option<Weak<DevLogStore>>>> = OnceLock::new();

/// Attaches the desktop daemon's `DevLogStore` to [`DevLogTracingLayer`] so `tracing` events
/// automatically land in the in-memory developer log while developer mode is enabled.
pub fn attach_global_dev_log(store: Arc<DevLogStore>) {
    let slot = GLOBAL_DEV_LOG.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = slot.lock() {
        *guard = Some(Arc::downgrade(&store));
    }
}

fn global_dev_log() -> Option<Arc<DevLogStore>> {
    let slot = GLOBAL_DEV_LOG.get()?;
    let guard = slot.lock().ok()?;
    guard.as_ref()?.upgrade()
}

/// Bounded in-memory developer-mode log store owned by `DaemonHandle`.
pub struct DevLogStore {
    enabled: AtomicBool,
    min_level: AtomicU8,
    next_seq: AtomicU64,
    next_request: AtomicU64,
    entries: Mutex<VecDeque<DevLogEntry>>,
}

impl Default for DevLogStore {
    fn default() -> Self {
        Self::new()
    }
}

impl DevLogStore {
    pub fn new() -> Self {
        Self {
            enabled: AtomicBool::new(false),
            min_level: AtomicU8::new(DevLogLevel::Warn.severity()),
            next_seq: AtomicU64::new(1),
            next_request: AtomicU64::new(1),
            entries: Mutex::new(VecDeque::new()),
        }
    }

    /// Synchronizes live capture flags (`dev.enabled`, `dev.logLevel`) from `GuildSettings`.
    pub fn sync_from_settings(&self, settings: &GuildSettings) {
        let enabled = settings.effective_bool("dev.enabled", None);
        let level_raw = settings.effective_str("dev.logLevel", None);
        let level = DevLogLevel::parse(&level_raw).unwrap_or(DevLogLevel::Warn);
        self.set_config(enabled, level);
    }

    pub fn set_config(&self, enabled: bool, min_level: DevLogLevel) {
        self.enabled.store(enabled, Ordering::Relaxed);
        self.min_level
            .store(min_level.severity(), Ordering::Relaxed);
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }

    pub fn min_level(&self) -> DevLogLevel {
        DevLogLevel::from_u8(self.min_level.load(Ordering::Relaxed))
    }

    /// Clears all buffered entries while keeping `seq` monotonic for the rest of the process.
    pub fn clear(&self) {
        if let Ok(mut guard) = self.entries.lock() {
            guard.clear();
        }
    }

    /// Records a daemon/tracing log entry if developer mode is enabled and `level` passes threshold.
    pub fn record_daemon(
        &self,
        level: DevLogLevel,
        target: &str,
        message: &str,
        fields: BTreeMap<String, DevLogFieldValue>,
    ) {
        if !self.is_enabled() || !level.passes_threshold(self.min_level()) {
            return;
        }
        self.push_sanitized(level, DevLogSource::Daemon, target, message, fields);
    }

    /// Records a completed or aborted HTTP request entry when developer mode is enabled.
    /// Captures ONLY the request's number, method, route template (no IDs/queries), status, latency,
    /// completion flag, and HTTP version, never message bodies, keys, or cookies.
    #[allow(clippy::too_many_arguments)]
    pub fn record_request(
        &self,
        http_request_id: u64,
        method: &str,
        route_template: &str,
        status: u16,
        duration_ms: u64,
        finished: bool,
        http_version: &str,
    ) {
        if !self.is_enabled() {
            return;
        }
        // Avoid self-logging noise from polling GET /api/v1/dev-log unless it failed.
        if method == "GET" && route_template == "/api/v1/dev-log" && finished && status < 400 {
            return;
        }
        let level = if !finished || status >= 500 || status == 0 {
            DevLogLevel::Error
        } else if status >= 400 {
            DevLogLevel::Warn
        } else {
            DevLogLevel::Info
        };
        let mut fields = BTreeMap::new();
        fields.insert(
            "http_request_id".into(),
            DevLogFieldValue::Int(i64::try_from(http_request_id).unwrap_or(i64::MAX)),
        );
        fields.insert("method".into(), DevLogFieldValue::text(method));
        fields.insert("route".into(), DevLogFieldValue::text(route_template));
        fields.insert("status".into(), DevLogFieldValue::Int(i64::from(status)));
        fields.insert(
            "durationMs".into(),
            DevLogFieldValue::Int(i64::try_from(duration_ms).unwrap_or(i64::MAX)),
        );
        fields.insert("finished".into(), DevLogFieldValue::Bool(finished));
        fields.insert("httpVersion".into(), DevLogFieldValue::text(http_version));

        let message = if finished {
            format!("{method} {route_template} -> {status} ({duration_ms}ms, {http_version})")
        } else {
            format!(
                "{method} {route_template} -> {status} incomplete ({duration_ms}ms, {http_version})"
            )
        };
        self.push_sanitized(
            level,
            DevLogSource::Request,
            route_template,
            &message,
            fields,
        );
    }

    /// Records client-reported entries from a desktop or remote page.
    /// Silently ignored when developer mode is disabled.
    pub fn record_client(
        &self,
        reporter_kind: &str,
        entries: Vec<ClientLogEntry>,
    ) -> CoreResult<()> {
        if !self.is_enabled() {
            return Ok(());
        }
        if entries.len() > MAX_CLIENT_LOG_ENTRIES {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "at most {MAX_CLIENT_LOG_ENTRIES} client log entries may be reported at once"
                ),
            ));
        }
        for entry in entries {
            let mut fields = entry.fields;
            fields.insert(
                "occurredAt".into(),
                DevLogFieldValue::text(entry.occurred_at.to_rfc3339()),
            );
            fields.insert("client".into(), DevLogFieldValue::text(reporter_kind));
            self.push_sanitized(
                entry.level,
                DevLogSource::Client,
                &entry.target,
                &entry.message,
                fields,
            );
        }
        Ok(())
    }

    fn push_sanitized(
        &self,
        level: DevLogLevel,
        source: DevLogSource,
        target: &str,
        message: &str,
        raw_fields: BTreeMap<String, DevLogFieldValue>,
    ) {
        let clean_target = sanitize_text(target, MAX_TARGET_CHARS);
        let clean_message = sanitize_text(message, MAX_MESSAGE_CHARS);
        let mut fields = BTreeMap::new();
        for (key, value) in raw_fields.into_iter().take(MAX_FIELDS) {
            let clean_key = sanitize_text(&key, MAX_FIELD_KEY_CHARS);
            if clean_key.is_empty() {
                continue;
            }
            let safe_value = if is_sensitive_field_key(&clean_key) {
                DevLogFieldValue::text("[REDACTED]")
            } else {
                sanitize_field_value(value)
            };
            fields.insert(clean_key, safe_value);
        }

        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let entry = DevLogEntry {
            seq,
            at: Utc::now(),
            level,
            source,
            target: if clean_target.is_empty() {
                "acr".to_owned()
            } else {
                clean_target
            },
            message: clean_message,
            fields,
        };
        if let Ok(mut guard) = self.entries.lock() {
            if guard.len() >= MAX_DEV_LOG_BUFFER {
                guard.pop_front();
            }
            guard.push_back(entry);
        }
    }

    /// Reads buffered entries matching `query`, returning them oldest-first with `has_more`
    /// indicating whether older matching entries exist before the returned slice.
    pub fn read(&self, query: &DevLogQuery) -> DevLogPage {
        let limit = query
            .limit
            .unwrap_or(DEFAULT_READ_LIMIT)
            .clamp(1, MAX_READ_LIMIT) as usize;
        let search = Search::parse(query.text.as_deref().unwrap_or_default());

        let guard = match self.entries.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };

        let matches_base = |entry: &&DevLogEntry| -> bool {
            if let Some(min_level) = query.level {
                if !entry.level.passes_threshold(min_level) {
                    return false;
                }
            }
            if let Some(source) = query.source {
                if entry.source != source {
                    return false;
                }
            }
            search.matches(entry)
        };

        if let Some(after) = query.after_seq {
            if query.before_seq.is_none() {
                let entries: Vec<DevLogEntry> = guard
                    .iter()
                    .filter(|entry| entry.seq > after && matches_base(entry))
                    .take(limit)
                    .cloned()
                    .collect();
                let has_more = entries.first().is_some_and(|first| {
                    guard
                        .iter()
                        .any(|entry| entry.seq < first.seq && matches_base(&entry))
                });
                return DevLogPage { entries, has_more };
            }
        }

        let mut selected: Vec<DevLogEntry> = guard
            .iter()
            .rev()
            .filter(|entry| {
                if let Some(after) = query.after_seq {
                    if entry.seq <= after {
                        return false;
                    }
                }
                if let Some(before) = query.before_seq {
                    if entry.seq >= before {
                        return false;
                    }
                }
                matches_base(entry)
            })
            .take(limit + 1)
            .cloned()
            .collect();

        let has_more = selected.len() > limit;
        if has_more {
            selected.truncate(limit);
        }
        selected.reverse();
        DevLogPage {
            entries: selected,
            has_more,
        }
    }
}

fn sanitize_text(raw: &str, max_chars: usize) -> String {
    let redacted = redact_sensitive_text(raw);
    redacted
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_owned()
}

fn sanitize_field_value(value: DevLogFieldValue) -> DevLogFieldValue {
    match value {
        DevLogFieldValue::String(s) => {
            DevLogFieldValue::String(sanitize_text(&s, MAX_FIELD_VALUE_CHARS))
        }
        DevLogFieldValue::Float(f) if !f.is_finite() => DevLogFieldValue::Null,
        other => other,
    }
}

fn is_sensitive_field_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    [
        "cookie",
        "secret",
        "token",
        "password",
        "passphrase",
        "authorization",
        "api_key",
        "apikey",
        "private_key",
        "body",
        "prompt",
        "content",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn format_http_version(version: Version) -> &'static str {
    match version {
        Version::HTTP_09 => "HTTP/0.9",
        Version::HTTP_10 => "HTTP/1.0",
        Version::HTTP_11 => "HTTP/1.1",
        Version::HTTP_2 => "HTTP/2",
        Version::HTTP_3 => "HTTP/3",
        _ => "HTTP/?",
    }
}

struct RequestLogMeta {
    dev_log: Arc<DevLogStore>,
    http_request_id: u64,
    method: String,
    route_template: String,
    http_version: &'static str,
    started: Instant,
    status: u16,
    logged: bool,
}

impl RequestLogMeta {
    fn emit(&mut self, finished: bool) {
        if self.logged {
            return;
        }
        self.logged = true;
        let duration_ms = u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX);
        self.dev_log.record_request(
            self.http_request_id,
            &self.method,
            &self.route_template,
            self.status,
            duration_ms,
            finished,
            self.http_version,
        );
    }
}

impl Drop for RequestLogMeta {
    fn drop(&mut self) {
        self.emit(false);
    }
}

struct TrackedBody {
    inner: Body,
    meta: RequestLogMeta,
}

impl HttpBody for TrackedBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_frame(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(None) => {
                this.meta.emit(true);
                Poll::Ready(None)
            }
            Poll::Ready(Some(Ok(frame))) => {
                if this.inner.is_end_stream() {
                    this.meta.emit(true);
                }
                Poll::Ready(Some(Ok(frame)))
            }
            Poll::Ready(Some(Err(err))) => {
                this.meta.emit(false);
                Poll::Ready(Some(Err(err)))
            }
        }
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

impl Drop for TrackedBody {
    fn drop(&mut self) {
        let finished = self.inner.is_end_stream();
        self.meta.emit(finished);
    }
}

/// Axum route middleware that logs HTTP request metadata when `dev.enabled == true`.
/// Must be mounted with `.route_layer(...)` so `MatchedPath` contains the route template without IDs.
pub(crate) async fn log_http_request(
    dev_log: Arc<DevLogStore>,
    request: Request,
    next: Next,
) -> Response {
    if !dev_log.is_enabled() {
        return next.run(request).await;
    }
    let method = request.method().as_str().to_owned();
    let route_template = request
        .extensions()
        .get::<MatchedPath>()
        .map(|m| m.as_str().to_owned())
        .unwrap_or_else(|| "<unmatched>".to_owned());
    if matches!(
        route_template.as_str(),
        "/api/v1/dev-log" | "/api/v1/dev-log/clear"
    ) {
        return next.run(request).await;
    }
    let http_version = format_http_version(request.version());
    let http_request_id = dev_log.next_request.fetch_add(1, Ordering::Relaxed);

    let mut meta = RequestLogMeta {
        dev_log,
        http_request_id,
        method,
        route_template,
        http_version,
        started: Instant::now(),
        status: 0,
        logged: false,
    };

    let response = next
        .run(request)
        .instrument(tracing::info_span!("request", http_request_id))
        .await;
    meta.status = response.status().as_u16();
    let (parts, body) = response.into_parts();
    if body.is_end_stream() {
        meta.emit(true);
        return Response::from_parts(parts, body);
    }
    Response::from_parts(parts, Body::new(TrackedBody { inner: body, meta }))
}

/// `tracing_subscriber::Layer` forwarding daemon/core/driver/desktop tracing events into the
/// attached global [`DevLogStore`] whenever developer mode is enabled.
pub struct DevLogTracingLayer;

#[derive(Default)]
struct TracingFieldCollector {
    message: Option<String>,
    fields: BTreeMap<String, DevLogFieldValue>,
}

impl tracing::field::Visit for TracingFieldCollector {
    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        if field.name() == "message" {
            self.message = Some(value.to_owned());
        } else {
            self.fields
                .insert(field.name().to_owned(), DevLogFieldValue::text(value));
        }
    }

    fn record_bool(&mut self, field: &tracing::field::Field, value: bool) {
        self.fields
            .insert(field.name().to_owned(), DevLogFieldValue::Bool(value));
    }

    fn record_i64(&mut self, field: &tracing::field::Field, value: i64) {
        self.fields
            .insert(field.name().to_owned(), DevLogFieldValue::Int(value));
    }

    fn record_u64(&mut self, field: &tracing::field::Field, value: u64) {
        if let Ok(i) = i64::try_from(value) {
            self.fields
                .insert(field.name().to_owned(), DevLogFieldValue::Int(i));
        } else {
            self.fields.insert(
                field.name().to_owned(),
                DevLogFieldValue::text(value.to_string()),
            );
        }
    }

    fn record_f64(&mut self, field: &tracing::field::Field, value: f64) {
        self.fields
            .insert(field.name().to_owned(), DevLogFieldValue::Float(value));
    }

    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        let formatted = format!("{value:?}");
        if field.name() == "message" {
            self.message = Some(formatted);
        } else {
            self.fields
                .insert(field.name().to_owned(), DevLogFieldValue::text(formatted));
        }
    }
}

/// The fields of one of the app's spans, such as the agent and operation of a turn.
struct SpanFields(BTreeMap<String, DevLogFieldValue>);

impl<S> tracing_subscriber::Layer<S> for DevLogTracingLayer
where
    S: tracing::Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
{
    fn on_new_span(
        &self,
        attrs: &tracing::span::Attributes<'_>,
        id: &tracing::span::Id,
        ctx: tracing_subscriber::layer::Context<'_, S>,
    ) {
        if !attrs.metadata().target().starts_with("acr_") {
            return;
        }
        let mut collector = TracingFieldCollector::default();
        attrs.record(&mut collector);
        if let Some(span) = ctx.span(id) {
            span.extensions_mut().insert(SpanFields(collector.fields));
        }
    }

    fn on_event(&self, event: &tracing::Event<'_>, ctx: tracing_subscriber::layer::Context<'_, S>) {
        let Some(store) = global_dev_log() else {
            return;
        };
        if !store.is_enabled() {
            return;
        }
        let meta = event.metadata();
        let level = match *meta.level() {
            tracing::Level::ERROR => DevLogLevel::Error,
            tracing::Level::WARN => DevLogLevel::Warn,
            tracing::Level::INFO => DevLogLevel::Info,
            tracing::Level::DEBUG | tracing::Level::TRACE => DevLogLevel::Debug,
        };
        if !level.passes_threshold(store.min_level()) {
            return;
        }
        let mut collector = TracingFieldCollector::default();
        // Outer spans first, so the closest value of a name wins, and the event's own over all.
        for span in ctx
            .event_scope(event)
            .into_iter()
            .flat_map(|scope| scope.from_root())
        {
            if let Some(SpanFields(fields)) = span.extensions().get() {
                collector.fields.extend(fields.clone());
            }
        }
        event.record(&mut collector);
        let message = collector.message.unwrap_or_else(|| meta.name().to_owned());
        store.record_daemon(level, meta.target(), &message, collector.fields);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use axum::http::{Method, StatusCode};
    use axum::routing::{get, post};
    use axum::{middleware, Router};
    use tower::ServiceExt;

    #[test]
    fn buffer_filters_paginates_redacts_and_ignores_when_disabled() {
        let store = DevLogStore::new();
        // Disabled by default: client & daemon entries are ignored.
        store
            .record_client(
                "remote",
                vec![ClientLogEntry {
                    occurred_at: Utc::now(),
                    level: DevLogLevel::Error,
                    target: "http".into(),
                    message: "lost connection".into(),
                    fields: BTreeMap::new(),
                }],
            )
            .unwrap();
        assert!(store.read(&DevLogQuery::default()).entries.is_empty());

        store.set_config(true, DevLogLevel::Info);
        store.record_daemon(
            DevLogLevel::Debug,
            "acr_daemon::noise",
            "dropped below min level",
            BTreeMap::new(),
        );
        store.record_daemon(
            DevLogLevel::Info,
            "acr_daemon::dispatch",
            "started turn",
            BTreeMap::new(),
        );
        let mut secret_fields = BTreeMap::new();
        secret_fields.insert(
            "cookie".into(),
            DevLogFieldValue::text("acr_session=abc123"),
        );
        secret_fields.insert("protocol".into(), DevLogFieldValue::text("h3"));
        store
            .record_client(
                "remote",
                vec![ClientLogEntry {
                    occurred_at: Utc::now(),
                    level: DevLogLevel::Error,
                    target: "companionClient".into(),
                    message: "POST failed with Authorization: Bearer sk-ant-secret1234567890"
                        .into(),
                    fields: secret_fields,
                }],
            )
            .unwrap();
        store.record_request(1, "POST", "/api/v1/operations", 202, 18, true, "HTTP/2");

        // All 3 captured entries, oldest first.
        let all = store.read(&DevLogQuery::default());
        assert_eq!(all.entries.len(), 3);
        assert!(!all.has_more);
        assert!(all.entries[0].seq < all.entries[1].seq && all.entries[1].seq < all.entries[2].seq);
        assert!(!all.entries[1].message.contains("sk-ant-secret1234567890"));
        assert_eq!(
            all.entries[1].fields.get("cookie"),
            Some(&DevLogFieldValue::text("[REDACTED]"))
        );
        assert_eq!(
            all.entries[1].fields.get("protocol"),
            Some(&DevLogFieldValue::text("h3"))
        );

        // Paging backwards with limit=2 returns newest 2 oldest-first, has_more=true.
        let page1 = store.read(&DevLogQuery {
            limit: Some(2),
            ..Default::default()
        });
        assert_eq!(page1.entries.len(), 2);
        assert!(page1.has_more);
        assert_eq!(page1.entries[0].seq, all.entries[1].seq);
        assert_eq!(page1.entries[1].seq, all.entries[2].seq);

        let page2 = store.read(&DevLogQuery {
            before_seq: Some(page1.entries[0].seq),
            limit: Some(2),
            ..Default::default()
        });
        assert_eq!(page2.entries.len(), 1);
        assert!(!page2.has_more);
        assert_eq!(page2.entries[0].seq, all.entries[0].seq);

        // Level filter (`warn` includes `warn` + `error`).
        let errs = store.read(&DevLogQuery {
            level: Some(DevLogLevel::Warn),
            ..Default::default()
        });
        assert_eq!(errs.entries.len(), 1);
        assert_eq!(errs.entries[0].source, DevLogSource::Client);

        // Clear removes entries without resetting seq.
        let last_seq = all.entries[2].seq;
        store.clear();
        assert!(store.read(&DevLogQuery::default()).entries.is_empty());
        store.record_request(2, "GET", "/api/v1/health", 200, 1, true, "HTTP/1.1");
        let after_clear = store.read(&DevLogQuery::default());
        assert_eq!(after_clear.entries.len(), 1);
        assert!(after_clear.entries[0].seq > last_seq);
    }

    #[test]
    fn entries_carry_the_fields_of_their_turn_or_request() {
        use tracing_subscriber::layer::SubscriberExt;

        let store = Arc::new(DevLogStore::new());
        store.set_config(true, DevLogLevel::Info);
        attach_global_dev_log(Arc::clone(&store));
        let subscriber = tracing_subscriber::registry().with(DevLogTracingLayer);
        tracing::subscriber::with_default(subscriber, || {
            let turn = tracing::info_span!("turn", seat_id = "s-1", op_id = "op-1");
            let _in_turn = turn.enter();
            let request = tracing::info_span!("request", http_request_id = 7_u64);
            let _in_request = request.enter();
            let foreign = tracing::info_span!(target: "h2", "connection", peer = "p-1");
            let _in_foreign = foreign.enter();
            tracing::warn!(op_id = "op-2", "inside the spans");
        });
        let page = store.read(&DevLogQuery {
            text: Some("inside seat_id=s-1".into()),
            ..Default::default()
        });
        assert_eq!(page.entries.len(), 1);
        assert_eq!(
            page.entries[0].fields,
            BTreeMap::from([
                ("http_request_id".into(), DevLogFieldValue::Int(7)),
                // The event's own value wins, and other crates' spans add nothing.
                ("op_id".into(), DevLogFieldValue::text("op-2")),
                ("seat_id".into(), DevLogFieldValue::text("s-1")),
            ])
        );
    }

    #[tokio::test]
    async fn request_middleware_logs_route_template_and_tracks_body_completion() {
        let store = Arc::new(DevLogStore::new());
        store.set_config(true, DevLogLevel::Info);

        let log_for_mw = Arc::clone(&store);
        let router = Router::new()
            .route(
                "/api/v1/projects/{project_id}/tasks",
                post(|| async { (StatusCode::CREATED, "secret-body-must-not-appear") }),
            )
            .route("/api/v1/dev-log", get(|| async { (StatusCode::OK, "[]") }))
            .route_layer(middleware::from_fn(move |req, next| {
                log_http_request(Arc::clone(&log_for_mw), req, next)
            }));

        // 1. Completed response -> logs route template without ID or query, finished=true.
        let resp = router
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/projects/proj-secret-999/tasks?token=should-not-log")
                    .header("cookie", "acr_session=top-secret-cookie")
                    .body(Body::from("user-prompt-body-secret"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::CREATED);
        let _ = to_bytes(resp.into_body(), 1024).await.unwrap();

        // 2. Self-polling GET /api/v1/dev-log 200 is suppressed.
        let poll = router
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .method(Method::GET)
                    .uri("/api/v1/dev-log?limit=50")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let _ = to_bytes(poll.into_body(), 1024).await.unwrap();

        // 3. Unread response body dropped early -> finished=false.
        let incomplete = router
            .oneshot(
                axum::http::Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/projects/proj-abc/tasks")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        drop(incomplete);

        let page = store.read(&DevLogQuery::default());
        assert_eq!(page.entries.len(), 2);

        let first = &page.entries[0];
        assert_eq!(first.source, DevLogSource::Request);
        assert_eq!(first.target, "/api/v1/projects/{project_id}/tasks");
        assert!(!first.message.contains("proj-secret-999"));
        assert!(!first.message.contains("should-not-log"));
        assert!(!first.message.contains("top-secret-cookie"));
        assert!(!first.message.contains("user-prompt-body-secret"));
        assert!(!first.message.contains("secret-body-must-not-appear"));
        assert_eq!(
            first.fields.get("finished"),
            Some(&DevLogFieldValue::Bool(true))
        );
        assert_eq!(
            first.fields.get("status"),
            Some(&DevLogFieldValue::Int(201))
        );
        assert_eq!(
            first.fields.get("httpVersion"),
            Some(&DevLogFieldValue::text("HTTP/1.1"))
        );

        assert_eq!(
            first.fields.get("http_request_id"),
            Some(&DevLogFieldValue::Int(1))
        );

        let second = &page.entries[1];
        assert_eq!(second.level, DevLogLevel::Error);
        assert_eq!(
            second.fields.get("finished"),
            Some(&DevLogFieldValue::Bool(false))
        );
    }
}
