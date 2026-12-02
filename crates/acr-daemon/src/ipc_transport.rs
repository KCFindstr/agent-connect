//! Real OS-hardened Local IPC Transport (Windows Named Pipe with Explicit User-SID DACL +
//! Unix Domain Socket `0700`/`0600` + `SECURITY_IDENTIFICATION` client, §6.1, G8).

use std::sync::Arc;

use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::RedactedSecret;
use acr_core::settings::CampusLayoutExport;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::broadcast;

use crate::config::IpcEndpoint;
use crate::ipc::{
    AuthenticatedPeer, LocalIpcAuthStore, LocalIpcHandshake, LocalIpcHandshakeWire,
    LocalUserMessage, SeatMcpMessage, IPC_PROTOCOL_VERSION, LAYOUT_EXPORT_QUERY,
    LAYOUT_IMPORT_QUERY, MAX_IPC_FRAME_BYTES,
};
use crate::mcp_tools::WorldToolHandler;
use crate::state::DaemonHandle;

/// Shared services available to authenticated local IPC connections.
#[derive(Clone)]
pub struct LocalIpcRouter {
    pub auth: Arc<LocalIpcAuthStore>,
    pub tools: Arc<WorldToolHandler>,
    pub daemon: DaemonHandle,
}

impl LocalIpcRouter {
    /// Serves one OS-authenticated bidirectional stream until EOF or shutdown.
    pub async fn handle_stream<S>(
        &self,
        stream: S,
        verified_peer_pid: u32,
        mut shutdown_rx: broadcast::Receiver<()>,
    ) where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        if verified_peer_pid == 0 {
            return;
        }
        let (read_half, mut write_half) = tokio::io::split(stream);
        let mut reader = BufReader::new(read_half);

        // 1. Read & authenticate handshake frame first (bounded bytes + 10s deadline, P1-16).
        let first_line = tokio::select! {
            _ = shutdown_rx.recv() => return,
            res = tokio::time::timeout(
                std::time::Duration::from_secs(10),
                read_bounded_ipc_line(&mut reader, MAX_IPC_FRAME_BYTES),
            ) => match res {
                Ok(Some(line)) => line,
                _ => return,
            }
        };
        let wire_hs: LocalIpcHandshakeWire = match serde_json::from_str(&first_line) {
            Ok(h) => h,
            Err(_) => return,
        };
        let handshake = match wire_hs {
            LocalIpcHandshakeWire::SeatMcp {
                protocol_version,
                bootstrap_nonce,
            } => LocalIpcHandshake::SeatMcp {
                protocol_version,
                bootstrap_nonce: RedactedSecret::new(bootstrap_nonce),
            },
            LocalIpcHandshakeWire::LocalUser {
                protocol_version,
                user_auth_token,
            } => LocalIpcHandshake::LocalUser {
                protocol_version,
                user_auth_token: RedactedSecret::new(user_auth_token),
            },
        };

        let peer = match self
            .auth
            .authenticate_handshake(handshake, verified_peer_pid)
        {
            Ok(peer) => peer,
            Err(err) => {
                let _ = write_json_line(
                    &mut write_half,
                    &json!({ "error": err.to_wire_rejection() }),
                )
                .await;
                return;
            }
        };

        if write_json_line(&mut write_half, &peer).await.is_err() {
            return;
        }

