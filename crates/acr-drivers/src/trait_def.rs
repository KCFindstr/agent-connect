use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use acr_core::runtime::SessionFence;
use async_trait::async_trait;
use tokio::sync::{mpsc, watch};

use crate::manifest::DriverManifest;
use crate::protocol::{
    DriverEvent, DriverLaunchRequest, DriverRequest, DriverResult, FencedDriverEvent,
    ProcessTreeTerminationProof, VerifiedLaunchPlan,
};

/// Guaranteed control-plane channel (approvals, session bindings, turn ack/start/terminal)
/// separated from best-effort coalesced streaming deltas (P1-2), an out-of-band persistent
/// fault channel (`watch`) so a full control queue can never strand a consumer (R8 P1 #2),
/// and a startup completion watch (`startup_done`) so dispatch errors never cut off an
/// in-flight `StartupFlush` (R10 P1 #2).
pub struct DriverEventChannels {
    pub control: mpsc::Receiver<FencedDriverEvent>,
    pub deltas: mpsc::Receiver<FencedDriverEvent>,
    pub snapshots: mpsc::Receiver<FencedDriverEvent>,
    pub fault: watch::Receiver<Option<String>>,
    pub startup_done: watch::Receiver<bool>,
    pub delta_loss: Arc<AtomicBool>,
    pub launch_details: Option<acr_core::briefing::DriverLaunchDetails>,
    pub world_tools_available: bool,
}

impl DriverEventChannels {
    pub fn without_fault(
        control: mpsc::Receiver<FencedDriverEvent>,
        deltas: mpsc::Receiver<FencedDriverEvent>,
    ) -> Self {
        let (_fault_tx, fault) = watch::channel(None);
        let (_startup_tx, startup_done) = watch::channel(true);
        Self {
            control,
            deltas,
            snapshots: mpsc::channel(1).1,
            fault,
            startup_done,
            delta_loss: Arc::default(),
            launch_details: None,
            world_tools_available: false,
        }
    }
}

pub struct DriverDisplayChannels {
    pub deltas: mpsc::Receiver<FencedDriverEvent>,
    pub snapshots: mpsc::Receiver<FencedDriverEvent>,
    pub loss: Arc<AtomicBool>,
}

/// Best-effort session lane. The loss bit also records losses in pre-ack staging, and stays set
/// until the reader takes it.
#[derive(Clone)]
pub struct DriverDeltaSender {
    tx: mpsc::Sender<FencedDriverEvent>,
    snapshots: mpsc::Sender<FencedDriverEvent>,
    loss: Arc<AtomicBool>,
}

impl DriverDeltaSender {
    pub fn channel(capacity: usize) -> (Self, DriverDisplayChannels) {
        let (tx, deltas) = mpsc::channel(capacity);
        let (snapshots, snapshot_rx) = mpsc::channel(64);
        let loss = Arc::new(AtomicBool::new(false));
        (
            Self {
                tx,
                snapshots,
                loss: loss.clone(),
            },
            DriverDisplayChannels {
                deltas,
                snapshots: snapshot_rx,
                loss,
            },
        )
    }

    pub fn send(&self, event: FencedDriverEvent) {
        let lane = if matches!(event.event, DriverEvent::AssistantSnapshot { .. }) {
            &self.snapshots
        } else {
            &self.tx
        };
        if lane.try_send(event).is_err() {
            self.mark_loss();
        }
    }

    pub fn mark_loss(&self) {
        self.loss.store(true, Ordering::Release);
    }
}

#[derive(Debug, Clone)]
pub struct PromptFile {
    pub file: acr_core::policy::PromptAttachment,
    pub path: std::path::PathBuf,
    pub handed_over: acr_core::attachments::HandedOver,
}

pub(crate) fn append_attachment_path(text: &mut String, file: &PromptFile) {
    let path = file.path.display();
    use std::fmt::Write as _;
    let _ = write!(
        text,
        "\nAttachment: {}, {}, {}",
        file.file.name, file.file.mime, path
    );
}

pub(crate) fn append_attachment_paths(request: &mut DriverRequest, files: &[PromptFile]) {
    if let DriverRequest::StartTurn {
        prompt_text: text, ..
    }
    | DriverRequest::SteerTurn {
        input_text: text, ..
    } = request
    {
        for file in files {
            append_attachment_path(text, file);
        }
    }
}

/// Live handle to one running harness session bound to an immutable `SessionFence` (P0-2).
#[async_trait]
pub trait DriverSession: Send + Sync {
    /// Opt in only for persistent transports that accept another prompt after a terminal.
    fn supports_idle_reuse(&self) -> bool {
        false
    }

    /// Check without sending a request or interrupting an autonomous turn.
    fn can_switch_model(&self, _model: &str) -> bool {
        false
    }

    /// Returns the immutable connection fence owned by this session.
    fn fence(&self) -> &SessionFence;

    /// Receive a native suggestion on this connection.
    async fn predict_next_prompt(
        &self,
        _req: crate::prediction::PredictionRequest,
        _cancel: watch::Receiver<bool>,
    ) -> Option<String> {
        None
    }

