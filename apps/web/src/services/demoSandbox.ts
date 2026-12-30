import { createDemoReview, demoRewindSupport } from "./demo/review";
import { createDemoChains } from "./demo/chains";
import { isWakeDebounceSeconds } from "./projectPatch";
/**
 * Rich interactive local sandbox: active when neither the Tauri daemon nor a Companion responds,
 * so the whole Guildhouse is playable in the browser. Nothing leaves the page.
 */
import {
  COIN_MINT_ASSET_ID,
  MAX_ARTIFACT_MENTIONS,
  MAX_ATTRIBUTED_BLOCKS,
  MAX_ATTRIBUTED_BLOCK_BYTES,
  MAX_ATTRIBUTED_TOTAL_BYTES,
  MAX_CHECK_WORKSPACE_PATHS,
  MAX_INLINE_HTML_BYTES,
} from "@acr/shared-types";
import type {
  ApprovalModeEffect,
  ArtifactMention,
  AttributedContextBlock,
  BuildEditRequest,
  BuildUndoEntry,
  CampusLayoutExport,
  ChatMessageRefs,
  DerivedAnimationState,
  HarnessHealth,
  HostPathCompletionEntry,
  OperationAdmissionAck,
  QueuedPrompt,
  FileMention,
  FileSource,
  SetupState,
  OperationAdmissionRequest,
  ProjectId,
  PromptAttachment,
  ProjectPod,
  SeatId,
  SeatInstance,
  SeatRuntimeSnapshot,
  ThreadScope,
  UpdateCheckResult,
  UpdateProjectRequest,
  ArtifactVersion,
  WhiteboardArtifact,
  WorkspaceFileView,
} from "@acr/shared-types";

import { APP_INFO } from "../app/appInfo";
import { readDemoArtifact } from "./demo/demoArtifactContent";
import { daemonTreatDetail } from "../features/activity/activityUtils";
import { buildLocalPathSuggestions } from "../features/shared/localPathSuggestions";
import type { Locale, TranslationKey } from "../i18n";
import { parkedCli, projectCoordinator } from "../stores/selectors";
import { translate, translateCurrent, useLocaleStore } from "../i18n";
import { pushToast } from "../ui";
import { humanMessage, systemMessage } from "./chatFactory";
import { messageRefs } from "./messageRefs";
import { DemoBtw } from "./demo/btw";
import { DemoDevLog } from "./demo/devLog";
import { DemoQuotaResets } from "./demo/quotaResets";
import { applyDemoSettingsPatch, DEMO_SETTING_SPECS } from "./demo/settingSpecs";
import { DEMO_PREDICTION_MS, demoPredictionCapabilities } from "./demo/predictions";
import { queryDemoActivity, recordDemoActivity, type RecordDemoActivityInput } from "./demo/activity";
import {
  createDemoTask,
  deleteDemoTask,
  demoTreatNoticePostId,
  demoWhiteboard,
  postDemoTreatNotice,
  postDemoWhiteboard,
  retractDemoNotice,
  sendDemoTasksToOwners,
  transitionDemoTask,
  updateDemoTask,
} from "./demo/boards";
import { applyDemoBuildEdit } from "./demo/buildEdits";
import { layoutImportDiff } from "../features/build-mode/layoutDiff";
import { projectBuildEdit } from "./buildProjection";
import type { DemoPurchase } from "./demo/coins";
import {
  accrueDemoMint,
  collectDemoMint,
  demoCoinState,
  demoMintRates,
  giveDemoTreat,
  refundDemoPurchase,
  settleDemoFurniture,
  undoDemoTreat,
} from "./demo/coins";
import { DEMO_EPOCH, POD_CORE, SEAT_ARCHIVIST, SEAT_GEMINI, SEAT_GPT, MINUTE_MS, isoAgo, nowIso, pseudoSha256 } from "./demo/constants";
import { requireSeat, wakeSeatIfSleeping, type SandboxContext } from "./demo/context";
import { demoChatHistoryAround, searchDemoHistory } from "./demo/search";
import { createDemoAttachments, demoAttachmentSupport } from "./demo/attachments";
import { saveBlob } from "./downloadLink";
import { createDemoHistory } from "./demo/history";
import { createDemoSeatManagement, requireManagedDemoSeat } from "./demo/management";
import { acceptDemoProjectSettingsChange, createDemoPod, inspectDemoProjectTrust, relocateDemoSeat, retireDemoSeat, setDemoProjectTrust, updateDemoProject, shelveDemoProject } from "./demo/podEdits";
import { startDemoOperation, completeDemoCommand, decideDemoApproval, invokeDemoCommand } from "./demo/operations";
import { createDemoActions } from "./demo/actions";
import { emitDesktopNoticeClicked } from "./noticeEvents";
import { DemoScheduler } from "./demo/scheduler";
import { toFullPayloadView } from "./demo/seedApprovals";
import { cloneOut, createDemoWorld, relocalizeDemoWorld, syncProjectWorkspaces, type DemoWorld } from "./demo/world";
import { ClientEventEmitter } from "./emitter";
import { artifactLimitBytes, attachmentLimits } from "./fileLimits";
import { DaemonClientError, toDaemonClientError, unsupported } from "./errors";
import { hasDesktopProjectChanges } from "./projectPatch";
import { randomId } from "./requestId";
import { findApproval, patchPod, patchRuntime, patchSeat } from "./snapshotPatch";
import { podThreadKey, seatThreadKey, threadKeyForTarget } from "./threadKeys";
import type { DaemonClient, TransportCapabilities } from "./types";
import { detectExternalHtmlUrls, isArtifactMentionList } from "./wireGuards";

const LATENCY_MS = typeof window === "undefined" ? 0 : 120;
/** Demo stand-in for the daemon's periodic Mint flush. */
const COIN_FLUSH_MS = 15_000;
const PAIRING_TTL_SECS = 300;
const MIN_PASSPHRASE_LENGTH = 6;

/** The sandbox simulates every surface locally (clearly badged "Demo Sandbox" in the UI). */
const DEMO_CAPABILITIES: Readonly<TransportCapabilities> = Object.freeze({
  interruptTurn: true,
  agentChains: true,
  projectActions: true,
  projectApprovalMode: true,
  projectActionEdits: true,
  seatRestore: true,
  seatLifecycle: true,
  seatModel: true,
  promptQueue: true,
  fileMentions: true,
  seatRewind: true,
  diffReview: true,
  podCreation: true,
  chatHistory: true,
  historySearch: true,
  promptAttachments: true,
  promptDropPaths: false,
  directoryCompletion: true,
  seatRelocation: true,
  whiteboardTaskTransition: true,
  companionAdmin: true,
  deviceRevocation: true,
  liveEvents: true,
  commandCompletion: true,
  buildEdit: true,
  compoundUndo: true,
  podSettings: true,
  projectEdit: true,
  projectRepoPathEdit: true,
  workspaceTrust: true,  acceptProjectSettingsChange: true,
  harnessHealth: true,
  setupState: true,
  repositoryInspection: true,
  projectWorktrees: true,
  seatPersona: true,
  folderPicker: false,
  artifactPreview: true,
  workspaceFileRead: true,
  workspacePathActions: false,
  inlineHtmlProtocol: false,
  usageQuery: true,
  turnHistory: true,
  approvalHistory: true,
  quotaHistory: true,
  providerUsage: true,
  desktopNotifications: true,
  interfaceScale: false,
  appUpdates: true,
  windowFullscreen: false,
  keepAwake: false,
  turnTranscript: true,
  seatBriefing: true,
  diagnostics: true,
  approvalModeOutcome: true,
  desktopAuthority: true,
  settingsEdit: true,
  harnessSignIn: true,
  harnessExecutablePath: false,
  btwQuestion: true,
  devLog: true,
  quotaResets: true,
  artifactPinning: true,
  runtimeDetail: "full",
});

const AMBIENT_INTERVAL_MS = 9000;
const AMBIENT_KEYS: readonly TranslationKey[] = ["demo.ambient.1", "demo.ambient.2", "demo.ambient.3", "demo.ambient.4"];

/** Animation a seat settles into once nothing is running. */
function restingAnimation(runtime: SeatRuntimeSnapshot): DerivedAnimationState {
  if (runtime.pendingApprovals.length > 0) return "awaiting_approval";
  return runtime.transport === "connected" ? "ready_hot" : "idle_sleeping";
}

/** The demo stands in for the daemon, so what it rejects with reads as the daemon's own message. */
function asDaemonSide(client: DaemonClient): DaemonClient {
  const daemonSide = (error: unknown): DaemonClientError => {
    const typed = toDaemonClientError(error);
    return typed.fromDaemon ? typed : new DaemonClientError(typed.code, typed.message, true);
  };
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args);
        return result instanceof Promise ? result.catch((error: unknown) => Promise.reject(daemonSide(error))) : result;
      };
    },
  });
}

/** Async wrapper with a touch of latency; sync throws become typed rejections. */
function respond<T>(task: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    setTimeout(() => {
      try {
        resolve(cloneOut(task()));
      } catch (error) {
        reject(toDaemonClientError(error));
      }
    }, LATENCY_MS);
  });
}

function demoApprovalModeEffects(harness: HarnessHealth["harness"]): NonNullable<HarnessHealth["approvalModeEffects"]> {
  const all: ApprovalModeEffect["asksFor"] = ["edit", "command", "network", "outside_workspace"];
  const escalation: ApprovalModeEffect["asksFor"] = ["network", "outside_workspace"];
  const workspace: ApprovalModeEffect["sandbox"] = harness === "codex" ? "workspace" : "cli_default";
  const network = harness === "claude_code";
  return {
    manual: { asksFor: all, sandbox: workspace, network, reviewer: "user" },
    auto_workspace: { asksFor: harness === "codex" ? escalation : all.slice(1), sandbox: workspace, network, reviewer: "user" },
    smart: { asksFor: harness === "codex" ? escalation : all, sandbox: workspace, network, reviewer: "cli" },
    full_control: { asksFor: [], sandbox: "none", network: true, reviewer: "user" },
  };
}

const DEMO_MODEL_OPTIONS = {
  codex: [
    ["gpt-5.5-codex", "GPT-5.5 Codex", ["low", "medium", "high", "xhigh"], "medium"],
    ["gpt-5.5-codex-mini", "GPT-5.5 Codex Mini", ["low", "medium", "high"], "medium"],
  ],
  claude_code: [
    ["opus", "Claude Opus", ["low", "medium", "high", "xhigh", "max"], "high"],
    ["sonnet", "Claude Sonnet", ["low", "medium", "high", "xhigh"], "medium"],
    ["haiku", "Claude Haiku", ["low", "medium", "high"], "medium"],
  ],
  acp: [
    ["gemini-3.1-pro", "Gemini 3.1 Pro", ["low", "medium", "high"], "high"],
    ["gemini-3-flash", "Gemini 3 Flash", ["minimal", "low", "medium", "high"], "medium"],
  ],
  grok: [
    ["grok-4.7", "Grok 4.7", ["medium", "high", "xhigh"], "high"],
    ["grok-4.7-build-fast", "Grok 4.7 Build Fast", ["medium", "high"], "medium"],
  ],
} as const;

function demoModels(harness: keyof typeof DEMO_MODEL_OPTIONS): HarnessHealth["models"] {
  return DEMO_MODEL_OPTIONS[harness].map(([id, label, efforts, defaultEffort], index) => ({
    id, label, efforts: [...efforts], defaultEffort, isDefault: index === 0,
    description: null, inputs: harness === "acp" ? ["text", "image", "pdf"] : ["text", "image"],
    smartApproval: { available: true, reason: null },
  }));
}

const DEMO_FILES = ["README.md", "src", "src/main.ts", "src/config.ts", "docs", "docs/architecture.md", "tests", "tests/smoke.test.ts", "src/chat.ts", "src/composer.ts", "docs/setup.md", "docs/preview.png"];

const MAX_DEMO_GENERATED_ARTIFACT_BYTES = 2 * 1024 * 1024;
const DEFAULT_DEMO_WORKSPACE_FILE_BYTES = 512 * 1024;
const MAX_DEMO_WORKSPACE_FILE_BYTES = 5 * 1024 * 1024;
const DEMO_1X1_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/D1sAAAAASUVORK5CYII=";

interface DemoWorkspaceEntry {
  mimeType: string;
  binary: boolean;
  text?: string;
  base64?: string;
}