        // 2. Dispatch strictly within the authenticated principal's protocol state (P0-5, P0-08).
        match peer {
            AuthenticatedPeer::SeatMcp { session } => {
                loop {
                    let line = tokio::select! {
                        _ = shutdown_rx.recv() => break,
                        opt = read_bounded_ipc_line(&mut reader, MAX_IPC_FRAME_BYTES) => match opt {
                            Some(l) => l,
                            None => break,
                        }
                    };
                    let msg: SeatMcpMessage = match serde_json::from_str(&line) {
                        Ok(m) => m,
                        Err(_) => break,
                    };
                    if let SeatMcpMessage::ToolCall {
                        request_id,
                        tool_name,
                        arguments,
                    } = msg
                    {
                        // Call-time live fence + policy_revision check (P0-08): verify seat is active,
                        // session is open, and project policy_revision has not regressed.
                        let outcome = if let Err(fence_err) = self
                            .daemon
                            .store()
                            .verify_seat_mcp_fence_with_policy(
                                &session.seat_id,
                                &session.connection_id,
                                session.daemon_epoch,
                                session.conn_gen,
                                Some(session.policy_revision),
                            )
                            .await
                        {
                            let _ = fence_err;
                            crate::mcp_tools::McpToolOutcome::denied(
                                "session_fence_invalid",
                                "reconnect_active_seat_session",
                            )
                        } else {
                            match self
                                .tools
                                .handle_call(
                                    &session.seat_id,
                                    &session.connection_id,
                                    &tool_name,
                                    &arguments,
                                )
                                .await
                            {
                                Ok(o) => o,
                                Err(_) => crate::mcp_tools::McpToolOutcome::denied(
                                    "internal_policy_error",
                                    "retry_or_inspect_guild_logs",
                                ),
                            }
                        };
                        let reply = SeatMcpMessage::ToolResult {
                            request_id,
                            denied: outcome.denied,
                            reason: outcome.reason,
                            retry_hint: outcome.retry_hint,
                            text_content: outcome.text_content,
                            structured_content: Some(outcome.structured_content),
                        };
                        if write_json_line(&mut write_half, &reply).await.is_err() {
                            break;
                        }
                    }
                }
            }
            AuthenticatedPeer::LocalUser { .. } => loop {
                let line = tokio::select! {
                    _ = shutdown_rx.recv() => break,
                    opt = read_bounded_ipc_line(&mut reader, MAX_IPC_FRAME_BYTES) => match opt {
                        Some(l) => l,
                        None => break,
                    }
                };
                // Enforce duplicate-key rejection and exact raw UTF-8 byte cap on `layout.import`
                // BEFORE `serde_json::Value` deserialization so duplicate keys or whitespace-padded
                // payloads can never defeat the import byte ceiling (P1-4).
                if let Err((req_id, err)) = validate_raw_local_user_frame(&line) {
                    let reply = LocalUserMessage::CliResponse {
                        request_id: req_id.unwrap_or_default(),
                        ok: false,
                        payload: serde_json::to_value(err.to_wire_rejection())
                            .unwrap_or(Value::Null),
                    };
                    if write_json_line(&mut write_half, &reply).await.is_err() {
                        break;
                    }
                    continue;
                }
                let msg: LocalUserMessage = match serde_json::from_str(&line) {
                    Ok(m) => m,
                    Err(_) => break,
                };
                if let LocalUserMessage::CliQuery {
                    request_id,
                    command,
                    args,
                } = msg
                {
                    let reply = self
                        .handle_local_user_query(request_id, &command, &args)
                        .await;
                    if write_json_line(&mut write_half, &reply).await.is_err() {
                        break;
                    }
                }
            },
        }
    }

    async fn import_layout(&self, args: &Map<String, Value>) -> CoreResult<Value> {
        // Identify the caller's target DB by OS file identity (volume/dev + file index/ino) via
        // no-follow open rather than pathname alone so replacing a DB file beneath a retained
        // `.lock` can never redirect IPC layout import onto the wrong active SQLite connection!
        let requested_id = args
            .get("databasePath")
            .and_then(Value::as_str)
            .and_then(|path| {
                acr_core::artifact_fs::file_identity_no_follow(std::path::Path::new(path)).ok()
            });
        let daemon_db_id = self.daemon.store().database_file_identity();
        if self.daemon.config().in_memory_db
            || requested_id.is_none()
            || daemon_db_id.is_none()
            || requested_id != daemon_db_id
        {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "requested database does not match the running daemon",
            ));
        }
        let raw_layout = args.get("layout").ok_or_else(|| {
            CoreError::rejected(RejectionCode::InvalidInput, "missing layout payload")
        })?;
        acr_core::settings::ensure_json_value_within_bytes(
            raw_layout,
            acr_core::settings::MAX_LAYOUT_IMPORT_BYTES,
        )?;
        let layout: CampusLayoutExport =
            serde_json::from_value(raw_layout.clone()).map_err(|err| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("invalid layout: {err}"),
                )
            })?;
        let entry = self.daemon.import_campus_layout(&layout).await?;
        Ok(json!({ "undoId": entry.undo_id, "description": entry.description }))
    }

    async fn handle_local_user_query(
        &self,
        request_id: String,
        command: &str,
        args: &Map<String, Value>,
    ) -> LocalUserMessage {
        let res: CoreResult<Value> = match command {
            "world.status" => {
                let snap = self.daemon.store().load_campus_snapshot(Vec::new()).await;
                snap.map(|s| {
                    json!({
                        "daemonEpoch": s.daemon_epoch,
                        "projects": s.projects.len(),
                        "seats": s.seats.len(),
                        "objects": s.objects.len(),
                    })
                })
            }
            "board.read" => {
                let project_id = args
                    .get("projectId")
                    .and_then(Value::as_str)
                    .unwrap_or("proj-starter-guild")
                    .to_string();
                self.daemon
                    .store()
                    .list_whiteboard_posts_for_ui(
                        &project_id,
                        Some(acr_core::whiteboard::WhiteboardChannel::Guild),
                        50,
                    )
                    .await
                    .and_then(|posts| {
                        Ok(json!({ "projectId": project_id, "channel": "guild", "posts": posts }))
                    })
            }
            "stats.summary" => {
                let careers = self.daemon.store().list_model_careers().await;
                let quotas = self.daemon.store().list_account_quotas().await;
                match (careers, quotas) {
                    (Ok(c), Ok(q)) => Ok(json!({ "modelCareers": c, "accountQuotas": q })),
                    (Err(e), _) | (_, Err(e)) => Err(e),
                }
            }
            LAYOUT_EXPORT_QUERY => self
                .daemon
                .store()
                .export_campus_layout()
                .await
                .and_then(|layout| serde_json::to_value(layout).map_err(Into::into)),
            LAYOUT_IMPORT_QUERY => self.import_layout(args).await,
            other => Err(CoreError::rejected(
                RejectionCode::NotFound,
                format!("unknown CLI query `{other}`"),
            )),
        };

        match res {
            Ok(payload) => LocalUserMessage::CliResponse {
                request_id,
                ok: true,
                payload,
            },
            Err(err) => LocalUserMessage::CliResponse {
                request_id,
                ok: false,
                payload: serde_json::to_value(err.to_wire_rejection()).unwrap_or(Value::Null),
            },
        }
    }
}

