/**
 * Which setting sits on which page, in reading order. A name is a daemon or device setting key, or a
 * row of `boundRows.ts` or `customRows.tsx`. A daemon setting this daemon does not offer is left out,
 * and so is a section with nothing left in it.
 */
import type { HarnessKind, SettingValue } from "@acr/shared-types";

import type { TranslationKey } from "../../i18n";
import type { SettingsTab } from "../../stores";

export type SettingUnit = "seconds" | "ms" | "minutes" | "hours" | "days" | "turns" | "entries" | "chars" | "files" | "lines" | "percent" | "kb" | "mb" | "gb" | "clock" | "copies";
export type SettingNone = "unlimited" | "off" | "forever" | "main" | "builtin" | "branch" | "location" | "dataFolder" | "empty" | "builtinText";

export interface SettingsSectionLayout {
  title: TranslationKey;
  rows: readonly string[];
  /** Folded until opened. Search looks inside anyway. */
  advanced?: boolean;
}

export interface SettingsPageLayout {
  id: SettingsTab;
  title: TranslationKey;
  harness?: HarnessKind;
  sections: readonly SettingsSectionLayout[];
  /** Titles inside the page's own panels, so search can lead to them. */
  finds?: readonly TranslationKey[];
}

export interface SettingsPageGroup {
  id: "cli" | "agents" | "interface" | "system";
  pages: readonly SettingsPageLayout[];
}

const PROGRAM_ROWS = ["cli.extraArgs", "cli.env", "cli.configDir", "cli.openBrowserOnSignIn"];
const PROGRAM_ADVANCED_ROWS = ["cli.requestTimeoutSeconds", "cli.probeTimeoutSeconds", "cli.discoveryOrder", "cli.searchDirs"];

/** Every CLI page reads the same; only the CLI's own settings differ. */
function cliPage(harness: HarnessKind, id: SettingsTab, title: TranslationKey, own: readonly string[], advanced: readonly string[]): SettingsPageLayout {
  return {
    id,
    title,
    harness,
    sections: [
      { title: "settings.head.newAgent", rows: ["cli.model", "cli.effort", "seat.approvalMode"] },
      { title: "settings.head.automatic", rows: ["cli.prediction", "quota.autoContinue", "quota.recheckMinutes"] },
      { title: "settings.head.btw", rows: ["btw.model", "btw.effort", "btw.timeoutSeconds"] },
      { title: "settings.head.own", rows: own },
      { title: "settings.head.program", rows: PROGRAM_ROWS },
      { title: "settings.head.advanced", rows: [...PROGRAM_ADVANCED_ROWS, ...advanced], advanced: true },
    ],
  };
}

