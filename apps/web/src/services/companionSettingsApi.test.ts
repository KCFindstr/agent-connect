import type { CompanionCampusSnapshot, GuildSettings } from "@acr/shared-types";

import { clearCompanionSession, verifyCompanionSession } from "./companionBridge";
import { createCompanionClient } from "./companionClient";
import { createDemoSandboxClient } from "./demoSandbox";
import { DEMO_SETTING_SPECS } from "./demo/settingSpecs";
import {
  isArtifactVersionList, isBtwStartResult, isCliEnvList, isDaemonEvent, isDevLogPage, isGuildSettings, isQuotaResetsList,
  isSettingSpecList, isUseQuotaResetResult, isWhiteboardArtifact,
} from "./wireGuards";

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

const EPOCH = 5;
const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const NOW = "2026-12-10T00:00:00Z";

const SNAPSHOT: CompanionCampusSnapshot = {
  daemonEpoch: EPOCH,
  projects: [],
  seats: [],
  pendingApprovals: [],
  desktopAccess: true,
  fullSnapshot: { daemonEpoch: EPOCH, schemaVersion: 1, projects: [], seats: [], objects: [], tiles: [], runtimes: [], healthProblems: [], generatedAt: NOW },
  generatedAt: NOW,
};

const SETTINGS: GuildSettings = {
  locale: "en", reduceMotion: false, creativeUnlockAll: false, defaultApprovalMode: "manual", defaultCollaborationMode: "guild_swarm",
  activityRetention: 500, usageRetentionDays: 90, remoteApprovalPolicy: "low_and_medium_only", defaultModels: {}, wakeDebounceSeconds: 3,
  keepAwakeOnAc: false, defaultAutonomyMode: "living", allowWorldLookScreenshots: false, scopeAgentsToProjects: false,
};

const ARTIFACT = {
  artifactId: "art-1", projectId: "pod-1", title: "Notes", sha256: "abc", byteSize: 3, mimeType: "text/plain", sourceBranch: null,
  sourceCommitSha: null, sourceRelPath: "notes.md", pinnedBySeatId: null, createdAt: NOW,
};

class FakeSocket {
  static opened: FakeSocket[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.opened.push(this);
  }
  close(): void {}
  greet(): void {
    this.onmessage?.({ data: JSON.stringify({ kind: "hello", daemonEpoch: EPOCH }) });
  }
}

interface Call {
  method: string;
  path: string;
  body: unknown;
}

