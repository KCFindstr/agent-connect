import type { DaemonEvent } from "@acr/shared-types";

/** Stable identifiers + time helpers shared by every demo-sandbox seed module. */
export const DEMO_EPOCH = 7;

export const POD_CORE = "pod-acr-core";
export const POD_ART = "pod-guild-art";

export const SEAT_GEMINI = "seat-gemini";
export const SEAT_CLAUDE = "seat-claude";
export const SEAT_GPT = "seat-gpt-dragon";
export const SEAT_ARCHIVIST = "seat-archivist";

export const CHILD_TEST_RUNNER = "codex-child-1";
export const CHILD_EXPLORE_SCOUT = "claude-child-1";

export const OBJ_DESK_GEMINI = "obj-desk-gemini";
export const OBJ_DESK_CLAUDE = "obj-desk-claude";
export const OBJ_DESK_GPT = "obj-desk-gpt";
export const OBJ_WHITEBOARD_CORE = "obj-whiteboard-core";
export const OBJ_RESEARCH_NOOK = "obj-research-nook";
export const OBJ_RUG_CORE = "obj-rug-core";
export const OBJ_RUG_ART = "obj-rug-art";

export const APPROVAL_TOOL = "appr-gpt-test-suite";
export const APPROVAL_QUESTIONS = "appr-claude-questions";

export const DEMO_REPO_PATH = "D:/Guild/agent-connect";
export const DEMO_BRANCH = "feat/guildhouse-redesign";
export const DEMO_ART_BRANCH = "art/isometric-4dir";

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export function isoAgo(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

export function isoIn(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** UTF-8 byte length (matches the daemon's `payloadByteLen`). */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Deterministic hex digest stand-in (the sandbox never hashes real content). */
export function pseudoSha256(seed: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  let out = "";
  for (let round = 0; round < 8; round += 1) {
    for (let i = 0; i < seed.length; i += 1) {
      const code = seed.charCodeAt(i) + round * 31;
      h1 = Math.imul(h1 ^ code, 16777619) >>> 0;
      h2 = Math.imul(h2 + code, 2246822519) >>> 0;
    }
    out += ((h1 ^ h2) >>> 0).toString(16).padStart(8, "0");
  }
  return out;
}

export const DEMO_PROJECT_SETTINGS_FILES = [".codex/config.toml", ".claude/settings.json"];

type DemoSeatNotice = Pick<Extract<DaemonEvent, { kind: "seat_notice" }>, "code" | "details">;
export const DEMO_SEAT_NOTICES: readonly DemoSeatNotice[] = [
  { code: "smart_unavailable", details: { reason: "model" } },
  { code: "project_settings_changed", details: { files: DEMO_PROJECT_SETTINGS_FILES } },
  { code: "codex_read_only_sandbox", details: {} },
];
