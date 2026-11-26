/** Per-harness native `/` Command Registry catalogs covering every availability & exec class. */
import type {
  CommandAvailability,
  CommandCatalog,
  CommandEntry,
  CommandExecClass,
  CommandSource,
  HarnessKind,
  SeatId,
} from "@acr/shared-types";

import type { Locale } from "../../i18n";
import { translate } from "../../i18n";
import { DEMO_REPO_PATH, MINUTE_MS, SEAT_ARCHIVIST, SEAT_CLAUDE, SEAT_GEMINI, SEAT_GPT, isoAgo } from "./constants";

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

function buildCommands(locale: Locale): Readonly<Record<HarnessKind, CommandEntry[]>> & { guild: CommandEntry[] } {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  return {
    guild: [
      cmd("guild.whiteboard", "/whiteboard", "guild", "guild_reimplemented", "available", {
        description: t("demo.cmd.guild.whiteboard.desc"),
        argHint: t("demo.cmd.guild.whiteboard.hint"),
      }),
      cmd("guild.handoff", "/handoff", "guild", "guild_reimplemented", "available", {
        description: t("demo.cmd.guild.handoff.desc"),
        argHint: t("demo.cmd.guild.handoff.hint"),
      }),
      cmd("guild.reward", "/reward", "guild", "guild_reimplemented", "available", {
        description: t("demo.cmd.guild.reward.desc"),
        argHint: t("demo.cmd.guild.reward.hint"),
      }),
    ],
    claude_code: [
      cmd("claude.compact", "/compact", "claude", "passthrough", "available", {
        description: t("demo.cmd.claude.compact.desc"),
        argHint: t("demo.cmd.claude.compact.hint"),
      }),
      cmd("claude.review", "/review", "claude", "passthrough", "available", { description: t("demo.cmd.claude.review.desc") }),
      cmd("claude.cost", "/cost", "claude", "mapped_rpc", "available", { description: t("demo.cmd.claude.cost.desc") }),
      cmd("claude.agents", "/agents", "claude", "passthrough", "available", { description: t("demo.cmd.claude.agents.desc") }),
      cmd("claude.mcp", "/mcp", "claude", "passthrough", "cached_offline", { description: t("demo.cmd.claude.mcp.desc"), unverified: true }),
      cmd("claude.config", "/config", "claude", "pty_only", "desktop_only", { description: t("demo.cmd.claude.config.desc") }),
      cmd("claude.login", "/login", "claude", "blocked", "unavailable", { description: t("demo.cmd.claude.login.desc") }),
      cmd("skill.frontend-design", "/frontend-design", "skill", "passthrough", "available", {
        description: t("demo.cmd.skill.frontend.desc"),
        unverified: true,
      }),
      cmd("plugin.pr-comments", "/pr-comments", "plugin", "passthrough", "cached_offline", {
        description: t("demo.cmd.plugin.prComments.desc"),
        shellPreExec: true,
      }),
    ],
    codex: [
      cmd("codex.review", "/review", "codex", "mapped_rpc", "available", { description: t("demo.cmd.codex.review.desc") }),
      cmd("codex.compact", "/compact", "codex", "mapped_rpc", "available", { description: t("demo.cmd.codex.compact.desc") }),
      cmd("codex.diff", "/diff", "codex", "mapped_rpc", "available", { description: t("demo.cmd.codex.diff.desc") }),
      cmd("codex.status", "/status", "codex", "mapped_rpc", "available", { description: t("demo.cmd.codex.status.desc") }),
      cmd("codex.model", "/model", "codex", "mapped_rpc", "available", {
        description: t("demo.cmd.codex.model.desc"),
        argHint: t("demo.cmd.codex.model.hint"),
      }),
      cmd("codex.approvals", "/approvals", "codex", "mapped_rpc", "available", { description: t("demo.cmd.codex.approvals.desc") }),
      cmd("codex.init", "/init", "codex", "pty_only", "desktop_only", { description: t("demo.cmd.codex.init.desc") }),
      cmd("codex.logout", "/logout", "codex", "blocked", "unavailable", { description: t("demo.cmd.codex.logout.desc") }),
    ],
    acp: [
      cmd("acp.memory", "/memory", "acp", "passthrough", "available", {
        description: t("demo.cmd.acp.memory.desc"),
        argHint: "show | refresh",
      }),
      cmd("acp.tools", "/tools", "acp", "passthrough", "available", { description: t("demo.cmd.acp.tools.desc") }),
      cmd("acp.chat", "/chat", "acp", "passthrough", "available", {
        description: t("demo.cmd.acp.chat.desc"),
        argHint: t("demo.cmd.acp.chat.hint"),
        unverified: true,
      }),
      cmd("acp.stats", "/stats", "acp", "mapped_rpc", "available", { description: t("demo.cmd.acp.stats.desc") }),
      cmd("acp.theme", "/theme", "acp", "pty_only", "desktop_only", { description: t("demo.cmd.acp.theme.desc") }),
      cmd("acp.auth", "/auth", "acp", "blocked", "unavailable", { description: t("demo.cmd.acp.auth.desc") }),
    ],
    byok: [],
  };
}

const CLI_VERSIONS: Readonly<Record<HarnessKind, string>> = {
  claude_code: "2.1.330",
  codex: "0.167.0",
  acp: "agy 1.5.15",
  byok: "byok",
};

function catalog(seatId: SeatId, harness: HarnessKind, cached: boolean, revision: number, locale: Locale): CommandCatalog {
  const all = buildCommands(locale);
  const entries = [...all[harness], ...all.guild].map((entry) =>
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

export function seedCommandCatalogs(locale: Locale = "en"): Record<SeatId, CommandCatalog> {
  return {
    [SEAT_GEMINI]: catalog(SEAT_GEMINI, "acp", false, 11, locale),
    [SEAT_CLAUDE]: catalog(SEAT_CLAUDE, "claude_code", false, 23, locale),
    [SEAT_GPT]: catalog(SEAT_GPT, "codex", false, 17, locale),
    [SEAT_ARCHIVIST]: catalog(SEAT_ARCHIVIST, "claude_code", true, 4, locale),
  };
}
