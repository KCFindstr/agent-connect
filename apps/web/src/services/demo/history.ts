import type { ActivityTimelineQuery } from "../types";
import type {
  AccountQuotaRecord, AppDiagnostics, ApprovalChoice, ApprovalHistoryQuery,
  ApprovalHistoryRow, ApprovalRecord, HarnessKind, HistoryPage, LedgerUsageSample, PageRequest,
  ProviderUsage, QuotaHistoryQuery, SeatBriefing, SeatBriefingSnapshot, SeatId, TokenCounts, TranscriptItem,
  TranscriptQuery, TurnQuery, TurnRow, TurnStats, TurnTranscript, UsageQuery, UsageRow,
} from "@acr/shared-types";
import { DaemonClientError } from "../errors";
import { seatThreadKey } from "../threadKeys";
import { sampleTokenBreakdown, totalUsageTokens } from "../usageLedger";
import { DAY_MS, HOUR_MS, MINUTE_MS, SEAT_GPT, isoAgo, nowIso } from "./constants";
import { seedToolApproval } from "./seedApprovals";
import type { DemoWorld } from "./world";

const invalid = (message: string) => new DaemonClientError("INVALID_INPUT", message);
const missing = () => new DaemonClientError("SEAT_NOT_FOUND", "No recorded session matches this turn");
const timestamp = (ms: number) => new Date(ms).toISOString();
const emptyTokens = (): TokenCounts => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const reads = (sample: LedgerUsageSample): TokenCounts => ({
  input: sample.inputTokens,
  output: sample.outputTokens,
  cacheRead: sample.cacheReadTokens,
  cacheWrite: sample.cacheWriteTokens,
});

function addTokens(to: TokenCounts, from: TokenCounts): void {
  to.input += from.input;
  to.output += from.output;
  to.cacheRead += from.cacheRead;
  to.cacheWrite += from.cacheWrite;
}

function page<T>(rows: T[], query: PageRequest, key: (row: T) => string): HistoryPage<T> {
  const limit = query.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw invalid("History limit must be between 1 and 200");
  const prefix = "demo-history:";
  if (query.cursor !== undefined && (!query.cursor.startsWith(prefix) || query.cursor.length > 4096)) {
    throw invalid("Invalid history cursor");
  }
  const cursor = query.cursor?.slice(prefix.length);
  const items = rows.sort((a, b) => key(a) > key(b) ? -1 : key(a) < key(b) ? 1 : 0)
    .filter((row) => cursor === undefined || key(row) < cursor).slice(0, limit + 1);
  const hasMore = items.length > limit;
  if (hasMore) items.pop();
  const last = items.at(-1);
  return { items, nextCursor: hasMore && last !== undefined ? prefix + key(last) : null };
}

function interval(from: string | undefined, to: string | undefined): (time: string) => boolean {
  const start = from === undefined ? -Infinity : Date.parse(from);
  const end = to === undefined ? Infinity : Date.parse(to);
  if (!(start < end)) throw invalid("History time range must increase");
  return (time) => {
    const at = Date.parse(time);
    return at >= start && at < end;
  };
}

type DemoApproval = { approval: ApprovalRecord; projectId: string | null; row: ApprovalHistoryRow };
const isDenied = (choice: ApprovalChoice | null) =>
  choice === "reject_once" || choice === "reject_always";

function approvalRow(approval: ApprovalRecord, decidedAt: string | null = null): ApprovalHistoryRow {
  return {
    approvalId: approval.approvalId, seatId: approval.seatId, title: approval.title, risk: approval.riskClass,
    chosen: approval.chosen, decisionState: approval.decisionState ?? "pending",
    deliveryState: approval.deliveryState ?? "not_sent", decidedBy: decidedAt === null ? null : { kind: "desktop" },
    createdAt: approval.createdAt, decidedAt,
    waitMs: decidedAt === null ? null : Math.max(0, Date.parse(decidedAt) - Date.parse(approval.createdAt)),
  };
}

