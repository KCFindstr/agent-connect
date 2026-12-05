use acr_core::error::CoreResult;
use acr_core::policy::Principal;
use acr_core::transcript::{TurnTranscript, TurnTranscriptQuery};

use crate::DaemonHandle;

impl DaemonHandle {
    pub async fn read_turn_transcript(
        &self,
        principal: &Principal,
        query: &TurnTranscriptQuery,
    ) -> CoreResult<TurnTranscript> {
        self.require_desktop(principal, None)?;
        let session = self.store().recorded_turn_for_transcript(query).await?;
        let files = match session.op_id.as_ref() {
            Some(operation) => {
                acr_core::sqlite::prompt_attachments::files_for_operation(self.store(), operation)
                    .await?
            }
            None => Vec::new(),
        };
        if files.is_empty() {
            if let Some(transcript) = self.runtime().read_native_turn(&session).await {
                return Ok(transcript);
            }
        }
        // The native transcript may contain the transport's staged paths or inline attachment bytes.
        let mut transcript = self.store().read_app_turn_transcript(&session).await?;
        transcript.attachment_names = files
            .into_iter()
            .map(|(file, _, _)| acr_core::redaction::redact_sensitive_text(&file.name))
            .collect();
        Ok(transcript)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonConfig;
    use acr_core::sqlite::chat::{ChatContent, ChatEntry, ChatTurnStatus};
    use acr_core::transcript::{TranscriptItem, TranscriptSource};
    use chrono::Utc;

    #[tokio::test]
    async fn transcript_lookup_fences_unrecorded_sessions_and_scopes_app_fallback() {
        let mut settings = DaemonConfig::for_testing();
        settings.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(settings).await.unwrap();
        let store = daemon.store();
        let conn = "fixture-connection";
        let session = "00000000-0000-0000-0000-000000000001";
        let now = Utc::now();
        sqlx::query("INSERT INTO harness_sessions (connection_id, seat_id, harness, cli_version, schema_hash,
            harness_session_id, canonical_cwd, trust_profile, daemon_epoch, conn_gen, created_at, created_at_ms)
            VALUES (?, 'seat-gemini-lead', 'acp', 'fixture', 'fixture', ?, '/fixture', 'untrusted', ?, 1, ?, ?)")
            .bind(conn).bind(session).bind(daemon.daemon_epoch()).bind(now.to_rfc3339()).bind(now.timestamp_millis())
            .execute(store.pool()).await.unwrap();
        sqlx::query("INSERT INTO causal_roots (root_id, created_at, created_at_ms) VALUES ('fixture-root', ?, ?)")
            .bind(now.to_rfc3339()).bind(now.timestamp_millis()).execute(store.pool()).await.unwrap();
        sqlx::query("INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest,
            root_causal_id, kind, state, connection_id, conn_gen, harness_session_id, harness_turn_id, daemon_epoch, created_at, created_at_ms)
            VALUES ('op', 'seat-gemini-lead', 'desktop', 'r', 'digest', 'fixture-root', 'user_prompt', 'completed', ?, 1, ?,
                'turn', ?, ?, ?)")
            .bind(conn).bind(session).bind(daemon.daemon_epoch()).bind(now.to_rfc3339()).bind(now.timestamp_millis())
            .execute(store.pool()).await.unwrap();
        store
            .write_chat_batch(
                "op",
                &mut [ChatEntry {
                    rewound_at: None,
                    attachments: Vec::new(),
                    id: "chat-entry".into(),
                    seq: 0,
                    seat_id: "seat-gemini-lead".into(),
                    project_id: "proj-starter-guild".into(),
                    thread_key: "lead".into(),
                    turn_id: "turn".into(),
                    created_at: now,
                    updated_at: now,
                    turn_status: ChatTurnStatus::Completed,
                    truncated: false,
                    content: ChatContent::Assistant {
                        text: "answer ghp_private".into(),
                        author_label: "Gemini".into(),
                    },
                }],
            )
            .await
            .unwrap();
        let query = |seat: &str, session: &str| TurnTranscriptQuery {
            op_id: None,
            seat_id: Some(seat.into()),
            harness_session_id: Some(session.into()),
            turn_id: Some("turn".into()),
        };
        let report = daemon
            .read_turn_transcript(&Principal::Desktop, &query("seat-gemini-lead", session))
            .await
            .unwrap();
        assert_eq!(report.source, TranscriptSource::App);
        assert_eq!(
            report.items,
            [TranscriptItem::AgentMessage {
                text: "answer [REDACTED]".into()
            }]
        );
        let by_op = daemon
            .read_turn_transcript(
                &Principal::Desktop,
                &TurnTranscriptQuery {
                    op_id: Some("op".into()),
                    seat_id: None,
                    harness_session_id: None,
                    turn_id: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(report, by_op);
        let by_id = TurnTranscriptQuery {
            op_id: Some("op".into()),
            seat_id: None,
            harness_session_id: None,
            turn_id: None,
        };
        sqlx::query("UPDATE operations SET harness_turn_id = NULL WHERE op_id = 'op'")
            .execute(store.pool())
            .await
            .unwrap();
        assert_eq!(
            daemon
                .read_turn_transcript(&Principal::Desktop, &by_id)
                .await
                .unwrap(),
            report
        );
        sqlx::query(
            "UPDATE operations SET connection_id = NULL, harness_session_id = NULL
                     WHERE op_id = 'op'",
        )
        .execute(store.pool())
        .await
        .unwrap();
        assert_eq!(
            daemon
                .read_turn_transcript(&Principal::Desktop, &by_id)
                .await
                .unwrap(),
            report
        );
        let missing = TurnTranscriptQuery {
            op_id: Some("missing-op".into()),
            ..by_id
        };
        assert_eq!(
            daemon
                .read_turn_transcript(&Principal::Desktop, &missing)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            acr_core::error::RejectionCode::SeatNotFound
        );
        for query in [
            query("seat-gpt-lead", session),
            query("seat-gemini-lead", "../private"),
        ] {
            let err = daemon
                .read_turn_transcript(&Principal::Desktop, &query)
                .await
                .unwrap_err();
            assert_eq!(
                err.to_wire_rejection().code,
                acr_core::error::RejectionCode::SeatNotFound
            );
        }
        let mut unknown_turn = query("seat-gemini-lead", session);
        unknown_turn.turn_id = Some("unknown-turn".into());
        let error = daemon
            .read_turn_transcript(&Principal::Desktop, &unknown_turn)
            .await
            .unwrap_err();
        assert_eq!(
            error.to_wire_rejection().code,
            acr_core::error::RejectionCode::SeatNotFound
        );
        let remote = Principal::RemoteDevice {
            device_id: "device".into(),
            scopes: vec!["companion:read".into()],
        };
        let err = daemon
            .read_turn_transcript(&remote, &query("seat-gemini-lead", session))
            .await
            .unwrap_err();
        assert_eq!(
            err.to_wire_rejection().code,
            acr_core::error::RejectionCode::Forbidden
        );
    }
}
