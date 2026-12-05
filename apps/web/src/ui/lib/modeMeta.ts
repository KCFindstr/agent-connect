import type { ApprovalMode, CollaborationMode } from "@acr/shared-types";

import type { TranslationKey } from "../../i18n";
import type { ShapeKind } from "./shapes";
import type { JewelTone } from "./tones";

/** Colour + shape + copy for a mode chip; colour is never the only signal. */
export interface ModeVisual {
  tone: JewelTone;
  shape: ShapeKind;
  labelKey: TranslationKey;
  descriptionKey: TranslationKey;
}

export const APPROVAL_MODE_VISUALS: Readonly<Record<ApprovalMode | "smart", ModeVisual>> = {
  manual: {
    tone: "sky",
    shape: "circle",
    labelKey: "approvalMode.manual",
    descriptionKey: "approvalMode.manual.description",
  },
  auto_workspace: {
    tone: "mint",
    shape: "diamond",
    labelKey: "approvalMode.auto_workspace",
    descriptionKey: "approvalMode.auto_workspace.description",
  },
  smart: {
    tone: "lavender",
    shape: "star",
    labelKey: "approvalMode.smart",
    descriptionKey: "approvalMode.smart.description",
  },
  full_control: {
    tone: "rose",
    shape: "triangle",
    labelKey: "approvalMode.full_control",
    descriptionKey: "approvalMode.full_control.description",
  },
};

export const COLLABORATION_MODE_VISUALS: Readonly<Record<CollaborationMode, ModeVisual>> = {
  guild_swarm: {
    tone: "gold",
    shape: "hexagon",
    labelKey: "collaborationMode.guild_swarm",
    descriptionKey: "collaborationMode.guild_swarm.description",
  },
  native_team: {
    tone: "lavender",
    shape: "pentagon",
    labelKey: "collaborationMode.native_team",
    descriptionKey: "collaborationMode.native_team.description",
  },
  hybrid_isolated: {
    tone: "sky",
    shape: "square",
    labelKey: "collaborationMode.hybrid_isolated",
    descriptionKey: "collaborationMode.hybrid_isolated.description",
  },
};