/// Validates a raw LocalUser JSON frame WITHOUT allocating a `serde_json::Value` DOM:
/// 1. Rejects duplicate object keys at the top level and inside `args` (preventing a small
///    dummy `args` / `args.layout` key from hiding a later >1 MiB value retained by `serde_json`).
/// 2. For `cli_query` frames targeting `layout.import`, enforces `MAX_LAYOUT_IMPORT_BYTES` on the
///    exact raw UTF-8 byte slice of the sole `args.layout` value before deserialization.
fn validate_raw_local_user_frame(raw: &str) -> Result<(), (Option<String>, CoreError)> {
    use std::collections::HashSet;

    fn skip_ws(b: &[u8], mut i: usize) -> usize {
        while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
            i += 1;
        }
        i
    }
    fn scan_string(b: &[u8], start: usize) -> Option<usize> {
        if b.get(start) != Some(&b'"') {
            return None;
        }
        let mut i = start + 1;
        while i < b.len() {
            match b[i] {
                b'\\' => i = i.checked_add(2)?,
                b'"' => return Some(i + 1),
                _ => i += 1,
            }
        }
        None
    }
    fn scan_value(b: &[u8], start: usize) -> Option<usize> {
        let i = skip_ws(b, start);
        match *b.get(i)? {
            b'"' => scan_string(b, i),
            b'{' | b'[' => {
                let mut depth = 0usize;
                let mut pos = i;
                while pos < b.len() {
                    match b[pos] {
                        b'"' => pos = scan_string(b, pos)?,
                        b'{' | b'[' => {
                            depth += 1;
                            pos += 1;
                        }
                        b'}' | b']' => {
                            depth = depth.checked_sub(1)?;
                            pos += 1;
                            if depth == 0 {
                                return Some(pos);
                            }
                        }
                        _ => pos += 1,
                    }
                }
                None
            }
            _ => {
                let mut pos = i;
                while pos < b.len()
                    && !matches!(b[pos], b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n')
                {
                    pos += 1;
                }
                (pos > i).then_some(pos)
            }
        }
    }
    enum ObjectScan<'a> {
        Valid(Vec<(String, &'a str)>),
        DuplicateKey {
            key: String,
            partial: Vec<(String, &'a str)>,
        },
        Malformed,
    }
    fn scan_object_fields_no_dups<'a>(raw: &'a str) -> ObjectScan<'a> {
        let b = raw.as_bytes();
        let mut i = skip_ws(b, 0);
        if b.get(i) != Some(&b'{') {
            return ObjectScan::Malformed;
        }
        i = skip_ws(b, i + 1);
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        if b.get(i) == Some(&b'}') {
            return if skip_ws(b, i + 1) == b.len() {
                ObjectScan::Valid(out)
            } else {
                ObjectScan::Malformed
            };
        }
        loop {
            let Some(key_end) = scan_string(b, i) else {
                return ObjectScan::Malformed;
            };
            let Ok(key) = serde_json::from_str::<String>(&raw[i..key_end]) else {
                return ObjectScan::Malformed;
            };
            i = skip_ws(b, key_end);
            if b.get(i) != Some(&b':') {
                return ObjectScan::Malformed;
            }
            let val_start = skip_ws(b, i + 1);
            let Some(val_end) = scan_value(b, val_start) else {
                return ObjectScan::Malformed;
            };
            if !seen.insert(key.clone()) {
                return ObjectScan::DuplicateKey { key, partial: out };
            }
            out.push((key, &raw[val_start..val_end]));
            i = skip_ws(b, val_end);
            match b.get(i) {
                Some(b',') => i = skip_ws(b, i + 1),
                Some(b'}') => {
                    return if skip_ws(b, i + 1) == b.len() {
                        ObjectScan::Valid(out)
                    } else {
                        ObjectScan::Malformed
                    };
                }
                _ => return ObjectScan::Malformed,
            }
        }
    }

    enum RecursiveScanError {
        DuplicateKey(String),
        MaxDepthExceeded,
        Malformed,
    }
    const MAX_JSON_SCAN_DEPTH: usize = 128;
    fn scan_value_no_dups(
        raw: &str,
        start: usize,
        depth: usize,
    ) -> Result<usize, RecursiveScanError> {
        if depth > MAX_JSON_SCAN_DEPTH {
            return Err(RecursiveScanError::MaxDepthExceeded);
        }
        let b = raw.as_bytes();
        let mut i = skip_ws(b, start);
        match *b.get(i).ok_or(RecursiveScanError::Malformed)? {
            b'"' => scan_string(b, i).ok_or(RecursiveScanError::Malformed),
            b'{' => {
                i = skip_ws(b, i + 1);
                if b.get(i) == Some(&b'}') {
                    return Ok(i + 1);
                }
                let mut seen = HashSet::new();
                loop {
                    let key_end = scan_string(b, i).ok_or(RecursiveScanError::Malformed)?;
                    let key: String = serde_json::from_str(&raw[i..key_end])
                        .map_err(|_| RecursiveScanError::Malformed)?;
                    if !seen.insert(key.clone()) {
                        return Err(RecursiveScanError::DuplicateKey(key));
                    }
                    i = skip_ws(b, key_end);
                    if b.get(i) != Some(&b':') {
                        return Err(RecursiveScanError::Malformed);
                    }
                    i = scan_value_no_dups(raw, i + 1, depth + 1)?;
                    i = skip_ws(b, i);
                    match b.get(i) {
                        Some(b',') => i = skip_ws(b, i + 1),
                        Some(b'}') => return Ok(i + 1),
                        _ => return Err(RecursiveScanError::Malformed),
                    }
                }
            }
            b'[' => {
                i = skip_ws(b, i + 1);
                if b.get(i) == Some(&b']') {
                    return Ok(i + 1);
                }
                loop {
                    i = scan_value_no_dups(raw, i, depth + 1)?;
                    i = skip_ws(b, i);
                    match b.get(i) {
                        Some(b',') => i = skip_ws(b, i + 1),
                        Some(b']') => return Ok(i + 1),
                        _ => return Err(RecursiveScanError::Malformed),
                    }
                }
            }
            _ => {
                let mut pos = i;
                while pos < b.len()
                    && !matches!(b[pos], b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n')
                {
                    pos += 1;
                }
                if pos > i {
                    Ok(pos)
                } else {
                    Err(RecursiveScanError::Malformed)
                }
            }
        }
    }

    let top_fields = match scan_object_fields_no_dups(raw) {
        ObjectScan::Valid(fields) => fields,
        ObjectScan::DuplicateKey { key, partial } => {
            let req_id = partial
                .iter()
                .find(|(k, _)| k == "requestId")
                .and_then(|(_, v)| serde_json::from_str::<String>(v).ok());
            return Err((
                req_id,
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("duplicate JSON object key `{key}` in IPC frame"),
                ),
            ));
        }
        ObjectScan::Malformed => return Ok(()),
    };

    let mut kind: Option<String> = None;
    let mut command: Option<String> = None;
    let mut request_id: Option<String> = None;
    let mut args_raw: Option<&str> = None;
    for (k, v) in top_fields {
        match k.as_str() {
            "kind" => kind = serde_json::from_str(v).ok(),
            "command" => command = serde_json::from_str(v).ok(),
            "requestId" => request_id = serde_json::from_str(v).ok(),
            "args" => args_raw = Some(v),
            _ => {}
        }
    }
    if kind.as_deref() == Some("cli_query") && command.as_deref() == Some(LAYOUT_IMPORT_QUERY) {
        if let Some(args_slice) = args_raw {
            let args_fields = match scan_object_fields_no_dups(args_slice) {
                ObjectScan::Valid(fields) => fields,
                ObjectScan::DuplicateKey { key, .. } => {
                    return Err((
                        request_id,
                        CoreError::rejected(
                            RejectionCode::InvalidInput,
                            format!("duplicate JSON object key `{key}` in layout.import args"),
                        ),
                    ));
                }
                ObjectScan::Malformed => return Ok(()),
            };
            for (k, v) in args_fields {
                if k == "layout" && v.len() > acr_core::settings::MAX_LAYOUT_IMPORT_BYTES {
                    return Err((
                        request_id,
                        CoreError::rejected(
                            RejectionCode::InvalidInput,
                            format!(
                                "layout import exceeds maximum allowed size of {} bytes",
                                acr_core::settings::MAX_LAYOUT_IMPORT_BYTES
                            ),
                        ),
                    ));
                }
            }
        }
    }

    // Recursively reject duplicate keys in ANY nested object (including inside `args.layout`
    // such as duplicate `schemaVersion` keys) BEFORE `serde_json::Value` deserialization.
    match scan_value_no_dups(raw, 0, 0) {
        Ok(_) | Err(RecursiveScanError::Malformed) => Ok(()),
        Err(RecursiveScanError::DuplicateKey(key)) => Err((
            request_id,
            CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("duplicate nested JSON object key `{key}` in IPC frame"),
            ),
        )),
        Err(RecursiveScanError::MaxDepthExceeded) => Err((
            request_id,
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "IPC JSON frame exceeds maximum nesting depth",
            ),
        )),
    }
}

