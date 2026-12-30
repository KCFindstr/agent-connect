/** The settings the demo daemon supports: the same keys, defaults and limits the real daemon reports. */
import type { ApprovalMode, GuildSettings, HarnessKind, PatchSettingsRequest, SettingKind, SettingSpec, SettingValue, SettingValues } from "@acr/shared-types";

import { DaemonClientError } from "../errors";

type Extra = Partial<Pick<SettingSpec, "inherits" | "min" | "max" | "step" | "nullable" | "choices" | "localOnly">>;

const NEXT_SESSION_PREFIXES = ["cli.", "claude.", "codex.", "agy.", "grok.", "acp."];
const IMMEDIATE_CLI_KEYS: ReadonlySet<string> = new Set([
  "cli.openBrowserOnSignIn",
  "cli.probeTimeoutSeconds",
  "cli.discoveryOrder",
  "cli.searchDirs",
]);

function appliesFor(key: string): SettingSpec["applies"] {
  if (key === "remote.port") return "app_restart";
  if (NEXT_SESSION_PREFIXES.some((prefix) => key.startsWith(prefix)) && !IMMEDIATE_CLI_KEYS.has(key)) return "next_session";
  return "now";
}

function spec(key: string, harness: HarnessKind | null, kind: SettingKind, value: SettingValue, extra: Extra = {}): SettingSpec {
  return { key, harness, kind, default: value, ...extra, applies: appliesFor(key) };
}

const choice = (key: string, harness: HarnessKind | null, choices: string[], value: string, extra: Extra = {}): SettingSpec =>
  spec(key, harness, "choice", value, { ...extra, choices });
const range = (min: number, max: number, extra: Extra = {}): Extra => ({ ...extra, min, max });

const CLIS: readonly HarnessKind[] = ["claude_code", "codex", "acp", "grok"];
const APPROVAL_MODES: ApprovalMode[] = ["manual", "auto_workspace", "smart", "full_control"];

function perCli(harness: HarnessKind): SettingSpec[] {
  const own = (key: string, kind: SettingKind, value: SettingValue, extra?: Extra): SettingSpec => spec(key, harness, kind, value, extra);
  const specs: SettingSpec[] = [
    choice("seat.approvalMode", harness, APPROVAL_MODES, "manual", { inherits: "defaultApprovalMode" }),
    own("quota.autoContinue", "switch", true, { inherits: "quota.autoContinue" }),
    choice("quota.recheckMinutes", harness, ["30", "60", "120", "240", "360"], "60", { inherits: "quota.recheckMinutes" }),
    own("btw.model", "model", null, { nullable: true }),
    own("btw.effort", "effort", null, { nullable: true }),
    own("btw.timeoutSeconds", "number", 120, range(30, 600)),
    own("cli.extraArgs", "list", []),
    own("cli.configDir", "folder", null, { nullable: true }),
    own("cli.openBrowserOnSignIn", "switch", harness !== "codex"),
    own("cli.requestTimeoutSeconds", "number", harness === "claude_code" ? 45 : 30, range(10, 300)),
    own("cli.probeTimeoutSeconds", "number", 18, range(5, 120)),
    choice("cli.discoveryOrder", harness, ["default", "path_first", "installer_first", "newest_first"], "default"),
    own("cli.searchDirs", "list", []),
  ];
  if (harness === "claude_code" || harness === "codex") specs.push(own("cli.maxIdleSubagents", "number", 16, range(1, 64)));
  if (harness === "claude_code") {
    specs.push(
      own("claude.showThinking", "switch", true),
      choice("claude.settingSources", harness, ["auto", "user", "user_project", "all"], "auto"),
      own("claude.disableHooks", "switch", false),
      own("claude.skipOwnMcp", "switch", false),
      own("claude.fileCheckpoints", "switch", true),
      choice("claude.scrubSecrets", harness, ["auto", "always"], "auto"),
      own("claude.rateLimitWaitSeconds", "number", 60, range(5, 300)),
    );
  }
  if (harness === "codex") {
    specs.push(
      choice("codex.reasoningSummary", harness, ["auto", "concise", "detailed", "none"], "auto"),
      choice("codex.sandboxNetwork", harness, ["approval_mode", "allow", "deny"], "approval_mode"),
      own("codex.writableRoots", "list", []),
      choice("codex.reviewTarget", harness, ["current", "new"], "current"),
      own("codex.showHiddenModels", "switch", false),
      own("codex.hiddenEnv", "list", []),
      own("codex.unloadWaitSeconds", "number", 0, range(0, 3600)),
    );
  }
  if (harness === "acp") {
    specs.push(
      own("agy.predictionModel", "model", null, { nullable: true }),
      own("agy.telemetry", "switch", true),
      own("agy.defaultPlugins", "switch", true),
      own("agy.sandboxInFullAccess", "switch", false),
      own("acp.subagentLogSeconds", "number", 0.25, range(0.1, 5, { step: 0.05 })),
    );
  }
  if (harness === "acp" || harness === "grok") {
    specs.push(choice("acp.midTurnMessages", harness, ["auto", "on", "off"], harness === "grok" ? "off" : "auto"));
  }
  if (harness === "grok") specs.push(own("grok.sharedProcess", "switch", false));
  return specs;
}

