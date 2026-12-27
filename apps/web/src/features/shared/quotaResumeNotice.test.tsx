/** Semantic replay tests for quota auto-resume error card binding, formatting, and timeline rendering. */
import type { QuotaResume } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import { translate } from "../../i18n";
import type { ChatEntry, ChatMessageEntry } from "../../services";
import { chatEntryKey } from "../../services/chatHistory";
import { ChatEntryCard } from "./ChatEntryCard";
import { ChatTimeline } from "./ChatTimeline";
import { describeQuotaResume, quotaResumeTargetKey } from "./QuotaResumeNotice";
import { timelineItems } from "./workSummary";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`quotaResumeNotice: ${message}`);
}

const NOW = Date.parse("2026-12-27T10:00:00Z");
const IN_12M = "2026-12-27T10:12:00Z";
const NEXT_DAY = "2026-12-28T14:30:00Z";
const PAST = "2026-12-27T09:58:00Z";

function humanMsg(id: string, turnId: string, text: string, seq: number): ChatMessageEntry {
  return {
    kind: "message",
    id,
    seq,
    author: "human",
    authorLabel: "Guild Master",
    seatId: null,
    turnId,
    createdAt: "2026-12-27T09:59:00Z",
    text,
    delivery: "delivered",
  };
}

function errorMsg(id: string, turnId: string, text: string, seq: number): ChatMessageEntry {
  return {
    kind: "message",
    id,
    seq,
    author: "system",
    authorLabel: "System",
    seatId: null,
    turnId,
    turnStatus: "failed",
    createdAt: "2026-12-27T09:59:30Z",
    text,
  };
}

function assistantMsg(
  id: string,
  turnId: string,
  text: string,
  seq: number,
  turnStatus: ChatMessageEntry["turnStatus"] = "completed",
): ChatMessageEntry {
  return {
    kind: "message",
    id,
    seq,
    author: "agent",
    authorLabel: "Claude",
    seatId: "seat-claude-lead",
    turnId,
    turnStatus,
    createdAt: "2026-12-27T09:59:30Z",
    text,
  };
}

const noopSwitch = async (): Promise<void> => {};

function renderHtml(element: Parameters<typeof renderToStaticMarkup>[0]): string {
  return renderToStaticMarkup(element);
}