/// Spawns the OS-hardened private local IPC accept loop until shutdown signal fires.
pub fn spawn_local_ipc_listener(
    endpoint: IpcEndpoint,
    router: LocalIpcRouter,
    shutdown_rx: broadcast::Receiver<()>,
) -> CoreResult<tokio::task::JoinHandle<()>> {
    #[cfg(windows)]
    {
        let pipe_name = match endpoint {
            IpcEndpoint::WindowsNamedPipe { pipe_name } => pipe_name,
            IpcEndpoint::UnixDomainSocket { .. } => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "Windows daemon requires WindowsNamedPipe endpoint",
                ));
            }
        };
        // Pre-create first instance synchronously with FILE_FLAG_FIRST_PIPE_INSTANCE + explicit
        // current-user-SID DACL so pipe squatting fails immediately before serving (G8).
        let first_server = windows_pipe::create_hardened_pipe_instance(&pipe_name, true)?;
        Ok(tokio::spawn(windows_pipe::accept_loop(
            pipe_name,
            first_server,
            router,
            shutdown_rx,
        )))
    }
    #[cfg(unix)]
    {
        let socket_path = match endpoint {
            IpcEndpoint::UnixDomainSocket { socket_path } => socket_path,
            IpcEndpoint::WindowsNamedPipe { .. } => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "Unix daemon requires UnixDomainSocket endpoint",
                ));
            }
        };
        let listener = unix_uds::bind_hardened_uds(&socket_path)?;
        Ok(tokio::spawn(unix_uds::accept_loop(
            listener,
            router,
            shutdown_rx,
        )))
    }
}