export const SETTINGS_PAGES: readonly SettingsPageGroup[] = [
  {
    id: "cli",
    pages: [
      cliPage(
        "claude_code",
        "claude_code",
        "settings.page.claude_code",
        ["claude.settingSources", "claude.showThinking", "claude.disableHooks", "claude.skipOwnMcp"],
        ["cli.maxIdleSubagents", "claude.rateLimitWaitSeconds", "claude.scrubSecrets", "claude.fileCheckpoints"],
      ),
      cliPage(
        "codex",
        "codex",
        "settings.page.codex",
        ["codex.reasoningSummary", "codex.sandboxNetwork", "codex.reviewTarget", "codex.showHiddenModels", "codex.writableRoots"],
        ["cli.maxIdleSubagents", "codex.hiddenEnv", "codex.unloadWaitSeconds"],
      ),
      cliPage(
        "acp",
        "acp",
        "settings.page.acp",
        ["agy.predictionModel", "acp.midTurnMessages", "agy.telemetry", "agy.defaultPlugins"],
        ["acp.subagentLogSeconds", "agy.sandboxInFullAccess"],
      ),
      cliPage("grok", "grok", "settings.page.grok", [], ["acp.midTurnMessages", "grok.sharedProcess"]),
    ],
  },
  {
    id: "agents",
    pages: [
      {
        id: "defaults",
        title: "settings.page.defaults",
        sections: [
          { title: "settings.head.newAgent", rows: ["guild.approvalMode", "guild.autonomyMode", "persona.intensity", "guild.userName"] },
          {
            title: "settings.head.newProject",
            rows: ["guild.collaborationMode", "newProject.maxRunning", "newProject.worktree", "newProject.worktreeCleanup", "newProject.worktreeBase", "newProject.worktreePrefix", "newProject.instructions"],
          },
          { title: "settings.head.advanced", rows: ["approval.smartFallback", "persona.quieterInFocus"], advanced: true },
        ],
      },
      {
        id: "teamwork",
        title: "settings.page.teamwork",
        sections: [
          { title: "settings.head.between", rows: ["collab.peerWake", "guild.worldLook", "guild.scopeAgents", "guild.wakeDebounce", "collab.maxTurnsPerMinute", "collab.longChainTurns", "guild.chains"] },
          { title: "settings.head.peers", rows: ["peer.readWorkspace", "peer.readSession", "peer.protectedFiles"] },
          { title: "settings.head.autoWake", rows: ["autoWake.defaultMinutes", "autoWake.missed", "autoWake.jitter"] },
          { title: "settings.head.advanced", rows: ["collab.messageMaxChars", "collab.batchSize", "autoWake.maxBackoffMinutes"], advanced: true },
        ],
      },
      {
        id: "quota",
        title: "settings.page.quota",
        sections: [
          { title: "settings.head.afterLimit", rows: ["quota.autoContinue", "quota.recheckMinutes"] },
          { title: "settings.head.warnings", rows: ["quota.warnPercents", "context.warnPercents"] },
          { title: "settings.head.advanced", rows: ["quota.postTurnReadMinutes", "quota.usageCacheMinutes", "retention.quotaDays"], advanced: true },
        ],
      },
      { id: "trust", title: "settings.page.trust", sections: [], finds: ["settings.trust.title"] },
    ],
  },
  {
    id: "interface",
    pages: [
      {
        id: "appearance",
        title: "settings.page.appearance",
        sections: [
          {
            title: "settings.head.look",
            rows: ["ui.theme", "ui.lighting", "appearance.moodHours", "ui.scale", "ui.reduceMotion", "ui.language", "appearance.timeFormat"],
          },
          { title: "settings.head.graphics", rows: ["ui.graphics", "graphics.fpsCap", "graphics.background"] },
        ],
      },
      {
        id: "guild",
        title: "settings.page.guild",
        sections: [
          { title: "settings.head.characters", rows: ["ui.idleWandering", "world.autoOutings", "campus.toolWalk", "campus.showIdleSubagents", "campus.maxSubagents", "guild.stayAwake"] },
          { title: "settings.head.bubbles", rows: ["ui.speechBubbles", "campus.bubbleTime", "ui.nameplates", "ui.characterTab", "ui.hoverDelay"] },
        ],
      },
      {
        id: "chat",
        title: "settings.page.chat",
        sections: [
          { title: "settings.head.input", rows: ["ui.enterToSend", "chat.quickPromptCloses", "chat.commandOrder", "chat.pasteLines", "chat.historySize"] },
          { title: "settings.head.display", rows: ["chat.expandThinking", "chat.expandTools", "chat.expandDiffs", "chat.autoScroll", "chat.autoLoadMb"] },
        ],
      },
      {
        id: "code",
        title: "settings.page.code",
        sections: [
          { title: "settings.head.changes", rows: ["diff.layout", "diff.wrap", "diff.ignoreWhitespace", "diff.contextLines", "diff.refresh"] },
          { title: "settings.head.openWith", rows: ["open.editor", "open.editorCommand", "open.terminal", "open.terminalCommand", "files.docView"] },
          { title: "settings.head.fileSearch", rows: ["files.includeHidden", "files.extraIgnores"] },
          { title: "settings.head.git", rows: ["git.pushTags", "git.worktreeDir", "git.timeoutSeconds", "git.longTimeoutSeconds"] },
          { title: "settings.head.advanced", rows: ["git.worktreeLfs", "git.worktreeSubmodules", "git.maxChangedFiles", "review.prompt"], advanced: true },
        ],
      },
      {
        id: "sound",
        title: "settings.page.sound",
        sections: [
          { title: "settings.head.sound", rows: ["sound.on", "sound.volume", "sound.minGapSeconds", "sound.events", "sound.ambient", "sound.ambientHidden", "sound.ambientVolume"] },
          { title: "settings.head.notices", rows: ["notice.kinds", "notice.replyAlerts", "notice.foreground", "toast.keepErrors", "toast.duration"] },
        ],
      },
      { id: "shortcuts", title: "settings.page.shortcuts", sections: [] },
    ],
  },
  {
    id: "system",
    pages: [
      {
        id: "computer",
        title: "settings.page.computer",
        sections: [
          { title: "settings.head.startStop", rows: ["desktop.autostart", "desktop.startInTray", "desktop.closeAction", "desktop.trayClick"] },
          { title: "settings.head.windowPower", rows: ["ui.fullscreen", "desktop.rememberPreviewSize", "guild.keepAwake"] },
          { title: "settings.head.updates", rows: ["update.autoCheck", "update.autoDownload", "desktop.installOnQuit", "update.interval"] },
        ],
      },
      {
        id: "companion",
        title: "settings.page.companion",
        sections: [
          { title: "settings.head.connection", rows: ["remote.port", "remote.phoneSessionHours", "remote.desktopSessionHours", "remote.pairingMinutes"] },
          { title: "settings.head.advanced", rows: ["remote.keepAliveSeconds", "remote.previewMinutes", "remote.maxConnections"], advanced: true },
        ],
        finds: ["settings.companion.setup.title", "settings.companion.passphrase.label", "settings.companion.setup.custom", "settings.companion.pairing.start", "companion.remotePolicy"],
      },
      {
        id: "data",
        title: "settings.page.data",
        sections: [
          { title: "settings.head.keep", rows: ["guild.activityRetention", "guild.usageRetention", "retention.attachmentDays", "retention.changeTurns", "retention.worldEvents"] },
          { title: "settings.head.limits", rows: ["limits.attachmentTotalGb", "limits.attachmentLocalMb", "limits.attachmentRemoteMb", "limits.attachmentsPerMessage", "limits.artifactMb", "limits.files", "limits.previewKb"] },
          { title: "settings.head.advanced", rows: ["retention.sweepHours", "history.searchSeconds", "limits.toolOutputKb"], advanced: true },
        ],
        finds: ["data.health.title", "data.storage.title"],
      },
      {
        id: "runtime",
        title: "settings.page.runtime",
        sections: [
          { title: "settings.head.session", rows: ["runtime.memorySaver", "runtime.idleSeconds", "runtime.steerAckSeconds"] },
          { title: "settings.head.advanced", rows: ["runtime.pythonUtf8", "runtime.portStart", "runtime.portsPerAgent", "runtime.cliStatusCacheMinutes", "runtime.hiddenEnv"], advanced: true },
        ],
      },
      {
        id: "developer",
        title: "settings.page.developer",
        sections: [
          { title: "settings.head.devMode", rows: ["dev.enabled"] },
          { title: "settings.head.log", rows: ["dev.logLevel", "dev.logFileMb", "dev.logFiles"] },
          { title: "settings.head.devBuild", rows: ["ui.walkOnDrop"] },
        ],
      },
      { id: "about", title: "settings.page.about", sections: [], finds: ["setup.run"] },
    ],
  },
];