    /// Resolve only an independently interruptible child in this live session.
    async fn child_turn_id(
        &self,
        _scope: &acr_core::runtime::ThreadScope,
    ) -> DriverResult<Option<String>> {
        Err(crate::protocol::DriverError::Unsupported(
            "This harness cannot stop a subagent individually".into(),
        ))
    }

    fn reported_effort(&self) -> Option<String> {
        None
    }

    async fn reported_model(&self) -> Option<String> {
        None
    }

    /// Whether a successful downgrade can take effect without ending the current turn.
    fn can_downgrade_live(&self, _previous: acr_core::domain::ApprovalMode) -> bool {
        false
    }

    /// True if launch requested a native session fork (`fork_session == true`) but the CLI
    /// did not support or rejected the fork and fell back to starting a fresh session.
    fn fork_fell_back(&self) -> bool {
        false
    }

    /// Sends a request ONLY if `expected_fence` matches this session's immutable fence.
    async fn send_fenced(
        &self,
        expected_fence: &SessionFence,
        request: DriverRequest,
    ) -> DriverResult<()>;

    fn prompt_steer_options(&self) -> acr_core::runtime::PromptSteerOptions {
        acr_core::runtime::PromptSteerOptions::default()
    }

    async fn send_prompt_fenced(
        &self,
        expected_fence: &SessionFence,
        mut request: DriverRequest,
        mentions: &[acr_core::policy::FileMention],
    ) -> DriverResult<()> {
        match &mut request {
            DriverRequest::StartTurn { prompt_text, .. }
            | DriverRequest::SteerTurn {
                input_text: prompt_text,
                ..
            } => append_file_mentions(prompt_text, mentions),
            _ => {}
        }
        self.send_fenced(expected_fence, request).await
    }

    async fn rewind_conversation(&self, _fence: &SessionFence, _turn_id: &str) -> DriverResult<()> {
        Err(crate::DriverError::Unsupported(
            "Native conversation rewind is unavailable".into(),
        ))
    }

    async fn rewind_files(
        &self,
        _fence: &SessionFence,
        _checkpoint: &str,
    ) -> DriverResult<crate::protocol::NativeFileRewind> {
        Err(crate::DriverError::Unsupported(
            "Native file rewind is unavailable".into(),
        ))
    }

    fn prompt_attachment_support(&self) -> Option<acr_core::attachments::AttachmentSupport> {
        None
    }

    async fn send_prompt_with_files(
        &self,
        expected_fence: &SessionFence,
        mut request: DriverRequest,
        mentions: &[acr_core::policy::FileMention],
        files: &[PromptFile],
    ) -> DriverResult<()> {
        append_attachment_paths(&mut request, files);
        self.send_prompt_fenced(expected_fence, request, mentions)
            .await
    }

    async fn send_queued_steer_with_files(
        &self,
        expected_fence: &SessionFence,
        mut request: DriverRequest,
        mentions: &[acr_core::policy::FileMention],
        files: &[PromptFile],
    ) -> DriverResult<()> {
        append_attachment_paths(&mut request, files);
        self.send_queued_steer(expected_fence, request, mentions)
            .await
    }

    async fn send_queued_steer(
        &self,
        expected_fence: &SessionFence,
        request: DriverRequest,
        mentions: &[acr_core::policy::FileMention],
    ) -> DriverResult<()> {
        self.send_prompt_fenced(expected_fence, request, mentions)
            .await
    }

    /// Terminates and OS-verifies death of the entire child process tree (Job Object / cgroup, P0-2).
    async fn kill_process_tree(&self) -> DriverResult<ProcessTreeTerminationProof>;
}

/// Core adapter trait implemented by every harness.
#[async_trait]
pub trait AgentDriver: Send + Sync {
    /// For CLI forks that branch at a message rather than returning a durable child ID.
    async fn fork_checkpoint(&self, _session: &str) -> Option<String> {
        None
    }

    fn executable_override(&self) -> Option<&std::path::Path> {
        None
    }

    /// Static versioned manifest describing executable candidates and capabilities.
    fn manifest(&self) -> &DriverManifest;

    async fn probe_health(&self) -> acr_core::harness_health::HarnessHealth {
        use acr_core::harness_health::{HarnessHealth, HarnessInstallState};
        HarnessHealth::new(self.manifest().harness, HarnessInstallState::Blocked)
    }

    async fn read_provider_usage(&self) -> acr_core::history::ProviderUsage {
        acr_core::history::ProviderUsage::empty(
            self.manifest().harness,
            Some("PROVIDER_USAGE_UNAVAILABLE".into()),
        )
    }

    async fn read_provider_usage_with_quota(
        &self,
    ) -> (
        acr_core::history::ProviderUsage,
        Vec<acr_core::harness_health::HarnessQuotaWindow>,
    ) {
        (self.read_provider_usage().await, Vec::new())
    }

    /// Returns the most recently observed banked reset credits without spawning a CLI.
    async fn cached_quota_resets(&self) -> Option<acr_core::quota_resets::QuotaResets> {
        None
    }

    /// Clears any passively cached banked reset inventory on this driver.
    fn clear_cached_quota_resets(&self) {}