const guild = (key: string, kind: SettingKind, value: SettingValue, extra?: Extra): SettingSpec => spec(key, null, kind, value, extra);
const guildChoice = (key: string, choices: string[], value: string, extra?: Extra): SettingSpec => choice(key, null, choices, value, extra);
const local: Extra = { localOnly: true };
const orNull: Extra = { nullable: true };

const GUILD_SPECS: SettingSpec[] = [
  guildChoice("persona.intensity", ["off", "subtle", "normal", "full"], "normal"),
  guild("persona.quieterInFocus", "switch", true),
  guildChoice("approval.smartFallback", ["workspace_auto", "manual"], "workspace_auto"),
  guild("newProject.worktree", "switch", false),
  guild("newProject.worktreeBase", "text", null, orNull),
  guild("newProject.worktreePrefix", "text", "acr/"),
  guild("newProject.worktreeCleanup", "switch", false),
  guild("newProject.maxRunning", "number", null, range(1, 16, orNull)),
  guild("newProject.instructions", "long_text", ""),
  guild("collab.peerWake", "switch", true),
  guild("collab.maxTurnsPerMinute", "number", 10, range(1, 120, orNull)),
  guild("collab.longChainTurns", "number", 50, range(10, 500, orNull)),
  guild("collab.messageMaxChars", "number", 16000, range(4000, 128000)),
  guild("collab.batchSize", "number", 10, range(1, 50)),
  guild("peer.readWorkspace", "switch", true),
  guild("peer.readSession", "switch", true),
  guild("peer.protectedFiles", "list", []),
  guild("autoWake.defaultMinutes", "number", 120, range(1, 1440)),
  guild("autoWake.jitter", "switch", true),
  guildChoice("autoWake.missed", ["skip", "catch_up"], "skip"),
  guild("autoWake.maxBackoffMinutes", "number", 4, range(1, 30)),
  guild("quota.autoContinue", "switch", true),
  guildChoice("quota.recheckMinutes", ["30", "60", "120", "240", "360"], "60"),
  guild("quota.postTurnReadMinutes", "number", 5, range(1, 60, orNull)),
  guild("quota.usageCacheMinutes", "number", 1, range(1, 120)),
  guild("retention.quotaDays", "number", 180, range(7, 3650, orNull)),
  guild("retention.attachmentDays", "number", 7, range(1, 365, orNull)),
  guild("retention.changeTurns", "number", 200, range(20, 5000, orNull)),
  guild("retention.worldEvents", "number", 5000, range(500, 100000)),
  guild("retention.sweepHours", "number", 24, range(1, 168)),
  guild("limits.attachmentTotalGb", "number", 2, range(0.25, 50, { step: 0.25 })),
  guild("limits.attachmentLocalMb", "number", 25, range(5, 250)),
  guild("limits.attachmentRemoteMb", "number", 10, range(5, 250)),
  guild("limits.attachmentsPerMessage", "number", 20, range(5, 100)),
  guild("limits.artifactMb", "number", 10, range(5, 100)),
  guild("limits.previewKb", "number", 512, range(128, 4096)),
  guild("limits.previewMb", "number", 8, range(2, 128, { step: 2 })),
  guild("limits.downloadMb", "number", 128, range(2, 4096, { step: 2 })),
  guild("limits.toolOutputKb", "number", 4, range(4, 256)),
  guild("history.searchSeconds", "number", 0.5, range(0.25, 10, { step: 0.25 })),
  guild("world.autoOutings", "switch", true),
  guildChoice("open.editor", ["auto", "vscode", "cursor", "zed", "custom"], "auto"),
  guild("open.editorCommand", "text", "", local),
  guildChoice("open.terminal", ["auto", "windows_terminal", "powershell", "custom"], "auto"),
  guild("open.terminalCommand", "text", "", local),
  guild("files.includeHidden", "switch", false),
  guild("files.extraIgnores", "list", []),
  guild("git.worktreeDir", "folder", null, { ...local, ...orNull }),
  guild("git.timeoutSeconds", "number", 15, range(5, 300)),
  guild("git.longTimeoutSeconds", "number", 120, range(30, 900)),
  guild("git.pushTags", "switch", false),
  guild("git.worktreeLfs", "switch", false),
  guild("git.worktreeSubmodules", "switch", false),
  guild("git.maxChangedFiles", "number", 500, range(100, 5000)),
  guild("review.prompt", "long_text", ""),
  guild("desktop.autostart", "switch", false, local),
  guild("desktop.startInTray", "switch", false, local),
  guildChoice("desktop.closeAction", ["tray", "quit", "ask"], "tray", local),
  guildChoice("desktop.trayClick", ["show", "toggle", "menu"], "show", local),
  guild("desktop.rememberPreviewSize", "switch", false, local),
  guild("desktop.installOnQuit", "switch", false, local),
  guild("remote.port", "number", 41732, range(1024, 65535, local)),
  guild("remote.phoneSessionHours", "number", 24, range(1, 720, local)),
  guild("remote.desktopSessionHours", "number", 168, range(1, 720, local)),
  guild("remote.pairingMinutes", "number", 3, range(0.5, 30, { ...local, step: 0.5 })),
  guild("remote.keepAliveSeconds", "number", 25, range(10, 120)),
  guild("remote.previewMinutes", "number", 15, range(5, 240)),
  guild("remote.maxConnections", "number", 32, range(4, 256, local)),
  guild("runtime.memorySaver", "switch", false),
  guild("runtime.idleSeconds", "number", 2, range(0, 900)),
  guild("runtime.steerAckSeconds", "number", 60, range(15, 300)),
  guild("runtime.portStart", "number", 43000, range(1024, 60000)),
  guild("runtime.portsPerAgent", "number", 16, range(4, 64)),
  guild("runtime.hiddenEnv", "list", []),
  guild("runtime.pythonUtf8", "switch", true),
  guild("runtime.cliStatusCacheMinutes", "number", 2, range(0.5, 30, { step: 0.5 })),
  guild("dev.enabled", "switch", false),
  guildChoice("dev.logLevel", ["error", "warn", "info", "debug"], "warn"),
  guild("dev.logFileMb", "number", 4, range(1, 50)),
  guild("dev.logFiles", "number", 1, range(1, 10)),
];