export function runQuotaResumeNoticeTests(): { passed: number } {
  let passed = 0;

  // 1. Binding rules: primary turn-error-*, old settled error isolation, Claude assistant-reply fallback, and cleared state.
  {
    const oldErr = errorMsg("turn-error-aaa", "turn-1", "Previous failure", 2);
    const activeErr = errorMsg("turn-error-bbb", "turn-2", "Usage limit reached", 4);
    const entries: ChatEntry[] = [
      humanMsg("op-1", "turn-1", "first task", 1),
      oldErr,
      humanMsg("op-2", "turn-2", "second task", 3),
      activeErr,
    ];
    const items = timelineItems(entries, chatEntryKey);
    const activeResume: QuotaResume = { operationId: "op-2", turnId: "turn-2", resumeAt: IN_12M, enabled: true };

    assert(
      quotaResumeTargetKey(items, activeResume, chatEntryKey) === chatEntryKey(activeErr),
      "binds to the matching turn-error-* card, never an older settled error",
    );
    assert(
      quotaResumeTargetKey(items, { operationId: "op-9", turnId: "turn-9", resumeAt: IN_12M, enabled: true }, chatEntryKey) === null,
      "unrelated later quota hit does not re-activate an older settled error card",
    );
    assert(quotaResumeTargetKey(items, null, chatEntryKey) === null, "cleared quotaResume binds nothing");

    // Claude fallback: quota error stored as a failed assistant message with no turn-error-* row.
    const claudeReply = assistantMsg("msg-claude-limit", "turn-3", "You've hit your limit", 6, "failed");
    const claudeItems = timelineItems([humanMsg("op-3", "turn-3", "keep going", 5), claudeReply], chatEntryKey);
    assert(
      quotaResumeTargetKey(claudeItems, { operationId: "op-3", turnId: "turn-3", resumeAt: null, enabled: true }, chatEntryKey) ===
        chatEntryKey(claudeReply),
      "falls back to the failed assistant reply when no turn-error-* row exists",
    );

    // Non-message tail fallback: attaches to the last visible work group of that turn.
    const workOnlyEntries: ChatEntry[] = [
      humanMsg("op-4", "turn-4", "run build", 7),
      {
        kind: "thinking",
        id: "think-4",
        seq: 8,
        seatId: "seat-codex",
        turnId: "turn-4",
        createdAt: "2026-12-27T09:59:10Z",
        updatedAt: "2026-12-27T09:59:15Z",
        text: "Running checks",
      },
      {
        kind: "tool_call",
        id: "tool-4",
        seq: 9,
        seatId: "seat-codex",
        turnId: "turn-4",
        createdAt: "2026-12-27T09:59:20Z",
        toolName: "run_command",
        title: "run_command",
        input: "{}",
        output: "",
        status: "failed",
      },
    ];
    const workItems = timelineItems(workOnlyEntries, chatEntryKey);
    const workTarget = quotaResumeTargetKey(
      workItems,
      { operationId: "op-4", turnId: "turn-4", resumeAt: IN_12M, enabled: true },
      chatEntryKey,
    );
    assert(
      workItems[1]?.kind === "work" && workTarget === workItems[1].key,
      "falls back to last visible work row when no error or assistant reply exists",
    );
    passed += 1;
  }

  // 2. Formatting rules in both en and zh-CN: known future, next-day, elapsed (no trigger), null, and invalid timestamp.
  {
    for (const locale of ["en", "zh-CN"] as const) {
      const t = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
        translate(locale, key, params);
      const future = describeQuotaResume({ operationId: "op-1", turnId: "t-1", resumeAt: IN_12M, enabled: true }, locale, t, NOW);
      assert(future.kind === "waiting_until" && !future.text.includes("NaN") && !future.text.includes("\u2014"), `${locale} future waiting text is clean`);

      const nextDay = describeQuotaResume({ operationId: "op-1", turnId: "t-1", resumeAt: NEXT_DAY, enabled: true }, locale, t, NOW);
      assert(nextDay.kind === "waiting_until" && nextDay.text.length > 0, `${locale} next-day waiting text formats cleanly`);

      const elapsed = describeQuotaResume({ operationId: "op-1", turnId: "t-1", resumeAt: PAST, enabled: true }, locale, t, NOW);
      assert(
        elapsed.kind === "checking_now" && elapsed.text === t("quotaResume.checkingNow"),
        `${locale} elapsed resumeAt switches to waiting-for-recovery copy`,
      );

      const unknown = describeQuotaResume({ operationId: "op-1", turnId: "t-1", resumeAt: null, enabled: true }, locale, t, NOW);
      assert(
        unknown.kind === "waiting_unknown" && unknown.text === t("quotaResume.waitingUnknown"),
        `${locale} null resumeAt does not invent a reset time`,
      );

      const invalid = describeQuotaResume({ operationId: "op-1", turnId: "t-1", resumeAt: "not-a-date", enabled: true }, locale, t, NOW);
      assert(invalid.kind === "waiting_unknown", `${locale} malformed resumeAt falls back to waiting_unknown`);

      const off = describeQuotaResume({ operationId: "op-1", turnId: "t-1", resumeAt: IN_12M, enabled: false }, locale, t, NOW);
      assert(off.kind === "off" && off.text === t("quotaResume.off"), `${locale} turned-off continuation promises nothing`);

      assert(
        t("chat.quotaResume").length > 0 &&
          t("history.kind.quota_resume").length > 0 &&
          t("quotaResume.toggle").length > 0,
        `${locale} quota resume copy keys are populated`,
      );
    }
    passed += 1;
  }

  // 3. Error card render replay: on, off, read-only, unknown reset time, mismatched turnId, cleared state.
  {
    const err = errorMsg("turn-error-active", "turn-2", "Rate limit reached", 4);
    const activeResume: QuotaResume = { operationId: "op-2", turnId: "turn-2", resumeAt: IN_12M, enabled: true };
    const switchLabel = translate("en", "quotaResume.toggle");
    const unknownLabel = translate("en", "quotaResume.waitingUnknown");

    const htmlOn = renderHtml(
      <ChatEntryCard entry={err} quotaResume={activeResume} onSetQuotaResume={noopSwitch} quotaResumeNowMs={NOW} />,
    );
    assert(htmlOn.includes("Rate limit reached"), "preserves original error text");
    assert(htmlOn.includes(`dateTime="${IN_12M}"`) || htmlOn.includes(`datetime="${IN_12M}"`), "renders semantic <time> for known reset");
    assert(htmlOn.includes(switchLabel) && htmlOn.includes('aria-checked="true"'), "renders the switch when transport permits");

    const htmlOff = renderHtml(
      <ChatEntryCard entry={err} quotaResume={{ ...activeResume, enabled: false }} onSetQuotaResume={noopSwitch} quotaResumeNowMs={NOW} />,
    );
    assert(
      htmlOff.includes(translate("en", "quotaResume.off")) && htmlOff.includes('aria-checked="false"'),
      "a turned-off continuation keeps its switch",
    );

    const htmlReadOnly = renderHtml(
      <ChatEntryCard entry={err} quotaResume={activeResume} quotaResumeNowMs={NOW} />,
    );
    assert(htmlReadOnly.includes("Rate limit reached") && !htmlReadOnly.includes(switchLabel), "hides the switch when transport omits onSetQuotaResume");

    const htmlUnknown = renderHtml(
      <ChatEntryCard entry={err} quotaResume={{ operationId: "op-2", turnId: "turn-2", resumeAt: null, enabled: true }} onSetQuotaResume={noopSwitch} quotaResumeNowMs={NOW} />,
    );
    assert(htmlUnknown.includes(unknownLabel) && htmlUnknown.includes(switchLabel), "unknown reset time renders waiting notice and switch");

    const htmlMismatch = renderHtml(
      <ChatEntryCard entry={err} quotaResume={{ operationId: "op-9", turnId: "turn-9", resumeAt: IN_12M, enabled: true }} onSetQuotaResume={noopSwitch} quotaResumeNowMs={NOW} />,
    );
    assert(!htmlMismatch.includes(switchLabel) && !htmlMismatch.includes('role="status"'), "mismatched turnId never shows stale notice");

    const htmlCleared = renderHtml(
      <ChatEntryCard entry={err} quotaResume={null} onSetQuotaResume={noopSwitch} quotaResumeNowMs={NOW} />,
    );
    assert(!htmlCleared.includes(switchLabel) && !htmlCleared.includes('role="status"'), "cleared quotaResume leaves zero stale controls");
    passed += 1;
  }

  // 4. Full timeline replay: old error + active quota error -> single switch; after recovery -> marker pill and no switch.
  {
    const oldErr = errorMsg("turn-error-old", "turn-1", "Earlier limit error", 2);
    const activeErr = errorMsg("turn-error-now", "turn-2", "Current limit error", 4);
    const waitingEntries: ChatEntry[] = [
      humanMsg("op-1", "turn-1", "step 1", 1),
      oldErr,
      humanMsg("op-2", "turn-2", "step 2", 3),
      activeErr,
    ];
    const activeResume: QuotaResume = { operationId: "op-2", turnId: "turn-2", resumeAt: null, enabled: true };
    const switchLabel = translate("en", "quotaResume.toggle");
    const waitingHtml = renderHtml(
      <ChatTimeline entries={waitingEntries} quotaResume={activeResume} onSetQuotaResume={noopSwitch} />,
    );
    const switchCount = waitingHtml.split(switchLabel).length - 1;
    assert(switchCount === 1, `expected exactly 1 switch across old+active errors, got ${switchCount}`);
    assert(waitingHtml.includes("Earlier limit error") && waitingHtml.includes("Current limit error"), "timeline preserves both error cards");

    const resumedEntries: ChatEntry[] = [
      ...waitingEntries,
      {
        kind: "quota_resume",
        id: "quota-resume-op-3",
        seq: 5,
        seatId: "seat-claude-lead",
        turnId: "turn-3",
        createdAt: "2026-12-27T10:12:05Z",
      },
      assistantMsg("msg-resumed", "turn-3", "Continuing from where we stopped.", 6),
    ];
    const resumedHtml = renderHtml(
      <ChatTimeline entries={resumedEntries} quotaResume={null} onSetQuotaResume={noopSwitch} />,
    );
    assert(!resumedHtml.includes(switchLabel), "recovered timeline leaves no switch");
    assert(resumedHtml.includes(translate("en", "chat.quotaResume")), "recovered timeline shows the quota_resume marker pill");

    // Claude fallback render replay: failed assistant reply carries the attached notice when no turn-error-* row exists.
    const fallbackEntries: ChatEntry[] = [
      humanMsg("op-5", "turn-5", "continue", 1),
      assistantMsg("msg-limit", "turn-5", "You've hit your 5-hour limit.", 2, "failed"),
    ];
    const fallbackHtml = renderHtml(
      <ChatTimeline
        entries={fallbackEntries}
        quotaResume={{ operationId: "op-5", turnId: "turn-5", resumeAt: null, enabled: true }}
        onSetQuotaResume={noopSwitch}
      />,
    );
    assert(
      fallbackHtml.includes("5-hour limit") &&
        fallbackHtml.includes(translate("en", "quotaResume.waitingUnknown")) &&
        fallbackHtml.includes(switchLabel),
      "timeline renders quota auto-resume notice on Claude failed assistant reply fallback",
    );
    passed += 1;
  }

  return { passed };
}
