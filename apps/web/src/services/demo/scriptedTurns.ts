/** Timed, keyword-aware scripted replies so every interaction in the sandbox feels alive. */
import type { DerivedAnimationState, SeatId, SeatInstance } from "@acr/shared-types";

import type { SeatActivityHint } from "../../campus/types";
import type { Locale } from "../../i18n";
import { translate, useLocaleStore } from "../../i18n";
import { agentMessage, diffEntry, exchangeEntry, systemMessage, toolCallEntry } from "../chatFactory";
import type { ChatEntry, ChatThreadKey } from "../types";

export interface TurnStep {
  delayMs: number;
  threadKey?: ChatThreadKey;
  entries?: ChatEntry[];
  animation?: DerivedAnimationState;
  hint?: SeatActivityHint | null;
  exchange?: { fromSeatId: SeatId; toSeatId: SeatId };
  mention?: { fromSeatId: SeatId; toSeatId: SeatId; preview: string };
  chime?: "complete" | "mention";
  /** Says one of the persona's own sample lines, as a real agent would through `world_speak`. */
  speak?: "happy";
  /** Seat whose runtime the animation / hint applies to (defaults to the replying seat). */
  seatId?: SeatId;
}

export interface ReplyContext {
  seat: SeatInstance;
  /** Label shown on replies (child nickname for subagent threads). */
  speaker: string;
  text: string;
  mentions: readonly SeatInstance[];
  relayVia: string | null;
}

const CJK = /[぀-ヿ㐀-鿿]/;

function replyLocale(text?: string): Locale {
  if (text && CJK.test(text)) return "zh-CN";
  return useLocaleStore.getState().locale;
}

function quoteOf(text: string): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  return trimmed.length > 72 ? `${trimmed.slice(0, 72)}…` : trimmed;
}

function workSteps(ctx: ReplyContext, locale: Locale): TurnStep[] {
  const { seat, speaker, text } = ctx;
  const lower = text.toLowerCase();
  if (/test|verify|suite|ci|测试|验证/.test(lower)) {
    const tool = toolCallEntry(seat.seatId, "shell", "pnpm --filter @acr/web test", "pnpm --filter @acr/web test --reporter=dot", null, "running");
    return [
      { delayMs: 900, entries: [tool], hint: { text: translate(locale, "demo.reply.runningTests"), toolLabel: "shell" } },
      {
        delayMs: 1600,
        entries: [{ ...tool, status: "succeeded", output: "✓ 128 passed · 0 failed · 4.82s" }],
        hint: { text: translate(locale, "demo.reply.allGreen"), toolLabel: null },
      },
    ];
  }
  if (/fix|refactor|diff|change|implement|patch|修|改|重构|实现/.test(lower)) {
    const diff = `--- a/apps/web/src/features/hud/GuildHudOverlay.tsx\n+++ b/apps/web/src/features/hud/GuildHudOverlay.tsx\n@@ -8,3 +8,4 @@\n   <TopLeftGuildCrest />\n-  <TopRightOrbCluster />\n+  <TopRightOrbCluster compact />\n+  <ApprovalAlertSeal />\n`;
    return [
      {
        delayMs: 800,
        entries: [toolCallEntry(seat.seatId, "read_file", translate(locale, "demo.reply.readOverlay"), "apps/web/src/features/hud/GuildHudOverlay.tsx", "61 lines", "succeeded")],
        hint: { text: translate(locale, "demo.reply.readingCode"), toolLabel: "read_file" },
      },
      {
        delayMs: 1400,
        entries: [diffEntry(seat.seatId, "apps/web/src/features/hud/GuildHudOverlay.tsx", diff)],
        hint: { text: translate(locale, "demo.reply.editing"), toolLabel: "apply_patch" },
      },
    ];
  }
  return [
    {
      delayMs: 900,
      entries: [agentMessage(seat.seatId, speaker, translate(locale, "demo.reply.thinkingItalic"))],
      hint: { text: translate(locale, "demo.reply.thinking"), toolLabel: null },
    },
  ];
}