/// Connects an authenticated `SeatMcp` client to the in-process daemon (`std::process::id()`, G8).
pub async fn connect_seat_mcp_client(
    endpoint: &IpcEndpoint,
    bootstrap_nonce: &str,
) -> CoreResult<(LocalIpcClientStream, AuthenticatedPeer)> {
    connect_seat_mcp_client_verified(endpoint, bootstrap_nonce, std::process::id()).await
}

/// Connects an authenticated `SeatMcp` client, MANDATORILY verifying the OS server PID against
/// non-zero `expected_server_pid` BEFORE transmitting the bootstrap nonce (P0-08).
pub async fn connect_seat_mcp_client_verified(
    endpoint: &IpcEndpoint,
    bootstrap_nonce: &str,
    expected_server_pid: u32,
) -> CoreResult<(LocalIpcClientStream, AuthenticatedPeer)> {
    let mut stream = connect_raw_client(endpoint, expected_server_pid).await?;
    let hs = LocalIpcHandshakeWire::SeatMcp {
        protocol_version: IPC_PROTOCOL_VERSION,
        bootstrap_nonce: bootstrap_nonce.to_string(),
    };
    stream
        .write_json_timeout(&hs, std::time::Duration::from_secs(10))
        .await?;
    let ack_line = stream
        .read_line_timeout(std::time::Duration::from_secs(10))
        .await?;
    let peer: AuthenticatedPeer = serde_json::from_str(&ack_line).map_err(|_| {
        CoreError::rejected(
            RejectionCode::Unauthorized,
            "local IPC SeatMcp handshake rejected",
        )
    })?;
    Ok((stream, peer))
}

/// Connects an authenticated `LocalUser` CLI client to the in-process daemon (`std::process::id()`, G8).
pub async fn connect_local_user_client(
    endpoint: &IpcEndpoint,
    user_auth_token: &str,
) -> CoreResult<(LocalIpcClientStream, AuthenticatedPeer)> {
    connect_local_user_client_verified(endpoint, user_auth_token, std::process::id()).await
}

/// Connects an authenticated `LocalUser` CLI client, MANDATORILY verifying the OS server PID
/// against non-zero `expected_server_pid` BEFORE transmitting `local-user.token` (P0-08).
pub async fn connect_local_user_client_verified(
    endpoint: &IpcEndpoint,
    user_auth_token: &str,
    expected_server_pid: u32,
) -> CoreResult<(LocalIpcClientStream, AuthenticatedPeer)> {
    let mut stream = connect_raw_client(endpoint, expected_server_pid).await?;
    let hs = LocalIpcHandshakeWire::LocalUser {
        protocol_version: IPC_PROTOCOL_VERSION,
        user_auth_token: user_auth_token.to_string(),
    };
    stream
        .write_json_timeout(&hs, std::time::Duration::from_secs(10))
        .await?;
    let ack_line = stream
        .read_line_timeout(std::time::Duration::from_secs(10))
        .await?;
    let peer: AuthenticatedPeer = serde_json::from_str(&ack_line).map_err(|_| {
        CoreError::rejected(
            RejectionCode::Unauthorized,
            "local user IPC handshake rejected",
        )
    })?;
    Ok((stream, peer))
}

/// Cross-platform framed IPC client stream.
pub struct LocalIpcClientStream {
    reader: BufReader<tokio::io::ReadHalf<BoxedIpcStream>>,
    writer: tokio::io::WriteHalf<BoxedIpcStream>,
}

type BoxedIpcStream = Box<dyn AsyncIpcStream>;

trait AsyncIpcStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> AsyncIpcStream for T {}

impl LocalIpcClientStream {
    fn from_stream<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(s: S) -> Self {
        let boxed: BoxedIpcStream = Box::new(s);
        let (r, w) = tokio::io::split(boxed);
        Self {
            reader: BufReader::new(r),
            writer: w,
        }
    }

    pub async fn write_json<T: serde::Serialize>(&mut self, msg: &T) -> CoreResult<()> {
        write_json_line(&mut self.writer, msg)
            .await
            .map_err(|e| CoreError::Storage(format!("IPC write failed: {e}")))
    }

