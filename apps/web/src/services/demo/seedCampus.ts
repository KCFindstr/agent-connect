/**
 * Starter sunlit Guildhouse: 12×10 honey-oak hall + cream-stone terrace, two Project Pods (each on its
 * own Project Carpet), four seats. Stations face all four axial directions (`0=SE, 1=SW, 2=NW, 3=NE`)
 * with no shared cells: the camera sees Gemini, Claude and the Archivist front-3/4 behind NW / NE
 * desks and GPT back-3/4 at an SE desk.
 */
import type { AxialRotation, ProjectPod, SeatInstance, StationKind, TownObject, TownTile, TownWall } from "@acr/shared-types";
import { COIN_MINT_ASSET_ID } from "@acr/shared-types";

import type { Locale } from "../../i18n";
import { translate } from "../../i18n";
import {
  DAY_MS,
  DEMO_PROJECT_SETTINGS_FILES,
  DEMO_REPO_PATH,
  OBJ_DESK_CLAUDE,
  OBJ_DESK_GEMINI,
  OBJ_DESK_GPT,
  OBJ_RESEARCH_NOOK,
  OBJ_RUG_ART,
  OBJ_RUG_CORE,
  OBJ_WHITEBOARD_CORE,
  POD_ART,
  POD_CORE,
  SEAT_ARCHIVIST,
  SEAT_CLAUDE,
  SEAT_GEMINI,
  SEAT_GPT,
  isoAgo,
  pseudoSha256,
} from "./constants";

const WIDTH = 12;
const DEPTH = 10;

export function seedTiles(): TownTile[] {
  const tiles: TownTile[] = [];
  for (let gx = 0; gx < WIDTH; gx += 1) {
    for (let gz = 0; gz < DEPTH; gz += 1) {
      const tileKind =
        gz >= DEPTH - 2
          ? "tile_stone"
          : gz === DEPTH - 3 && gx >= 1 && gx <= WIDTH - 2
            ? "tile_accent"
            : "tile_wood";
      tiles.push({ gx, gz, tileKind, variant: null });
    }
  }
  return tiles;
}

/** Restyled back-wall segments: brick and a living wall along NE, brick mirrored onto the NW terrace end. */
export function seedWalls(): TownWall[] {
  return [
    { side: "ne", slot: 1, style: "wall_brick" },
    { side: "ne", slot: 4, style: "wall_garden" },
    { side: "nw", slot: 4, style: "wall_brick" },
  ];
}

function obj(
  id: string,
  kind: StationKind,
  assetId: string,
  gx: number,
  gz: number,
  projectId: string | null,
  label: string,
  rot: AxialRotation = 0,
): TownObject {
  return { id, kind, assetId, gx, gz, rot, projectId, metadata: { label } };
}

/** A Project Carpet anchoring a pod; `w × h` is its rot-0 grid footprint. */
function rug(id: string, gx: number, gz: number, w: number, h: number, projectId: string, label: string): TownObject {
  return { ...obj(id, "rug_pod", "rug_pod", gx, gz, projectId, label), metadata: { label, w, h } };
}

