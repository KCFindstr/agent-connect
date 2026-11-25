/** Per-harness native `/` Command Registry catalogs covering every availability & exec class. */
import type {
  CommandAvailability,
  CommandCatalog,
  CommandEntry,
  CommandExecClass,
  CommandSource,
  HarnessKind,
  SeatId,
} from "@agc/shared-types";

import { DEMO_REPO_PATH, MINUTE_MS, SEAT_ARCHIVIST, SEAT_CLAUDE, SEAT_GPT, SEAT_HAGEMI, isoAgo } from "./constants";

interface CommandOptions {
  description?: string;
  argHint?: string;
  unverified?: boolean;
  shellPreExec?: boolean;
}

function cmd(
  commandId: string,
  nativeSpelling: string,
  source: CommandSource,
  execClass: CommandExecClass,
  availability: CommandAvailability,
  options: CommandOptions = {},
): CommandEntry {
  const displayName = nativeSpelling.replace(/^\//, "");
  return {
    commandId,
    displayName: displayName.charAt(0).toUpperCase() + displayName.slice(1),
    nativeSpelling,
    description: options.description ?? null,
    source,
    execClass,
    availability,
    argHint: options.argHint ?? null,
    argSchema: options.argHint ? { kind: "freeform", hint: options.argHint } : { kind: "none" },
    hasShellPreExec: options.shellPreExec ?? false,
    unverified: options.unverified ?? false,
    schedulingPolicy:
      execClass === "pty_only" ? "exclusive_pty_lease" : execClass === "mapped_rpc" ? "immediate_control" : "queue_on_turn_slot",
  };
}

const GUILD_COMMANDS: CommandEntry[] = [
  cmd("guild.whiteboard", "/whiteboard", "guild", "guild_reimplemented", "available", {
    description: "Pin a note to this pod's Guild Whiteboard",
    argHint: "<note>",
  }),
  cmd("guild.handoff", "/handoff", "guild", "guild_reimplemented", "available", {
    description: "Hand the current quest to another guildmate",
    argHint: "@Seat·pod <summary>",
  }),
  cmd("guild.reward", "/reward", "guild", "guild_reimplemented", "available", {
    description: "Treat this companion to Guild Coins",
    argHint: "<amount>",
  }),
];

const CLAUDE_COMMANDS: CommandEntry[] = [
  cmd("claude.compact", "/compact", "claude", "passthrough", "available", {
    description: "Summarize the conversation to free context",
    argHint: "[focus instructions]",
  }),
  cmd("claude.review", "/review", "claude", "passthrough", "available", { description: "Review the current branch" }),
  cmd("claude.cost", "/cost", "claude", "mapped_rpc", "available", { description: "Show session token usage" }),
  cmd("claude.agents", "/agents", "claude", "passthrough", "available", { description: "Manage native subagents" }),
  cmd("claude.mcp", "/mcp", "claude", "passthrough", "cached_offline", { description: "List MCP servers", unverified: true }),
  cmd("claude.config", "/config", "claude", "pty_only", "desktop_only", { description: "Interactive settings TUI" }),
  cmd("claude.login", "/login", "claude", "blocked", "unavailable", { description: "Account switching is managed by the vault" }),
  cmd("skill.frontend-design", "/frontend-design", "skill", "passthrough", "available", {
    description: "Project skill: PCR frontend design checklist",
    unverified: true,
  }),
  cmd("plugin.pr-comments", "/pr-comments", "plugin", "passthrough", "cached_offline", {
    description: "Plugin: fetch GitHub PR comments",
    shellPreExec: true,
  }),
];

const CODEX_COMMANDS: CommandEntry[] = [
  cmd("codex.review", "/review", "codex", "mapped_rpc", "available", { description: "Review uncommitted changes" }),
  cmd("codex.compact", "/compact", "codex", "mapped_rpc", "available", { description: "Compact the thread history" }),
  cmd("codex.diff", "/diff", "codex", "mapped_rpc", "available", { description: "Show the working-tree diff" }),
  cmd("codex.status", "/status", "codex", "mapped_rpc", "available", { description: "Session, model & token status" }),
  cmd("codex.model", "/model", "codex", "mapped_rpc", "available", { description: "Switch model", argHint: "<model-slug>" }),
  cmd("codex.approvals", "/approvals", "codex", "mapped_rpc", "available", { description: "Change the approval policy" }),
  cmd("codex.init", "/init", "codex", "pty_only", "desktop_only", { description: "Interactive AGENTS.md wizard" }),
  cmd("codex.logout", "/logout", "codex", "blocked", "unavailable", { description: "Credentials are vault-managed" }),
];

const ACP_COMMANDS: CommandEntry[] = [
  cmd("acp.memory", "/memory", "acp", "passthrough", "available", { description: "Show or refresh GEMINI.md memory", argHint: "show | refresh" }),
  cmd("acp.tools", "/tools", "acp", "passthrough", "available", { description: "List available tools" }),
  cmd("acp.chat", "/chat", "acp", "passthrough", "available", {
    description: "Save or resume a checkpoint",
    argHint: "save <tag> | resume <tag>",
    unverified: true,
  }),
  cmd("acp.stats", "/stats", "acp", "mapped_rpc", "available", { description: "Session statistics" }),
  cmd("acp.theme", "/theme", "acp", "pty_only", "desktop_only", { description: "Interactive theme picker" }),
  cmd("acp.auth", "/auth", "acp", "blocked", "unavailable", { description: "Auth is managed by the vault" }),
];

const HARNESS_COMMANDS: Readonly<Record<HarnessKind, CommandEntry[]>> = {
  claude_code: CLAUDE_COMMANDS,
  codex: CODEX_COMMANDS,
  acp: ACP_COMMANDS,
  byok: [],
};

const CLI_VERSIONS: Readonly<Record<HarnessKind, string>> = {
  claude_code: "2.1.330",
  codex: "0.167.0",
  acp: "agy 1.5.15",
  byok: "byok",
};

function catalog(seatId: SeatId, harness: HarnessKind, cached: boolean, revision: number): CommandCatalog {
  const entries = [...HARNESS_COMMANDS[harness], ...GUILD_COMMANDS].map((entry) =>
    cached && entry.availability === "available" ? { ...entry, availability: "cached_offline" as const } : entry,
  );
  return {
    seatId,
    catalogRevision: revision,
    scope: {
      harness,
      cliVersion: CLI_VERSIONS[harness],
      sessionGen: cached ? 0 : 3,
      canonicalCwd: DEMO_REPO_PATH,
      policyRevision: 4,
      settingsHash: `settings-${harness}-v4`,
    },
    stale: false,
    cached,
    entries,
    updatedAt: isoAgo((cached ? 95 : 3) * MINUTE_MS),
  };
}

export function seedCommandCatalogs(): Record<SeatId, CommandCatalog> {
  return {
    [SEAT_HAGEMI]: catalog(SEAT_HAGEMI, "acp", false, 11),
    [SEAT_CLAUDE]: catalog(SEAT_CLAUDE, "claude_code", false, 23),
    [SEAT_GPT]: catalog(SEAT_GPT, "codex", false, 17),
    [SEAT_ARCHIVIST]: catalog(SEAT_ARCHIVIST, "claude_code", true, 4),
  };
}