export function createDemoHistory(world: DemoWorld) {
  const projectFor = (seatId: SeatId) => world.snapshot.seats.find((seat) => seat.seatId === seatId)?.projectId ?? null;
  const seedProjects = new Map(world.snapshot.seats.map((seat) => [seat.seatId, seat.projectId]));
  const catalog = world.ledgers.usageSamples.map((sample, index) => ({ sample, index }));
  const approvalLog = new Map<string, DemoApproval>();
  const launched = new Map<SeatId, { fence: string; snapshot: SeatBriefingSnapshot }>();
  const usageSamples = () => {
    const retention = world.settings.usageRetentionDays;
    const since = retention === 0 ? -Infinity : Date.now() - retention * DAY_MS;
    return world.ledgers.usageSamples.filter((sample) => Date.parse(sample.observedAt) >= since);
  };

  function noteApproval(approval: ApprovalRecord, chosen: ApprovalChoice, decidedAt = nowIso(), reviewedByCli = false): void {
    const record: ApprovalRecord = {
      ...approval, chosen, state: "decided", decisionState: "decided", deliveryState: "acked_by_vendor",
    };
    const row = approvalRow(record, decidedAt);
    approvalLog.set(record.approvalId, {
      approval: record, projectId: projectFor(record.seatId),
      row: reviewedByCli ? { ...row, decidedBy: null, reviewedByCli: true } : row,
    });
  }

  const fixture = seedToolApproval(world.settings.locale === "zh-CN" ? "zh-CN" : "en");
  noteApproval({ ...fixture, approvalId: "history-approval-cli", seatId: SEAT_GPT, createdAt: isoAgo(MINUTE_MS) }, "allow_once", isoAgo(55_000), true);
  for (const { sample, index } of catalog.filter(({ index }) => index % 9 === 4)) {
    const at = Date.parse(sample.observedAt);
    const risk = index % 2 === 0 ? "high" : "medium";
    noteApproval({
      ...fixture, approvalId: "history-approval-" + sample.id, seatId: sample.seatId, turnId: sample.harnessTurnId,
      childId: sample.childId, riskClass: risk,
      requestPayload: fixture.requestPayload?.kind === "tool_approval" ? { ...fixture.requestPayload, riskClass: risk } : undefined,
      createdAt: timestamp(at - 40_000), expiresAt: timestamp(at + HOUR_MS),
    }, index % 3 === 1 && index % 2 === 0 ? "reject_once" : "allow_once", timestamp(at - 25_000));
  }

  const allApprovals = (): DemoApproval[] => [
    ...approvalLog.values(),
    ...world.snapshot.runtimes.flatMap((rt) => rt.pendingApprovals.map((approval) => ({
      approval, projectId: projectFor(rt.seatId), row: approvalRow(approval),
    }))),
  ];

  function queryUsage(query: UsageQuery): HistoryPage<UsageRow> {
    const within = interval(query.from, query.to);
    if (!Number.isInteger(query.utcOffsetMinutes) || Math.abs(query.utcOffsetMinutes) > 840 ||
      new Set(query.groupBy).size !== query.groupBy.length || query.groupBy.length > 5) {
      throw invalid("Invalid usage grouping");
    }
    const unit = query.bucket === "hour" ? HOUR_MS : DAY_MS;
    const offset = query.utcOffsetMinutes * MINUTE_MS;
    const groups = new Map<string, { row: UsageRow; turns: Map<string, boolean> }>();
    for (const sample of usageSamples()) {
      const project = seedProjects.get(sample.seatId) ?? projectFor(sample.seatId);
      if (!within(sample.observedAt) || (query.projectId && query.projectId !== project) ||
        (query.seatId && query.seatId !== sample.seatId)) continue;
      const dimensions = { project, seat: sample.seatId, harness: sample.harness, model: sample.actualModel, child: sample.childId };
      const keys = Object.fromEntries(query.groupBy.map((key) => [key, dimensions[key]]));
      const bucketStart = query.bucket === "none" ? null : timestamp(Math.floor((Date.parse(sample.observedAt) + offset) / unit) * unit - offset);
      const id = JSON.stringify([bucketStart, keys]);
      const group = groups.get(id) ?? { row: { keys, bucketStart, ...emptyTokens(), turns: 0, unpricedTurns: 0, costUsd: null }, turns: new Map<string, boolean>() };
      const turn = JSON.stringify([sample.seatId, sample.childId, sample.harnessTurnId]);
      addTokens(group.row, reads(sample));
      if (sample.estimatedCostUsd !== null) group.row.costUsd = (group.row.costUsd ?? 0) + sample.estimatedCostUsd;
      group.turns.set(turn, group.turns.get(turn) === true || sample.estimatedCostUsd !== null);
      groups.set(id, group);
    }
    const rows = [...groups.values()].map(({ row, turns }) => ({
      ...row, turns: turns.size, unpricedTurns: [...turns.values()].filter((priced) => !priced).length,
    }));
    return page(rows, query, (row) => `${row.bucketStart ?? ""}:${JSON.stringify(row.keys)}`);
  }

  function historicalTurn(sample: LedgerUsageSample, index: number, approvals: readonly DemoApproval[]): TurnRow {
    const ended = Date.parse(sample.observedAt);
    const durationMs = 40_000 + (index * 37_100) % 320_000;
    const queuedMs = (index * 193) % 5600;
    const counts: Record<string, number> = { read_file: 1 + index % 6, run_tests: 1 + index % 3 };
    if (index % 5 !== 2) counts.apply_patch = 1 + index % 4;
    const matching = approvals.filter(({ approval }) => approval.turnId === sample.harnessTurnId && approval.seatId === sample.seatId);
    const peer = world.snapshot.seats.find((seat) => seat.projectId === seedProjects.get(sample.seatId) && seat.seatId !== sample.seatId);
    const startedBy: TurnRow["startedBy"] = index % 7 === 2 && peer
      ? { kind: "agent", seatId: peer.seatId, rootId: "root-" + sample.id }
      : index % 7 === 3 ? { kind: "device", deviceLabel: world.devices[0]?.label ?? null } : { kind: "desktop" };
    const state = index % 21 === 11 ? "failed" : index % 17 === 8 ? "interrupted" : "completed";
    return {
      opId: "history-" + sample.id, seatId: sample.seatId, projectId: seedProjects.get(sample.seatId) ?? "",
      kind: sample.childId ? "subagent_direct_turn" : startedBy.kind === "agent" ? "agent_wake" : "user_prompt",
      state, createdAt: timestamp(ended - durationMs - queuedMs), startedAt: timestamp(ended - durationMs),
      terminalAt: sample.observedAt, queuedMs, durationMs, requestedModel: sample.modelSlug, actualModel: sample.actualModel,
      effort: sample.harness === "codex" ? "medium" : null, tokens: reads(sample), costUsd: sample.estimatedCostUsd,
      toolCounts: counts, approvals: { count: matching.length, denied: matching.filter(({ row }) => isDenied(row.chosen)).length },
      errorCode: state === "failed" ? "SERVICE_UNAVAILABLE" : null, startedBy,
    };
  }

  function turns(query: TurnQuery): TurnRow[] {
    const within = interval(query.from, query.to);
    const approvals = allApprovals();
    const retained = new Set(usageSamples().map((sample) => sample.id));
    return catalog.map(({ sample, index }) => {
      const row = historicalTurn(sample, index, approvals);
      return retained.has(sample.id) ? row : { ...row, tokens: null, costUsd: null };
    }).filter((row) =>
      within(row.createdAt) && (!query.projectId || query.projectId === row.projectId) &&
      (!query.seatId || query.seatId === row.seatId) && (query.kinds === undefined || query.kinds.includes(row.kind)) &&
      (query.states === undefined || query.states.includes(row.state)));
  }

  function turnStats(query: TurnQuery): TurnStats {
    const rows = turns(query);
    const durations = rows.flatMap((row) => row.durationMs === null ? [] : [row.durationMs]).sort((a, b) => a - b);
    const nearestRank = (p: number) => durations[Math.ceil(durations.length * p) - 1] ?? null;
    const stats: TurnStats = {
      countsByState: {}, p50DurationMs: nearestRank(0.5), p90DurationMs: nearestRank(0.9),
      toolTotals: {}, otherToolCalls: 0, approvalsByRisk: {}, approvalsByDecision: {},
    };
    const operations = new Set(rows.map((row) => row.opId));
    const turnIds = new Set(catalog.filter(({ sample }) => operations.has("history-" + sample.id)).map(({ sample }) => sample.harnessTurnId));
    for (const row of rows) {
      stats.countsByState[row.state] = (stats.countsByState[row.state] ?? 0) + 1;
      for (const [tool, count] of Object.entries(row.toolCounts)) stats.toolTotals[tool] = (stats.toolTotals[tool] ?? 0) + count;
    }
    for (const { approval, row } of allApprovals()) {
      if (!approval.turnId || !turnIds.has(approval.turnId)) continue;
      stats.approvalsByRisk[row.risk] = (stats.approvalsByRisk[row.risk] ?? 0) + 1;
      const decision = row.chosen ?? row.decisionState;
      stats.approvalsByDecision[decision] = (stats.approvalsByDecision[decision] ?? 0) + 1;
    }
    return stats;
  }

  const quotaHistory: AccountQuotaRecord[] = world.ledgers.accountQuotas.flatMap((quota) => {
    const latest = Date.parse(quota.observedAt);
    const reset = quota.resetsAt === null ? null : Date.parse(quota.resetsAt);
    return Array.from({ length: 30 }, (_, day) => ({
      ...quota, observedAt: timestamp(latest - day * DAY_MS),
      resetsAt: reset === null ? null : timestamp(reset - day * DAY_MS),
      utilization: day === 0 || quota.utilization === null ? quota.utilization : ((day * 19 + Math.round(quota.utilization * 100)) % 85 + 5) / 100,
    }));
  });

  function readProviderUsage(harness: HarnessKind): ProviderUsage {
    const provider = { codex: "openai", claude_code: "anthropic", acp: "google", grok: "xai", byok: "" }[harness];
    const windows = world.ledgers.accountQuotas.filter((quota) => quota.provider === provider).map((quota) => ({
      bucket: quota.limitBucket, utilization: quota.utilization, resetsAt: quota.resetsAt,
      windowMinutes: quota.limitBucket === "5h" ? 300 : 10080, confidence: quota.confidence,
    }));
    const samples = catalog.filter(({ sample }) => sample.harness === harness).map(({ sample }) => sample);
    const usage: ProviderUsage = { harness, readAt: nowIso(), daily: null, lifetimeTokens: null, session: null, windows, note: null };
    if (harness === "codex") {
      const days = new Map<string, number>();
      for (const sample of samples) {
        const key = sample.observedAt.slice(0, 10);
        days.set(key, (days.get(key) ?? 0) + totalUsageTokens(sampleTokenBreakdown(sample)));
      }
      usage.daily = [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, tokens]) => ({ date, tokens }));
      usage.lifetimeTokens = usage.daily.reduce((total, { tokens }) => total + tokens, 0);
    }
    if (harness === "claude_code" && samples[0]?.actualModel) {
      const sample = samples[0];
      const model = samples[0].actualModel;
      usage.session = {
        totalCostUsd: sample.estimatedCostUsd, totalLinesAdded: 48, totalLinesRemoved: 12,
        modelUsage: { [model]: { ...reads(sample), costUsd: sample.estimatedCostUsd } },
      };
    }
    return usage;
  }

  function getSeatBriefing(seatId: SeatId): SeatBriefing {
    const seat = world.snapshot.seats.find((candidate) => candidate.seatId === seatId && candidate.lifecycleState !== "retired");
    if (!seat) throw missing();
    const pod = world.snapshot.projects.find((candidate) => candidate.id === seat.projectId);
    const runtime = world.snapshot.runtimes.find((candidate) => candidate.seatId === seatId);
    const persona = world.snapshot.seatPersonas?.[seatId]?.persona;
    const language = world.settings.locale === "zh-CN" ? "zh" : "en";
    const fallback = language === "zh" ? "en" : "zh";
    const executable = { codex: "codex", claude_code: "claude", acp: "agy", grok: "grok", byok: null }[seat.harness];
    const worldPromptText = language === "zh"
      ? [
          "[Agent Connect! Re: Code 公会小屋上下文]",
          `你是 ${seat.displayName}，正在项目「${pod?.name ?? seat.projectId}」中与其他编程代理并肩协作。Agent Connect! Re: Code 是一个共享桌面公会小屋，你在小屋中拥有自己的角色形象与独立工作区，核心职责依然是高质量完成用户的软件工程任务。`,
          "你可以通过 acr_world MCP 工具了解小屋环境与在线代理（world_get_self、world_look、world_list_agents、world_recent_events），通过私信（world_message_agent）或项目共享白板与任务板（board_*）与其他代理协作，并在自主度允许时展示简短对话气泡、表情或走动。",
        ].join("\n")
      : [
          "[Agent Connect! Re: Code Guildhouse Context]",
          `You are ${seat.displayName}, a coding agent working on "${pod?.name ?? seat.projectId}" inside Agent Connect! Re: Code, a shared desktop Guildhouse where the user orchestrates multiple AI coding agents side by side. You have an avatar in the room and your own workspace, and your primary job is real software engineering on the user's code.`,
          "Use the acr_world MCP tools to inspect the room and active agents (world_get_self, world_look, world_list_agents, world_recent_events), collaborate with other agents via direct messages (world_message_agent) or the shared project Whiteboard and quest board (board_*), and share brief visual presence (world_speak, world_emote, world_move_to) when permitted.",
        ].join("\n");
    const nextLaunch: SeatBriefingSnapshot = {
      personaSection: persona && persona.strength !== "off"
        ? { text: persona.voice[language] || persona.voice[fallback], truncated: false } : null,
      worldPrompt: { text: worldPromptText, truncated: false },
      tools:
        language === "zh"
          ? [
              { name: "world_get_self", description: "返回当前代理的身份、所属项目、坐标与自主模式。", needsApproval: false },
              { name: "world_look", description: "返回当前项目、工位与共享家具的结构化摘要。", needsApproval: false },
              { name: "world_list_agents", description: "列出当前项目或整个公会小屋中的活跃代理。", needsApproval: false },
              { name: "world_message_agent", description: "向另一位代理发送同侪消息（提问、回复、交接或通知）。", needsApproval: seat.approvalMode === "manual" },
              { name: "world_speak", description: "在公会小屋中该角色上方展示简短气泡文案。", needsApproval: false },
              { name: "board_read", description: "读取当前项目共享白板上的近期动态与任务。", needsApproval: false },
              { name: "world_read_mailbox", description: "查看信箱里的非紧急通知（点心、摸摸头、同伴礼物、街机纪录），方便时再读，不会打断工作。", needsApproval: false },
              { name: "world_give_gift", description: "用自己的金币给同项目的同伴送礼物: 摸摸头、咖啡、点心、蜂蜜司康、魔力芭菲或 MVP 奖杯。", needsApproval: false },
            ]
          : [
              { name: "world_get_self", description: "Return this agent's identity, Project Pod, coordinates, and autonomy mode.", needsApproval: false },
              { name: "world_look", description: "Return a structured summary of this agent's Project Pod, stations, and shared furniture.", needsApproval: false },
              { name: "world_list_agents", description: "List active agents in this Project Pod or across the Guildhouse.", needsApproval: false },
              { name: "world_message_agent", description: "Send a peer message (ask, answer, handoff, notify) to another agent.", needsApproval: seat.approvalMode === "manual" },
              { name: "world_speak", description: "Display a concise speech bubble above this character on the Guild Campus.", needsApproval: false },
              { name: "board_read", description: "Read recent posts and tasks on this project's shared Whiteboard.", needsApproval: false },
              { name: "world_read_mailbox", description: "Read your mailbox: messages that wait for your turn to end, quests assigned to you, and non-essential notices (treats, headpats, gifts, arcade records).", needsApproval: false },
              { name: "world_give_gift", description: "Give a teammate in this project a gift from your own coins: a headpat, coffee, snack, Honey Scone, Mana Parfait, or MVP Trophy.", needsApproval: false },
            ],
      workingFolder: pod?.repoPath ?? null, executableDisplayPath: executable,
      arguments: seat.harness === "codex" ? ["app-server"] : seat.harness === "claude_code"
        ? ["--input-format", "stream-json", "--output-format", "stream-json"] : seat.harness === "acp" ? ["acp"] : [],
      environmentNames: ["PATH", "TEMP"], approvalSettings: { mode: seat.approvalMode },
      sandbox: seat.approvalMode === "full_control" ? "full-access" : "workspace",
      approvalMode: seat.approvalMode, autonomyMode: seat.autonomyMode, autonomySettings: { mode: seat.autonomyMode },
      requestedModel: seat.modelSlug || null, effort: seat.effort ?? null, actualModel: null, nativeSessionId: null,
      projectInstructionFiles: pod?.repoPath ? [{
        relativePath: seat.harness === "claude_code" ? "CLAUDE.md" : seat.harness === "acp" ? "GEMINI.md" : "AGENTS.md",
        bytes: 2138, loaded: seat.harness !== "claude_code",
      }] : [],
      trustProfile: seat.trustProfile, blockedCode: null,
      asksQuestions: seat.harness === "claude_code" ? "native" : seat.harness === "codex" ? "plan_only" : "none", userCodexMcpServers: [],
      userClaudeMcpServers: seat.harness === "claude_code" ? ["local-notes", "design-library"] : [],
    };
    if (runtime?.transport !== "connected") {
      launched.delete(seatId);
      return { seatId, nextLaunch, current: null };
    }
    const fence = JSON.stringify([runtime.fence.daemonEpoch, runtime.fence.connGen, runtime.fence.connectionId, runtime.fence.harnessSessionId]);
    const cached = launched.get(seatId);
    if (cached?.fence === fence) return { seatId, nextLaunch, current: { ...cached.snapshot, personaSection: nextLaunch.personaSection } };
    const current: SeatBriefingSnapshot = {
      ...nextLaunch, workingFolder: runtime.workspace?.displayPath ?? nextLaunch.workingFolder,
      actualModel: catalog.find(({ sample }) => sample.seatId === seatId)?.sample.actualModel ?? null,
      nativeSessionId: runtime.fence.harnessSessionId,
    };
    launched.set(seatId, { fence, snapshot: current });
    return { seatId, nextLaunch, current };
  }

  function readTurnTranscript(query: TranscriptQuery): TurnTranscript {
    const found = catalog.find(({ sample }) => "opId" in query ? query.opId === "history-" + sample.id :
      query.seatId === sample.seatId && query.harnessSessionId === "sess-" + sample.seatId && query.turnId === sample.harnessTurnId);
    if (!found) throw missing();
    const { sample } = found;
    const chinese = world.settings.locale === "zh-CN";
    const items: TranscriptItem[] = [
      { kind: "user", text: chinese ? "检查工作区的验证说明，并对相关文件运行检查。" : "Review workspace validation and run the checks for the files involved." },
      { kind: "tool_call", name: "read_file", input: "README.md", output: chinese ? "已阅读工作区的验证说明。" : "Read the workspace validation instructions." },
      { kind: "tool_call", name: "run_tests", input: "cargo check --locked --offline", output: chinese ? "已检查工作区。" : "Checked the workspace." },
    ];
    for (const { row, approval } of allApprovals()) {
      if (approval.seatId === sample.seatId && approval.turnId === sample.harnessTurnId) {
        items.push({ kind: "approval", title: row.title, risk: row.risk, chosen: row.chosen });
      }
    }
    const lastAgentMessage = world.chat[seatThreadKey(sample.seatId)]?.slice().reverse().find((item) => item.kind === "message" && item.author === "agent");
    items.push({ kind: "agent_message", text: lastAgentMessage?.kind === "message" ? lastAgentMessage.text : chinese ? "工作区验证已完成。" : "The workspace validation is complete." });
    return { source: "app", items, truncated: false };
  }

  for (const seat of world.snapshot.seats) getSeatBriefing(seat.seatId);

  return {
    noteApproval,
    decidedApproval: (id: string) => approvalLog.get(id)?.approval,
    queryUsage,
    listTurns: (query: TurnQuery) => page(turns(query), query, (row) => row.createdAt + ":" + row.opId),
    turnStats,
    listApprovalHistory: (query: ApprovalHistoryQuery) => {
      const within = interval(query.from, query.to);
      return page(allApprovals().filter(({ projectId, row }) =>
        within(row.createdAt) && (!query.projectId || query.projectId === projectId) &&
        (!query.seatId || query.seatId === row.seatId) && (!query.risk || query.risk === row.risk) &&
        (!query.decision || query.decision === row.chosen)).map(({ row }) => row), query,
      (row) => row.createdAt + ":" + row.approvalId);
    },
    listActivityPage: (query: ActivityTimelineQuery) => {
      const text = query.text?.toLowerCase();
      return page(world.activity.filter((entry) =>
        (!query.projectId || query.projectId === entry.projectId) && (!query.seatId || query.seatId === entry.seatId) &&
        (query.kinds === undefined || query.kinds.includes(entry.kind)) &&
        (!text || entry.title.toLowerCase().includes(text) || entry.detail?.toLowerCase().includes(text))),
      query, (entry) => entry.createdAt + ":" + entry.id);
    },
    listQuotaHistory: (query: QuotaHistoryQuery) => {
      const within = interval(query.from, query.to);
      return page(quotaHistory.filter((row) => row.provider === query.provider && row.accountId === query.accountId &&
        row.limitBucket === query.bucket && within(row.observedAt)), query, (row) => row.observedAt);
    },
    readProviderUsage,
    getSeatBriefing,
    readTurnTranscript,
    getDiagnostics: (): AppDiagnostics => {
      const table = (name: string, times: string[]) => ({
        table: name, rows: times.length, oldestAt: times.sort()[0] ?? null,
      });
      return {
        appVersion: "demo", daemonVersion: "demo", daemonEpoch: world.snapshot.daemonEpoch,
        dataDir: "demo:/data", databasePath: "demo:/data/acr.sqlite", databaseBytes: null, walBytes: null,
        growingTables: [
          table("usage_samples", usageSamples().map((row) => row.observedAt)),
          table("activity_log", world.activity.map((row) => row.createdAt)),
          table("approvals", allApprovals().map(({ row }) => row.createdAt)),
          table("operations", turns({}).map((row) => row.createdAt)),
          table("quota_history", quotaHistory.map((row) => row.observedAt)),
        ],
        retention: { activityRetention: world.settings.activityRetention, usageRetentionDays: world.settings.usageRetentionDays, quotaRetentionDays: 180 },
        codexTrustMismatch: { count: 0, folders: [] }, logPaths: [], checks: [{ id: "database", status: "ok", detail: "In-memory demo records" }],
      };
    },
  };
}