export async function runCompanionSettingsApiTests(): Promise<{ passed: number }> {
  let passed = 0;
  const calls: Call[] = [];
  const names = ["window", "WebSocket", "fetch"] as const;
  const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const answer = (path: string): unknown => {
    if (path.startsWith("/api/v1/snapshot")) return SNAPSHOT;
    if (path.startsWith("/api/v1/auth/session")) return { deviceId: "dev-1", csrfToken: "token", expiresAt: NOW };
    if (path.startsWith("/api/v1/setting-specs")) return [DEMO_SETTING_SPECS[0]];
    if (path.startsWith("/api/v1/settings/patch")) return SETTINGS;
    if (path.includes("/env")) return [{ name: "HTTPS_PROXY" }];
    if (path.startsWith("/api/v1/quota-resets/use")) return { outcome: "reset", resets: null };
    if (path.startsWith("/api/v1/quota-resets")) return [];
    if (path.startsWith("/api/v1/dev-log/")) return undefined;
    if (path.startsWith("/api/v1/dev-log")) return { entries: [], hasMore: false };
    if (path.endsWith("/pinned")) return { ...ARTIFACT, pinned: false };
    if (path.endsWith("/versions")) return [{ version: 2, sha256: "abc", byteSize: 3, mimeType: "text/plain", savedBySeatId: null, createdAt: NOW }];
    if (path === "/api/v1/btw") return [];
    if (path.endsWith("/btw")) return { btwId: "btw-1", seatId: "seat-1", forkedFromSession: true, turn: 2 };
    return undefined;
  };
  const values: Record<(typeof names)[number], unknown> = {
    window: { location: { protocol: "https:", hostname: "guild.example", origin: "https://guild.example" }, addEventListener: () => undefined, removeEventListener: () => undefined },
    WebSocket: FakeSocket,
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      const path = url.replace("https://guild.example", "");
      if (!path.startsWith("/api/v1/snapshot") && !path.startsWith("/api/v1/auth/")) {
        calls.push({ method: init?.method ?? "GET", path, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      }
      const body = answer(path.split("?")[0] ?? path);
      const headers = { "x-acr-daemon-epoch": String(EPOCH), "content-type": "application/json" };
      return body === undefined ? new Response(null, { status: 204, headers: { "x-acr-daemon-epoch": String(EPOCH) } }) : new Response(JSON.stringify(body), { status: 200, headers });
    },
  };
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: values[name] });
  try {
    // 1. Every new call uses its documented path, method and body.
    {
      assert(await verifyCompanionSession(), "the test session gets a write key");
      const client = createCompanionClient();
      client.subscribe(() => undefined);
      FakeSocket.opened[0]?.greet();
      await client.getCampusSnapshot();
      await tick();
      assert(client.capabilities.devLog && client.capabilities.quotaResets && client.capabilities.artifactPinning, "desktop access turns the new capabilities on");

      const expectCall = (label: string, method: string, path: string, body?: unknown): void => {
        const call = calls.shift();
        assert(call !== undefined, `${label}: no request`);
        assert(call.method === method && call.path === path, `${label}: ${call.method} ${call.path}`);
        assert(JSON.stringify(call.body) === JSON.stringify(body), `${label}: body ${JSON.stringify(call.body)}`);
      };
      calls.length = 0;
      await client.listSettingSpecs();
      expectCall("specs", "GET", "/api/v1/setting-specs");
      await client.patchSettings({ harness: "codex", set: { "btw.timeoutSeconds": 90 }, reset: ["cli.extraArgs"] });
      expectCall("patch", "POST", "/api/v1/settings/patch", { harness: "codex", set: { "btw.timeoutSeconds": 90 }, reset: ["cli.extraArgs"] });
      await client.listCliEnv("claude_code");
      expectCall("env list", "GET", "/api/v1/harnesses/claude_code/env");
      await client.setCliEnv("claude_code", "HTTPS_PROXY", "http://x");
      expectCall("env set", "POST", "/api/v1/harnesses/claude_code/env", { name: "HTTPS_PROXY", value: "http://x" });
      await client.removeCliEnv("claude_code", "HTTPS_PROXY");
      expectCall("env remove", "POST", "/api/v1/harnesses/claude_code/env/remove", { name: "HTTPS_PROXY" });
      await client.listQuotaResets(true);
      expectCall("resets", "GET", "/api/v1/quota-resets?refresh=true");
      const request = { harness: "codex", creditId: null, idempotencyKey: "k1" } as const;
      await client.consumeQuotaReset(request);
      expectCall("use reset", "POST", "/api/v1/quota-resets/use", request);
      await client.readDevLog({ level: "warn", afterSeq: 4 });
      expectCall("dev log", "GET", "/api/v1/dev-log?level=warn&afterSeq=4");
      await client.clearDevLog();
      expectCall("dev log clear", "POST", "/api/v1/dev-log/clear");
      const entry = { occurredAt: NOW, level: "error", target: "web", message: "boom" } as const;
      await client.reportClientLog([entry]);
      expectCall("dev log report", "POST", "/api/v1/dev-log/report", { entries: [entry] });
      await client.setArtifactPinned("pod-1", "art-1", false);
      expectCall("pin", "POST", "/api/v1/projects/pod-1/artifacts/art-1/pinned", { pinned: false });
      calls.length = 0;
      await client.listArtifactVersions("pod-1", "art-1");
      expectCall("versions", "GET", "/api/v1/projects/pod-1/artifacts/art-1/versions");
      await client.startBtwQuestion("seat-1", { prompt: "why?", btwId: "btw-1" });
      expectCall("btw follow-up", "POST", "/api/v1/seats/seat-1/btw", { prompt: "why?", btwId: "btw-1", expectedDaemonEpoch: EPOCH });
      await client.listBtws();
      expectCall("btw list", "GET", "/api/v1/btw");
      await client.closeBtw("btw-1");
      expectCall("btw close", "POST", "/api/v1/btw/btw-1/close");
      client.dispose();
      passed += 1;
    }
  } finally {
    clearCompanionSession();
    names.forEach((name, index) => {
      const descriptor = before[index];
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    });
  }

  // 2. Guards accept good payloads, reject malformed ones, and let an older daemon's payloads through.
  {
    assert(isGuildSettings(SETTINGS), "settings without the new maps still pass");
    assert(isGuildSettings({ ...SETTINGS, options: { "persona.intensity": "light" }, cliOptions: { codex: { "btw.model": null } } }), "settings with the new maps pass");
    assert(!isGuildSettings({ ...SETTINGS, options: { a: { nested: 1 } } }), "nested option value rejected");
    assert(!isGuildSettings({ ...SETTINGS, cliOptions: { codex: 3 } }), "non-map cliOptions entry rejected");
    assert(isWhiteboardArtifact(ARTIFACT), "artifact without the new fields passes");
    assert(isWhiteboardArtifact({ ...ARTIFACT, pinned: false, version: 3, updatedAt: NOW }), "artifact with the new fields passes");
    assert(!isWhiteboardArtifact({ ...ARTIFACT, pinned: "no" }) && !isWhiteboardArtifact({ ...ARTIFACT, version: 0 }), "malformed artifact fields rejected");
    const event = { kind: "btw_updated", daemonEpoch: 1, btwId: "b", seatId: "s", phase: "ended", turn: 2, forkedFromSession: true };
    assert(isDaemonEvent(event) && isDaemonEvent({ ...event, phase: "completed", turn: undefined }), "btw event accepts ended and an optional turn");
    assert(!isDaemonEvent({ ...event, turn: 0 }), "btw turn must be positive");
    assert(isBtwStartResult({ btwId: "b", seatId: "s", forkedFromSession: false, turn: 1 }) && !isBtwStartResult({ btwId: "b", seatId: "s", forkedFromSession: false, turn: "1" }), "start result turn");
    assert(isSettingSpecList(DEMO_SETTING_SPECS) && !isSettingSpecList([{ key: "x" }]), "setting specs");
    assert(isCliEnvList([{ name: "A" }]) && !isCliEnvList([{ name: "" }]) && !isCliEnvList([{ value: "A" }]), "cli env list");
    const resets = { harness: "codex", availableCount: 1, credits: [], usable: true, observedAt: NOW };
    assert(isQuotaResetsList([resets]) && !isQuotaResetsList([{ ...resets, usable: 1 }]), "quota resets");
    assert(isUseQuotaResetResult({ outcome: "unknown", resets: null }) && !isUseQuotaResetResult({ outcome: "done", resets: null }), "use result outcome");
    const log = { seq: 1, at: NOW, level: "info", source: "request", target: "/x", message: "m", fields: { status: 200, finished: true, error: null } };
    assert(isDevLogPage({ entries: [log], hasMore: false }), "dev log page");
    assert(!isDevLogPage({ entries: [{ ...log, level: "trace" }], hasMore: false }) && !isDevLogPage({ entries: [{ ...log, fields: { a: {} } }], hasMore: false }) && !isDevLogPage({ entries: [], hasMore: "no" }), "malformed dev log");
    assert(isArtifactVersionList([{ version: 1, sha256: "a", byteSize: 1, mimeType: "text/plain", savedBySeatId: null, createdAt: NOW }]) && !isArtifactVersionList([{ version: 0 }]), "artifact versions");
    passed += 1;
  }

  // 3. The demo applies patches, lists specs, serves the log and reuses a reset key only once.
  {
    const demo = createDemoSandboxClient();
    try {
      const specs = await demo.listSettingSpecs();
      assert(specs.length > 100 && specs.every((spec) => spec.key.length > 0), "demo specs");
      const patched = await demo.patchSettings({ harness: "codex", set: { "btw.timeoutSeconds": 90 } });
      assert(patched.cliOptions?.codex?.["btw.timeoutSeconds"] === 90, "demo patch sets the CLI option");
      const reset = await demo.patchSettings({ harness: "codex", reset: ["btw.timeoutSeconds"] });
      assert(reset.cliOptions?.codex?.["btw.timeoutSeconds"] === undefined && (reset.revision ?? 0) > (patched.revision ?? 0), "demo patch resets and bumps the revision");
      let refused = false;
      await demo.patchSettings({ harness: null, set: { "git.timeoutSeconds": 1 } }).catch(() => { refused = true; });
      assert(refused, "demo patch checks the range");
      const before = (await demo.listQuotaResets(false))[0];
      assert(before?.availableCount === 3 && before.credits.length === 3, "three demo credits");
      const request = { harness: "codex", creditId: null, idempotencyKey: "same" } as const;
      const first = await demo.consumeQuotaReset(request);
      const second = await demo.consumeQuotaReset(request);
      assert(first.outcome === "reset" && first.resets?.availableCount === 2 && second.resets?.availableCount === 2, "one key uses one credit");
      const page = await demo.readDevLog({ level: "error" });
      assert(page.entries.length > 0 && page.entries.every((item) => item.level === "error"), "demo log honours the level");
      assert((await demo.readDevLog({ source: "client" })).entries.some((item) => item.fields?.error === "TypeError: Load failed"), "demo client error entry");
      await demo.clearDevLog();
      assert((await demo.readDevLog({})).entries.length === 0, "demo log clears");
      passed += 1;
    } finally {
      demo.dispose();
    }
  }
  return { passed };
}