export const DEMO_SETTING_SPECS: SettingSpec[] = [...GUILD_SPECS, ...CLIS.flatMap(perCli)];

function checkValue(spec: SettingSpec, value: SettingValue): void {
  const bad = (reason: string): never => {
    throw new DaemonClientError("INVALID_INPUT", `${spec.key}: ${reason}`);
  };
  if (value === null) {
    if (spec.nullable !== true) bad("a value is required");
  } else if (spec.kind === "switch") {
    if (typeof value !== "boolean") bad("expected true or false");
  } else if (spec.kind === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) bad("expected a number");
    else if ((spec.min !== undefined && value < spec.min) || (spec.max !== undefined && value > spec.max)) bad("out of range");
  } else if (spec.kind === "choice") {
    if (typeof value !== "string" || spec.choices?.includes(value) !== true) bad("not one of the choices");
  } else if (spec.kind === "list") {
    if (!Array.isArray(value)) bad("expected a list");
  } else if (typeof value !== "string") {
    bad("expected text");
  }
}

/** Applies a settings patch the way the daemon does: it validates, drops `reset` keys and bumps `revision`. */
export function applyDemoSettingsPatch(settings: GuildSettings, request: PatchSettingsRequest): GuildSettings {
  const specs = new Map(DEMO_SETTING_SPECS.filter((item) => item.harness === request.harness).map((item) => [item.key, item]));
  const next: SettingValues = {
    ...(request.harness === null ? settings.options : settings.cliOptions?.[request.harness]),
  };
  for (const key of request.reset ?? []) {
    if (!specs.has(key)) throw new DaemonClientError("INVALID_INPUT", `Unknown setting ${key}`);
    delete next[key];
  }
  for (const [key, value] of Object.entries(request.set ?? {})) {
    const known = specs.get(key);
    if (known === undefined) throw new DaemonClientError("INVALID_INPUT", `Unknown setting ${key}`);
    checkValue(known, value);
    next[key] = value;
  }
  const revision = (settings.revision ?? 0) + 1;
  return request.harness === null
    ? { ...settings, options: next, revision }
    : { ...settings, cliOptions: { ...settings.cliOptions, [request.harness]: next }, revision };
}