export const ALL_SETTINGS_PAGES: readonly SettingsPageLayout[] = SETTINGS_PAGES.flatMap(({ pages }) => pages);

/** How a number is measured. */
export const SETTING_UNITS: Readonly<Record<string, SettingUnit>> = {
  "btw.timeoutSeconds": "seconds",
  "cli.requestTimeoutSeconds": "seconds",
  "cli.probeTimeoutSeconds": "seconds",
  "claude.rateLimitWaitSeconds": "seconds",
  "codex.unloadWaitSeconds": "seconds",
  "acp.subagentLogSeconds": "seconds",
  "guild.wakeDebounce": "seconds",
  "collab.longChainTurns": "turns",
  "collab.messageMaxChars": "chars",
  "collab.batchSize": "entries",
  "autoWake.defaultMinutes": "minutes",
  "autoWake.maxBackoffMinutes": "minutes",
  "quota.warnPercents": "percent",
  "context.warnPercents": "percent",
  "quota.postTurnReadMinutes": "minutes",
  "quota.usageCacheMinutes": "minutes",
  "retention.quotaDays": "days",
  "retention.attachmentDays": "days",
  "retention.changeTurns": "turns",
  "retention.worldEvents": "entries",
  "retention.sweepHours": "hours",
  "limits.attachmentTotalGb": "gb",
  "limits.attachmentLocalMb": "mb",
  "limits.attachmentRemoteMb": "mb",
  "limits.attachmentsPerMessage": "files",
  "limits.artifactMb": "mb",
  "limits.previewMb": "mb",
  "limits.previewKb": "kb",
  "limits.downloadMb": "mb",
  "limits.toolOutputKb": "kb",
  "history.searchSeconds": "seconds",
  "git.timeoutSeconds": "seconds",
  "git.longTimeoutSeconds": "seconds",
  "git.maxChangedFiles": "files",
  "remote.phoneSessionHours": "hours",
  "remote.desktopSessionHours": "hours",
  "remote.pairingMinutes": "minutes",
  "remote.keepAliveSeconds": "seconds",
  "remote.previewMinutes": "minutes",
  "runtime.idleSeconds": "seconds",
  "runtime.steerAckSeconds": "seconds",
  "runtime.cliStatusCacheMinutes": "minutes",
  "dev.logFileMb": "mb",
  "dev.logFiles": "copies",
  "appearance.moodHours": "clock",
  "ui.hoverDelay": "ms",
  "chat.pasteLines": "lines",
  "chat.historySize": "entries",
  "chat.autoLoadMb": "mb",
  "diff.contextLines": "lines",
  "sound.minGapSeconds": "seconds",
  "sound.volume": "percent",
  "sound.ambientVolume": "percent",
};