export function seedObjects(locale: Locale = "en"): TownObject[] {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  return [
    // Core carpet [1, 6) × [1, 7). Cells: Gemini (2,2)+(1,2), Claude (5,2)+(5,1), GPT (1,5)+(2,5),
    // whiteboard (4,4), browser bay (4,5)+(4,6), quest bell (0,6).
    rug(OBJ_RUG_CORE, 1, 1, 5, 6, POD_CORE, t("demo.obj.rugCore")),
    // Art & Research carpet [8, 11) × [1, 5). Cells: drawing corner (9,1), research nook (9,4)+(8,4).
    rug(OBJ_RUG_ART, 8, 1, 3, 4, POD_ART, t("demo.obj.rugArt")),
    obj(OBJ_DESK_GEMINI, "coding_desk", "coding_desk", 2, 2, POD_CORE, t("demo.obj.deskGemini"), 2),
    obj(OBJ_DESK_CLAUDE, "coding_desk", "coding_desk", 5, 2, POD_CORE, t("demo.obj.deskClaude"), 3),
    obj(OBJ_DESK_GPT, "coding_desk", "coding_desk", 1, 5, POD_CORE, t("demo.obj.deskGpt"), 0),
    obj(OBJ_WHITEBOARD_CORE, "guild_whiteboard", "whiteboard", 4, 4, POD_CORE, t("demo.obj.whiteboardCore"), 0),
    obj("obj-browser-bay", "browser_bay", "browser_bay", 4, 5, POD_CORE, t("demo.obj.browserBay"), 1),
    obj("obj-quest-bell", "quest_bell", "quest_bell", 1, 6, POD_CORE, t("demo.obj.questBell"), 0),
    obj("obj-drawing-corner", "drawing_corner", "drawing_corner", 9, 1, POD_ART, t("demo.obj.drawingCorner"), 2),
    obj(OBJ_RESEARCH_NOOK, "research_nook", "research_nook", 9, 4, POD_ART, t("demo.obj.researchNook"), 2),
    obj("obj-coin-mint", "decor", COIN_MINT_ASSET_ID, 2, 0, null, t("demo.obj.coinMint")),
    obj("obj-plant-hall", "decor", "prop_plant", 0, 0, null, t("demo.obj.plantHall")),
    obj("obj-plant-window", "decor", "prop_plant", 7, 0, null, t("demo.obj.plantWindow")),
    obj("obj-lantern-east", "decor", "prop_lantern", 11, 0, null, t("demo.obj.lanternEast")),
    obj("obj-lounge-sofa", "decor", "prop_sofa", 2, 8, null, t("demo.obj.loungeSofa"), 0),
    obj("obj-coffee-bar", "decor", "prop_coffee_bar", 9, 8, null, t("demo.obj.coffeeBar"), 1),
    obj("obj-cat-tree", "decor", "prop_cat_tree", 11, 5, null, t("demo.obj.catTree"), 0),
    obj("obj-tea-table", "decor", "prop_cafe", 5, 8, null, t("demo.obj.teaTable")),
    obj("obj-lantern-terrace", "decor", "prop_lantern", 0, 9, null, t("demo.obj.lanternTerrace")),
    obj("obj-plant-terrace", "decor", "prop_plant", 11, 9, null, t("demo.obj.plantTerrace")),
    obj("obj-server-rack", "decor", "prop_server_rack", 6, 0, null, t("demo.obj.serverRack")),
    obj("obj-portal-arch", "decor", "prop_portal_arch", 0, 4, null, t("demo.obj.portalArch")),
  ];
}

