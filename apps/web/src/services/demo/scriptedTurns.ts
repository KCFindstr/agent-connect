/** Timed, keyword-aware scripted replies so every interaction in the sandbox feels alive. */
import type { DerivedAnimationState, SeatId, SeatInstance } from "@agc/shared-types";

import type { SeatActivityHint } from "../../campus/types";
import { agentMessage, diffEntry, exchangeEntry, systemMessage, toolCallEntry } from "../chatFactory";
import type { ChatEntry, ChatThreadKey } from "../types";

export interface TurnStep {
  delayMs: number;
  threadKey?: ChatThreadKey;
  entries?: ChatEntry[];
  animation?: DerivedAnimationState;
  hint?: SeatActivityHint | null;
  exchange?: { fromSeatId: SeatId; toSeatId: SeatId };
  chime?: "complete" | "mention";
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

function pick(zh: boolean, en: string, cn: string): string {
  return zh ? cn : en;
}

function quoteOf(text: string): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  return trimmed.length > 72 ? `${trimmed.slice(0, 72)}…` : trimmed;
}

function workSteps(ctx: ReplyContext, zh: boolean): TurnStep[] {
  const { seat, speaker, text } = ctx;
  const lower = text.toLowerCase();
  if (/test|verify|suite|ci|测试|验证/.test(lower)) {
    const tool = toolCallEntry(seat.seatId, "shell", "pnpm --filter @agc/web test", "pnpm --filter @agc/web test --reporter=dot", null, "running");
    return [
      { delayMs: 900, entries: [tool], hint: { text: pick(zh, "Running tests…", "正在跑测试…"), toolLabel: "shell" } },
      {
        delayMs: 1600,
        entries: [{ ...tool, status: "succeeded", output: "✓ 128 passed · 0 failed · 4.82s" }],
        hint: { text: pick(zh, "All green ✓", "全部通过 ✓"), toolLabel: null },
      },
    ];
  }
  if (/fix|refactor|diff|change|implement|patch|修|改|重构|实现/.test(lower)) {
    const diff = `--- a/apps/web/src/features/hud/GuildHudOverlay.tsx\n+++ b/apps/web/src/features/hud/GuildHudOverlay.tsx\n@@ -8,3 +8,4 @@\n   <TopLeftGuildCrest />\n-  <TopRightOrbCluster />\n+  <TopRightOrbCluster compact />\n+  <ApprovalAlertSeal />\n`;
    return [
      {
        delayMs: 800,
        entries: [toolCallEntry(seat.seatId, "read_file", "Read GuildHudOverlay.tsx", "apps/web/src/features/hud/GuildHudOverlay.tsx", "61 lines", "succeeded")],
        hint: { text: pick(zh, "Reading the code…", "正在阅读代码…"), toolLabel: "read_file" },
      },
      {
        delayMs: 1400,
        entries: [diffEntry(seat.seatId, "apps/web/src/features/hud/GuildHudOverlay.tsx", diff)],
        hint: { text: pick(zh, "Editing…", "正在修改…"), toolLabel: "apply_patch" },
      },
    ];
  }
  return [
    {
      delayMs: 900,
      entries: [agentMessage(seat.seatId, speaker, pick(zh, "_Thinking it through…_", "_思考中…_"))],
      hint: { text: pick(zh, "Thinking…", "思考中…"), toolLabel: null },
    },
  ];
}

function finalReply(ctx: ReplyContext, zh: boolean): string {
  const quoted = quoteOf(ctx.text);
  const lines = zh
    ? [`好的！关于「${quoted}」：`, "", "- 已在独立 worktree 中处理", "- 结果已同步到 **公会白板**", "- 需要审批时我会举起印章 ✋"]
    : [`Done! Re: _“${quoted}”_`, "", "- Worked inside my own worktree", "- Synced the result to the **Guild Whiteboard**", "- I'll raise a seal if I need your approval ✋"];
  return lines.join("\n");
}