/** What an empty value means. */
export const SETTING_NONES: Readonly<Record<string, SettingNone>> = {
  "btw.model": "main",
  "btw.effort": "main",
  "agy.predictionModel": "builtin",
  "cli.configDir": "location",
  "git.worktreeDir": "dataFolder",
  "newProject.worktreeBase": "branch",
  "newProject.maxRunning": "unlimited",
  "newProject.instructions": "empty",
  "review.prompt": "builtinText",
  "collab.maxTurnsPerMinute": "unlimited",
  "collab.longChainTurns": "off",
  "quota.postTurnReadMinutes": "off",
  "retention.quotaDays": "forever",
  "retention.attachmentDays": "forever",
  "retention.changeTurns": "forever",
  "chat.pasteLines": "off",
  "chat.autoLoadMb": "off",
};

/** Switches that say what they cost before they are turned on. */
export const SETTING_CONFIRM: Readonly<Record<string, { title: TranslationKey; body: TranslationKey; action: TranslationKey }>> = {
  "runtime.memorySaver": { title: "setting.runtime.memorySaver.confirm.title", body: "setting.runtime.memorySaver.confirm.body", action: "setting.runtime.memorySaver.confirm.action" },
};

/** A row that only makes sense next to one value of another setting. */
export const SETTING_SHOWN_WHEN: Readonly<Record<string, { key: string; value: SettingValue }>> = {
  "open.editorCommand": { key: "open.editor", value: "custom" },
  "open.terminalCommand": { key: "open.terminal", value: "custom" },
  "runtime.idleSeconds": { key: "runtime.memorySaver", value: true },
};
