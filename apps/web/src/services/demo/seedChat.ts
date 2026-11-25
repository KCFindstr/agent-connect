/** Seeded Quest-chat threads: markdown replies, tool cards, unified diffs, and inter-agent cards. */
import {
  agentMessage,
  diffEntry,
  exchangeEntry,
  humanMessage,
  systemMessage,
  toolCallEntry,
} from "../chatFactory";
import { childThreadKey, podThreadKey, seatThreadKey } from "../threadKeys";
import type { ChatThreads } from "../types";
import {
  CHILD_EXPLORE_SCOUT,
  CHILD_TEST_RUNNER,
  MINUTE_MS,
  POD_ART,
  POD_CORE,
  SEAT_ARCHIVIST,
  SEAT_CLAUDE,
  SEAT_GPT,
  SEAT_HAGEMI,
  isoAgo,
} from "./constants";

const HUD_DIFF = `--- a/apps/web/src/features/hud/TopLeftGuildCrest.tsx
+++ b/apps/web/src/features/hud/TopLeftGuildCrest.tsx
@@ -12,9 +12,12 @@ export function TopLeftGuildCrest(): ReactElement {
   const coins = useGuildCoins();
-  return <div className="crest">{coins}</div>;
+  return (
+    <div className="pointer-events-auto flex items-center gap-2 rounded-full">
+      <GuildAssetIcon name="coin" size={20} />
+      <span className="pcr-tabular">{coins}</span>
+    </div>
+  );
 }`;

const APPROVAL_DIFF = `--- a/crates/agc-daemon/src/companion.rs
+++ b/crates/agc-daemon/src/companion.rs
@@ -660,6 +660,9 @@ async fn approval_full_payload_handler(
     let principal = state.auth.authenticate_device(&headers).await?;
     require_scope(&principal, "companion:read")?;
+    // P1-12: issue a one-use challenge bound to the digest before Approve activates.
+    let challenge = state.daemon.issue_remote_challenge(&approval_id).await?;
+    resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
     Ok((resp_headers, Json(view)))`;