export function seedProjects(locale: Locale = "en"): ProjectPod[] {
  return [
    {
      id: POD_CORE,
      name: translate(locale, "demo.pod.core"),
      repoPath: DEMO_REPO_PATH,
      defaultApprovalMode: null,
      agentWakes: true,
      agentTurnsPerMinute: 10,
      useWorktrees: false,
      defaultModels: {},
      customInstructionsMd: null,
      worktreeBaseBranch: null,
      worktreeBranchPrefix: null,
      autoCleanupWorktreesOnRetire: false,
      defaultAutonomyMode: null,
      wakeDebounceSeconds: null,
      maxConcurrentTurns: null,
      trusted: true,
      repoTrustHash: "acr-be4:" + pseudoSha256(DEMO_REPO_PATH),
      projectSettings: { state: "changed", files: DEMO_PROJECT_SETTINGS_FILES, currentHash: pseudoSha256("demo-project-settings") },
      accentColor: "#8B74F5",
      shapeGlyph: "diamond",
      collaborationMode: "guild_swarm",
      coordinatorSeatId: SEAT_CLAUDE,
      whiteboardObjectId: OBJ_WHITEBOARD_CORE,
      policyRevision: 4,
      orphanedAt: null,
      createdAt: isoAgo(9 * DAY_MS),
    },
    {
      id: POD_ART,
      name: translate(locale, "demo.pod.art"),
      repoPath: "D:/Guild/art-and-research",
      defaultApprovalMode: null,
      agentWakes: true,
      agentTurnsPerMinute: 10,
      useWorktrees: false,
      defaultModels: {},
      customInstructionsMd: null,
      worktreeBaseBranch: null,
      worktreeBranchPrefix: null,
      autoCleanupWorktreesOnRetire: false,
      defaultAutonomyMode: null,
      wakeDebounceSeconds: null,
      maxConcurrentTurns: null,
      trusted: true,
      repoTrustHash: "acr-be4:" + pseudoSha256("D:/Guild/art-and-research"),
      projectSettings: { state: "changed", files: [], currentHash: null },
      accentColor: "#45C48A",
      shapeGlyph: "star",
      collaborationMode: "hybrid_isolated",
      coordinatorSeatId: SEAT_ARCHIVIST,
      whiteboardObjectId: null,
      policyRevision: 1,
      orphanedAt: null,
      createdAt: isoAgo(3 * DAY_MS),
    },
  ];
}

export function seedSeats(locale: Locale = "en"): SeatInstance[] {
  return [
    {
      seatId: SEAT_GEMINI,
      projectId: POD_CORE,
      presetId: "preset-gemini",
      displayName: "Gemini",
      harness: "acp",
      canonicalModelFamily: "gemini",
      modelSlug: "",
      seatRole: "lead",
      lifecycleState: "active",
      roleMonogram: "UI",
      seatObjectId: OBJ_DESK_GEMINI,
      approvalMode: "auto_workspace",
      autonomyMode: "living",
      trustProfile: "user_trusted",
      userPaused: false,
    },
    {
      seatId: SEAT_CLAUDE,
      projectId: POD_CORE,
      presetId: "preset-claude-scholar",
      displayName: "Claude",
      harness: "claude_code",
      canonicalModelFamily: "claude",
      modelSlug: "",
      seatRole: "lead",
      lifecycleState: "active",
      roleMonogram: "AR",
      seatObjectId: OBJ_DESK_CLAUDE,
      approvalMode: "manual",
      autonomyMode: "living",
      trustProfile: "user_trusted",
      userPaused: false,
      autoWake: {
        enabled: true,
        schedule: { kind: "cron", expression: "0 9 * * 1-5" },
        prompt: { kind: "builtin", key: "board_triage" },
        activeHours: null,
        skipWhenQuiet: true,
      },
    },
    {
      seatId: SEAT_GPT,
      projectId: POD_CORE,
      presetId: "preset-gpt-dragon",
      displayName: "GPT",
      harness: "codex",
      canonicalModelFamily: "gpt",
      modelSlug: "",
      seatRole: "lead",
      lifecycleState: "active",
      roleMonogram: "QA",
      seatObjectId: OBJ_DESK_GPT,
      approvalMode: "manual",
      autonomyMode: "living",
      trustProfile: "user_trusted",
      userPaused: false,
      autoWake: {
        enabled: false,
        schedule: { kind: "interval", minutes: 2_880 },
        prompt: { kind: "builtin", key: "status_note" },
        activeHours: null,
        skipWhenQuiet: true,
      },
    },
    {
      seatId: SEAT_ARCHIVIST,
      projectId: POD_ART,
      presetId: "preset-grok",
      displayName: translate(locale, "demo.seat.archivist"),
      harness: "grok",
      canonicalModelFamily: "grok",
      modelSlug: "",
      seatRole: "lead",
      lifecycleState: "active",
      roleMonogram: "RS",
      seatObjectId: OBJ_RESEARCH_NOOK,
      approvalMode: "manual",
      autonomyMode: "silent",
      trustProfile: "user_trusted",
      userPaused: false,
    },
  ];
}