    /// Reads banked usage-limit reset credits from the CLI if supported (read-only).
    /// Returns `None` when this CLI exposes no banked reset inventory.
    async fn read_quota_resets(&self) -> Option<acr_core::quota_resets::QuotaResets> {
        None
    }

    /// Redeems one banked usage-limit reset on behalf of the user.
    /// Must NEVER auto-retry when the CLI response is ambiguous (`UseQuotaResetOutcome::Unknown`).
    async fn use_quota_reset(
        &self,
        _credit_id: Option<&str>,
        _idempotency_key: &str,
    ) -> DriverResult<acr_core::quota_resets::UseQuotaResetResult> {
        Err(crate::protocol::DriverError::Unsupported(
            "this CLI does not support redeeming banked quota resets".into(),
        ))
    }

    async fn claude_rewind_parent(
        &self,
        _session: &str,
        _turn: &str,
    ) -> Option<crate::protocol::ClaudeRewindParent> {
        None
    }

    async fn read_native_transcript(
        &self,
        _session_id: &str,
        _turn_id: &str,
    ) -> Option<acr_core::transcript::TurnTranscript> {
        None
    }

    fn preview_launch(
        &self,
        _request: &DriverLaunchRequest,
    ) -> acr_core::briefing::DriverLaunchDetails {
        acr_core::briefing::DriverLaunchDetails::default()
    }

    /// Validates compatibility, trust hash, resume tuple, and executable identity before launch (P1-4).
    async fn prepare_launch(
        &self,
        request: DriverLaunchRequest,
    ) -> DriverResult<VerifiedLaunchPlan>;

    /// Spawns and binds a new isolated harness session strictly from a `VerifiedLaunchPlan`.
    async fn spawn_session(
        &self,
        plan: VerifiedLaunchPlan,
    ) -> DriverResult<(Box<dyn DriverSession>, DriverEventChannels)>;

    /// Run a detached prediction when the main connection has already exited.
    async fn predict_next_prompt(
        &self,
        _req: crate::prediction::PredictionRequest,
        _cancel: watch::Receiver<bool>,
    ) -> Option<String> {
        None
    }

    /// Release any per-conversation helper after a session is discarded.
    async fn forget_predictions(&self, _seat_id: &str) {}

    /// Opens a kept-alive, strictly read-only ephemeral `/btw` fork session supporting multi-turn
    /// follow-up questions concurrently with any active lead session.
    async fn open_btw_session(
        &self,
        _req: crate::btw::BtwSessionOpenRequest,
    ) -> DriverResult<std::sync::Arc<dyn crate::btw::BtwSession>> {
        Err(crate::protocol::DriverError::Unsupported(
            "Ephemeral /btw side questions are not supported by this harness".into(),
        ))
    }

    /// Executes a single-turn, read-only ephemeral `/btw` side question concurrently with any
    /// active lead session. Delegates to [`open_btw_session`].
    async fn run_btw(
        &self,
        req: crate::btw::BtwDriverRequest,
        events: mpsc::Sender<crate::btw::BtwDriverEvent>,
        cancel: watch::Receiver<bool>,
    ) -> DriverResult<()> {
        let (open_req, turn_req) = req.into_open_and_turn(std::time::Duration::from_secs(120));
        let session = self.open_btw_session(open_req).await?;
        let res = session.ask(turn_req, events, cancel).await;
        session.close().await;
        res
    }
}

pub(crate) fn append_file_mentions(text: &mut String, mentions: &[acr_core::policy::FileMention]) {
    if !mentions.is_empty() {
        let paths = mentions
            .iter()
            .map(|mention| mention.path.as_str())
            .collect::<Vec<_>>();
        if let Ok(encoded) = serde_json::to_string(&paths) {
            text.push_str("\n\nWorkspace paths: ");
            text.push_str(&encoded);
        }
    }
}

#[cfg(test)]
pub(crate) mod attachment_fixture {
    use super::PromptFile;
    use acr_core::attachments::{detect, HandedOver};
    use acr_core::policy::PromptAttachment;

    pub fn file_at(
        path: std::path::PathBuf,
        name: &str,
        bytes: &[u8],
        handed_over: HandedOver,
    ) -> PromptFile {
        let info = detect(bytes);
        PromptFile {
            file: PromptAttachment {
                attachment_id: name.into(),
                name: name.into(),
                mime: info.mime.into(),
                kind: info.kind,
                size_bytes: bytes.len() as u64,
                width: info.width,
                height: info.height,
                available: true,
                created_at: chrono::Utc::now(),
            },
            path,
            handed_over,
        }
    }

    pub struct TempDir(pub std::path::PathBuf);

    impl TempDir {
        pub fn create() -> Self {
            let path =
                std::env::temp_dir().join(format!("acr-native-frame-{}", uuid::Uuid::new_v4()));
            crate::process::create_owner_only_dir(&path).unwrap();
            Self(path)
        }

        pub fn file(&self, name: &str, content: &[u8], mode: HandedOver) -> PromptFile {
            let path = self.0.join(name);
            std::fs::write(&path, content).unwrap();
            file_at(path, name, content, mode)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}