export function seedChatThreads(): ChatThreads {
  return {
    [seatThreadKey(SEAT_HAGEMI)]: [
      humanMessage("Hagemi, can you make the top-left crest feel like a real PCR game pill?", "delivered", isoAgo(16 * MINUTE_MS)),
      agentMessage(
        SEAT_HAGEMI,
        "Hagemi",
        "On it! ✨ Plan:\n- Compact **Guild Crest** pill with the coin icon\n- Live `Daemon / Companion / Demo` mode chip\n- Keep the canvas *wide open*",
        isoAgo(15 * MINUTE_MS),
      ),
      toolCallEntry(
        SEAT_HAGEMI,
        "read_file",
        "Read TopLeftGuildCrest.tsx",
        "apps/web/src/features/hud/TopLeftGuildCrest.tsx",
        "42 lines · 1.3 KB",
        "succeeded",
        isoAgo(14 * MINUTE_MS),
      ),
      diffEntry(SEAT_HAGEMI, "apps/web/src/features/hud/TopLeftGuildCrest.tsx", HUD_DIFF, isoAgo(12 * MINUTE_MS)),
      exchangeEntry("to", SEAT_HAGEMI, SEAT_CLAUDE, "Claude", "ask", "Does the crest need the Companion orb too, or only the top-right cluster?", isoAgo(11 * MINUTE_MS)),
      exchangeEntry("from", SEAT_CLAUDE, SEAT_HAGEMI, "Claude", "notify", "Top-right cluster only — keep the crest minimal.", isoAgo(10 * MINUTE_MS)),
      toolCallEntry(SEAT_HAGEMI, "shell", "pnpm --filter @agc/web typecheck", "pnpm --filter @agc/web typecheck", null, "running", isoAgo(1 * MINUTE_MS)),
    ],
    [seatThreadKey(SEAT_CLAUDE)]: [
      humanMessage("Design the Companion approval flow so phones can never approve a truncated command.", "delivered", isoAgo(9 * MINUTE_MS)),
      agentMessage(
        SEAT_CLAUDE,
        "Claude",
        "Here's the shape I'd propose:\n\n1. Summary rows never carry the payload.\n2. `GET /approvals/:id/payload` returns the **full** canonical payload + a one-use `remoteChallengeToken`.\n3. The phone UI gates *Approve* behind **View Full Command**.\n\nI dispatched Explore Scout to map the routes.",
        isoAgo(8 * MINUTE_MS),
      ),
      toolCallEntry(
        SEAT_CLAUDE,
        "Grep",
        "Search Companion routes",
        'pattern: "/api/v1/approvals" · path: crates/agc-daemon/src',
        "companion.rs:238  .route(\"/api/v1/approvals/{approval_id}/payload\", …)\ncompanion.rs:242  .route(\"/api/v1/approvals/{approval_id}/decide\", …)",
        "succeeded",
        isoAgo(7 * MINUTE_MS),
      ),
      diffEntry(SEAT_CLAUDE, "crates/agc-daemon/src/companion.rs", APPROVAL_DIFF, isoAgo(6 * MINUTE_MS)),
      systemMessage("Claude asked 3 questions — answer them in the Approvals tab.", isoAgo(5 * MINUTE_MS)),
    ],
    [seatThreadKey(SEAT_GPT)]: [
      humanMessage("GPT, run the whole verification pipeline before we merge Phase C.", "delivered", isoAgo(6 * MINUTE_MS)),
      agentMessage(SEAT_GPT, "GPT", "Spawning **Test Runner** on a native thread to run the workspace suite. 🐉", isoAgo(5 * MINUTE_MS)),
      exchangeEntry("from", SEAT_CLAUDE, SEAT_GPT, "Claude", "handoff", "Please include `pnpm --filter @agc/web build` — Hagemi is touching the HUD.", isoAgo(4 * MINUTE_MS)),
      toolCallEntry(SEAT_GPT, "spawn_agent", "Spawn Test Runner", '{ "role": "verifier", "thread": "thr-test-runner" }', "Thread thr-test-runner started", "succeeded", isoAgo(3 * MINUTE_MS)),
      systemMessage("Test Runner is waiting for approval to run a high-risk shell command.", isoAgo(2 * MINUTE_MS)),
    ],
    [seatThreadKey(SEAT_ARCHIVIST)]: [
      agentMessage(SEAT_ARCHIVIST, "Archivist", "Filed the PCR palette research notes on the shelf. Taking a nap — @mention me to wake me. 💤", isoAgo(90 * MINUTE_MS)),
    ],
    [childThreadKey(SEAT_GPT, CHILD_TEST_RUNNER)]: [
      agentMessage(SEAT_GPT, "Test Runner", "Ready. I need approval for the full workspace command (it writes logs and cleans temp files).", isoAgo(2 * MINUTE_MS)),
    ],
    [childThreadKey(SEAT_CLAUDE, CHILD_EXPLORE_SCOUT)]: [
      agentMessage(SEAT_CLAUDE, "Explore Scout", "Mapped 14 Companion routes; 3 mutate state and need CSRF + origin checks.", isoAgo(6 * MINUTE_MS)),
    ],
    [podThreadKey(POD_CORE)]: [
      systemMessage("Chief of Staff (Claude) is coordinating Phase C · Wave 1.", isoAgo(20 * MINUTE_MS)),
      agentMessage(SEAT_CLAUDE, "Claude · Chief of Staff", "Split: **Hagemi** → HUD, **GPT** → verification, me → approvals. Integrator merges after review.", isoAgo(19 * MINUTE_MS)),
    ],
    [podThreadKey(POD_ART)]: [
      systemMessage("Hybrid Isolated: each companion works in a private worktree and shares artifacts.", isoAgo(3 * 60 * MINUTE_MS)),
    ],
  };
}