    pub async fn write_json_timeout<T: serde::Serialize>(
        &mut self,
        msg: &T,
        timeout: std::time::Duration,
    ) -> CoreResult<()> {
        tokio::time::timeout(timeout, self.write_json(msg))
            .await
            .map_err(|_| {
                CoreError::rejected(RejectionCode::ServiceUnavailable, "IPC write timed out")
            })?
    }

    pub async fn write_raw_line_for_test(
        &mut self,
        line: &str,
        timeout: std::time::Duration,
    ) -> CoreResult<()> {
        tokio::time::timeout(timeout, async {
            self.writer
                .write_all(line.as_bytes())
                .await
                .map_err(|e| CoreError::Storage(format!("IPC raw write failed: {e}")))?;
            self.writer
                .write_all(b"\n")
                .await
                .map_err(|e| CoreError::Storage(format!("IPC newline write failed: {e}")))?;
            self.writer
                .flush()
                .await
                .map_err(|e| CoreError::Storage(format!("IPC flush failed: {e}")))
        })
        .await
        .map_err(|_| {
            CoreError::rejected(RejectionCode::ServiceUnavailable, "IPC raw write timed out")
        })?
    }

    pub async fn read_line(&mut self) -> CoreResult<String> {
        read_bounded_ipc_line(&mut self.reader, MAX_IPC_FRAME_BYTES)
            .await
            .ok_or_else(|| CoreError::Storage("IPC connection closed or frame too large".into()))
    }

    pub async fn read_line_timeout(&mut self, timeout: std::time::Duration) -> CoreResult<String> {
        tokio::time::timeout(timeout, self.read_line())
            .await
            .map_err(|_| {
                CoreError::rejected(RejectionCode::ServiceUnavailable, "IPC response timed out")
            })?
    }
}

async fn connect_raw_client(
    endpoint: &IpcEndpoint,
    expected_server_pid: u32,
) -> CoreResult<LocalIpcClientStream> {
    if expected_server_pid == 0 {
        return Err(CoreError::rejected(
            RejectionCode::Unauthorized,
            "expected daemon server PID must be non-zero before transmitting IPC credentials",
        ));
    }
    #[cfg(windows)]
    {
        let pipe_name = match endpoint {
            IpcEndpoint::WindowsNamedPipe { pipe_name } => pipe_name,
            _ => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "expected WindowsNamedPipe endpoint on Windows",
                ));
            }
        };
        let client =
            windows_pipe::connect_identification_client(pipe_name, expected_server_pid).await?;
        Ok(LocalIpcClientStream::from_stream(client))
    }
    #[cfg(unix)]
    {
        let socket_path = match endpoint {
            IpcEndpoint::UnixDomainSocket { socket_path } => socket_path,
            _ => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "expected UnixDomainSocket endpoint on Unix",
                ));
            }
        };
        let stream = tokio::net::UnixStream::connect(socket_path)
            .await
            .map_err(|e| CoreError::Storage(format!("UDS connect failed: {e}")))?;
        let peer_pid = stream
            .peer_cred()
            .ok()
            .and_then(|c| c.pid())
            .and_then(|p| u32::try_from(p).ok())
            .filter(|&p| p > 0)
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "failed to verify Unix domain socket server PID before handshake",
                )
            })?;
        if peer_pid != expected_server_pid {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                format!(
                    "Unix domain socket server PID {peer_pid} does not match expected daemon PID {expected_server_pid}"
                ),
            ));
        }
        Ok(LocalIpcClientStream::from_stream(stream))
    }
}

async fn write_json_line<W: AsyncWrite + Unpin, T: serde::Serialize>(
    writer: &mut W,
    value: &T,
) -> std::io::Result<()> {
    let mut encoded = serde_json::to_string(value)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    encoded.push('\n');
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        writer.write_all(encoded.as_bytes()).await?;
        writer.flush().await
    })
    .await
    .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "IPC write deadline exceeded"))?
}

