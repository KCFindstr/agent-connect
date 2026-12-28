/** Seeded Quest-chat threads: markdown replies, tool cards, unified diffs, and inter-agent cards. */
import type { Locale } from "../../i18n";
import { translate } from "../../i18n";
import {
  agentMessage,
  diffEntry,
  exchangeEntry,
  humanMessage,
  systemMessage,
  toolCallEntry,
} from "../chatFactory";
import { seatNoticeText } from "../seatNotices";
import { childThreadKey, podThreadKey, seatThreadKey } from "../threadKeys";
import type { ChatEntry, ChatThreads } from "../types";
import {
  CHILD_EXPLORE_SCOUT,
  CHILD_TEST_RUNNER,
  DEMO_SEAT_NOTICES,
  MINUTE_MS,
  POD_ART,
  POD_CORE,
  SEAT_ARCHIVIST,
  SEAT_CLAUDE,
  SEAT_GEMINI,
  SEAT_GPT,
  isoAgo,
} from "./constants";

const HUD_DIFF = `--- a/apps/web/src/features/hud/TopLeftGuildCrest.tsx
+++ b/apps/web/src/features/hud/TopLeftGuildCrest.tsx
@@ -12,9 +12,12 @@ export function TopLeftGuildCrest(): ReactElement {
   const coins = useCoinBalance();
-  return <div className="crest">{coins}</div>;
+  return (
+    <div className="pointer-events-auto flex items-center gap-2 rounded-full">
+      <GuildAssetIcon name="coin" size={20} />
+      <span className="pcr-tabular">{coins}</span>
+    </div>
+  );
 }`;

const APPROVAL_DIFF = `--- a/crates/acr-daemon/src/companion.rs
+++ b/crates/acr-daemon/src/companion.rs
@@ -660,6 +660,9 @@ async fn approval_full_payload_handler(
     let principal = state.auth.authenticate_device(&headers).await?;
     require_scope(&principal, "companion:read")?;
+    // Read the canonical request before rendering the mobile approval.
+    let approval = state.daemon.read_approval_full_payload(&principal, &approval_id).await?;
+    resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
     Ok((resp_headers, Json(view)))`;

function seeded<T extends ChatEntry>(id: string, entry: T): T {
  return { ...entry, id };
}