/** Reply to a human prompt on a seat / child thread. */
export function scriptPromptReply(ctx: ReplyContext): TurnStep[] {
  const zh = CJK.test(ctx.text);
  const steps: TurnStep[] = [{ delayMs: 350, animation: "running_turn", hint: { text: pick(zh, "On it!", "收到！"), toolLabel: null } }];
  if (ctx.relayVia) {
    steps.push({
      delayMs: 500,
      entries: [systemMessage(pick(zh, `已通过 ${ctx.relayVia} 转达给 ${ctx.speaker}。`, `Relayed to ${ctx.speaker} through ${ctx.relayVia}.`))],
    });
  }
  steps.push(...workSteps(ctx, zh));
  for (const mention of ctx.mentions) steps.push(...scriptMentionHandoff(ctx.seat, mention, ctx.text, zh));
  steps.push(
    { delayMs: 1100, entries: [agentMessage(ctx.seat.seatId, ctx.speaker, finalReply(ctx, zh))], chime: "complete" },
    { delayMs: 600, animation: "ready_hot", hint: null },
  );
  return steps;
}

/** `@mention` choreography: wake the target, reply back with a paper airplane. */
function scriptMentionHandoff(from: SeatInstance, to: SeatInstance, text: string, zh: boolean): TurnStep[] {
  const ask = quoteOf(text);
  return [
    {
      delayMs: 700,
      seatId: to.seatId,
      animation: "running_turn",
      hint: { text: pick(zh, `${from.displayName} 找我？`, `${from.displayName} needs me?`), toolLabel: null },
      threadKey: to.seatId,
      entries: [exchangeEntry("from", from.seatId, to.seatId, from.displayName, "ask", ask)],
      chime: "mention",
    },
    {
      delayMs: 1500,
      seatId: to.seatId,
      animation: "ready_hot",
      hint: null,
      exchange: { fromSeatId: to.seatId, toSeatId: from.seatId },
      entries: [
        exchangeEntry("from", to.seatId, from.seatId, to.displayName, "notify", pick(zh, "收到，我这边已经处理好了！", "Got it — handled on my side!")),
      ],
    },
  ];
}

/** Chief-of-Staff reply to a Project-Talk goal. */
export function scriptProjectTalkReply(coordinator: SeatInstance, goal: string): TurnStep[] {
  const zh = CJK.test(goal);
  const plan = zh
    ? `目标已收到：「${quoteOf(goal)}」\n\n1. 拆分为公会任务并贴到白板\n2. 按家族分派给空闲伙伴\n3. 由 Pod Integrator 统一合并`
    : `Goal received: _“${quoteOf(goal)}”_\n\n1. Split into Quest tasks on the whiteboard\n2. Assign to free companions per family\n3. The Pod Integrator merges the results`;
  return [
    { delayMs: 400, seatId: coordinator.seatId, animation: "running_turn", hint: { text: pick(zh, "规划中…", "Planning…"), toolLabel: null } },
    { delayMs: 1500, entries: [agentMessage(coordinator.seatId, `${coordinator.displayName} · Chief of Staff`, plan)], chime: "complete" },
    { delayMs: 500, seatId: coordinator.seatId, animation: "ready_hot", hint: null },
  ];
}

/** Turn continuation after an approval / question decision. */
export function scriptApprovalOutcome(seat: SeatInstance, speaker: string, allowed: boolean, summary: string): TurnStep[] {
  if (!allowed) {
    return [
      { delayMs: 500, entries: [agentMessage(seat.seatId, speaker, "Understood — I won't run that. Adjusting my plan. 🙇")] },
      { delayMs: 500, animation: "ready_hot", hint: null },
    ];
  }
  const tool = toolCallEntry(seat.seatId, "shell", summary, summary, null, "running");
  return [
    { delayMs: 300, animation: "running_turn", entries: [tool], hint: { text: "Running…", toolLabel: "shell" } },
    { delayMs: 2200, entries: [{ ...tool, status: "succeeded", output: "✓ workspace: 412 passed · web: typecheck ok · build ok (5.1s)" }] },
    { delayMs: 700, entries: [agentMessage(seat.seatId, speaker, "All checks passed. Ready for review! 🎉")], chime: "complete" },
    { delayMs: 400, animation: "ready_hot", hint: null },
  ];
}
