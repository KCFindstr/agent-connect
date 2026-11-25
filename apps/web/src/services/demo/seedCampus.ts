/** Starter sunlit Guildhouse: 12×10 honey-oak hall + cream-stone terrace, two Project Pods, four seats. */
import type { ProjectPod, SeatInstance, StationKind, TownObject, TownTile } from "@agc/shared-types";

import {
  DAY_MS,
  DEMO_REPO_PATH,
  OBJ_DESK_CLAUDE,
  OBJ_DESK_GPT,
  OBJ_DESK_HAGEMI,
  OBJ_RESEARCH_NOOK,
  OBJ_WHITEBOARD_CORE,
  POD_ART,
  POD_CORE,
  SEAT_ARCHIVIST,
  SEAT_CLAUDE,
  SEAT_GPT,
  SEAT_HAGEMI,
  isoAgo,
} from "./constants";

const WIDTH = 12;
const DEPTH = 10;

export function seedTiles(): TownTile[] {
  const tiles: TownTile[] = [];
  for (let gx = 0; gx < WIDTH; gx += 1) {
    for (let gz = 0; gz < DEPTH; gz += 1) {
      tiles.push({ gx, gz, tileKind: gz >= DEPTH - 2 ? "tile_stone" : "tile_wood", variant: null });
    }
  }
  return tiles;
}

function obj(
  id: string,
  kind: StationKind,
  assetId: string,
  gx: number,
  gz: number,
  projectId: string | null,
  label: string,
): TownObject {
  return { id, kind, assetId, gx, gz, rot: 0, projectId, metadata: { label } };
}

export function seedObjects(): TownObject[] {
  return [
    obj(OBJ_DESK_HAGEMI, "coding_desk", "coding_desk", 1, 1, POD_CORE, "Hagemi's Coding Desk"),
    obj(OBJ_DESK_CLAUDE, "coding_desk", "coding_desk", 4, 1, POD_CORE, "Claude's Coding Desk"),
    obj(OBJ_DESK_GPT, "coding_desk", "coding_desk", 1, 4, POD_CORE, "GPT's Coding Desk"),
    obj(OBJ_WHITEBOARD_CORE, "guild_whiteboard", "whiteboard", 4, 4, POD_CORE, "Guild Whiteboard"),
    obj("obj-browser-bay", "browser_bay", "browser_bay", 5, 6, POD_CORE, "Browser / CUA Bay"),
    obj("obj-quest-bell", "quest_bell", "quest_bell", 0, 6, POD_CORE, "Quest Bell"),
    obj("obj-drawing-corner", "drawing_corner", "drawing_corner", 9, 1, POD_ART, "Drawing Corner"),
    obj(OBJ_RESEARCH_NOOK, "research_nook", "research_nook", 8, 4, POD_ART, "Research Nook"),
    obj("obj-plant-hall", "decor", "prop_plant", 0, 0, null, "Potted Fern"),
    obj("obj-plant-window", "decor", "prop_plant", 7, 0, null, "Sunny Monstera"),
    obj("obj-lantern-east", "decor", "prop_lantern", 11, 0, null, "Paper Lantern"),
    obj("obj-tea-table", "decor", "prop_cafe", 7, 8, null, "Tea Table"),
    obj("obj-lantern-terrace", "decor", "prop_lantern", 0, 9, null, "Terrace Lantern"),
    obj("obj-plant-terrace", "decor", "prop_plant", 11, 9, null, "Terrace Olive"),
  ];
}

export function seedProjects(): ProjectPod[] {
  return [
    {
      id: POD_CORE,
      name: "Agent Connect · Core",
      repoPath: DEMO_REPO_PATH,
      repoTrustHash: "trust-7f3a9c",
      accentColor: "#8B74F5",
      shapeGlyph: "diamond",
      collaborationMode: "guild_swarm",
      allowMultipleSeatsPerFamily: false,
      coordinatorSeatId: SEAT_CLAUDE,
      whiteboardObjectId: OBJ_WHITEBOARD_CORE,
      policyRevision: 4,
      orphanedAt: null,
      createdAt: isoAgo(9 * DAY_MS),
    },
    {
      id: POD_ART,
      name: "Guild Art & Research",
      repoPath: "D:/Guild/art-and-research",
      repoTrustHash: null,
      accentColor: "#45C48A",
      shapeGlyph: "star",
      collaborationMode: "hybrid_isolated",
      allowMultipleSeatsPerFamily: false,
      coordinatorSeatId: SEAT_ARCHIVIST,
      whiteboardObjectId: null,
      policyRevision: 1,
      orphanedAt: null,
      createdAt: isoAgo(3 * DAY_MS),
    },
  ];
}

export function seedSeats(): SeatInstance[] {
  return [
    {
      seatId: SEAT_HAGEMI,
      projectId: POD_CORE,
      presetId: "preset-gemini-hagemi",
      displayName: "Hagemi",
      harness: "acp",
      canonicalModelFamily: "gemini",
      modelSlug: "gemini-3-pro",
      seatRole: "lead",
      lifecycleState: "active",
      roleMonogram: "UI",
      seatObjectId: OBJ_DESK_HAGEMI,
      approvalMode: "auto_workspace",
      autonomyMode: "living",
      trustProfile: "user_trusted",
      keepWarm: true,
      userPaused: false,
    },
    {
      seatId: SEAT_CLAUDE,
      projectId: POD_CORE,
      presetId: "preset-claude-scholar",
      displayName: "Claude",
      harness: "claude_code",
      canonicalModelFamily: "claude",
      modelSlug: "claude-opus-5-5",
      seatRole: "lead",
      lifecycleState: "active",
      roleMonogram: "AR",
      seatObjectId: OBJ_DESK_CLAUDE,
      approvalMode: "manual",
      autonomyMode: "living",
      trustProfile: "user_trusted",
      keepWarm: true,
      userPaused: false,
    },
    {
      seatId: SEAT_GPT,
      projectId: POD_CORE,
      presetId: "preset-gpt-dragon",
      displayName: "GPT",
      harness: "codex",
      canonicalModelFamily: "gpt",
      modelSlug: "gpt-5.5-codex",
      seatRole: "lead",
      lifecycleState: "active",
      roleMonogram: "QA",
      seatObjectId: OBJ_DESK_GPT,
      approvalMode: "manual",
      autonomyMode: "work_focused",
      trustProfile: "user_trusted",
      keepWarm: false,
      userPaused: false,
    },
    {
      seatId: SEAT_ARCHIVIST,
      projectId: POD_ART,
      presetId: "preset-claude-archivist",
      displayName: "Archivist",
      harness: "claude_code",
      canonicalModelFamily: "claude",
      modelSlug: "claude-sonnet-5-5",
      seatRole: "lead",
      lifecycleState: "active",
      roleMonogram: "RS",
      seatObjectId: OBJ_RESEARCH_NOOK,
      approvalMode: "manual",
      autonomyMode: "silent",
      trustProfile: "untrusted",
      keepWarm: false,
      userPaused: false,
    },
  ];
}