/** Reply to a human prompt on a seat / child thread. */
export function scriptPromptReply(ctx: ReplyContext): TurnStep[] {
  const locale = replyLocale(ctx.text);
  const steps: TurnStep[] = [{ delayMs: 350, animation: "running_turn", hint: { text: translate(locale, "demo.reply.onIt"), toolLabel: null } }];
  if (ctx.relayVia) {
    steps.push({
      delayMs: 500,
      entries: [systemMessage(translate(locale, "demo.reply.relayed", { speaker: ctx.speaker, lead: ctx.relayVia }))],
    });
  }
  steps.push(...workSteps(ctx, locale));
  for (const mention of ctx.mentions) steps.push(...scriptMentionHandoff(ctx.seat, mention, ctx.text, locale));
  steps.push(
    { delayMs: 1100, entries: [agentMessage(ctx.seat.seatId, ctx.speaker, translate(locale, "demo.reply.final", { quoted: quoteOf(ctx.text) }))], chime: "complete", speak: "happy" },
    { delayMs: 600, animation: "ready_hot", hint: null },
  );
  return steps;
}

/** `@mention` choreography: wake the target, reply back with a paper airplane. */
function scriptMentionHandoff(from: SeatInstance, to: SeatInstance, text: string, locale: Locale): TurnStep[] {
  const ask = quoteOf(text);
  return [
    { delayMs: 0, entries: [exchangeEntry("to", from.seatId, to.seatId, to.displayName, "ask", ask)] },
    {
      delayMs: 700,
      seatId: to.seatId,
      animation: "running_turn",
      hint: { text: translate(locale, "demo.reply.mentionNeedsMe", { name: from.displayName }), toolLabel: null },
      threadKey: to.seatId,
      entries: [exchangeEntry("from", from.seatId, to.seatId, from.displayName, "ask", ask)],
      mention: { fromSeatId: from.seatId, toSeatId: to.seatId, preview: text },
      chime: "mention",
    },
    {
      delayMs: 1500,
      seatId: to.seatId,
      animation: "ready_hot",
      hint: null,
      exchange: { fromSeatId: to.seatId, toSeatId: from.seatId },
      entries: [
        exchangeEntry("from", to.seatId, from.seatId, to.displayName, "notify", translate(locale, "demo.reply.mentionDone")),
      ],
    },
  ];
}

/** Chief-of-Staff reply to a Project-Talk goal. */
export function scriptProjectTalkReply(coordinator: SeatInstance, goal: string): TurnStep[] {
  const locale = replyLocale(goal);
  const plan = translate(locale, "demo.reply.chiefPlan", { quoted: quoteOf(goal) });
  return [
    { delayMs: 400, seatId: coordinator.seatId, animation: "running_turn", hint: { text: translate(locale, "demo.reply.planning"), toolLabel: null } },
    { delayMs: 1500, entries: [agentMessage(coordinator.seatId, translate(locale, "demo.reply.chiefAuthor", { name: coordinator.displayName }), plan)], chime: "complete" },
    { delayMs: 500, seatId: coordinator.seatId, animation: "ready_hot", hint: null },
  ];
}

/** Turn continuation after an approval / question decision. */
export function scriptApprovalOutcome(seat: SeatInstance, speaker: string, allowed: boolean, summary: string): TurnStep[] {
  const locale = replyLocale();
  if (!allowed) {
    return [
      { delayMs: 500, entries: [agentMessage(seat.seatId, speaker, translate(locale, "demo.reply.denied"))] },
      { delayMs: 500, animation: "ready_hot", hint: null },
    ];
  }
  const tool = toolCallEntry(seat.seatId, "shell", summary, summary, null, "running");
  return [
    { delayMs: 300, animation: "running_turn", entries: [tool], hint: { text: translate(locale, "demo.reply.running"), toolLabel: "shell" } },
    { delayMs: 2200, entries: [{ ...tool, status: "succeeded", output: "✓ workspace: 412 passed · web: typecheck ok · build ok (5.1s)" }] },
    { delayMs: 700, entries: [agentMessage(seat.seatId, speaker, translate(locale, "demo.reply.allChecksPassed"))], chime: "complete" },
    { delayMs: 400, animation: "ready_hot", hint: null },
  ];
}