export function seedChatThreads(locale: Locale = "en"): ChatThreads {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const archivistName = t("demo.seat.archivist");
  const testRunnerName = t("demo.subagent.testRunner.name");
  const exploreScoutName = t("demo.subagent.exploreScout.name");
  return {
    [seatThreadKey(SEAT_GEMINI)]: [
      { ...seeded("seed-chat-gemini-1", humanMessage(t("demo.chat.gemini.1"), "delivered", isoAgo(16 * MINUTE_MS))), turnId: "demo-gemini-crest" },
      { kind: "plan", id: "seed-chat-gemini-plan", seatId: SEAT_GEMINI, turnId: "demo-gemini-crest", text: t("demo.chat.gemini.plan"), createdAt: isoAgo(15.5 * MINUTE_MS) },
      seeded("seed-chat-gemini-2", agentMessage(SEAT_GEMINI, "Gemini", t("demo.chat.gemini.2"), isoAgo(15 * MINUTE_MS))),
      seeded(
        "seed-chat-gemini-3",
        toolCallEntry(
          SEAT_GEMINI,
          "read_file",
          t("demo.chat.gemini.tool1Title"),
          "apps/web/src/features/hud/TopLeftGuildCrest.tsx",
          t("demo.chat.gemini.tool1Output"),
          "succeeded",
          isoAgo(14 * MINUTE_MS),
        ),
      ),
      seeded("seed-chat-gemini-4", diffEntry(SEAT_GEMINI, "apps/web/src/features/hud/TopLeftGuildCrest.tsx", HUD_DIFF, isoAgo(12 * MINUTE_MS))),
      seeded("seed-chat-gemini-5", exchangeEntry("to", SEAT_GEMINI, SEAT_CLAUDE, "Claude", "ask", t("demo.chat.gemini.xchg1"), isoAgo(11 * MINUTE_MS))),
      seeded("seed-chat-gemini-6", exchangeEntry("from", SEAT_CLAUDE, SEAT_GEMINI, "Claude", "notify", t("demo.chat.gemini.xchg2"), isoAgo(10 * MINUTE_MS))),
      {
        kind: "thinking", id: "seed-chat-gemini-thinking", seatId: SEAT_GEMINI, turnId: "demo-gemini-check", turnStatus: "streaming",
        text: t("demo.chat.gemini.thinking"), createdAt: isoAgo(1.2 * MINUTE_MS), updatedAt: isoAgo(1.1 * MINUTE_MS),
      },
      {
        ...seeded(
          "seed-chat-gemini-7",
          toolCallEntry(SEAT_GEMINI, "shell", "pnpm --filter @acr/web typecheck", "pnpm --filter @acr/web typecheck", null, "running", isoAgo(1 * MINUTE_MS)),
        ),
        turnId: "demo-gemini-check",
        turnStatus: "streaming",
      },
    ],
    [seatThreadKey(SEAT_CLAUDE)]: [
      seeded("seed-chat-claude-1", humanMessage(t("demo.chat.claude.1"), "delivered", isoAgo(9 * MINUTE_MS))),
      seeded("seed-chat-claude-2", agentMessage(SEAT_CLAUDE, "Claude", t("demo.chat.claude.2"), isoAgo(8 * MINUTE_MS))),
      {
        kind: "thinking", id: "seed-chat-claude-thinking", seatId: SEAT_CLAUDE,
        text: t("demo.chat.claude.thinking"), createdAt: isoAgo(7.6 * MINUTE_MS), updatedAt: isoAgo(7.1 * MINUTE_MS),
      },
      seeded(
        "seed-chat-claude-3",
        toolCallEntry(
          SEAT_CLAUDE,
          "Grep",
          t("demo.chat.claude.tool1Title"),
          'pattern: "/api/v1/approvals" · path: crates/acr-daemon/src',
          'companion.rs:238  .route("/api/v1/approvals/{approval_id}/payload", …)\ncompanion.rs:242  .route("/api/v1/approvals/{approval_id}/decide", …)',
          "succeeded",
          isoAgo(7 * MINUTE_MS),
        ),
      ),
      seeded(
        "seed-chat-claude-read",
        toolCallEntry(
          SEAT_CLAUDE,
          "Read",
          t("demo.chat.claude.tool2Title"),
          "crates/acr-daemon/src/companion.rs",
          null,
          "succeeded",
          isoAgo(6.7 * MINUTE_MS),
        ),
      ),
      seeded("seed-chat-claude-4", diffEntry(SEAT_CLAUDE, "crates/acr-daemon/src/companion.rs", APPROVAL_DIFF, isoAgo(6 * MINUTE_MS))),
      seeded("seed-chat-claude-5", systemMessage(t("demo.chat.claude.sys1"), isoAgo(5 * MINUTE_MS))),
    ],
    [seatThreadKey(SEAT_GPT)]: [
      seeded("seed-chat-gpt-1", humanMessage(t("demo.chat.gpt.1"), "delivered", isoAgo(6 * MINUTE_MS))),
      seeded("seed-chat-gpt-2", agentMessage(SEAT_GPT, "GPT", t("demo.chat.gpt.2"), isoAgo(5 * MINUTE_MS))),
      seeded("seed-chat-gpt-3", exchangeEntry("from", SEAT_CLAUDE, SEAT_GPT, "Claude", "handoff", t("demo.chat.gpt.xchg1"), isoAgo(4 * MINUTE_MS))),
      seeded(
        "seed-chat-gpt-4",
        toolCallEntry(
          SEAT_GPT,
          "spawn_agent",
          t("demo.chat.gpt.tool1Title"),
          '{ "role": "verifier", "thread": "thr-test-runner" }',
          t("demo.chat.gpt.tool1Output"),
          "succeeded",
          isoAgo(3 * MINUTE_MS),
        ),
      ),
      seeded("seed-chat-gpt-5", systemMessage(t("demo.chat.gpt.sys1"), isoAgo(2 * MINUTE_MS))),
      ...DEMO_SEAT_NOTICES.map(({ code, details }, index) => seeded(
        "seed-chat-gpt-" + code,
        systemMessage(seatNoticeText((key, params) => translate(locale, key, params), code, details), isoAgo((3 - index) * 15_000)),
      )),
    ],
    [seatThreadKey(SEAT_ARCHIVIST)]: [
      { ...seeded("seed-chat-archivist-prompt", humanMessage(t("demo.chat.archivist.prompt"), "delivered", isoAgo(91 * MINUTE_MS))), turnId: "demo-archivist-notes" },
      {
        ...seeded("seed-chat-archivist-1", agentMessage(SEAT_ARCHIVIST, archivistName, t("demo.chat.archivist.1"), isoAgo(90 * MINUTE_MS))),
        turnId: "demo-archivist-notes", turnStatus: "completed",
      },
    ],
    [childThreadKey(SEAT_GPT, CHILD_TEST_RUNNER)]: [
      seeded("seed-chat-runner-1", agentMessage(SEAT_GPT, testRunnerName, t("demo.chat.testRunner.1"), isoAgo(2 * MINUTE_MS))),
    ],
    [childThreadKey(SEAT_CLAUDE, CHILD_EXPLORE_SCOUT)]: [
      seeded("seed-chat-scout-1", agentMessage(SEAT_CLAUDE, exploreScoutName, t("demo.chat.exploreScout.1"), isoAgo(6 * MINUTE_MS))),
    ],
    [podThreadKey(POD_CORE)]: [
      seeded("seed-chat-podcore-1", systemMessage(t("demo.chat.podCore.sys1"), isoAgo(20 * MINUTE_MS))),
      seeded("seed-chat-podcore-2", agentMessage(SEAT_CLAUDE, t("demo.chat.podCore.author"), t("demo.chat.podCore.1"), isoAgo(19 * MINUTE_MS))),
    ],
    [podThreadKey(POD_ART)]: [
      seeded("seed-chat-podart-1", systemMessage(t("demo.chat.podArt.sys1"), isoAgo(3 * 60 * MINUTE_MS))),
    ],
  };
}