const DEMO_WORKSPACE_FILES: ReadonlyMap<string, DemoWorkspaceEntry> = new Map([
  [
    "README.md",
    {
      mimeType: "text/markdown",
      binary: false,
      text: "# Agent Connect! Re: Code\n\nGuildhouse sandbox repository.\n\nSee `docs/architecture.md` and `src/main.ts:1` for entrypoints.\n",
    },
  ],
  [
    "src/main.ts",
    {
      mimeType: "text/typescript",
      binary: false,
      text: [
        "import { loadGuildConfig } from \"./config\";",
        "import { createChatRouter } from \"./chat\";",
        "",
        "export async function bootstrapGuild(): Promise<void> {",
        "  const config = loadGuildConfig();",
        "  const router = createChatRouter(config);",
        "  await router.start();",
        "}",
      ].join("\n"),
    },
  ],
  [
    "src/config.ts",
    {
      mimeType: "text/typescript",
      binary: false,
      text: [
        "export interface GuildConfig {",
        "  maxConcurrentTurns: number;",
        "  workspaceTrustRequired: boolean;",
        "}",
        "",
        "export function loadGuildConfig(): GuildConfig {",
        "  return { maxConcurrentTurns: 3, workspaceTrustRequired: true };",
        "}",
      ].join("\n"),
    },
  ],
  [
    "src/chat.ts",
    {
      mimeType: "text/typescript",
      binary: false,
      text: [
        "import type { GuildConfig } from \"./config\";",
        "",
        "export function createChatRouter(config: GuildConfig) {",
        "  return {",
        "    start: async () => {",
        "      return config.maxConcurrentTurns;",
        "    },",
        "  };",
        "}",
      ].join("\n"),
    },
  ],
  [
    "src/composer.ts",
    {
      mimeType: "text/typescript",
      binary: false,
      text: [
        "export interface ComposerDraft {",
        "  text: string;",
        "  mentions: string[];",
        "}",
        "",
        "export function isDraftEmpty(draft: ComposerDraft): boolean {",
        "  return draft.text.trim().length === 0 && draft.mentions.length === 0;",
        "}",
      ].join("\n"),
    },
  ],
  [
    "docs/architecture.md",
    {
      mimeType: "text/markdown",
      binary: false,
      text: "# Guildhouse Architecture\n\n- Three.js Guildhouse campus canvas stays full-screen underneath.\n- Overlaid N-column Guild Workbench hosts agent chats, files, and artifacts.\n",
    },
  ],
  [
    "docs/setup.md",
    {
      mimeType: "text/markdown",
      binary: false,
      text: "# Local Setup\n\nRun `pnpm install` and `pnpm --filter @acr/web dev` to launch the local sandbox.\n",
    },
  ],
  [
    "tests/smoke.test.ts",
    {
      mimeType: "text/typescript",
      binary: false,
      text: [
        "import { loadGuildConfig } from \"../src/config\";",
        "",
        "export function runSmokeTest(): boolean {",
        "  return loadGuildConfig().workspaceTrustRequired === true;",
        "}",
      ].join("\n"),
    },
  ],
  [
    "docs/preview.png",
    {
      mimeType: "image/png",
      binary: true,
      base64: DEMO_1X1_PNG_BASE64,
    },
  ],
]);

const DEMO_WORKSPACE_DIRS: ReadonlySet<string> = (() => {
  const dirs = new Set<string>();
  for (const relPath of DEMO_WORKSPACE_FILES.keys()) {
    let slash = relPath.indexOf("/");
    while (slash > 0) {
      dirs.add(relPath.slice(0, slash));
      slash = relPath.indexOf("/", slash + 1);
    }
  }
  return dirs;
})();

function normalizeDemoRelPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes(":") || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    return null;
  }
  const normalized = trimmed.replace(/\\/g, "/");
  const segments: string[] = [];
  for (const part of normalized.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return null;
    segments.push(part);
  }
  return segments.length > 0 ? segments.join("/") : null;
}

function inferDemoMimeType(filename: string, explicitMime?: string): string {
  const cleaned = explicitMime?.trim();
  if (cleaned) return cleaned;
  const dot = filename.lastIndexOf(".");
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : "";
  switch (ext) {
    case "html":
    case "htm":
      return "text/html";
    case "svg":
      return "image/svg+xml";
    case "md":
    case "markdown":
      return "text/markdown";
    case "json":
      return "application/json";
    case "css":
      return "text/css";
    case "js":
    case "mjs":
      return "text/javascript";
    case "ts":
    case "tsx":
      return "text/typescript";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "pdf":
      return "application/pdf";
    default:
      return "text/plain";
  }
}

function sliceUtf8ToMaxBytes(text: string, maxBytes: number): { text: string; truncated: boolean; byteSize: number } {
  const encoded = UTF8_ENCODER.encode(text);
  if (encoded.length <= maxBytes) {
    return { text, truncated: false, byteSize: encoded.length };
  }
  let cut = maxBytes;
  // Back off continuation bytes (10xxxxxx) so we never split a multi-byte UTF-8 sequence.
  while (cut > 0 && ((encoded[cut] ?? 0) & 0xc0) === 0x80) {
    cut -= 1;
  }
  return {
    text: new TextDecoder().decode(encoded.subarray(0, cut)),
    truncated: true,
    byteSize: encoded.length,
  };
}

function validateDemoMentions(mentions: readonly FileMention[]): void {
  if (mentions.length > 50 || mentions.some(({ path }) => !DEMO_FILES.includes(path))) {
    throw new DaemonClientError("INVALID_INPUT", "Expected existing relative workspace paths");
  }
}

const UTF8_ENCODER = new TextEncoder();

function validateDemoArtifactMentions(
  world: DemoWorld,
  projectId: ProjectId,
  artifactMentions: readonly ArtifactMention[],
): AttributedContextBlock[] {
  if (artifactMentions.length === 0) return [];
  if (!isArtifactMentionList(artifactMentions)) {
    throw new DaemonClientError(
      "INVALID_INPUT",
      `artifactMentions must contain up to ${MAX_ARTIFACT_MENTIONS} valid artifact references`,
    );
  }
  const projectArtifacts = new Map<string, WhiteboardArtifact>(
    (world.whiteboards[projectId]?.artifacts ?? []).map((item) => [item.artifactId, item]),
  );
  const seen = new Set<string>();
  const resolvedBlocks: AttributedContextBlock[] = [];
  for (const { artifactId } of artifactMentions) {
    if (seen.has(artifactId)) continue;
    seen.add(artifactId);
    const artifact = projectArtifacts.get(artifactId);
    if (artifact) {
      resolvedBlocks.push({
        sourceKind: "artifact_mention",
        sourceLabel: artifact.title,
        content: JSON.stringify({
          artifactId: artifact.artifactId,
          title: artifact.title,
          relPath: artifact.sourceRelPath,
          mimeType: artifact.mimeType,
          byteSize: artifact.byteSize,
          readViaTool: "board_read_artifact",
        }),
      });
      continue;
    }
    const belongsElsewhere = Object.entries(world.whiteboards).some(
      ([otherProjectId, board]) =>
        otherProjectId !== projectId && board.artifacts.some((item) => item.artifactId === artifactId),
    );
    if (belongsElsewhere) {
      throw new DaemonClientError("CROSS_PROJECT_DENIED", `Artifact \`${artifactId}\` belongs to another project`);
    }
    throw new DaemonClientError("NOT_FOUND", `Artifact \`${artifactId}\` not found in target project`);
  }
  return resolvedBlocks;
}

function validateDemoAttributedContext(blocks: readonly AttributedContextBlock[]): void {
  if (blocks.length > MAX_ATTRIBUTED_BLOCKS) {
    throw new DaemonClientError(
      "INVALID_INPUT",
      `attributedContext exceeds maximum of ${MAX_ATTRIBUTED_BLOCKS} blocks`,
    );
  }
  let totalBytes = 0;
  for (const block of blocks) {
    const bytes =
      UTF8_ENCODER.encode(block.sourceKind).length +
      UTF8_ENCODER.encode(block.sourceLabel).length +
      UTF8_ENCODER.encode(block.content).length;
    if (bytes > MAX_ATTRIBUTED_BLOCK_BYTES) {
      throw new DaemonClientError(
        "INVALID_INPUT",
        `attributedContext block exceeds ${MAX_ATTRIBUTED_BLOCK_BYTES} bytes`,
      );
    }
    totalBytes += bytes;
    if (totalBytes > MAX_ATTRIBUTED_TOTAL_BYTES) {
      throw new DaemonClientError(
        "INVALID_INPUT",
        `attributedContext exceeds total budget of ${MAX_ATTRIBUTED_TOTAL_BYTES} bytes`,
      );
    }
  }
}

function demoHarnessHealth(): HarnessHealth[] {
  const checkedAt = nowIso();
  const harnesses = [
    ["codex", "Codex", "0.180.0-alpha.5.1", "ChatGPT Pro"],
    ["claude_code", "Claude Code", "2.1.346", "Claude Max"],
    ["acp", "Antigravity (agy)", "1.6.3", "Google AI Pro"],
    ["grok", "Grok (grok)", "1.0.116", "SuperGrok"],
  ] as const;
  return harnesses.map(([harness, displayName, version, accountLabel]) => ({
    harness, displayName, version, testedVersion: version, minimumVersion: version,
    smartApproval: { available: true, reason: null }, approvalModeEffects: demoApprovalModeEffects(harness),
    projectFilesIsolated: harness !== "acp", windowsSandbox: harness === "codex" ? "missing" : "not_applicable",
    displayPath: null, state: "ready", auth: "signed_in", accountLabel, checkedAt,
    // Grok approvals stay off until its config opts in, so the demo shows that advisory.
    reasonCode: harness === "grok" ? "GROK_PERMISSION_APPROVALS_DISABLED" : null,
    quota: harness === "acp"
      ? [
          { label: "gemini-weekly", usedPercent: 83, windowMinutes: 10080, resetsAt: null },
          { label: "gemini-5h", usedPercent: 7, windowMinutes: 300, resetsAt: null },
          { label: "3p-weekly", usedPercent: 0, windowMinutes: 10080, resetsAt: null },
          { label: "3p-5h", usedPercent: 0, windowMinutes: 300, resetsAt: null },
        ]
      : harness === "grok"
        ? []
      : harness === "claude_code"
        ? [
            { label: "five_hour", usedPercent: 18, windowMinutes: 300, resetsAt: null },
            { label: "seven_day", usedPercent: 42, windowMinutes: 10080, resetsAt: null },
          ]
        : [
            { label: "primary", usedPercent: 24, windowMinutes: 300, resetsAt: null },
            { label: "secondary", usedPercent: 61, windowMinutes: 10080, resetsAt: null },
          ],
    models: demoModels(harness).map((model) => ({ ...model, attachmentSupport: demoAttachmentSupport(harness) })),
    attachmentSupport: demoAttachmentSupport(harness), modelChange: harness === "acp" ? "new_session" : "next_turn",
  }));
}