async fn read_bounded_ipc_line<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> Option<String> {
    let mut buf = Vec::with_capacity(1024);
    let mut total = 0usize;
    loop {
        let available = reader.fill_buf().await.ok()?;
        if available.is_empty() {
            if buf.is_empty() {
                return None;
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let chunk = pos + 1;
            total += chunk;
            if total > max_bytes {
                reader.consume(chunk);
                return None;
            }
            buf.extend_from_slice(&available[..chunk]);
            reader.consume(chunk);
            break;
        }
        let len = available.len();
        total += len;
        if total > max_bytes {
            return None;
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
    String::from_utf8(buf).ok().map(|s| s.trim().to_string())
}

#[cfg(windows)]
mod windows_pipe {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use std::ptr;

    use acr_core::error::{CoreError, CoreResult, RejectionCode};
    use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer};
    use tokio::sync::broadcast;
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX,
        SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
    };
    use windows_sys::Win32::System::Pipes::{
        CreateNamedPipeW, GetNamedPipeClientProcessId, GetNamedPipeServerProcessId,
        PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES,
        PIPE_WAIT,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    use super::LocalIpcRouter;

    /// Creates a Windows Named Pipe instance with:
    /// - Explicit current-user-SID DACL (`D:P(A;;GRGW;;;<USER_SID>)`) - strips WRITE_DAC/WRITE_OWNER/DELETE
    /// - `PIPE_REJECT_REMOTE_CLIENTS`
    /// - `FILE_FLAG_FIRST_PIPE_INSTANCE` when `first_instance == true` (blocks squatting, G8)
    pub fn create_hardened_pipe_instance(
        pipe_name: &str,
        first_instance: bool,
    ) -> CoreResult<NamedPipeServer> {
        let wide_name: Vec<u16> = OsStr::new(pipe_name)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let sddl = build_current_user_only_sddl()?;
        let wide_sddl: Vec<u16> = OsStr::new(&sddl)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let mut sd_ptr: *mut core::ffi::c_void = ptr::null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide_sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut sd_ptr,
                ptr::null_mut(),
            )
        };
        if ok == 0 || sd_ptr.is_null() {
            return Err(CoreError::Storage(
                "failed to construct current-user-SID security descriptor for Named Pipe".into(),
            ));
        }

        let mut sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd_ptr,
            bInheritHandle: 0,
        };

        let mut open_mode = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED;
        if first_instance {
            open_mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
        }
        let pipe_mode =
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;

        let handle = unsafe {
            CreateNamedPipeW(
                wide_name.as_ptr(),
                open_mode,
                pipe_mode,
                PIPE_UNLIMITED_INSTANCES,
                65536,
                65536,
                0,
                &mut sa,
            )
        };
        // Capture GetLastError immediately BEFORE LocalFree can clobber thread error state (P0-08).
        let create_err = if handle == INVALID_HANDLE_VALUE {
            Some(std::io::Error::last_os_error())
        } else {
            None
        };
        unsafe {
            LocalFree(sd_ptr);
        }

        if let Some(err) = create_err {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!(
                    "CreateNamedPipeW failed for `{pipe_name}` (possible pipe squatting): {err}"
                ),
            ));
        }

        unsafe { NamedPipeServer::from_raw_handle(handle as *mut core::ffi::c_void) }
            .map_err(|e| CoreError::Storage(format!("failed to wrap NamedPipeServer handle: {e}")))
    }

    /// Connects a client using `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` preventing
    /// pipe server impersonation of the client's security context, retrying transient
    /// `ERROR_PIPE_BUSY` (os error 231) while the server instantiates the next pipe handle,
    /// and verifying the server PID (against `expected_server_pid` when supplied) before any
    /// credential frame is transmitted (G8, P0-08).
    pub async fn connect_identification_client(
        pipe_name: &str,
        expected_server_pid: u32,
    ) -> CoreResult<NamedPipeClient> {
        let mut last_err = None;
        let mut opened = None;
        for _ in 0..20 {
            match ClientOptions::new()
                .security_qos_flags(SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION)
                .open(pipe_name)
            {
                Ok(c) => {
                    opened = Some(c);
                    break;
                }
                Err(e) if e.raw_os_error() == Some(231) => {
                    last_err = Some(e);
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                Err(e) => {
                    last_err = Some(e);
                    break;
                }
            }
        }
        let client = opened.ok_or_else(|| {
            CoreError::Storage(format!(
                "Named Pipe client connect failed: {}",
                last_err
                    .map(|e| e.to_string())
                    .unwrap_or_else(|| "unknown error".into())
            ))
        })?;
        let mut server_pid: u32 = 0;
        let ok = unsafe {
            GetNamedPipeServerProcessId(client.as_raw_handle() as HANDLE, &mut server_pid)
        };
        if ok == 0 || server_pid == 0 {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                "failed to verify Named Pipe server PID before handshake",
            ));
        }
        if server_pid != expected_server_pid {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                format!(
                    "Named Pipe server PID {server_pid} does not match expected daemon PID {expected_server_pid}"
                ),
            ));
        }
        Ok(client)
    }

    pub async fn accept_loop(
        pipe_name: String,
        mut server: NamedPipeServer,
        router: LocalIpcRouter,
        mut shutdown_rx: broadcast::Receiver<()>,
    ) {
        let mut children = tokio::task::JoinSet::new();
        loop {
            while children.try_join_next().is_some() {}
            tokio::select! {
                _ = shutdown_rx.recv() => {
                    children.abort_all();
                    while children.join_next().await.is_some() {}
                    break;
                }
                res = server.connect() => {
                    if res.is_err() {
                        break;
                    }
                    let peer_pid = query_pipe_client_pid(&server);
                    let connected = server;
                    let next = match create_hardened_pipe_instance(&pipe_name, false) {
                        Ok(s) => s,
                        Err(_) => break,
                    };
                    server = next;
                    // Never fall back to PID 0 - drop immediately if OS peer lookup fails (P0-08).
                    let Some(pid) = peer_pid.filter(|&p| p > 0) else {
                        drop(connected);
                        continue;
                    };
                    let r = router.clone();
                    let child_shutdown = shutdown_rx.resubscribe();
                    children.spawn(async move {
                        r.handle_stream(connected, pid, child_shutdown).await;
                    });
                }
            }
        }
    }

    fn query_pipe_client_pid(server: &NamedPipeServer) -> Option<u32> {
        let mut pid: u32 = 0;
        let ok = unsafe { GetNamedPipeClientProcessId(server.as_raw_handle() as HANDLE, &mut pid) };
        if ok != 0 {
            Some(pid)
        } else {
            None
        }
    }

    fn build_current_user_only_sddl() -> CoreResult<String> {
        let mut token: HANDLE = ptr::null_mut();
        let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
        if ok == 0 || token.is_null() {
            return Err(CoreError::Storage("OpenProcessToken failed".into()));
        }

        let mut needed: u32 = 0;
        unsafe {
            GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut needed);
        }
        let needed_usize = needed as usize;
        if needed_usize < std::mem::size_of::<TOKEN_USER>() {
            unsafe {
                CloseHandle(token);
            }
            return Err(CoreError::Storage(
                "GetTokenInformation(TokenUser) returned insufficient buffer length".into(),
            ));
        }
        // Use 8-byte-aligned backing storage for TOKEN_USER pointer cast (P0-08 FFI audit).
        let word_count = needed_usize.div_ceil(std::mem::size_of::<u64>());
        let mut buffer = vec![0u64; word_count];
        let info_ok = unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr() as *mut core::ffi::c_void,
                (word_count * std::mem::size_of::<u64>()) as u32,
                &mut needed,
            )
        };
        unsafe {
            CloseHandle(token);
        }
        if info_ok == 0 || (needed as usize) < std::mem::size_of::<TOKEN_USER>() {
            return Err(CoreError::Storage(
                "GetTokenInformation(TokenUser) failed".into(),
            ));
        }

        let token_user = unsafe { &*(buffer.as_ptr() as *const TOKEN_USER) };
        let mut sid_wstr: *mut u16 = ptr::null_mut();
        let sid_ok = unsafe { ConvertSidToStringSidW(token_user.User.Sid, &mut sid_wstr) };
        if sid_ok == 0 || sid_wstr.is_null() {
            return Err(CoreError::Storage("ConvertSidToStringSidW failed".into()));
        }

        let mut len = 0usize;
        unsafe {
            while *sid_wstr.add(len) != 0 {
                len += 1;
            }
        }
        let slice = unsafe { std::slice::from_raw_parts(sid_wstr, len) };
        let sid_string = String::from_utf16_lossy(slice);
        unsafe {
            LocalFree(sid_wstr as *mut core::ffi::c_void);
        }

        // Protected DACL granting Generic Read + Write (`0x0012019F` = GRGW, required for Windows
        // multi-instance CreateNamedPipeW by the daemon while stripping WRITE_DAC / WRITE_OWNER / DELETE;
        // paired with FILE_FLAG_FIRST_PIPE_INSTANCE + PIPE_REJECT_REMOTE_CLIENTS + client-side
        // GetNamedPipeServerProcessId mutual verification before sending any credentials; P0-08).
        Ok(format!("D:P(A;;GRGW;;;{sid_string})"))
    }
}