export function createDemoSandboxClient(options: { harnessHealth?: readonly HarnessHealth[]; companionPreview?: "read" | "write" } = {}): DaemonClient {
  let setup: SetupState = { completedAt: null, lastStep: null };
  const health = options.harnessHealth ? [...options.harnessHealth] : demoHarnessHealth();
  const world = createDemoWorld();
  const preview = options.companionPreview;
  const capabilities = preview === undefined ? DEMO_CAPABILITIES : {
    ...DEMO_CAPABILITIES,
    projectApprovalMode: preview === "write",
    projectActionEdits: false,
    seatLifecycle: false,
    seatModel: preview === "write",
    seatRewind: false,
    workspaceFileRead: false,
  };
  const generatedArtifacts = new Map<string, { projectId: ProjectId; mime: string; bytes: Uint8Array }>();
  const findArtifact = (projectId: ProjectId, artifactId: string): WhiteboardArtifact | undefined =>
    world.whiteboards[projectId]?.artifacts.find((item) => item.artifactId === artifactId);
  const customPersonaTombstones = new Set<string>();
  const checkQuestWrite = (desktopOnly = false): void => {
    if (preview === "read" || (desktopOnly && preview === "write")) {
      throw new DaemonClientError("FORBIDDEN", translateCurrent("demo.quests.writeRequired"));
    }
  };
  const withSmartAvailability = (seat: SeatInstance): SeatInstance => {
    const provider = health.find((item) => item.harness === seat.harness);
    const smartApproval = provider?.models.find((model) => model.id === seat.modelSlug)?.smartApproval ??
      provider?.smartApproval ?? { available: false, reason: "not_offered" };
    return { ...seat, smartApproval };
  };
  world.snapshot.seats = world.snapshot.seats.map(withSmartAvailability);
  for (const seat of world.snapshot.seats) {
    world.snapshot = patchRuntime(world.snapshot, seat.seatId, (runtime) => ({
      ...runtime,
      rewind: runtime.binding === "unbound" ? null : demoRewindSupport(seat.harness),
      modelChange: health.find(({ harness }) => harness === seat.harness)?.modelChange ?? "next_turn",
      promptOptions: {
        steer: { supported: !!runtime.activeOperation, files: !!runtime.activeOperation && seat.harness !== "claude_code" },
        attachments: demoAttachmentSupport(seat.harness),
      },
    }));
  }
  const history = createDemoHistory(world);
  const review = createDemoReview(world, history, { emit: (event) => emitter.emit(event) },
    (seatId) => Boolean(findRuntime(seatId)?.activeOperation || listForSeat(seatId).length));
  const management = createDemoSeatManagement(world, withSmartAvailability);
  const foundingRequests = new Map<string, { draft: string; projectId: string }>();
  const foundedPods = new Set<string>();
  const emitter = new ClientEventEmitter();
  const chains = createDemoChains(world, emitter);
  const steeredOperations = new Map<string, string[]>();
  const settleOperation = (operationId: string, completed: boolean) => {
    actions.settleOperation(operationId, completed);
    steeredOperations.get(operationId)?.forEach((id) => actions.settleOperation(id, completed));
    steeredOperations.delete(operationId);
  };
  const scheduler = new DemoScheduler(world, emitter, () => {
    // Credit the old minting rates up to this change before the new ones take over.
    accrueDemoMint(world.coins, world.snapshot);
    queueMicrotask(reconcileQueue);
  },
    (operationId) => settleOperation(operationId, true));
  const ctx: SandboxContext = { world, scheduler, emitter };
  let ambientTimer: ReturnType<typeof setInterval> | null = null;
  let coinTimer: ReturnType<typeof setInterval> | null = null;
  let ambientTick = 0;
  let settingsChangedAgain = false;
  const btw = new DemoBtw(emitter, () => world.snapshot.daemonEpoch);
  const quotaResets = new DemoQuotaResets();
  const devLog = new DemoDevLog();
  const cliEnv = new Map<string, string[]>();

  // Blocked agents get no bubble, as in the app: the seal over them and the "Blocked" state say it.
  const emitSeedHints = (locale: Locale): void => {
    const geminiRt = world.snapshot.runtimes.find((r) => r.seatId === SEAT_GEMINI);
    if (geminiRt?.activeOperation?.opId === "op-gemini-18") {
      scheduler.setHint(SEAT_GEMINI, { text: translate(locale, "demo.hint.gemini"), toolLabel: "apply_patch" });
    }
  };

  const unsubscribeLocale = useLocaleStore.subscribe((state, previous) => {
    if (state.locale === previous.locale) return;
    relocalizeDemoWorld(world, state.locale);
    scheduler.emitSnapshot();
    for (const board of Object.values(world.whiteboards)) {
      emitter.emit({ kind: "whiteboard", snapshot: cloneOut(board) });
    }
    for (const [threadKey, entries] of Object.entries(world.chat)) {
      for (const entry of entries) {
        if (entry.id.startsWith("seed-chat-")) {
          emitter.emit({ kind: "chat_upsert", threadKey, entry: cloneOut(entry) });
        }
      }
    }
    for (const entry of world.activity) {
      if (entry.id.startsWith("seed-act-")) {
        emitter.emit({ kind: "activity_logged", entry: cloneOut(entry), silent: true });
      }
    }
    emitSeedHints(state.locale);
  });

  /** Pushes the coin snapshot to the UI and returns it (the daemon fires `coins_updated` on every change). */
  const emitCoins = () => {
    const state = demoCoinState(world.coins, world.snapshot);
    emitter.emit({ kind: "coins_updated", daemonEpoch: DEMO_EPOCH, state: cloneOut(state) });
    return state;
  };
  let lastMintRate = -1;
  let lastCoinFlushMs = 0;
  /**
   * Like the daemon's 1 s ticker: accrue every tick (and whenever the room's work changes, see the
   * scheduler hook), but only re-send when the minting rate changes, and on a periodic flush.
   */
  const tickCoins = (): void => {
    const now = Date.now();
    accrueDemoMint(world.coins, world.snapshot, now);
    const rate = [...demoMintRates(world.snapshot).values()].reduce((sum, value) => sum + value, 0);
    if (rate === lastMintRate && now - lastCoinFlushMs < COIN_FLUSH_MS) return;
    lastMintRate = rate;
    lastCoinFlushMs = now;
    emitCoins();
  };

  const logActivity = (input: RecordDemoActivityInput): void => {
    const { next } = recordDemoActivity(world.activity, emitter, input, world.settings.activityRetention);
    world.activity = next;
  };

  /**
   * Applies a room change and settles its furniture together, all or nothing: when the coins fall short
   * (or the Mint would go) the room is put back and the tray keeps its split.
   */
  const commitSettledBuild = (apply: () => BuildUndoEntry, maxCoins?: number): BuildUndoEntry => {
    const before = world.snapshot;
    const applied = apply();
    let purchase: DemoPurchase;
    try {
      const settled = settleDemoFurniture(world.coins, before, world.snapshot, world.settings.creativeUnlockAll, Date.now(), maxCoins);
      world.snapshot = settled.snapshot;
      purchase = settled.purchase;
    } catch (error) {
      world.snapshot = before;
      world.undoOrphanedSnapshots.delete(applied.undoId);
      throw error;
    }
    const undo = purchase.coins > 0 ? { ...applied, coinsSpent: purchase.coins } : applied;
    if (purchase.assets.length > 0) world.coins.purchases.set(undo.undoId, purchase);
    world.undoStack.push(undo);
    scheduler.emitSnapshot();
    emitCoins();
    return undo;
  };

  /** One transaction for a whole layout, like `import_campus_layout`: one undo entry, nothing applied on a refusal. */
  const importDemoLayout = (layout: CampusLayoutExport): BuildUndoEntry => {
    if (layout.schemaVersion !== 1) throw new DaemonClientError("INVALID_INPUT", "unsupported campus layout schema version");
    if (layout.decor.filter((object) => object.assetId !== COIN_MINT_ASSET_ID).length > 256) {
      throw new DaemonClientError("INVALID_INPUT", "layout must contain at most 256 decor objects");
    }
    let next = world.snapshot;
    const inverses: BuildEditRequest[] = [];
    for (const edit of layoutImportDiff(world.snapshot, layout)) {
      const step = projectBuildEdit(next, edit);
      next = step.snapshot;
      inverses.unshift(step.undo.inverse);
    }
    world.snapshot = next;
    return {
      undoId: randomId("undo"),
      description: "Import campus layout",
      inverse: { kind: "batch", label: "Undo campus layout import", edits: inverses },
      createdAt: new Date().toISOString(),
    };
  };

  const logBuildEdit = (projectId: ProjectId | null, description: string): void => {
    const isZh = useLocaleStore.getState().locale === "zh-CN";
    logActivity({
      kind: "build_edited",
      projectId,
      seatId: null,
      title: isZh ? "调整了公会小屋布置" : "Updated Guildhouse layout",
      detail: description || null,
    });
  };

  const resolveOperationSeat = (request: OperationAdmissionRequest): SeatId | null => {
    const target = request.target;
    if (target.kind === "seat") return target.seatId;
    if (target.kind === "project_talk") {
      const coordinator = projectCoordinator(world.snapshot, target.projectId);
      return coordinator?.seatId ?? null;
    }
    return target.parentSeatId;
  };

  const buildEditProjectId = (edit: BuildEditRequest): ProjectId | null => {
    switch (edit.kind) {
      case "place_object":
        return edit.object.projectId;
      case "move_object":
        return edit.projectId ?? world.snapshot.objects.find((item) => item.id === edit.objectId)?.projectId ?? null;
      case "remove_object":
        return world.snapshot.objects.find((item) => item.id === edit.objectId)?.projectId ?? null;
      case "restore_orphaned_project":
        return edit.projectId;
      case "unassign_desk_project":
        return edit.previousProjectId ?? edit.reorphanProjectId;
      case "batch":
        return edit.edits.map(buildEditProjectId).find((id) => id !== null) ?? null;
      case "set_tile":
      case "remove_tile":
      case "set_wall":
      case "remove_wall":
        return null;
    }
  };

  const prompts = new Map<string, { record: QueuedPrompt; request: OperationAdmissionRequest; mentionText?: string }>();
  const draftFiles = createDemoAttachments((id) =>
    [...prompts.values()].some(({ record }) => record.attachments.some((file) => file.attachmentId === id)) ||
    Object.values(world.chat).some((entries) =>
      entries.some((entry) => entry.attachments?.some((file) => file.attachmentId === id))),
  () => attachmentLimits(world.settings, false));
  const readWhiteboardArtifact: DaemonClient["readWhiteboardArtifact"] = (projectId, artifactId, version) => {
    if (version !== undefined) {
      const latest = findArtifact(projectId, artifactId)?.version ?? 1;
      if (!Number.isInteger(version) || version < 1 || version > latest) {
        return Promise.reject(new DaemonClientError("NOT_FOUND", `Artifact \`${artifactId}\` has no version ${version}`));
      }
    }
    const generated = generatedArtifacts.get(artifactId);
    if (generated) {
      if (generated.projectId !== projectId) {
        return Promise.reject(new DaemonClientError("CROSS_PROJECT_DENIED", `Artifact \`${artifactId}\` belongs to another project`));
      }
      return Promise.resolve({ mime: generated.mime, bytes: generated.bytes.slice() });
    }
    return readDemoArtifact(artifactId, useLocaleStore.getState().locale);
  };
  const readFileContent: DaemonClient["readFileContent"] = async (source) => {
    if (source.kind === "attachment") return draftFiles.read(source.attachmentId);
    if (preview !== undefined) return unsupported("the demo", "Reading a file");
    if (source.kind === "artifact") return readWhiteboardArtifact(source.projectId, source.artifactId, source.version);
    const entry = DEMO_WORKSPACE_FILES.get(normalizeDemoRelPath(source.path) ?? "");
    if (!entry) throw new DaemonClientError("NOT_FOUND", `Workspace file not found: ${source.path}`);
    return {
      mime: entry.mimeType,
      bytes: entry.binary
        ? Uint8Array.from(atob(entry.base64 ?? ""), (char) => char.charCodeAt(0))
        : new TextEncoder().encode(entry.text ?? ""),
    };
  };
  const demoFileName = (source: FileSource): string => {
    if (source.kind === "attachment") return draftFiles.nameOf(source.attachmentId);
    if (source.kind === "file") return source.path.split(/[\\/]/).at(-1) || "file";
    const artifact = findArtifact(source.projectId, source.artifactId);
    return artifact?.sourceRelPath.split("/").at(-1) || artifact?.title || "artifact";
  };
  const pickPromptFiles: DaemonClient["pickPromptFiles"] = (target) => respond(() => {
    const inWorkspace = target !== null && world.snapshot.projects.some((project) => project.id === target.projectId) &&
      (target.seatId === null || world.snapshot.seats.some((seat) => seat.seatId === target.seatId && seat.projectId === target.projectId));
    const png = atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/D1sAAAAASUVORK5CYII=");
    const bytes = Uint8Array.from(png, (char) => char.charCodeAt(0));
    return {
      attachments: [draftFiles.add({ name: "reference.png", bytes })],
      mentions: inWorkspace ? [{ path: "docs/architecture.md" }] : [],
      refused: [],
    };
  });
  const admissions = new Map<string, { input: string; ack: OperationAdmissionAck; refs: ChatMessageRefs }>();
  const cancelled = new Set<string>();
  const publishedQueues = new Map<string, string>();
  const findRuntime = (seatId: SeatId) => world.snapshot.runtimes.find((runtime) => runtime.seatId === seatId);
  const hold = (seatId: SeatId): QueuedPrompt["held"] => {
    const seat = world.snapshot.seats.find((entry) => entry.seatId === seatId);
    const runtime = findRuntime(seatId);
    if (seat?.userPaused) return "stopped";
    if (seat?.userAsleep) return "asleep";
    if (runtime?.authState.kind === "rate_limited" || runtime?.authState.kind === "quota_exhausted") return "usage_limit";
    if (runtime?.pendingApprovals.length) return "approval";
    return null;
  };
  const listForSeat = (seatId: SeatId): QueuedPrompt[] => [...prompts.values()]
    .filter(({ record }) => record.seatId === seatId)
    .sort((a, b) => a.record.position - b.record.position)
    .map(({ record }, index) => ({ ...record, position: index + 1, held: hold(seatId) }));

  const publishQueue = (seatId: SeatId): void => {
    const rows = listForSeat(seatId);
    const fingerprint = JSON.stringify(rows);
    if ((publishedQueues.get(seatId) ?? "[]") === fingerprint) return;
    publishedQueues.set(seatId, fingerprint);
    emitter.emit({ kind: "prompt_queue_updated", daemonEpoch: world.snapshot.daemonEpoch, seatId, prompts: cloneOut(rows) });
  };

  const setStopped = (seatId: SeatId, stopped: boolean): void => {
    world.snapshot = patchSeat(world.snapshot, seatId, { userPaused: stopped });
    world.snapshot = patchRuntime(world.snapshot, seatId, (runtime) => ({ ...runtime, userPaused: stopped }));
  };

  const publishPrompt = (
    request: OperationAdmissionRequest,
    operationId: string,
    attachments: PromptAttachment[],
    turnId = operationId,
    delivery: "delivered" | "canceled" | "failed" = "delivered",
  ): void => {
    if (request.input.kind !== "literal_prompt") return;
    scheduler.upsertChat(threadKeyForTarget(request.target), {
      ...humanMessage(request.input.text, delivery), id: operationId, turnId, clientRequestId: request.clientRequestId, attachments,
      ...admissions.get(request.clientRequestId)?.refs,
    });
  };

  const startPrompt = (seatId: SeatId, request: OperationAdmissionRequest, operationId: string, mentionText?: string): void => {
    const seat = requireManagedDemoSeat(world, seatId);
    const attachments = draftFiles.resolve(request.attachmentIds ?? []);
    const provider = health.find((entry) => entry.harness === seat.harness);
    if (provider?.models.length && seat.modelSlug && !provider.models.some((entry) => entry.id === seat.modelSlug)) {
      emitter.emit({ kind: "harness_launch_rejected", daemonEpoch: world.snapshot.daemonEpoch, seatId,
        rejection: { code: "UNSUPPORTED_MODEL", message: "The CLI rejected model " + seat.modelSlug + "." } });
      publishPrompt(request, operationId, attachments, operationId, "failed");
      settleOperation(operationId, false);
      return;
    }
    publishPrompt(request, operationId, attachments);
    startDemoOperation(ctx, request, operationId, mentionText);
    const excerpt = request.input.kind === "literal_prompt" ? request.input.text.trim().slice(0, 72) : null;
    const locale = useLocaleStore.getState().locale;
    logActivity({
      kind: "turn_started",
      projectId: seat.projectId,
      seatId,
      title: `${seat.displayName} · ${translate(locale, "activity.kind.turn_started")}`,
      detail: excerpt,
    });
    scheduler.after(5200, () => {
      const localeNow = useLocaleStore.getState().locale;
      logActivity({
        kind: "turn_completed",
        projectId: seat.projectId,
        seatId,
        title: `${seat.displayName} · ${translate(localeNow, "activity.kind.turn_completed")}`,
        detail: excerpt,
      });
    }, seatId);
  };

  const dispatchQueued = (operationId: string): void => {
    const queued = prompts.get(operationId);
    if (!queued) return;
    prompts.delete(operationId);
    publishQueue(queued.record.seatId);
    startPrompt(queued.record.seatId, queued.request, operationId, queued.mentionText);
  };

  function reconcileQueue(): void {
    for (const seat of world.snapshot.seats) {
      const seatId = seat.seatId;
      publishQueue(seatId);
      const next = listForSeat(seatId)[0];
      if (next && seat.lifecycleState !== "retired" && !next.held && !findRuntime(seatId)?.activeOperation) {
        dispatchQueued(next.operationId);
      }
    }
  }

  const promptForEdit = (operationId: string) => {
    const queued = prompts.get(operationId);
    if (!queued && ![...admissions.values()].some(({ ack }) => ack.operationId === operationId) && !cancelled.has(operationId)) {
      throw new DaemonClientError("NOT_FOUND", "Queued prompt not found");
    }
    if (queued?.record.text === "demo: queue already sent") {
      prompts.delete(operationId);
      publishPrompt(queued.request, operationId, queued.record.attachments, findRuntime(queued.record.seatId)?.activeOperation?.opId);
      publishQueue(queued.record.seatId);
      return undefined;
    }
    return queued;
  };

  const note = (seatId: SeatId, text: string): void => scheduler.upsertChat(seatThreadKey(seatId), systemMessage(text));

  /** Every pod edit (identity, caps, collaboration, multi-seat) funnels through one validated patch. */
  const applyProjectUpdate = (request: UpdateProjectRequest): ProjectPod => {
    if (preview !== undefined && hasDesktopProjectChanges(request)) {
      throw new DaemonClientError("UNAVAILABLE_ON_REMOTE", "These project settings require the desktop app");
    }
    const previousMode = world.snapshot.projects.find((pod) => pod.id === request.projectId)?.collaborationMode;
    const pod = updateDemoProject(world, request);
    scheduler.emitSnapshot();
    if (previousMode !== undefined && pod.collaborationMode !== previousMode) {
      scheduler.upsertChat(
        podThreadKey(pod.id),
        systemMessage(translateCurrent("demo.sys.collaborationMode", { mode: translateCurrent(`collaborationMode.${pod.collaborationMode}`) })),
      );
    }
    return pod;
  };

  const admitPrompt = (request: OperationAdmissionRequest, questSeatId?: string, mentionText?: string): OperationAdmissionAck => {
    const demoPrompt = request.input.kind === "literal_prompt" ? request.input.text.trim().toLowerCase() : "";
    if (request.target.kind === "seat" && request.target.seatId === SEAT_GPT) {
      if (demoPrompt === "demo: unreadable workspace") {
        throw new DaemonClientError("WORKSPACE_UNREADABLE", "Project folder could not be read");
      }
      if (demoPrompt === "demo: launch rejected") {
        emitter.emit({ kind: "harness_launch_rejected", daemonEpoch: world.snapshot.daemonEpoch, seatId: SEAT_GPT,
          rejection: { code: "OWN_WRITER_LEASE_HELD", message: "Previous writer may still be running" } });
        return { accepted: false, deduplicated: false, clientRequestId: request.clientRequestId,
          operationId: "op-" + request.clientRequestId, rootCausalId: "root-" + request.clientRequestId,
          delivery: "started" as const, queuePosition: null, attachments: [] };
      }
    }
    const input = JSON.stringify(request);
    const prior = admissions.get(request.clientRequestId);
    if (prior) {
      if (prior.input !== input) throw new DaemonClientError("IDEMPOTENCY_CONFLICT", "Client request ID was reused");
      return { ...prior.ack, deduplicated: true };
    }
    validateDemoMentions(request.mentions ?? []);
    const seatId = resolveOperationSeat(request);
    if (questSeatId !== undefined && seatId !== questSeatId) {
      throw new DaemonClientError("CONFLICT", "Quest target changed after the run started");
    }
    if (!seatId) throw new DaemonClientError("NOT_FOUND", "Seat not found");
    const seat = requireManagedDemoSeat(world, seatId);
    const nativeTurn = request.input.kind === "registry_command" && /^(plan$|skill:|plugin:)/.test(request.input.request.commandId);
    if (!nativeTurn && request.input.kind !== "literal_prompt" && (request.artifactMentions?.length ?? 0) + (request.btwMentions?.length ?? 0) > 0) {
      throw new DaemonClientError("INVALID_INPUT", "artifactMentions and btwMentions are only supported on literal prompts");
    }
    const artifactBlocks = validateDemoArtifactMentions(world, seat.projectId, request.artifactMentions ?? []);
    const resolvedBlocks = [...artifactBlocks, ...btw.contextFor(seat.projectId, request.btwMentions ?? [])];
    if (request.input.kind === "literal_prompt") {
      validateDemoAttributedContext([...request.input.attributedContext, ...resolvedBlocks]);
    }
    if (seat.harness === "claude_code" && /^\/usage(?:\s|$)/.test(demoPrompt)) {
      throw new DaemonClientError("POLICY_DENIED", "This command runs only in the CLI's own terminal.");
    }
    const attachments = draftFiles.resolve(request.attachmentIds ?? []);
    if (!nativeTurn && request.input.kind !== "literal_prompt" && attachments.length) {
      throw new DaemonClientError("INVALID_INPUT", "Attachments require a literal prompt");
    }
    if (request.input.kind === "literal_prompt" && !request.input.text.trim() && !attachments.length) {
      throw new DaemonClientError("INVALID_INPUT", "A prompt requires text or an attachment");
    }
    const support = demoAttachmentSupport(seat.harness);
    const queued = listForSeat(seatId);
    const shouldQueue = (request.target.kind === "seat" || questSeatId !== undefined) && request.input.kind === "literal_prompt" &&
      (Boolean(findRuntime(seatId)?.activeOperation) || (!seat.userPaused && queued.length > 0) ||
        Boolean(hold(seatId) && hold(seatId) !== "stopped"));
    if (shouldQueue && queued.length >= 1024) throw new DaemonClientError("QUEUE_FULL", "The prompt queue is full");
    if (seat.userPaused) setStopped(seatId, false);
    const operationId = "op-" + request.clientRequestId;
    const ack: OperationAdmissionAck = {
      accepted: true, deduplicated: false, operationId, clientRequestId: request.clientRequestId,
      rootCausalId: "root-" + request.clientRequestId,
      delivery: shouldQueue ? "queued" : "started",
      queuePosition: shouldQueue ? (seat.userPaused ? 1 : queued.length + 1) : null,
      attachments: attachments.map((file) => ({ attachmentId: file.attachmentId,
        handedOver: support[file.kind] === "native" ? "native" : "path" })),
    };
    const artifacts = artifactBlocks.map(({ sourceLabel, content }) => ({ artifactId: (JSON.parse(content) as { artifactId: string }).artifactId, title: sourceLabel }));
    const refs = messageRefs(request, artifacts, btw.named(request.btwMentions ?? []));
    admissions.set(request.clientRequestId, { input, ack, refs });
    if (shouldQueue && request.input.kind === "literal_prompt") {
      const positions = [...prompts.values()].filter(({ record }) => record.seatId === seatId)
        .map(({ record }) => record.position);
      const position = seat.userPaused ? Math.min(0, ...positions) - 1 : Math.max(0, ...positions) + 1;
      prompts.set(operationId, { request, ...(mentionText === undefined ? {} : { mentionText }), record: { operationId, seatId, text: request.input.text,
        attachments, mentions: request.mentions ?? [], origin: "user", position,
        revision: 1, createdAt: nowIso(), held: hold(seatId), isCommand: false, attachmentsReattachable: true } });
      publishQueue(seatId);
    } else {
      startPrompt(seatId, request, operationId, mentionText);
    }
    return ack;
  };

  const stopDemoTurn = (seatId: SeatId, operationId: string): void => {
    scheduler.cancelSeat(seatId);
    for (const [threadKey, entries] of Object.entries(world.chat)) {
      const prompt = entries.find((entry) => entry.id === operationId);
      if (prompt?.kind === "message" && prompt.author === "human") {
        scheduler.upsertChat(threadKey, { ...prompt, turnStatus: "interrupted" });
        break;
      }
    }
    settleOperation(operationId, false);
    scheduler.setHint(seatId, null);
    world.snapshot = patchRuntime(world.snapshot, seatId, (runtime) => ({
      ...runtime,
      activeTaskList: null,
      activeOperation: null,
      pendingApprovals: [],
      promptOptions: null,
      derivedAnimation: restingAnimation({ ...runtime, pendingApprovals: [] }),
    }));
  };

  const actions = createDemoActions(world, emitter, admitPrompt);

  const startAmbient = (): void => {
    scheduler.after(60, () => {
      emitSeedHints(useLocaleStore.getState().locale);
    });
    coinTimer ??= setInterval(tickCoins, 1_000);
    ambientTimer ??= setInterval(() => {
      ambientTick += 1;
      const locale = useLocaleStore.getState().locale;
      for (const seat of world.snapshot.seats) {
        const runtime = world.snapshot.runtimes.find((candidate) => candidate.seatId === seat.seatId);
        if (seat.autonomyMode !== "living" || runtime?.derivedAnimation !== "ready_hot") continue;
        const key = AMBIENT_KEYS[(ambientTick + seat.seatId.length) % AMBIENT_KEYS.length] ?? null;
        scheduler.setHint(seat.seatId, key ? { text: translate(locale, key), toolLabel: null } : null);
      }
    }, AMBIENT_INTERVAL_MS);
  };

  return asDaemonSide({
    mode: "demo",
    capabilities,
    getCampusSnapshot: () =>
      respond(() => {
        syncProjectWorkspaces(world);
        return world.snapshot;
      }),
    getSeatRuntime: (seatId) => respond(() => world.snapshot.runtimes.find((runtime) => runtime.seatId === seatId) ?? null),
    listCommands: (seatId) =>
      respond(() => {
        const catalog = world.catalogs[seatId];
        if (!catalog) throw new DaemonClientError("NOT_FOUND", `No catalog for ${seatId}`);
        return catalog;
      }),
    completeCommand: (args) => respond(() => completeDemoCommand(ctx, args)),
    invokeCommand: (request) =>
      respond(() => {
        const result = invokeDemoCommand(ctx, request);
        if (result.kind === "dispatched") {
          setStopped(request.targetSeatId, false);
          scheduler.emitSnapshot();
          const seat = world.snapshot.seats.find((candidate) => candidate.seatId === request.targetSeatId);
          const seatName = seat?.displayName ?? request.targetSeatId;
          const cmdText = `/${request.commandId}${request.args ? ` ${request.args}` : ""}`;
          const isZh = useLocaleStore.getState().locale === "zh-CN";
          logActivity({
            kind: "turn_started",
            projectId: seat?.projectId ?? null,
            seatId: request.targetSeatId,
            title: isZh ? `${seatName} 执行了命令 ${cmdText}` : `${seatName} invoked ${cmdText}`,
            detail: null,
          });
          scheduler.after(
            1900,
            () => {
              const zhNow = useLocaleStore.getState().locale === "zh-CN";
              logActivity({
                kind: "turn_completed",
                projectId: seat?.projectId ?? null,
                seatId: request.targetSeatId,
                title: zhNow ? `${seatName} 完成了命令 ${cmdText}` : `${seatName} completed ${cmdText}`,
                detail: null,
              });
            },
            request.targetSeatId,
          );
        }
        return result;
      }),
    admitOperation: (request) => respond(() => admitPrompt(request)),
    getApprovalPayload: (approvalId) =>
      respond(() => {
        const approval = findApproval(world.snapshot, approvalId);
        if (!approval) {
          const decided = history.decidedApproval(approvalId);
          if (decided) return toFullPayloadView(decided);
          throw new DaemonClientError("ALREADY_DECIDED", "This request was already resolved");
        }
        return toFullPayloadView(approval);
      }),
    decideApproval: (request, previewRemote = false) =>
      respond(() => {
        const pending = findApproval(world.snapshot, request.approvalId);
        decideDemoApproval(ctx, request, previewRemote);
        if (pending) history.noteApproval(pending, request.choice);
        const seat = world.snapshot.seats.find((candidate) => candidate.seatId === (pending?.seatId ?? request.seatId));
        const choiceLabel = translateCurrent(`approvals.choice.${request.choice}`);
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "approval_resolved",
          projectId: seat?.projectId ?? null,
          seatId: pending?.seatId ?? request.seatId,
          title: isZh
            ? `已处理审批：${pending?.title ?? request.approvalId}`
            : `Resolved approval: ${pending?.title ?? request.approvalId}`,
          detail: choiceLabel,
        });
        return "delivered" as const;
      }),
    setSeatApprovalMode: (seatId, approvalMode) =>
      respond(() => {
        const seat = requireSeat(ctx, seatId);
        const pod = world.snapshot.projects.find((project) => project.id === seat.projectId);
        if (approvalMode !== "manual" && (!pod?.trusted || seat.trustProfile !== "user_trusted")) {
          throw new DaemonClientError("UNTRUSTED_WORKSPACE", "Untrusted workspaces require Manual approval mode");
        }
        world.snapshot = patchSeat(world.snapshot, seat.seatId, { approvalMode });
        scheduler.emitSnapshot();
        note(seatId, translateCurrent("demo.sys.approvalMode", { mode: translateCurrent(`approvalMode.${approvalMode}`) }));
        return { appliesFrom: "now" } as const;
      }),
    setProjectApprovalMode: (projectId, mode) => respond(() => {
      checkQuestWrite();
      const result = management.setProjectApprovalMode(projectId, mode, preview === "write");
      for (const { seatId, appliesFrom } of result.seats) {
        if (appliesFrom !== "turn_interrupted") continue;
        const running = world.snapshot.runtimes.find((runtime) => runtime.seatId === seatId)?.activeOperation;
        if (!running) continue;
        stopDemoTurn(seatId, running.opId);
        emitter.emit({
          kind: "turn_policy_interrupted",
          daemonEpoch: world.snapshot.daemonEpoch,
          seatId,
          connectionId: running.connectionId ?? "demo",
          reason: "APPROVAL_MODE_DOWNGRADED",
        });
      }
      scheduler.emitSnapshot();
      return result;
    }),
    setSeatAutonomyMode: (seatId, autonomyMode) =>
      respond(() => {
        world.snapshot = patchSeat(world.snapshot, requireSeat(ctx, seatId).seatId, { autonomyMode });
        if (autonomyMode !== "living") scheduler.setHint(seatId, null);
        scheduler.emitSnapshot();
      }),
    setSeatModel: (seatId, modelId, effort) => respond(() => {
      const seat = withSmartAvailability(management.updateSeat(seatId, { modelId, effort }));
      world.snapshot = patchSeat(world.snapshot, seatId, { smartApproval: seat.smartApproval });
      scheduler.emitSnapshot();
    }),
    pickPromptFiles,
    takeDroppedPromptFiles: () => unsupported("the demo", "Native file drop paths"),
    addPromptAttachment: (file) => respond(() => draftFiles.add(file)),
    readPromptAttachment: (id) => respond(() => draftFiles.read(id)),
    removePromptAttachment: (id) => respond(() => draftFiles.remove(id)),
    openPromptAttachment: () => unsupported("the demo", "Opening a local file"),
    searchHistory: (query) => respond(() => searchDemoHistory(world, query)),
    chatHistoryAround: (query) => respond(() => demoChatHistoryAround(world, query)),
    listQueuedPrompts: (seatId) => respond(() => {
      requireSeat(ctx, seatId);
      return listForSeat(seatId);
    }),
    updateQueuedPrompt: (edit) => respond(() => {
      const queued = promptForEdit(edit.operationId);
      if (!queued) return { outcome: "already_started" } as const;
      if (queued.record.revision !== edit.expectedRevision) throw new DaemonClientError("REVISION_CONFLICT", "The queued prompt has changed");
      const attachments = draftFiles.resolve(edit.attachmentIds);
      if ((!edit.text.trim() && !attachments.length) || edit.text.length > 65_536) {
        throw new DaemonClientError("INVALID_INPUT", "Expected prompt text or attachments within the input limits");
      }
      validateDemoMentions(edit.mentions);
      queued.record = { ...queued.record, text: edit.text, attachments, mentions: edit.mentions, revision: queued.record.revision + 1 };
      if (queued.request.input.kind === "literal_prompt") {
        queued.request = { ...queued.request, input: { ...queued.request.input, text: edit.text }, mentions: edit.mentions, attachmentIds: edit.attachmentIds };
      }
      publishQueue(queued.record.seatId);
      return { outcome: "updated" } as const;
    }),
    cancelQueuedPrompt: (operationId, expectedRevision) => respond(() => {
      const queued = promptForEdit(operationId);
      if (!queued) return { outcome: "already_started" } as const;
      if (expectedRevision !== undefined && queued.record.revision !== expectedRevision) {
        throw new DaemonClientError("REVISION_CONFLICT", "The queued prompt has changed");
      }
      prompts.delete(operationId);
      cancelled.add(operationId);
      publishPrompt(queued.request, operationId, queued.record.attachments, operationId, "canceled");
      settleOperation(operationId, false);
      publishQueue(queued.record.seatId);
      return { outcome: "cancelled" } as const;
    }),
    steerQueuedPrompt: (operationId) => respond(() => {
      const queued = promptForEdit(operationId);
      if (!queued) return { outcome: "already_started" } as const;
      const seatId = queued.record.seatId;
      if (queued.record.text === "demo: queue indeterminate") {
        throw new DaemonClientError("INDETERMINATE", translateCurrent("demo.queue.indeterminate"));
      }
      if (queued.record.isCommand && findRuntime(seatId)?.activeOperation) {
        throw new DaemonClientError(
          "COMMAND_NOT_STEERABLE",
          "Slash commands cannot be steered into a running turn and will run on the next turn",
        );
      }
      if (queued.record.attachments.length && !findRuntime(seatId)?.promptOptions?.steer.files) {
        throw new DaemonClientError("FILES_NOT_STEERABLE", "This seat cannot steer a prompt with files");
      }
      setStopped(seatId, false);
      const active = findRuntime(seatId)?.activeOperation;
      if (active) {
        prompts.delete(operationId);
        steeredOperations.set(active.opId, [...(steeredOperations.get(active.opId) ?? []), operationId]);
        publishPrompt(queued.request, operationId, queued.record.attachments, active.opId);
        publishQueue(seatId);
        scheduler.emitSnapshot();
        return { outcome: "steered" } as const;
      }
      if (hold(seatId)) {
        queued.record.position = Math.min(0, ...[...prompts.values()].filter(({ record }) => record.seatId === seatId)
          .map(({ record }) => record.position)) - 1;
        publishQueue(seatId);
        scheduler.emitSnapshot();
        return { outcome: "requeued" } as const;
      }
      dispatchQueued(operationId);
      return { outcome: "started" } as const;
    }),
    listRewindPoints: (seatId) => respond(() => review.listRewindPoints(seatId)),
    rewindSeat: (request) => respond(() => review.rewindSeat(request)),
    listTurnChanges: (query) => respond(() => review.listTurnChanges(query)),
    getTurnFileDiff: (query) => respond(() => review.getTurnFileDiff(query)),
    getWorkingTreeChanges: (query) => respond(() => review.getWorkingTreeChanges(query)),
    getWorkingTreeFileDiff: (query) => respond(() => review.getWorkingTreeFileDiff(query)),
    listGitBranches: (query) => respond(() => review.listGitBranches(query)),
    listGitCommits: (query) => respond(() => review.listGitCommits(query)),
    getGitCommitDetail: (query) => respond(() => review.getGitCommitDetail(query)),
    getGitCommitFileDiff: (query) => respond(() => review.getGitCommitFileDiff(query)),
    getDiffFileContents: (query) => respond(() => review.getDiffFileContents(query)),
    runGitAction: (request) => respond(() => review.runGitAction(request)),
    searchProjectFiles: ({ projectId, seatId, query, limit = 50 }) => respond(() => {
      if (!world.snapshot.projects.some((project) => project.id === projectId) ||
          (seatId !== undefined && requireSeat(ctx, seatId).projectId !== projectId)) {
        throw new DaemonClientError("NOT_FOUND", "Workspace not found");
      }
      const term = query.toLowerCase();
      const results = DEMO_FILES.filter((path) => path.toLowerCase().includes(term))
        .map((path) => ({ path, name: path.split("/").at(-1) ?? path,
          kind: DEMO_FILES.some((entry) => entry.startsWith(path + "/")) ? "dir" as const : "file" as const }));
      const cap = Math.min(Math.max(0, limit), 50);
      return { items: results.slice(0, cap), truncated: results.length > cap, indexing: false };
    }),
    setSeatAwake: (seatId, awake) => respond(() => {
      requireManagedDemoSeat(world, seatId);
      world.snapshot = patchSeat(world.snapshot, seatId, { userAsleep: !awake, ...(awake ? { userPaused: false } : {}) });
      if (awake) {
        setStopped(seatId, false);
        wakeSeatIfSleeping(ctx, seatId);
      } else {
        world.snapshot = patchRuntime(world.snapshot, seatId, (runtime) => ({ ...runtime, backgroundTasks: [] }));
      }
      scheduler.emitSnapshot();
    }),
    stopSeatBackgroundTasks: (seatId, connectionId, idleOnly) => respond(() => {
      requireManagedDemoSeat(world, seatId);
      const cli = parkedCli(findRuntime(seatId) ?? null);
      if (cli === null || cli.connectionId !== connectionId || (idleOnly && cli.busy)) throw new DaemonClientError("CONFLICT", "CLI session changed or busy");
      world.snapshot = patchRuntime(world.snapshot, seatId, (runtime) => ({ ...runtime, transport: "stopped", binding: "unbound", backgroundTasks: [], subagents: [], derivedAnimation: "idle_sleeping" }));
      emitter.emit({ kind: "seat_background_tasks_updated", seatId, tasks: [] });
      scheduler.emitSnapshot();
    }),
    createSeat: (draft, requestId) => respond(() => {
      const seat = management.createSeat(draft, requestId);
      actions.targetsChanged(seat.projectId);
      world.snapshot = patchSeat(world.snapshot, seat.seatId, { smartApproval: seat.smartApproval });
      scheduler.emitSnapshot();
      return seat;
    }),
    forkSeat: (request) => respond(() => {
      const seat = management.forkSeat(request);
      const sourceHistory = world.chat[request.sourceSeatId] ?? [];
      world.chat[seat.seatId] = sourceHistory
        .filter((entry) => entry.kind !== "status")
        .map((entry, idx) => ({ ...entry, id: `${seat.seatId}:fork:${idx}:${entry.id}` }));
      actions.targetsChanged(seat.projectId);
      world.snapshot = patchSeat(world.snapshot, seat.seatId, { smartApproval: seat.smartApproval });
      scheduler.emitSnapshot();
      return seat;
    }),
    updateSeat: (seatId, patch) => respond(() => {
      const seat = withSmartAvailability(management.updateSeat(seatId, patch));
      world.snapshot = patchSeat(world.snapshot, seat.seatId, { smartApproval: seat.smartApproval });
      scheduler.emitSnapshot();
      return seat;
    }),
    listRetiredSeats: (projectId) => respond(() => management.listRetiredSeats(projectId)),
    restoreSeat: (request) => respond(() => {
      const seat = withSmartAvailability(management.restoreSeat(request));
      actions.targetsChanged(seat.projectId);
      world.snapshot = patchSeat(world.snapshot, seat.seatId, { smartApproval: seat.smartApproval });
      scheduler.emitSnapshot();
      return seat;
    }),
    retireSeat: (seatId) => respond(() => {
      requireSeat(ctx, seatId);
      scheduler.cancelSeat(seatId);
      const active = findRuntime(seatId)?.activeOperation;
      if (active) settleOperation(active.opId, false);
      for (const [id, { record }] of prompts) {
        if (record.seatId === seatId) {
          prompts.delete(id);
          settleOperation(id, false);
        }
      }
      publishQueue(seatId);
      const seat = retireDemoSeat(world, seatId);
      actions.targetsChanged(seat.projectId);
      scheduler.emitSnapshot();
      return seat;
    }),
    probeHarnesses: () => respond(() => {
      emitter.emit({ kind: "harness_health_updated", daemonEpoch: world.snapshot.daemonEpoch, health: cloneOut(health) });
      return cloneOut(health);
    }),
    getSetupState: () => respond(() => ({ ...setup })),
    setSetupState: (patch) => respond(() => {
      const next = {
        completedAt: patch.completedAt === undefined ? setup.completedAt : patch.completedAt,
        lastStep: patch.lastStep === undefined ? setup.lastStep : patch.lastStep,
      };
      if (
        (next.completedAt !== null && !Number.isFinite(Date.parse(next.completedAt))) ||
        (next.lastStep !== null && !/^[A-Za-z0-9_-]{1,32}$/.test(next.lastStep))
      ) {
        throw new DaemonClientError("INVALID_INPUT", "Invalid setup state");
      }
      setup = next;
      return { ...setup };
    }),
    getHarnessSignInCommand: (harness) => respond(() => {
      switch (harness) {
        case "codex": return "codex login";
        case "claude_code": return "claude auth login";
        case "acp": return "agy acp --login";
        case "grok": return "grok login --oauth";
        case "byok": return null;
      }
    }),
    startHarnessSignIn: (harness) => respond(() => {
      const health = demoHarnessHealth();
      return { harness, status: "succeeded", authUrl: null, message: null, health: cloneOut(health) };
    }),
    cancelHarnessSignIn: () => respond(() => undefined),
    submitHarnessSignInInput: () => respond(() => undefined),
    inspectRepository: (path) => respond(() => {
      const project = world.snapshot.projects.find((item) => item.repoPath === path);
      return { isGit: !!project, branch: project ? "main" : null, dirty: false, remoteHost: null,
        displayName: path.split(/[\\/]/).filter(Boolean).at(-1) ?? "" };
    }),
    listProjectWorktrees: (projectId) => respond(() => world.snapshot.runtimes.flatMap((runtime) => {
      const seat = world.snapshot.seats.find((item) => item.seatId === runtime.seatId);
      const workspace = runtime.workspace;
      if (!seat || seat.projectId !== projectId || workspace?.kind !== "worktree") return [];
      return [{
        worktreeId: `wt-${seat.seatId}`,
        projectId,
        seatId: seat.seatId,
        seatName: seat.displayName,
        branch: workspace.branch ?? "",
        displayPath: workspace.displayPath ?? "",
        headOid: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
        dirty: true,
        contentsToken: `demo-worktree-${seat.seatId}`,
        unmergedCommits: 2,
        inUse: runtime.transport === "connected",
        missing: false,
        createdAt: runtime.updatedAt,
      }];
    })),
    pruneProjectWorktrees: (projectId) => respond(() => {
      checkQuestWrite(true);
      if (!world.snapshot.projects.some((pod) => pod.id === projectId)) {
        throw new DaemonClientError("NOT_FOUND", "Project does not exist");
      }
      const seats = new Set(world.snapshot.seats.filter((seat) => seat.projectId === projectId).map((seat) => seat.seatId));
      const skippedDirtyCount = world.snapshot.runtimes.filter((runtime) =>
        seats.has(runtime.seatId) && runtime.workspace?.kind === "worktree" && !runtime.activeOperation).length;
      return { removedCount: 0, skippedDirtyCount, errors: [] };
    }),
    shelveProjectPod: (projectId, expectedEpoch) => respond(() => {
      checkQuestWrite(true);
      if (expectedEpoch !== undefined && expectedEpoch !== world.snapshot.daemonEpoch) {
        throw new DaemonClientError("CONFLICT", "Stale daemon epoch");
      }
      const pod = shelveDemoProject(world, projectId);
      scheduler.emitSnapshot();
      return pod;
    }),
    resolveWorkspaceFullPath: (projectId, relPath, seatId) => respond(() => {
      const pod = world.snapshot.projects.find((item) => item.id === projectId);
      if (!pod) throw new DaemonClientError("NOT_FOUND", "Project does not exist");
      const seat = seatId ? world.snapshot.seats.find((item) => item.seatId === seatId) : null;
      if (seatId && (!seat || seat.projectId !== projectId)) {
        throw new DaemonClientError("NOT_FOUND", "Unknown seat in project");
      }
      const runtime = seat ? world.snapshot.runtimes.find((item) => item.seatId === seat.seatId) : null;
      const basePath = (runtime?.workspace?.displayPath?.trim() || pod.repoPath?.trim() || "").replace(/[\\/]+$/, "");
      if (!basePath) throw new DaemonClientError("NOT_FOUND", "Project has no workspace folder");
      const cleanRel = relPath.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/^\/+|\/+$/g, "");
      if (!cleanRel || cleanRel === ".") return basePath;
      if (cleanRel.split("/").some((segment) => segment === "..")) {
        throw new DaemonClientError("INVALID_INPUT", "Path escapes the workspace");
      }
      return `${basePath}/${cleanRel}`;
    }),
    openWorkspacePath: () => unsupported("Demo Sandbox", "Workspace path actions"),
    removeWorktree: (request) => respond(() => {
      const runtime = world.snapshot.runtimes.find((item) => `wt-${item.seatId}` === request.worktreeId);
      const workspace = runtime?.workspace;
      if (!runtime || workspace?.kind !== "worktree") throw new DaemonClientError("NOT_FOUND", "No such worktree");
      if (runtime.transport === "connected") throw new DaemonClientError("WRITER_LEASE_HELD", "The worktree is in use");
      if (!request.discard || request.expectedDirty !== true ||
          request.expectedContentsToken !== `demo-worktree-${runtime.seatId}` || request.expectedUnmergedCommits !== 2) {
        throw new DaemonClientError("CONFLICT", "The worktree holds work that exists nowhere else");
      }
      world.snapshot = patchRuntime(world.snapshot, runtime.seatId, (item) => ({ ...item, workspace: null }));
      scheduler.emitSnapshot();
      return { worktreeId: request.worktreeId, branch: workspace.branch ?? "", branchKept: true };
    }),
    setSeatPersona: (seatId, expectedRevision, persona) => respond(() => {
      requireManagedDemoSeat(world, seatId);
      const worn = world.snapshot.seatPersonas ?? {};
      const current = Object.hasOwn(worn, seatId) ? worn[seatId] : undefined;
      if ((current?.revision ?? 0) !== expectedRevision) throw new DaemonClientError("REVISION_CONFLICT", "The persona was changed meanwhile");
      const clean = persona === null ? null : cloneOut(persona);
      if (clean !== null && (!clean.personaId || (!clean.name.en && !clean.name.zh))) {
        throw new DaemonClientError("INVALID_PERSONA", "The persona is not valid");
      }
      if (current && JSON.stringify(current.persona) === JSON.stringify(clean)) return current;
      const record = { persona: clean, revision: expectedRevision + 1 };
      world.snapshot = { ...world.snapshot, seatPersonas: { ...worn, [seatId]: record } };
      scheduler.emitSnapshot();
      return record;
    }),
    listCustomPersonas: () => respond(() => cloneOut(world.snapshot.customPersonas ?? [])),
    saveCustomPersona: (persona, expectedRevision) => respond(() => {
      const clean = cloneOut(persona);
      if (customPersonaTombstones.has(clean.id)) {
        throw new DaemonClientError("REVISION_CONFLICT", "This custom persona was already deleted");
      }
      const list = [...(world.snapshot.customPersonas ?? [])];
      const idx = list.findIndex((item) => item.id === clean.id);
      const currentRev = idx >= 0 ? (list[idx]!.revision ?? 1) : 0;
      if (expectedRevision !== undefined && expectedRevision !== currentRev) {
        throw new DaemonClientError("REVISION_CONFLICT", "The custom persona was changed meanwhile");
      }
      const saved = { ...clean, revision: currentRev + 1 };
      if (idx >= 0) list[idx] = saved;
      else list.push(saved);
      world.snapshot = { ...world.snapshot, customPersonas: list };
      scheduler.emitSnapshot();
      return cloneOut(saved);
    }),
    deleteCustomPersona: (personaId, expectedRevision) => respond(() => {
      if (customPersonaTombstones.has(personaId)) return false;
      const before = world.snapshot.customPersonas ?? [];
      const existing = before.find((item) => item.id === personaId);
      if (!existing) {
        if (/^custom\.[a-z0-9-]{4,48}$/.test(personaId)) {
          customPersonaTombstones.add(personaId);
        }
        return false;
      }
      const currentRev = existing.revision ?? 1;
      if (expectedRevision !== undefined && expectedRevision !== currentRev) {
        throw new DaemonClientError("REVISION_CONFLICT", "The custom persona was changed before deletion");
      }
      const after = before.filter((item) => item.id !== personaId);
      customPersonaTombstones.add(personaId);
      world.snapshot = { ...world.snapshot, customPersonas: after };
      scheduler.emitSnapshot();
      return true;
    }),
    pickHostPath: () => unsupported("Demo Sandbox", "Path dialog"),
    listSeatPresets: () => respond(management.listPresets),
    createSeatPreset: (draft) => respond(() => management.savePreset(null, draft)),
    updateSeatPreset: (presetId, draft) => respond(() => management.savePreset(presetId, draft)),
    deleteSeatPreset: (presetId) => respond(() => management.deletePreset(presetId)),
    interruptTurn: ({ seatId, expectedOperationId, expectedTurnId, threadScope }) =>
      respond(() => {
        requireSeat(ctx, seatId);
        const running = world.snapshot.runtimes.find((runtime) => runtime.seatId === seatId)?.activeOperation ?? null;
        const childOf = (scope: ThreadScope | undefined): string | null => (scope?.kind === "child" ? scope.childId : null);
        if (running && childOf(threadScope) !== childOf(running.targetThread)) return { interrupted: false };
        if ((expectedOperationId && running?.opId !== expectedOperationId) || (expectedTurnId && running?.harnessTurnId !== expectedTurnId)) throw new DaemonClientError("CONFLICT", "The turn is no longer running");
        if (!running) return { interrupted: false };
        setStopped(seatId, true);
        stopDemoTurn(seatId, running.opId);
        scheduler.emitSnapshot();
        if (running) {
          note(seatId, translateCurrent("demo.sys.interrupted"));
          const seat = world.snapshot.seats.find((candidate) => candidate.seatId === seatId);
          const locale = useLocaleStore.getState().locale;
          logActivity({
            kind: "turn_completed",
            projectId: seat?.projectId ?? null,
            seatId,
            title: `${seat?.displayName ?? seatId} · ${translate(locale, "actions.run.interrupted")}`,
            detail: running.summary || null,
          });
        }
        return { interrupted: running !== null };
      }),
    setQuotaResume: (seatId, operationId, enabled) =>
      respond(() => {
        const quotaResume = world.snapshot.runtimes.find((runtime) => runtime.seatId === seatId)?.quotaResume;
        const updated = quotaResume?.operationId === operationId;
        if (updated) {
          world.snapshot = patchRuntime(world.snapshot, seatId, (runtime) => ({ ...runtime, quotaResume: { ...quotaResume, enabled } }));
          scheduler.emitSnapshot();
        }
        return { updated };
      }),
    startBtwQuestion: (seatId, request) =>
      respond(() => {
        const seat = requireSeat(ctx, seatId);
        const trimmed = request.prompt.trim();
        const attachments = draftFiles.resolve(request.attachmentIds ?? []);
        if (!trimmed && attachments.length === 0) {
          throw new DaemonClientError("INVALID_INPUT", "Side question prompt or attachments cannot both be empty");
        }
        if (seat.harness !== "codex" && seat.harness !== "claude_code" && seat.harness !== "acp" && seat.harness !== "grok") {
          throw new DaemonClientError("INVALID_INPUT", "Ephemeral /btw side questions are not supported for this harness");
        }
        return btw.start(seat, trimmed, request, attachments);
      }),
    cancelBtwQuestion: (btwId, turn) => respond(() => ({ cancelled: btw.cancel(btwId, turn) })),
    listBtws: () => respond(() => btw.list()),
    readBtw: (btwId) => respond(() => btw.read(btwId)),
    closeBtw: (btwId) => respond(() => btw.close(btwId)),
    listPromptPredictionCapabilities: () => respond(() => demoPredictionCapabilities(world.settings)),
    predictNextPrompt: async (seatId) => {
      const { harness } = requireSeat(ctx, seatId);
      await new Promise((resolve) => setTimeout(resolve, DEMO_PREDICTION_MS));
      const enabled = demoPredictionCapabilities(world.settings).some((item) => item.harness === harness && item.enabled);
      return enabled ? translateCurrent(seatId === SEAT_ARCHIVIST ? "demo.prediction.archivist" : "demo.prediction.next") : null;
    },
    setPodCollaborationMode: (projectId, collaborationMode) => respond(() => void applyProjectUpdate({ projectId, collaborationMode })),
    updateProject: (request) => respond(() => applyProjectUpdate(request)),
    acceptProjectSettingsChange: ({ projectId, expectedHash }) => respond(() => {
      const settings = world.snapshot.projects.find((pod) => pod.id === projectId)?.projectSettings;
      if (!settingsChangedAgain && projectId === POD_CORE && settings?.state === "changed" && settings.currentHash === expectedHash) {
        settingsChangedAgain = true;
        world.snapshot = patchPod(world.snapshot, projectId, { projectSettings: {
          ...settings, files: [...settings.files, ".mcp.json"], currentHash: pseudoSha256("demo-project-settings-revised"),
        } });
      }
      const updated = acceptDemoProjectSettingsChange(world, projectId, expectedHash);
      scheduler.emitSnapshot();
      return updated;
    }),
    inspectProjectTrust: (projectId) => respond(() => inspectDemoProjectTrust(world, projectId)),
    setProjectTrust: (projectId, expectedHash, trusted) =>
      respond(() => {
        if (trusted && inspectDemoProjectTrust(world, projectId).settingsHash !== expectedHash) {
          throw new DaemonClientError("STALE_TRUST_HASH", "Review workspace settings before granting trust");
        }
        const updated = setDemoProjectTrust(world, projectId, trusted);
        scheduler.emitSnapshot();
        return updated;
      }),
    completeHostPath: (prefix, mode) =>
      respond(() => {
        const seeded = [
          ...world.snapshot.projects.map((pod) => pod.repoPath).filter((value): value is string => Boolean(value)),
          "D:/Projects/agent-connect",
          "D:/Projects/guild-core",
          "D:/Projects/guild-web",
          "D:/Guild/agent-connect",
          "D:/Guild/art-and-research",
          "D:/Guild/companion-mobile",
          "C:/Projects/my-app",
          "~/Projects/agent-connect",
        ];
        const folders = buildLocalPathSuggestions(prefix, seeded, [], 6).map((path): HostPathCompletionEntry => ({ path, kind: "dir" }));
        const files = mode === "files" ? buildLocalPathSuggestions(prefix, ["C:/Tools/editor.exe", "C:/Program Files/Terminal/terminal.exe"], [], 6).filter((path) => path.endsWith(".exe")).map((path): HostPathCompletionEntry => ({ path, kind: "file" })) : [];
        return { separator: "/", homeDir: null, entries: [...folders, ...files] };
      }),
    getWhiteboardSnapshot: (projectId) => respond(() => demoWhiteboard(ctx, projectId)),
    getWhiteboardPostsPage: (projectId, options) =>
      respond(() => {
        const board = demoWhiteboard(ctx, projectId);
        const channel = options?.channel ?? null;
        const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
        const pool =
          channel === "guild"
            ? board.guildPosts
            : channel === "native_projection"
              ? board.nativeProjectionPosts
              : [...board.guildPosts, ...board.nativeProjectionPosts].sort((a, b) => a.seq - b.seq);
        const filtered =
          options?.beforeSeq != null
            ? pool.filter((post) => post.seq < options.beforeSeq!)
            : pool;
        const hasMore = filtered.length > limit;
        const items = filtered.slice(Math.max(0, filtered.length - limit));
        return {
          projectId,
          channel,
          items,
          nextBeforeSeq: hasMore ? (items[0]?.seq ?? null) : null,
          hasMore,
        };
      }),
    readWhiteboardArtifact,
    readWorkspaceFile: (projectId, relPath, options) =>
      respond((): WorkspaceFileView => {
        if (preview !== undefined) {
          throw new DaemonClientError("UNAVAILABLE_ON_REMOTE", "Workspace file reading is not available on the Remote Companion");
        }
        const pod = world.snapshot.projects.find((item) => item.id === projectId);
        if (!pod) throw new DaemonClientError("NOT_FOUND", `Unknown project ${projectId}`);
        if (options?.seatId !== undefined) {
          const seat = world.snapshot.seats.find((item) => item.seatId === options.seatId);
          if (!seat) throw new DaemonClientError("SEAT_NOT_FOUND", `Unknown seat ${options.seatId}`);
          if (seat.projectId !== projectId) {
            throw new DaemonClientError("CROSS_PROJECT_DENIED", `Seat ${options.seatId} does not belong to project ${projectId}`);
          }
        }
        const normalized = normalizeDemoRelPath(relPath);
        if (!normalized) {
          throw new DaemonClientError("INVALID_INPUT", `Invalid workspace relative path: ${relPath}`);
        }
        const entry = DEMO_WORKSPACE_FILES.get(normalized);
        if (!entry) {
          if (DEMO_WORKSPACE_DIRS.has(normalized)) {
            return {
              relPath: normalized,
              mimeType: "inode/directory",
              byteSize: 0,
              truncated: false,
              binary: false,
              isDirectory: true,
            };
          }
          throw new DaemonClientError("NOT_FOUND", `Workspace file not found: ${normalized}`);
        }
        const requestedMax = options?.maxBytes ?? DEFAULT_DEMO_WORKSPACE_FILE_BYTES;
        const maxBytes = Math.min(Math.max(1, Math.floor(requestedMax)), MAX_DEMO_WORKSPACE_FILE_BYTES);
        if (entry.binary) {
          const b64 = entry.base64 ?? "";
          const byteSize = Math.floor((b64.replace(/=+$/, "").length * 3) / 4);
          return {
            relPath: normalized,
            mimeType: entry.mimeType,
            byteSize,
            truncated: byteSize > maxBytes,
            binary: true,
            ...(byteSize <= maxBytes ? { base64: b64 } : {}),
          };
        }
        const sliced = sliceUtf8ToMaxBytes(entry.text ?? "", maxBytes);
        return {
          relPath: normalized,
          mimeType: entry.mimeType,
          byteSize: sliced.byteSize,
          truncated: sliced.truncated,
          binary: false,
          text: sliced.text,
        };
      }),
    readFileContent,
    downloadFile: async (source) => {
      const { mime, bytes } = await readFileContent(source);
      saveBlob(new Blob([new Uint8Array(bytes)], { type: mime }), demoFileName(source));
      return { state: "started" };
    },
    checkWorkspacePaths: (projectId, relPaths, seatId) =>
      respond(() => {
        if (preview !== undefined) return [];
        if (relPaths.length > MAX_CHECK_WORKSPACE_PATHS) {
          throw new DaemonClientError(
            "INVALID_INPUT",
            `checkWorkspacePaths supports at most ${MAX_CHECK_WORKSPACE_PATHS} paths per call`,
          );
        }
        const pod = world.snapshot.projects.find((item) => item.id === projectId);
        if (!pod) throw new DaemonClientError("NOT_FOUND", `Unknown project ${projectId}`);
        if (seatId !== undefined) {
          const seat = world.snapshot.seats.find((item) => item.seatId === seatId);
          if (!seat) throw new DaemonClientError("SEAT_NOT_FOUND", `Unknown seat ${seatId}`);
          if (seat.projectId !== projectId) {
            throw new DaemonClientError("CROSS_PROJECT_DENIED", `Seat ${seatId} does not belong to project ${projectId}`);
          }
        }
        const verified: string[] = [];
        const seen = new Set<string>();
        for (const candidate of relPaths) {
          const normalized = normalizeDemoRelPath(candidate);
          if (!normalized || seen.has(normalized)) continue;
          if (DEMO_WORKSPACE_FILES.has(normalized)) {
            seen.add(normalized);
            verified.push(normalized);
          } else if (DEMO_WORKSPACE_DIRS.has(normalized)) {
            seen.add(normalized);
            verified.push(`${normalized}/`);
          }
        }
        return verified;
      }),
    pinGeneratedArtifact: (request) =>
      respond(() => {
        const board = demoWhiteboard(ctx, request.projectId);
        if (request.seatId !== undefined && !world.snapshot.seats.some((seat) =>
          seat.seatId === request.seatId && seat.projectId === request.projectId
        )) {
          throw new DaemonClientError("CROSS_PROJECT_DENIED", "Seat does not belong to project");
        }
        const title = request.title.trim();
        if (!title) throw new DaemonClientError("INVALID_INPUT", "Artifact title is required");
        const cleanFilename = normalizeDemoRelPath(request.filename);
        if (!cleanFilename) throw new DaemonClientError("INVALID_INPUT", `Invalid artifact filename: ${request.filename}`);
        const bytes = UTF8_ENCODER.encode(request.content);
        if (bytes.length > MAX_DEMO_GENERATED_ARTIFACT_BYTES) {
          throw new DaemonClientError("INVALID_INPUT", `Generated artifact exceeds ${MAX_DEMO_GENERATED_ARTIFACT_BYTES} bytes`);
        }
        const mimeType = inferDemoMimeType(cleanFilename, request.mimeType);
        const artifactId = randomId("art");
        const artifact: WhiteboardArtifact = {
          artifactId,
          projectId: request.projectId,
          title,
          sha256: pseudoSha256(`${artifactId}:${cleanFilename}:${bytes.length}:${request.content.slice(0, 64)}`),
          byteSize: bytes.length,
          mimeType,
          provenance: { kind: "generated", producer: "guild", relPath: cleanFilename },
          sourceBranch: null,
          sourceCommitSha: null,
          sourceRelPath: cleanFilename,
          pinnedBySeatId: request.seatId ?? null,
          createdAt: nowIso(),
        };
        generatedArtifacts.set(artifactId, { projectId: request.projectId, mime: mimeType, bytes });
        const nextBoard = { ...board, artifacts: [artifact, ...board.artifacts] };
        world.whiteboards[request.projectId] = nextBoard;
        emitter.emit({ kind: "whiteboard", snapshot: cloneOut(nextBoard) });
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "whiteboard_updated",
          projectId: request.projectId,
          seatId: null,
          title: isZh ? `已固定生成产物：${title}` : `Pinned generated artifact: ${title}`,
          detail: cleanFilename,
        });
        return artifact;
      }),
    setArtifactPinned: (projectId, artifactId, pinned) =>
      respond(() => {
        const board = demoWhiteboard(ctx, projectId);
        const current = board.artifacts.find((item) => item.artifactId === artifactId);
        if (!current) throw new DaemonClientError("NOT_FOUND", `Unknown artifact ${artifactId}`);
        const artifact: WhiteboardArtifact = { ...current, pinned };
        const nextBoard = { ...board, artifacts: board.artifacts.map((item) => (item.artifactId === artifactId ? artifact : item)) };
        world.whiteboards[projectId] = nextBoard;
        emitter.emit({ kind: "whiteboard", snapshot: cloneOut(nextBoard) });
        return artifact;
      }),
    listArtifactVersions: (projectId, artifactId) =>
      respond((): ArtifactVersion[] => {
        const current = findArtifact(projectId, artifactId);
        if (!current) throw new DaemonClientError("NOT_FOUND", `Unknown artifact ${artifactId}`);
        const latest = current.version ?? 1;
        return Array.from({ length: latest }, (_, index): ArtifactVersion => {
          const version = latest - index;
          return {
            version,
            sha256: version === latest ? current.sha256 : pseudoSha256(`${current.sha256}:v${version}`),
            byteSize: Math.max(1, current.byteSize - (latest - version) * 211),
            mimeType: current.mimeType,
            savedBySeatId: current.pinnedBySeatId,
            createdAt: version === 1 ? current.createdAt : isoAgo(index * 19 * MINUTE_MS + MINUTE_MS),
          };
        });
      }),
    pinUploadedArtifact: (request) =>
      respond(() => {
        const board = demoWhiteboard(ctx, request.projectId);
        const rawBase = request.fileName.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? "";
        const cleanFilename = normalizeDemoRelPath(rawBase);
        if (!cleanFilename) throw new DaemonClientError("INVALID_INPUT", `Invalid artifact filename: ${request.fileName}`);
        const title = request.title?.trim() || cleanFilename;
        let binary: string;
        try {
          binary = atob(request.bytesBase64);
        } catch {
          throw new DaemonClientError("INVALID_INPUT", "Invalid base64 artifact payload");
        }
        const maxBytes = artifactLimitBytes(world.settings);
        if (binary.length > maxBytes) {
          throw new DaemonClientError("INVALID_INPUT", `Uploaded artifact exceeds ${maxBytes} bytes`);
        }
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        const mimeType = inferDemoMimeType(cleanFilename, request.mimeType);
        const artifactId = randomId("art");
        const artifact: WhiteboardArtifact = {
          artifactId,
          projectId: request.projectId,
          title,
          sha256: pseudoSha256(`${artifactId}:${cleanFilename}:${bytes.length}:${request.bytesBase64.slice(0, 64)}`),
          byteSize: bytes.length,
          mimeType,
          provenance: { kind: "generated", producer: "guild_upload", relPath: cleanFilename },
          sourceBranch: null,
          sourceCommitSha: null,
          sourceRelPath: cleanFilename,
          pinnedBySeatId: null,
          createdAt: nowIso(),
        };
        generatedArtifacts.set(artifactId, { projectId: request.projectId, mime: mimeType, bytes });
        const nextBoard = { ...board, artifacts: [artifact, ...board.artifacts] };
        world.whiteboards[request.projectId] = nextBoard;
        emitter.emit({ kind: "whiteboard", snapshot: cloneOut(nextBoard) });
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "whiteboard_updated",
          projectId: request.projectId,
          seatId: null,
          title: isZh ? `已上传产物：${title}` : `Uploaded artifact: ${title}`,
          detail: cleanFilename,
        });
        return artifact;
      }),
    registerInlineHtmlPreview: (request) =>
      respond(() => {
        if (UTF8_ENCODER.encode(request.html).length > MAX_INLINE_HTML_BYTES) {
          throw new DaemonClientError("INVALID_INPUT", `Inline HTML preview exceeds ${MAX_INLINE_HTML_BYTES} bytes`);
        }
        const pod = world.snapshot.projects.find((item) => item.id === request.projectId);
        const trusted = pod?.trusted === true;
        const hasExternalUrls = detectExternalHtmlUrls(request.html);
        return {
          previewId: randomId("inline"),
          url: "",
          hasExternalUrls,
          externalAllowed: request.strictOffline ? false : Boolean(trusted || request.allowExternal),
        };
      }),
    allowArtifactExternalAssets: () => respond(() => undefined),
    postWhiteboardMessage: (args) =>
      respond(() => {
        const post = postDemoWhiteboard(ctx, args);
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "whiteboard_updated",
          projectId: args.projectId,
          seatId: post.authorSeatId,
          title: isZh ? `${post.authorLabel} 在白板发布了留言` : `${post.authorLabel} posted to the whiteboard`,
          detail: post.contentMd.trim().slice(0, 72) || null,
        });
        return post;
      }),
    // Quest edits move each pod's open-quest count, so the workspace summaries are re-published too.
    createWhiteboardTask: (args) =>
      respond(() => {
        const task = createDemoTask(ctx, args);
        scheduler.emitSnapshot();
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "whiteboard_updated",
          projectId: args.projectId,
          seatId: task.claimedBySeatId,
          title: isZh ? `新增白板任务：${task.title}` : `Created whiteboard quest: ${task.title}`,
          detail: task.descriptionMd.trim().slice(0, 72) || null,
        });
        return task;
      }),
    updateWhiteboardTask: (args) =>
      respond(() => {
        const task = updateDemoTask(ctx, args);
        scheduler.emitSnapshot();
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "whiteboard_updated",
          projectId: task.projectId,
          seatId: task.claimedBySeatId,
          title: isZh ? `更新白板任务：${task.title}` : `Updated quest: ${task.title}`,
          detail: task.status,
        });
        return task;
      }),
    deleteWhiteboardTask: (args) =>
      respond(() => {
        const projectId = deleteDemoTask(ctx, args);
        scheduler.emitSnapshot();
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "whiteboard_updated",
          projectId,
          seatId: null,
          title: isZh ? "删除白板任务" : "Deleted whiteboard quest",
          detail: null,
        });
      }),
    sendWhiteboardTasksToOwners: (args) =>
      respond(() => {
        const result = sendDemoTasksToOwners(ctx, args);
        if (result.sentTaskCount > 0) {
          const isZh = useLocaleStore.getState().locale === "zh-CN";
          logActivity({
            kind: "whiteboard_updated",
            projectId: args.projectId,
            seatId: result.sentSeatIds.length === 1 ? (result.sentSeatIds[0] ?? null) : null,
            title: isZh
              ? `已将 ${result.sentTaskCount} 项白板任务发送给 ${result.sentSeatIds.length} 位负责人`
              : `Sent ${result.sentTaskCount} whiteboard task(s) to ${result.sentSeatIds.length} owner(s)`,
            detail: null,
          });
        }
        return result;
      }),
    transitionWhiteboardTask: (args) =>
      respond(() => {
        const task = transitionDemoTask(ctx, args);
        scheduler.emitSnapshot();
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "whiteboard_updated",
          projectId: task.projectId,
          seatId: task.claimedBySeatId,
          title: isZh ? `任务状态更新：${task.title}` : `Updated quest: ${task.title}`,
          detail: task.status,
        });
        return task;
      }),
    getFourLedgers: () => respond(() => world.ledgers),
    getCoinState: () => respond(() => demoCoinState(world.coins, world.snapshot)),
    collectMint: () =>
      respond(() => {
        const result = collectDemoMint(world.coins, world.snapshot);
        emitCoins();
        return result;
      }),
    giveTreat: (request) =>
      respond(() => {
        const seat = requireSeat(ctx, request.seatId);
        const treat = giveDemoTreat(world.coins, world.snapshot, request);
        emitter.emit({ kind: "treat_given", daemonEpoch: DEMO_EPOCH, treat: cloneOut(treat) });
        emitCoins();
        logActivity({ kind: "treat_given", projectId: seat.projectId, seatId: seat.seatId, title: "Treat given", detail: daemonTreatDetail(treat.treat, treat.coins) });
        postDemoTreatNotice(ctx, treat, seat);
        return treat;
      }),
    undoTreat: ({ treatId }) =>
      respond(() => {
        undoDemoTreat(world.coins, treatId);
        retractDemoNotice(ctx, demoTreatNoticePostId(treatId));
        return emitCoins();
      }),
    listTreats: (seatId, limit) => respond(() => world.coins.treats.filter((treat) => treat.seatId === seatId).slice(0, limit ?? 50)),
    setCampusPresence: () => respond(() => undefined),
    queryUsage: (query) => respond(() => history.queryUsage(query)),
    listTurns: (query) => respond(() => history.listTurns(query)),
    turnStats: (query) => respond(() => history.turnStats(query)),
    listApprovalHistory: (query) => respond(() => history.listApprovalHistory(query)),
    listProjectActions: (projectId) => respond(() => actions.listProjectActions(projectId)),
    saveProjectAction: (action) => respond(() => { checkQuestWrite(true); return actions.saveProjectAction(action); }),
    deleteProjectAction: (id) => respond(() => { checkQuestWrite(true); return actions.deleteProjectAction(id); }),
    reorderProjectActions: (projectId, ids) => respond(() => { checkQuestWrite(true); return actions.reorderProjectActions(projectId, ids); }),
    runProjectAction: (run) => respond(() => { checkQuestWrite(); return actions.runProjectAction(run); }),
    stopProjectActionRun: (runId) => respond(() => { checkQuestWrite(); return actions.stopProjectActionRun(runId); }),
    listProjectActionRuns: (query) => respond(() => actions.listProjectActionRuns(query)),
    listCausalChains: (query) => respond(() => chains.list(query)),
    stopCausalChain: (rootId) => respond(() => chains.stopOne(rootId)),
    stopAllCausalChains: (projectId) => respond(() => chains.stopAll(projectId)),
    listActivityPage: (query) => respond(() => history.listActivityPage(query)),
    listQuotaHistory: (query) => respond(() => history.listQuotaHistory(query)),
    readProviderUsage: ({ harness }) => respond(() => history.readProviderUsage(harness)),
    getDiagnostics: () => respond(history.getDiagnostics),
    getSeatBriefing: (seatId) => respond(() => history.getSeatBriefing(seatId)),
    readTurnTranscript: (query) => respond(() => history.readTurnTranscript(query)),
    listActivity: (options) => respond(() => queryDemoActivity(world.activity, options)),
    applyBuildEdit: (request) =>
      respond(() => {
        const projectId = buildEditProjectId(request);
        const undo = commitSettledBuild(() => applyDemoBuildEdit(world, request));
        logBuildEdit(projectId, undo.description);
        return undo;
      }),
    importCampusLayout: (layout, maxCoins) =>
      respond(() => {
        const undo = commitSettledBuild(() => importDemoLayout(layout), maxCoins);
        logBuildEdit(null, undo.description);
        return undo;
      }),
    undoBuildEdit: (expectedUndoId) =>
      respond(() => {
        const last = world.undoStack.at(-1) ?? null;
        if (expectedUndoId !== undefined && last?.undoId !== expectedUndoId) return null;
        if (last) {
          const projectId = buildEditProjectId(last.inverse);
          const priorOrphaned = world.undoOrphanedSnapshots.get(last.undoId);
          const inverse = last.inverse;
          if (inverse.kind === "batch" && (inverse.edits.length === 0 || inverse.edits.length > 256)) {
            // A whole-layout import undoes in one step, however many edits it took.
            world.snapshot = inverse.edits.reduce((room, edit) => projectBuildEdit(room, edit).snapshot, world.snapshot);
          } else {
            applyDemoBuildEdit(world, inverse, priorOrphaned);
          }
          world.undoStack.pop();
          world.undoOrphanedSnapshots.delete(last.undoId);
          const purchase = world.coins.purchases.get(last.undoId);
          if (purchase) refundDemoPurchase(world.coins, purchase);
          world.coins.purchases.delete(last.undoId);
          scheduler.emitSnapshot();
          emitCoins();
          const isZh = useLocaleStore.getState().locale === "zh-CN";
          logActivity({
            kind: "build_edited",
            projectId,
            seatId: null,
            title: isZh ? "撤销了建造修改" : "Undid layout edit",
            detail: last.description || null,
          });
        }
        return last;
      }),
    createProjectPod: (draft, clientRequestId) =>
      respond(() => {
        const draftJson = JSON.stringify(draft);
        const saved = clientRequestId ? foundingRequests.get(clientRequestId) : undefined;
        if (saved) {
          if (saved.draft !== draftJson) throw new DaemonClientError("IDEMPOTENCY_CONFLICT", "clientRequestId reused with a different Project Pod draft");
          const existing = world.snapshot.projects.find((pod) => pod.id === saved.projectId);
          if (!existing) throw new DaemonClientError("CONFLICT", "Project Pod founding was abandoned");
          return existing;
        }
        const pod = createDemoPod(world, draft);
        foundedPods.add(pod.id);
        if (clientRequestId) foundingRequests.set(clientRequestId, { draft: draftJson, projectId: pod.id });
        scheduler.emitSnapshot();
        return pod;
      }),
    abandonProjectPod: (projectId) =>
      respond(() => {
        const pod = world.snapshot.projects.find((candidate) => candidate.id === projectId);
        if (!pod || pod.orphanedAt || !foundedPods.has(projectId) ||
            world.snapshot.objects.some((object) => object.projectId === projectId) ||
            world.snapshot.seats.some((seat) => seat.projectId === projectId)) {
          throw new DaemonClientError("CONFLICT", "Only a newly founded Project Pod without an anchor can be abandoned");
        }
        world.snapshot = { ...world.snapshot, projects: world.snapshot.projects.filter((candidate) => candidate.id !== projectId) };
        delete world.whiteboards[projectId];
        foundedPods.delete(projectId);
        actions.deleteProject(projectId);
        scheduler.emitSnapshot();
      }),
    relocateSeat: (request) =>
      respond(() => {
        const source = requireSeat(ctx, request.seatId).projectId;
        const seat = relocateDemoSeat(world, request);
        if (source !== seat.projectId) actions.targetsChanged(source);
        actions.targetsChanged(seat.projectId);
        scheduler.emitSnapshot();
        return seat;
      }),
    showDesktopNotification: ({ kind, title, body, seatId, approvalId, threadKey }) => respond(() => {
      pushToast({
        tone: kind === "turn_failed" ? "danger" : "info",
        title,
        message: body,
        ...(seatId || approvalId || threadKey
          ? {
              onClick: () =>
                emitDesktopNoticeClicked({
                  kind,
                  ...(seatId ? { seatId } : {}),
                  ...(approvalId ? { approvalId } : {}),
                  ...(threadKey ? { threadKey } : {}),
                }),
            }
          : {}),
      });
      return { shown: true };
    }),
    setInterfaceScale: () => Promise.reject(new DaemonClientError("SERVICE_UNAVAILABLE", "Native interface scale requires the desktop app")),
    checkForUpdates: () =>
      respond((): UpdateCheckResult => {
        const previewUpdate =
          typeof window !== "undefined" && new URLSearchParams(window.location.search).get("demoUpdate") === "1";
        if (previewUpdate) {
          return {
            status: "update_available",
            currentVersion: APP_INFO.version,
            latestVersion: "0.2.0",
            releaseName: "Agent Connect! Re: Code v0.2.0",
            releaseUrl: `${APP_INFO.repoUrl}/releases/tag/v0.2.0`,
            downloadUrl: `${APP_INFO.repoUrl}/releases/download/v0.2.0/Agent-Connect-ReCode_0.2.0_x64-setup.exe`,
            downloadAssetName: "Agent-Connect-ReCode_0.2.0_x64-setup.exe",
            releaseNotes:
              "- Added automatic background updates with signature verification.\n- Improved sandboxed HTML artifact fullscreen preview.\n- Added native fullscreen toggle and smooth resizable split panes.",
            publishedAt: nowIso(),
            canAutoInstall: true,
            checkedAt: nowIso(),
          };
        }
        return {
          status: "up_to_date",
          currentVersion: APP_INFO.version,
          latestVersion: APP_INFO.version,
          releaseUrl: `${APP_INFO.repoUrl}/releases/tag/v${APP_INFO.version}`,
          canAutoInstall: true,
          checkedAt: nowIso(),
        };
      }),
    downloadUpdate: () =>
      respond(() => ({
        version: "0.2.0",
        phase: "ready" as const,
        downloadedBytes: 38_400_000,
        totalBytes: 38_400_000,
      })),
    installUpdate: () =>
      respond(() => {
        pushToast({
          tone: "info",
          title: "Demo mode",
          message: "In the desktop app, Agent Connect! Re: Code restarts to apply the downloaded update.",
        });
      }),
    getWindowFullscreen: () => Promise.resolve(false),
    setWindowFullscreen: () => Promise.reject(new DaemonClientError("SERVICE_UNAVAILABLE", "Native fullscreen requires the desktop app")),
    getSettings: () => respond(() => world.settings),
    updateSettings: (settings) =>
      respond(() => {
        if (!Number.isInteger(settings.activityRetention) || settings.activityRetention < 1 ||
          !Number.isInteger(settings.usageRetentionDays) || settings.usageRetentionDays < 0) {
          throw new DaemonClientError("INVALID_INPUT", "Invalid history retention");
        }
        if (!isWakeDebounceSeconds(settings.wakeDebounceSeconds)) {
          throw new DaemonClientError("INVALID_INPUT", "wakeDebounceSeconds must be from 0 to 120");
        }
        const nextRevision = (world.settings.revision ?? 0) + 1;
        world.settings = { ...settings, revision: nextRevision };
        world.activity = world.activity.slice(0, settings.activityRetention);
        return { ...world.settings };
      }),
    listSettingSpecs: () => respond(() => DEMO_SETTING_SPECS.map((item) => ({ ...item }))),
    patchSettings: (request) =>
      respond(() => {
        world.settings = applyDemoSettingsPatch(world.settings, request);
        return cloneOut(world.settings);
      }),
    listCliEnv: (harness) => respond(() => (cliEnv.get(harness) ?? []).map((name) => ({ name }))),
    setCliEnv: (harness, name, value) =>
      respond(() => {
        const key = name.trim();
        if (!key || /[=\s]/.test(key) || value === "") throw new DaemonClientError("INVALID_INPUT", "Enter a variable name and a value");
        cliEnv.set(harness, [...new Set([...(cliEnv.get(harness) ?? []), key])]);
        return (cliEnv.get(harness) ?? []).map((item) => ({ name: item }));
      }),
    removeCliEnv: (harness, name) =>
      respond(() => {
        cliEnv.set(harness, (cliEnv.get(harness) ?? []).filter((item) => item !== name));
        return (cliEnv.get(harness) ?? []).map((item) => ({ name: item }));
      }),
    listQuotaResets: () => respond(() => quotaResets.list()),
    consumeQuotaReset: (request) => quotaResets.use(request),
    readDevLog: (query) => respond(() => devLog.read(query)),
    clearDevLog: () => respond(() => devLog.clear()),
    reportClientLog: (entries) => respond(() => devLog.report(entries)),
    listWakePrompts: (locale) =>
      respond(() => {
        const zh = (locale ?? world.settings.locale).toLowerCase().startsWith("zh");
        return zh
          ? [
              { key: "look_around", label: "四处看看", prompt: "看看小屋动态、白板和最近事件。只有需要你处理的事情时才行动，否则用简短的一句话回复即可。" },
              { key: "board_triage", label: "整理白板任务", prompt: "查看白板和自己名下的未完成任务。认领一项适合你的待接取任务，或简短更新你当前任务的进度。" },
              { key: "status_note", label: "同步进展", prompt: "在白板发一条简短的状态更新：说明上次巡检以来做了什么，以及下一步计划。" },
              { key: "social", label: "打声招呼", prompt: "向同伴打个招呼、回应一下伙伴刚才的动态，或送一份小礼物。保持在一句话以内，并遵守你的自主度设置。" },
            ]
          : [
              { key: "look_around", label: "Look around", prompt: "Look at the room, the board, and recent events. Act only if something needs you. Otherwise reply in one short line." },
              { key: "board_triage", label: "Board triage", prompt: "Read the board and your open tasks. Claim one unowned task that fits you, or post a short status on yours." },
              { key: "status_note", label: "Status note", prompt: "Post a one-line status to the board: what you did since your last check-in and what is next." },
              { key: "social", label: "Social", prompt: "Say hello, react to something a guildmate did, or give one a small gift. Keep it to one line. Stay within your autonomy mode." },
            ];
      }),
    listDevices: () => respond(() => world.devices),
    revokeDevice: (deviceId) =>
      respond(() => {
        world.devices = world.devices.map((device) => (device.deviceId === deviceId ? { ...device, revokedAt: nowIso() } : device));
      }),
    setCompanionPassphrase: (passphrase) =>
      respond(() => {
        // Simulated: the sandbox only records that a passphrase exists; the plaintext is dropped here.
        if (passphrase.length < MIN_PASSPHRASE_LENGTH) throw new DaemonClientError("INVALID_INPUT", "Passphrase too short");
        return { configured: true };
      }),
    createPairingChallenge: ({ scopes, ttlSecs }) =>
      respond(() => {
        const challengeId = randomId("pair").slice(0, 21);
        const origin = typeof window === "undefined" ? "https://guildhouse.invalid" : window.location.origin;
        return {
          challengeId,
          expiresAtMs: Date.now() + (ttlSecs ?? PAIRING_TTL_SECS) * 1000,
          pairingUrl: `${origin}/?transport=demo&c=${encodeURIComponent(challengeId)}`,
          scopes: [...scopes],
        };
      }),
    cancelPairingChallenge: () => respond(() => true),
    getChatThreads: () => respond(() => world.chat),
    getChatHistoryPage: (query) =>
      respond(() => {
        if (query?.threadKey) {
          const all = world.chat[query.threadKey] ?? [];
          const limit = query.limit ?? 32;
          const end = query.beforeSeq !== undefined ? Math.max(0, Math.min(all.length, query.beforeSeq - 1)) : all.length;
          const start = Math.max(0, end - limit);
          return {
            threads: { [query.threadKey]: all.slice(start, end) },
            cursors: { [query.threadKey]: start > 0 ? start + 1 : null },
          };
        }
        const threads: Record<string, typeof world.chat[string]> = {};
        const cursors: Record<string, number | null> = {};
        for (const [key, list] of Object.entries(world.chat)) {
          threads[key] = list;
          cursors[key] = null;
        }
        return { threads, cursors };
      }),
    openPreviewWebview: () => respond(() => undefined),
    closePreviewWebview: () => respond(() => undefined),
    subscribe: (listener) => {
      const unsubscribe = emitter.subscribe(listener);
      startAmbient();
      return unsubscribe;
    },
    resume: () => undefined,
    dispose: () => {
      btw.dispose();
      unsubscribeLocale();
      if (ambientTimer !== null) clearInterval(ambientTimer);
      ambientTimer = null;
      if (coinTimer !== null) clearInterval(coinTimer);
      coinTimer = null;
      actions.dispose();
      scheduler.dispose();
      emitter.clear();
    },
  });
}