#[cfg(unix)]
mod unix_uds {
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    use acr_core::error::{CoreError, CoreResult};
    use tokio::net::UnixListener;
    use tokio::sync::broadcast;

    use super::LocalIpcRouter;

    pub fn bind_hardened_uds(socket_path: &Path) -> CoreResult<UnixListener> {
        if let Some(parent) = socket_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| CoreError::Storage(format!("failed creating UDS dir: {e}")))?;
            std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| CoreError::Storage(format!("failed chmod 0700 UDS dir: {e}")))?;
        }
        if socket_path.exists() {
            let _ = std::fs::remove_file(socket_path);
        }
        let listener = UnixListener::bind(socket_path)
            .map_err(|e| CoreError::Storage(format!("UDS bind failed: {e}")))?;
        std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| CoreError::Storage(format!("failed chmod 0600 UDS socket: {e}")))?;
        Ok(listener)
    }

    pub async fn accept_loop(
        listener: UnixListener,
        router: LocalIpcRouter,
        mut shutdown_rx: broadcast::Receiver<()>,
    ) {
        let mut children = tokio::task::JoinSet::new();
        loop {
            while children.try_join_next().is_some() {}
            tokio::select! {
                _ = shutdown_rx.recv() => {
                    children.abort_all();
                    while children.join_next().await.is_some() {}
                    break;
                }
                res = listener.accept() => {
                    let Ok((stream, _)) = res else { break; };
                    let Some(peer_pid) = stream
                        .peer_cred()
                        .ok()
                        .and_then(|c| c.pid())
                        .and_then(|p| u32::try_from(p).ok())
                        .filter(|&p| p > 0)
                    else {
                        drop(stream);
                        continue;
                    };
                    let r = router.clone();
                    let child_shutdown = shutdown_rx.resubscribe();
                    children.spawn(async move {
                        r.handle_stream(stream, peer_pid, child_shutdown).await;
                    });
                }
            }
        }
    }
}
