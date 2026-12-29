/**
 * Pure immutable state reducer for the overlaid N-column Guild Workbench (1..4 column groups).
 * Zero React or store side effects: every transition returns a fresh state or the exact input
 * reference when the action is a no-op.
 */
import type { SeatId } from "@acr/shared-types";

import { clampDockedWidthPx, normalizeGroupWeights, resizeAdjacentGroups } from "./workbenchLayout";
import {
  diffTabId,
  isEphemeralWorkbenchTabKind,
  MAX_WORKBENCH_GROUPS,
  WORKBENCH_DEFAULT_DOCKED_WIDTH_PX,
  WORKBENCH_MIN_DOCKED_WIDTH_PX,
  type ActiveConversationTarget,
  type WorkbenchGroup,
  type WorkbenchMode,
  type WorkbenchState,
  type WorkbenchTab,
} from "./workbenchTypes";

export type OpenWorkbenchTabInput = Omit<WorkbenchTab, "id"> & { id?: string };

export interface OpenWorkbenchTabOptions {
  groupId?: string;
  preview?: boolean;
  openBeside?: boolean;
  mode?: Exclude<WorkbenchMode, "closed">;
}

/** Deterministic default tab ID when callers omit an explicit `id`. */
export function defaultWorkbenchTabId(tab: OpenWorkbenchTabInput): string {
  switch (tab.kind) {
    case "seat_chat":
    case "changes":
    case "subagents":
    case "seat_profile":
    case "seat_treats":
      return tab.childId ? `seat:${tab.seatId ?? "unknown"}:${tab.childId}` : `seat:${tab.seatId ?? "unknown"}`;
    case "project_talk":
      return `project_talk:${tab.projectId ?? "unknown"}`;
    case "project_changes":
      return `project_changes:${tab.projectId ?? "unknown"}`;
    case "whiteboard":
      return `whiteboard:${tab.projectId ?? "unknown"}`;
    case "artifact":
      return `artifact:${tab.artifactId ?? tab.relPath ?? "unknown"}`;
    case "attachment":
      return `attachment:${tab.attachmentId ?? "unknown"}`;
    case "file":
      return `file:${tab.projectId ?? ""}:${tab.seatId ?? "_root"}:${tab.relPath ?? "unknown"}`;
    case "diff":
      return diffTabId(tab);
    case "activity":
      return `activity:${tab.projectId ?? "global"}`;
    case "roster":
      return "roster:global";
    case "dev_log":
      return "dev_log:global";
    case "btw":
      return `btw:${tab.seatId ?? "unknown"}`;
  }
}

function nextGroupId(groups: readonly WorkbenchGroup[]): string {
  let maxNum = 0;
  for (const group of groups) {
    const match = /^group-(\d+)$/.exec(group.id);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed) && parsed > maxNum) maxNum = parsed;
    }
  }
  let candidate = maxNum + 1;
  const existing = new Set(groups.map((g) => g.id));
  while (existing.has(`group-${candidate}`)) candidate += 1;
  return `group-${candidate}`;
}

function withNormalizedWeights(groups: readonly WorkbenchGroup[]): WorkbenchGroup[] {
  if (groups.length === 0) return [];
  const weights = normalizeGroupWeights(groups.map((g) => g.weight));
  return groups.map((group, index) => ({
    ...group,
    weight: weights[index] ?? 1 / groups.length,
  }));
}

function pruneTabHistory(history: readonly string[] | undefined, tabs: readonly WorkbenchTab[]): string[] {
  if (!history || history.length === 0 || tabs.length === 0) return [];
  const live = new Set(tabs.map((tab) => tab.id));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of history) {
    if (!live.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function recordTabActivation(
  history: readonly string[] | undefined,
  tabs: readonly WorkbenchTab[],
  activeTabId: string | null,
  previousActiveTabId?: string | null,
): string[] {
  const base = pruneTabHistory(history, tabs);
  // Seed legacy groups that did not record history yet with their previous active tab before recording the new one.
  if (previousActiveTabId && tabs.some((t) => t.id === previousActiveTabId) && !base.includes(previousActiveTabId)) {
    base.push(previousActiveTabId);
  }
  if (!activeTabId || !tabs.some((t) => t.id === activeTabId)) return base;
  const filtered = base.filter((id) => id !== activeTabId);
  filtered.push(activeTabId);
  return filtered;
}

function recordGroupActivation(
  history: readonly string[] | undefined,
  groups: readonly WorkbenchGroup[],
  activeGroupId: string | null,
  previousActiveGroupId?: string | null,
): string[] {
  const live = new Set(groups.map((group) => group.id));
  const base: string[] = [];
  const seen = new Set<string>();
  for (const id of history ?? []) {
    if (!live.has(id) || seen.has(id)) continue;
    seen.add(id);
    base.push(id);
  }
  if (previousActiveGroupId && live.has(previousActiveGroupId) && !seen.has(previousActiveGroupId)) {
    base.push(previousActiveGroupId);
  }
  if (!activeGroupId || !live.has(activeGroupId)) return base;
  const filtered = base.filter((id) => id !== activeGroupId);
  filtered.push(activeGroupId);
  return filtered;
}

function resolveTabActiveAfterRemoval(
  tabs: readonly WorkbenchTab[],
  removedIndex: number,
  currentActiveId: string | null,
  history?: readonly string[],
): string | null {
  if (tabs.length === 0) return null;
  if (currentActiveId !== null && tabs.some((t) => t.id === currentActiveId)) {
    return currentActiveId;
  }
  if (history && history.length > 0) {
    const live = new Set(tabs.map((t) => t.id));
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const candidate = history[i];
      if (candidate !== undefined && live.has(candidate)) return candidate;
    }
  }
  const fallbackIndex = Math.min(removedIndex, tabs.length - 1);
  return tabs[fallbackIndex]?.id ?? tabs[0]?.id ?? null;
}

function resolveGroupActiveAfterRemoval(
  groups: readonly WorkbenchGroup[],
  removedIndex: number,
  removedGroupId: string,
  currentActiveGroupId: string | null,
  history?: readonly string[],
): string | null {
  if (groups.length === 0) return null;
  if (currentActiveGroupId !== removedGroupId && currentActiveGroupId !== null && groups.some((g) => g.id === currentActiveGroupId)) {
    return currentActiveGroupId;
  }
  if (history && history.length > 0) {
    const live = new Set(groups.map((g) => g.id));
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const candidate = history[i];
      if (candidate !== undefined && live.has(candidate)) return candidate;
    }
  }
  return groups[Math.min(removedIndex, groups.length - 1)]?.id ?? groups[0]?.id ?? null;
}

export function buildTab(input: OpenWorkbenchTabInput, preview: boolean): WorkbenchTab {
  const id = input.id && input.id.length > 0 ? input.id : defaultWorkbenchTabId(input);
  return {
    id,
    ...(input.duplicateOf !== undefined ? { duplicateOf: input.duplicateOf } : {}),
    kind: input.kind,
    title: input.title,
    ...(input.seatId !== undefined ? { seatId: input.seatId } : {}),
    ...(input.childId !== undefined ? { childId: input.childId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.artifactId !== undefined ? { artifactId: input.artifactId } : {}),
    ...(input.attachmentId !== undefined ? { attachmentId: input.attachmentId } : {}),
    ...(input.attachmentMime !== undefined ? { attachmentMime: input.attachmentMime } : {}),
    ...(input.attachmentSizeBytes !== undefined ? { attachmentSizeBytes: input.attachmentSizeBytes } : {}),
    ...(input.relPath !== undefined ? { relPath: input.relPath } : {}),
    ...(input.oldPath !== undefined ? { oldPath: input.oldPath } : {}),
    ...(input.diffSource !== undefined ? { diffSource: input.diffSource } : {}),
    ...(input.focusLine !== undefined ? { focusLine: input.focusLine } : {}),
    ...(input.focusEndLine !== undefined ? { focusEndLine: input.focusEndLine } : {}),
    ...(input.focusLine !== undefined ? { focusNonce: input.focusNonce ?? 1 } : {}),
    preview,
  };
}

/**
 * Build a new tab with a globally unique `id` across all workbench groups.
 * If another group already holds `tabId`, mint a `#dup-N` ID linked via `duplicateOf` so
 * dragging the two tabs into the same column never collapses them.
 */
function buildUniqueTab(state: WorkbenchState, input: OpenWorkbenchTabInput, tabId: string, preview: boolean): WorkbenchTab {
  const candidate = buildTab({ ...input, id: tabId }, preview);
  const exists = state.groups.some((group) => group.tabs.some((tab) => tab.id === candidate.id));
  if (!exists) return candidate;
  const cloned = cloneTab(state, candidate);
  return { ...cloned, preview };
}

function mergeUpdatedTab(existing: WorkbenchTab, incoming: OpenWorkbenchTabInput, preview: boolean): WorkbenchTab {
  const next: WorkbenchTab = {
    ...existing,
    kind: incoming.kind,
    title: incoming.title,
    ...(incoming.seatId !== undefined ? { seatId: incoming.seatId } : {}),
    ...(incoming.childId !== undefined ? { childId: incoming.childId } : {}),
    ...(incoming.projectId !== undefined ? { projectId: incoming.projectId } : {}),
    ...(incoming.artifactId !== undefined ? { artifactId: incoming.artifactId } : {}),
    ...(incoming.attachmentId !== undefined ? { attachmentId: incoming.attachmentId } : {}),
    ...(incoming.attachmentMime !== undefined ? { attachmentMime: incoming.attachmentMime } : {}),
    ...(incoming.attachmentSizeBytes !== undefined ? { attachmentSizeBytes: incoming.attachmentSizeBytes } : {}),
    ...(incoming.relPath !== undefined ? { relPath: incoming.relPath } : {}),
    ...(incoming.oldPath !== undefined ? { oldPath: incoming.oldPath } : {}),
    ...(incoming.diffSource !== undefined ? { diffSource: incoming.diffSource } : {}),
    ...(incoming.focusLine !== undefined ? { focusLine: incoming.focusLine } : {}),
    // Opening non-preview pins an existing preview tab; opening preview never demotes a pinned tab.
    preview: preview ? Boolean(existing.preview) : false,
  };
  if (incoming.kind === "diff" && incoming.oldPath === undefined) {
    delete next.oldPath;
  }
  if (incoming.focusEndLine !== undefined) {
    next.focusEndLine = incoming.focusEndLine;
  } else if (incoming.focusLine !== undefined) {
    delete next.focusEndLine;
  }
  if (incoming.focusLine !== undefined) {
    next.focusNonce = (existing.focusNonce ?? 0) + 1;
  }
  return next;
}

export function createInitialWorkbenchState(dockedWidthPx = WORKBENCH_DEFAULT_DOCKED_WIDTH_PX): WorkbenchState {
  const safeWidth =
    Number.isFinite(dockedWidthPx) && dockedWidthPx > 0
      ? Math.max(WORKBENCH_MIN_DOCKED_WIDTH_PX, Math.round(dockedWidthPx))
      : WORKBENCH_DEFAULT_DOCKED_WIDTH_PX;
  return {
    mode: "closed",
    dockedWidthPx: safeWidth,
    groups: [],
    activeGroupId: null,
    groupHistory: [],
    soloGroupId: null,
  };
}

/**
 * Open a tab in the workbench.
 * - Auto-opens from `"closed"` to `"docked"` (or `options.mode`).
 * - Focuses an existing matching tab (pinning it if opened non-preview).
 * - When `preview: true`, replaces any existing preview tab in the target group.
 * - Supports `openBeside: true` to target or create a column to the right (up to `MAX_WORKBENCH_GROUPS`).
 */
export function openTab(
  state: WorkbenchState,
  tabInput: OpenWorkbenchTabInput,
  options: OpenWorkbenchTabOptions = {},
): WorkbenchState {
  const preview = options.preview ?? Boolean(tabInput.preview);
  const tabId = tabInput.id && tabInput.id.length > 0 ? tabInput.id : defaultWorkbenchTabId(tabInput);
  const nextMode: WorkbenchMode = state.mode === "closed" ? (options.mode ?? "docked") : state.mode;

  // Empty workbench: create the first group.
  if (state.groups.length === 0) {
    const newGroup: WorkbenchGroup = {
      id: nextGroupId(state.groups),
      tabs: [buildTab({ ...tabInput, id: tabId }, preview)],
      activeTabId: tabId,
      tabHistory: [tabId],
      weight: 1,
    };
    return {
      ...state,
      mode: nextMode,
      groups: [newGroup],
      activeGroupId: newGroup.id,
      groupHistory: [newGroup.id],
      soloGroupId: null,
    };
  }

  const activeGroupIndex = Math.max(
    0,
    state.activeGroupId ? state.groups.findIndex((g) => g.id === state.activeGroupId) : 0,
  );

  // Resolve target group when openBeside is requested.
  if (options.openBeside) {
    const rightIndex = activeGroupIndex + 1;
    if (rightIndex < state.groups.length) {
      const rightGroup = state.groups[rightIndex];
      if (rightGroup) {
        return openTab(state, { ...tabInput, id: tabId }, { ...options, openBeside: false, groupId: rightGroup.id });
      }
    }
    if (state.groups.length < MAX_WORKBENCH_GROUPS) {
      const sourceGroup = state.groups[activeGroupIndex];
      const splitWeight = (sourceGroup?.weight ?? 1 / state.groups.length) / 2;
      const besideTab = buildUniqueTab(state, tabInput, tabId, preview);
      const newGroup: WorkbenchGroup = {
        id: nextGroupId(state.groups),
        tabs: [besideTab],
        activeTabId: besideTab.id,
        tabHistory: [besideTab.id],
        weight: splitWeight,
      };
      const updatedGroups = state.groups.map((group, idx) =>
        idx === activeGroupIndex ? { ...group, weight: splitWeight } : group,
      );
      updatedGroups.splice(activeGroupIndex + 1, 0, newGroup);
      const normalizedGroups = withNormalizedWeights(updatedGroups);
      return {
        ...state,
        mode: nextMode,
        groups: normalizedGroups,
        activeGroupId: newGroup.id,
        groupHistory: recordGroupActivation(state.groupHistory, normalizedGroups, newGroup.id, state.activeGroupId),
        soloGroupId: null,
      };
    }
    const lastGroup = state.groups[state.groups.length - 1];
    if (lastGroup) {
      return openTab(state, { ...tabInput, id: tabId }, { ...options, openBeside: false, groupId: lastGroup.id });
    }
  }

  const explicitGroup = options.groupId ? state.groups.find((g) => g.id === options.groupId) : undefined;
  const targetGroup = explicitGroup ?? state.groups[activeGroupIndex] ?? state.groups[0];
  if (!targetGroup) return state;

  // Prefer an existing tab with the same identity and kind before switching another copy in place.
  const matches = (tab: WorkbenchTab): boolean => tab.id === tabId || tab.duplicateOf === tabId;
  const matchesKind = (tab: WorkbenchTab): boolean => matches(tab) && tab.kind === tabInput.kind;
  const pickFromGroup = (group: WorkbenchGroup | undefined, predicate: (tab: WorkbenchTab) => boolean): WorkbenchTab | undefined =>
    group?.tabs.find((t) => t.id === tabId && predicate(t))
    ?? group?.tabs.find((t) => t.id === group.activeTabId && predicate(t))
    ?? group?.tabs.find(predicate);

  let matchedGroup: WorkbenchGroup | undefined;
  let matchedTab: WorkbenchTab | undefined;
  if (targetGroup.tabs.some(matchesKind)) {
    matchedGroup = targetGroup;
    matchedTab = pickFromGroup(targetGroup, matchesKind);
  } else if (!explicitGroup) {
    matchedGroup =
      state.groups.find((g) => g.tabs.some((t) => t.id === tabId && matchesKind(t)))
      ?? state.groups.find((g) => g.tabs.some(matchesKind));
    matchedTab = pickFromGroup(matchedGroup, matchesKind);
  }
  if (!matchedTab) {
    if (targetGroup.tabs.some(matches)) {
      matchedGroup = targetGroup;
      matchedTab = pickFromGroup(targetGroup, matches);
    } else if (!explicitGroup) {
      matchedGroup =
        state.groups.find((g) => g.tabs.some((t) => t.id === tabId))
        ?? state.groups.find((g) => g.tabs.some(matches));
      matchedTab = pickFromGroup(matchedGroup, matches);
    }
  }

  if (matchedGroup && matchedTab) {
    const groups = state.groups.map((group) => {
      if (group.id !== matchedGroup.id) return group;
      const nextTabs = group.tabs.map((tab) => (tab.id === matchedTab.id ? mergeUpdatedTab(tab, tabInput, preview) : tab));
      return {
        ...group,
        tabs: nextTabs,
        activeTabId: matchedTab.id,
        tabHistory: recordTabActivation(group.tabHistory, nextTabs, matchedTab.id, group.activeTabId),
      };
    });
    return {
      ...state,
      mode: nextMode,
      groups,
      activeGroupId: matchedGroup.id,
      groupHistory: recordGroupActivation(state.groupHistory, groups, matchedGroup.id, state.activeGroupId),
      soloGroupId: state.soloGroupId !== null && state.soloGroupId !== matchedGroup.id ? null : state.soloGroupId,
    };
  }

  // No existing match: replace an existing preview tab in the target group when opening in preview mode.
  const newTab = buildUniqueTab(state, tabInput, tabId, preview);
  const groups = state.groups.map((group) => {
    if (group.id !== targetGroup.id) return group;
    if (preview) {
      const previewIndex = group.tabs.findIndex((t) => t.preview === true);
      if (previewIndex >= 0) {
        const nextTabs = group.tabs.slice();
        nextTabs[previewIndex] = newTab;
        return {
          ...group,
          tabs: nextTabs,
          activeTabId: newTab.id,
          tabHistory: recordTabActivation(group.tabHistory, nextTabs, newTab.id, group.activeTabId),
        };
      }
    }
    const nextTabs = [...group.tabs, newTab];
    return {
      ...group,
      tabs: nextTabs,
      activeTabId: newTab.id,
      tabHistory: recordTabActivation(group.tabHistory, nextTabs, newTab.id, group.activeTabId),
    };
  });

  return {
    ...state,
    mode: nextMode,
    groups,
    activeGroupId: targetGroup.id,
    groupHistory: recordGroupActivation(state.groupHistory, groups, targetGroup.id, state.activeGroupId),
    soloGroupId: state.soloGroupId !== null && state.soloGroupId !== targetGroup.id ? null : state.soloGroupId,
  };
}

function cloneTab(state: WorkbenchState, tab: WorkbenchTab): WorkbenchTab {
  const duplicateOf = tab.duplicateOf ?? tab.id;
  const ids = new Set(state.groups.flatMap((group) => group.tabs.map((entry) => entry.id)));
  let suffix = 1;
  while (ids.has(`${duplicateOf}#dup-${suffix}`)) suffix += 1;
  return { ...tab, id: `${duplicateOf}#dup-${suffix}`, duplicateOf, preview: false };
}

/** Switch an existing tab's view kind in place without opening a new tab or changing its ID. */
export function switchTabKind(
  state: WorkbenchState,
  groupId: string,
  tabId: string,
  kind: WorkbenchTab["kind"],
  options: { clearChild?: boolean } = {},
): WorkbenchState {
  const group = state.groups.find((g) => g.id === groupId);
  const target = group?.tabs.find((tab) => tab.id === tabId);
  if (!group || !target) return state;

  const clearingChild = Boolean(options.clearChild) && target.childId !== undefined;
  const nextMode: WorkbenchMode = state.mode === "closed" ? "docked" : state.mode;
  const nextSolo = state.soloGroupId !== null && state.soloGroupId !== groupId ? null : state.soloGroupId;
  if (
    target.kind === kind &&
    !target.preview &&
    !clearingChild &&
    state.mode === nextMode &&
    state.activeGroupId === groupId &&
    group.activeTabId === tabId &&
    state.soloGroupId === nextSolo
  ) {
    return state;
  }

  const updated: WorkbenchTab = { ...target, kind, preview: false };
  if (clearingChild) delete updated.childId;

  const nextGroups = state.groups.map((g) =>
    g.id === groupId
      ? (() => {
          const nextTabs = g.tabs.map((tab) => (tab.id === tabId ? updated : tab));
          return {
            ...g,
            tabs: nextTabs,
            activeTabId: tabId,
            tabHistory: recordTabActivation(g.tabHistory, nextTabs, tabId, g.activeTabId),
          };
        })()
      : g,
  );

  return {
    ...state,
    mode: nextMode,
    activeGroupId: groupId,
    groupHistory: recordGroupActivation(state.groupHistory, nextGroups, groupId, state.activeGroupId),
    soloGroupId: nextSolo,
    groups: nextGroups,
  };
}

/** Insert a pinned copy after the source and focus it. */
export function duplicateTab(state: WorkbenchState, groupId: string, tabId: string): WorkbenchState {
  const group = state.groups.find((g) => g.id === groupId);
  if (!group) return state;
  const index = group.tabs.findIndex((tab) => tab.id === tabId);
  const source = group.tabs[index];
  if (!source || source.kind === "btw") return state;

  const duplicate = cloneTab(state, source);
  const tabs = group.tabs.slice();
  tabs.splice(index + 1, 0, duplicate);
  const nextGroups = state.groups.map((g) =>
    g === group
      ? {
          ...g,
          tabs,
          activeTabId: duplicate.id,
          tabHistory: recordTabActivation(g.tabHistory, tabs, duplicate.id, g.activeTabId),
        }
      : g,
  );
  return {
    ...state,
    mode: state.mode === "closed" ? "docked" : state.mode,
    activeGroupId: groupId,
    groupHistory: recordGroupActivation(state.groupHistory, nextGroups, groupId, state.activeGroupId),
    soloGroupId: state.soloGroupId === groupId ? groupId : null,
    groups: nextGroups,
  };
}

/** Pin a preview tab so subsequent single-click previews do not replace it. */
export function pinTab(state: WorkbenchState, groupId: string, tabId: string): WorkbenchState {
  const group = state.groups.find((g) => g.id === groupId);
  const tab = group?.tabs.find((t) => t.id === tabId);
  if (!group || !tab || !tab.preview) return state;

  return {
    ...state,
    groups: state.groups.map((g) =>
      g.id === groupId
        ? {
            ...g,
            tabs: g.tabs.map((t) => (t.id === tabId ? { ...t, preview: false } : t)),
          }
        : g,
    ),
  };
}

/** Focus an existing tab inside `groupId` and make `groupId` active. */
export function focusTab(state: WorkbenchState, groupId: string, tabId: string): WorkbenchState {
  const group = state.groups.find((g) => g.id === groupId);
  if (!group || !group.tabs.some((t) => t.id === tabId)) return state;

  const nextMode: WorkbenchMode = state.mode === "closed" ? "docked" : state.mode;
  const nextSolo = state.soloGroupId !== null && state.soloGroupId !== groupId ? null : state.soloGroupId;
  if (
    state.mode === nextMode &&
    state.activeGroupId === groupId &&
    group.activeTabId === tabId &&
    state.soloGroupId === nextSolo
  ) {
    return state;
  }

  const nextGroups = state.groups.map((g) =>
    g.id === groupId
      ? {
          ...g,
          activeTabId: tabId,
          tabHistory: recordTabActivation(g.tabHistory, g.tabs, tabId, g.activeTabId),
        }
      : g,
  );
  return {
    ...state,
    mode: nextMode,
    activeGroupId: groupId,
    groupHistory: recordGroupActivation(state.groupHistory, nextGroups, groupId, state.activeGroupId),
    soloGroupId: nextSolo,
    groups: nextGroups,
  };
}

/**
 * Split the given (or active) tab into a new column group immediately to its right,
 * up to `MAX_WORKBENCH_GROUPS` (4).
 * - Multi-tab source group: moves the tab out of the source group into the new right group.
 * - Single-tab source group: clones the pinned tab into the new right group so both columns stay valid.
 * - Already at `MAX_WORKBENCH_GROUPS`: no-op.
 */
export function splitTabRight(state: WorkbenchState, groupId?: string, tabId?: string): WorkbenchState {
  if (state.groups.length === 0 || state.groups.length >= MAX_WORKBENCH_GROUPS) return state;

  const sourceIndex = groupId
    ? state.groups.findIndex((g) => g.id === groupId)
    : state.activeGroupId
      ? state.groups.findIndex((g) => g.id === state.activeGroupId)
      : 0;
  if (sourceIndex < 0) return state;

  const sourceGroup = state.groups[sourceIndex];
  if (!sourceGroup || sourceGroup.tabs.length === 0) return state;

  const resolvedTabId = tabId ?? sourceGroup.activeTabId ?? sourceGroup.tabs[0]?.id ?? null;
  if (!resolvedTabId) return state;

  const tabIndex = sourceGroup.tabs.findIndex((t) => t.id === resolvedTabId);
  if (tabIndex < 0) return state;
  const sourceTab = sourceGroup.tabs[tabIndex];
  if (!sourceTab) return state;
  // A seat owns one `/btw` side question, so splitting a lone `/btw` tab must not clone it.
  if (sourceGroup.tabs.length === 1 && sourceTab.kind === "btw") return state;

  const splitWeight = sourceGroup.weight / 2;
  const pinnedSplitTab: WorkbenchTab = sourceGroup.tabs.length === 1
    ? cloneTab(state, sourceTab)
    : { ...sourceTab, preview: false };
  const newGroup: WorkbenchGroup = {
    id: nextGroupId(state.groups),
    tabs: [pinnedSplitTab],
    activeTabId: pinnedSplitTab.id,
    tabHistory: [pinnedSplitTab.id],
    weight: splitWeight,
  };

  let nextSourceGroup: WorkbenchGroup;
  if (sourceGroup.tabs.length > 1) {
    const remainingTabs = sourceGroup.tabs.filter((_, idx) => idx !== tabIndex);
    const nextActive = resolveTabActiveAfterRemoval(remainingTabs, tabIndex, sourceGroup.activeTabId, sourceGroup.tabHistory);
    nextSourceGroup = {
      ...sourceGroup,
      tabs: remainingTabs,
      activeTabId: nextActive,
      tabHistory: recordTabActivation(sourceGroup.tabHistory, remainingTabs, nextActive),
      weight: splitWeight,
    };
  } else {
    nextSourceGroup = {
      ...sourceGroup,
      tabs: [{ ...sourceTab, preview: false }],
      activeTabId: sourceTab.id,
      tabHistory: [sourceTab.id],
      weight: splitWeight,
    };
  }

  const nextGroups = state.groups.slice();
  nextGroups[sourceIndex] = nextSourceGroup;
  nextGroups.splice(sourceIndex + 1, 0, newGroup);
  const normalizedGroups = withNormalizedWeights(nextGroups);

  return {
    ...state,
    mode: state.mode === "closed" ? "docked" : state.mode,
    groups: normalizedGroups,
    activeGroupId: newGroup.id,
    groupHistory: recordGroupActivation(state.groupHistory, normalizedGroups, newGroup.id, state.activeGroupId),
    soloGroupId: null,
  };
}

/**
 * Move a tab within the same group (reordering to `targetIndex`) or into another existing group.
 * Cleans up an emptied source group and re-normalizes remaining group weights.
 */
export function moveTabToGroup(
  state: WorkbenchState,
  fromGroupId: string,
  tabId: string,
  toGroupId: string,
  targetIndex?: number,
): WorkbenchState {
  const fromIdx = state.groups.findIndex((g) => g.id === fromGroupId);
  const toIdx = state.groups.findIndex((g) => g.id === toGroupId);
  if (fromIdx < 0 || toIdx < 0) return state;

  const fromGroup = state.groups[fromIdx];
  const toGroup = state.groups[toIdx];
  if (!fromGroup || !toGroup) return state;

  const tabIdx = fromGroup.tabs.findIndex((t) => t.id === tabId);
  if (tabIdx < 0) return state;
  const movingTab = fromGroup.tabs[tabIdx];
  if (!movingTab) return state;

  // Reorder inside the same group.
  if (fromGroupId === toGroupId) {
    const maxPos = fromGroup.tabs.length - 1;
    const clampedIndex =
      targetIndex === undefined || !Number.isFinite(targetIndex)
        ? maxPos
        : Math.min(Math.max(0, Math.floor(targetIndex)), maxPos);
    const reordered = fromGroup.tabs.filter((_, idx) => idx !== tabIdx);
    reordered.splice(clampedIndex, 0, movingTab);
    const nextGroups = state.groups.map((g) =>
      g.id === fromGroupId
        ? {
            ...g,
            tabs: reordered,
            activeTabId: movingTab.id,
            tabHistory: recordTabActivation(g.tabHistory, reordered, movingTab.id, g.activeTabId),
          }
        : g,
    );
    return {
      ...state,
      activeGroupId: fromGroupId,
      groupHistory: recordGroupActivation(state.groupHistory, nextGroups, fromGroupId, state.activeGroupId),
      groups: nextGroups,
    };
  }

  // Cross-group move: explicitly moving a tab into another group pins it so a group never holds two previews.
  const movedTab: WorkbenchTab = { ...movingTab, preview: false };
  const remainingFromTabs = fromGroup.tabs.filter((_, idx) => idx !== tabIdx);
  const existingInTarget = toGroup.tabs.findIndex((t) => t.id === tabId);
  let nextToTabs: WorkbenchTab[];
  if (existingInTarget >= 0) {
    nextToTabs = toGroup.tabs.slice();
    nextToTabs[existingInTarget] = movedTab;
  } else {
    const insertAt =
      targetIndex === undefined || !Number.isFinite(targetIndex)
        ? toGroup.tabs.length
        : Math.min(Math.max(0, Math.floor(targetIndex)), toGroup.tabs.length);
    nextToTabs = toGroup.tabs.slice();
    nextToTabs.splice(insertAt, 0, movedTab);
  }

  const nextGroups: WorkbenchGroup[] = [];
  for (const group of state.groups) {
    if (group.id === fromGroupId) {
      if (remainingFromTabs.length > 0) {
        const nextActive = resolveTabActiveAfterRemoval(remainingFromTabs, tabIdx, group.activeTabId, group.tabHistory);
        nextGroups.push({
          ...group,
          tabs: remainingFromTabs,
          activeTabId: nextActive,
          tabHistory: recordTabActivation(group.tabHistory, remainingFromTabs, nextActive),
        });
      }
      continue;
    }
    if (group.id === toGroupId) {
      nextGroups.push({
        ...group,
        tabs: nextToTabs,
        activeTabId: movingTab.id,
        tabHistory: recordTabActivation(group.tabHistory, nextToTabs, movingTab.id, group.activeTabId),
      });
      continue;
    }
    nextGroups.push(group);
  }

  const normalizedGroups = remainingFromTabs.length === 0 ? withNormalizedWeights(nextGroups) : nextGroups;
  const nextSolo =
    state.soloGroupId !== null && !normalizedGroups.some((g) => g.id === state.soloGroupId)
      ? null
      : state.soloGroupId !== null && state.soloGroupId !== toGroupId
        ? null
        : state.soloGroupId;

  return {
    ...state,
    groups: normalizedGroups,
    activeGroupId: toGroupId,
    groupHistory: recordGroupActivation(state.groupHistory, normalizedGroups, toGroupId, state.activeGroupId),
    soloGroupId: nextSolo,
  };
}

/**
 * Close a single tab inside `groupId`. Removes empty groups, re-normalizes remaining weights,
 * and closes the workbench if the last tab across all groups is closed.
 */
export function closeTab(state: WorkbenchState, groupId: string, tabId: string): WorkbenchState {
  const groupIdx = state.groups.findIndex((g) => g.id === groupId);
  if (groupIdx < 0) return state;
  const group = state.groups[groupIdx];
  if (!group) return state;

  const tabIdx = group.tabs.findIndex((t) => t.id === tabId);
  if (tabIdx < 0) return state;

  const nextTabs = group.tabs.filter((_, idx) => idx !== tabIdx);
  if (nextTabs.length > 0) {
    const nextActive = resolveTabActiveAfterRemoval(nextTabs, tabIdx, group.activeTabId, group.tabHistory);
    return {
      ...state,
      groups: state.groups.map((g) =>
        g.id === groupId
          ? {
              ...g,
              tabs: nextTabs,
              activeTabId: nextActive,
              tabHistory: recordTabActivation(g.tabHistory, nextTabs, nextActive),
            }
          : g,
      ),
    };
  }

  // Group became empty: remove it.
  const remainingGroups = state.groups.filter((g) => g.id !== groupId);
  if (remainingGroups.length === 0) {
    return {
      ...state,
      mode: "closed",
      groups: [],
      activeGroupId: null,
      groupHistory: [],
      soloGroupId: null,
    };
  }

  const normalized = withNormalizedWeights(remainingGroups);
  const nextActiveGroupId = resolveGroupActiveAfterRemoval(normalized, groupIdx, groupId, state.activeGroupId, state.groupHistory);
  const nextSoloGroupId = state.soloGroupId === groupId ? null : state.soloGroupId;

  return {
    ...state,
    groups: normalized,
    activeGroupId: nextActiveGroupId,
    groupHistory: recordGroupActivation(state.groupHistory, normalized, nextActiveGroupId),
    soloGroupId: nextSoloGroupId,
  };
}

/** Close every tab in `groupId` except `tabId`. */
export function closeOtherTabs(state: WorkbenchState, groupId: string, tabId: string): WorkbenchState {
  const group = state.groups.find((g) => g.id === groupId);
  const kept = group?.tabs.find((t) => t.id === tabId);
  if (!group || !kept) return state;
  if (group.tabs.length === 1 && group.activeTabId === tabId && state.activeGroupId === groupId) {
    return state;
  }

  const nextGroups = state.groups.map((g) => (g.id === groupId ? { ...g, tabs: [kept], activeTabId: kept.id, tabHistory: [kept.id] } : g));
  return {
    ...state,
    activeGroupId: groupId,
    groupHistory: recordGroupActivation(state.groupHistory, nextGroups, groupId, state.activeGroupId),
    groups: nextGroups,
  };
}

/** Close every tab to the right of `tabId` inside `groupId`. */
export function closeTabsToRight(state: WorkbenchState, groupId: string, tabId: string): WorkbenchState {
  const group = state.groups.find((g) => g.id === groupId);
  if (!group) return state;
  const idx = group.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0 || idx === group.tabs.length - 1) return state;

  const nextTabs = group.tabs.slice(0, idx + 1);
  const activeStillPresent = group.activeTabId !== null && nextTabs.some((t) => t.id === group.activeTabId);
  const nextActive = activeStillPresent ? group.activeTabId : tabId;

  return {
    ...state,
    groups: state.groups.map((g) =>
      g.id === groupId
        ? {
            ...g,
            tabs: nextTabs,
            activeTabId: nextActive,
            tabHistory: recordTabActivation(g.tabHistory, nextTabs, nextActive),
          }
        : g,
    ),
  };
}

/**
 * Close all tabs in `groupId` (removing that group and closing the workbench if none remain),
 * or close all tabs across the entire workbench when `groupId` is omitted.
 */
export function closeAllTabs(state: WorkbenchState, groupId?: string): WorkbenchState {
  if (groupId === undefined) {
    if (state.mode === "closed" && state.groups.length === 0 && state.activeGroupId === null && state.soloGroupId === null) {
      return state;
    }
    return {
      ...state,
      mode: "closed",
      groups: [],
      activeGroupId: null,
      groupHistory: [],
      soloGroupId: null,
    };
  }

  const groupIdx = state.groups.findIndex((g) => g.id === groupId);
  if (groupIdx < 0) return state;

  const remainingGroups = state.groups.filter((g) => g.id !== groupId);
  if (remainingGroups.length === 0) {
    return {
      ...state,
      mode: "closed",
      groups: [],
      activeGroupId: null,
      groupHistory: [],
      soloGroupId: null,
    };
  }

  const normalized = withNormalizedWeights(remainingGroups);
  const nextActiveGroupId = resolveGroupActiveAfterRemoval(normalized, groupIdx, groupId, state.activeGroupId, state.groupHistory);

  return {
    ...state,
    groups: normalized,
    activeGroupId: nextActiveGroupId,
    groupHistory: recordGroupActivation(state.groupHistory, normalized, nextActiveGroupId),
    soloGroupId: state.soloGroupId === groupId ? null : state.soloGroupId,
  };
}

/**
 * The workbench without its session-only tabs (`/btw`), as it should be saved. Emptied groups drop out and
 * the active tab, group and solo fall back the way closing those tabs would; returns `state` when none exist.
 */
export function withoutEphemeralTabs(state: WorkbenchState): WorkbenchState {
  let next = state;
  for (const group of state.groups) {
    for (const tab of group.tabs) {
      if (isEphemeralWorkbenchTabKind(tab.kind)) next = closeTab(next, group.id, tab.id);
    }
  }
  return next;
}

/** Seats that have a `/btw` tab open anywhere in the workbench. */
export function btwTabSeatIds(state: WorkbenchState): Set<SeatId> {
  const seats = new Set<SeatId>();
  for (const group of state.groups) {
    for (const tab of group.tabs) {
      if (tab.kind === "btw" && tab.seatId) seats.add(tab.seatId);
    }
  }
  return seats;
}

/** Transition between `"closed"`, `"docked"`, and `"fullscreen"` modes. */
export function setMode(state: WorkbenchState, mode: WorkbenchMode): WorkbenchState {
  if (state.mode === mode) return state;
  return {
    ...state,
    mode,
    soloGroupId: mode === "closed" ? null : state.soloGroupId,
  };
}

/** Toggle solo-focus on a column group (when > 1 group exists), or restore all visible groups. */
export function toggleSoloGroup(state: WorkbenchState, groupId?: string): WorkbenchState {
  const targetId = groupId ?? state.activeGroupId;
  if (!targetId || !state.groups.some((g) => g.id === targetId)) return state;
  if (state.groups.length <= 1) {
    return state.soloGroupId === null ? state : { ...state, soloGroupId: null };
  }
  if (state.soloGroupId === targetId) {
    return { ...state, soloGroupId: null };
  }
  return {
    ...state,
    soloGroupId: targetId,
    activeGroupId: targetId,
    groupHistory: recordGroupActivation(state.groupHistory, state.groups, targetId, state.activeGroupId),
  };
}

/** Update docked overlay width, clamping to viewport bounds when `viewportWidthPx` is supplied. */
export function setDockedWidth(state: WorkbenchState, widthPx: number, viewportWidthPx?: number): WorkbenchState {
  if (!Number.isFinite(widthPx)) return state;
  const nextWidth =
    viewportWidthPx !== undefined
      ? clampDockedWidthPx(widthPx, viewportWidthPx)
      : Math.max(WORKBENCH_MIN_DOCKED_WIDTH_PX, Math.round(widthPx));
  if (nextWidth === state.dockedWidthPx) return state;
  return {
    ...state,
    dockedWidthPx: nextWidth,
  };
}

/** Resize the divider between `leftIndex` and `leftIndex + 1` by `deltaPx` inside `availableWidthPx`. */
export function resizeGroups(
  state: WorkbenchState,
  leftIndex: number,
  deltaPx: number,
  availableWidthPx: number,
): WorkbenchState {
  if (state.groups.length < 2 || leftIndex < 0 || leftIndex >= state.groups.length - 1) {
    return state;
  }
  const currentWeights = state.groups.map((g) => g.weight);
  const nextWeights = resizeAdjacentGroups(currentWeights, leftIndex, deltaPx, availableWidthPx);
  return {
    ...state,
    groups: state.groups.map((group, idx) => ({
      ...group,
      weight: nextWeights[idx] ?? group.weight,
    })),
  };
}

/** Make `groupId` the active column group (clearing solo if another group was soloed). */
export function setActiveGroup(state: WorkbenchState, groupId: string): WorkbenchState {
  if (!state.groups.some((g) => g.id === groupId)) return state;
  const nextSolo = state.soloGroupId !== null && state.soloGroupId !== groupId ? null : state.soloGroupId;
  if (state.activeGroupId === groupId && state.soloGroupId === nextSolo) return state;
  return {
    ...state,
    activeGroupId: groupId,
    groupHistory: recordGroupActivation(state.groupHistory, state.groups, groupId, state.activeGroupId),
    soloGroupId: nextSolo,
  };
}

/** Cycle the active tab in the active group by `delta` (+1 next, -1 previous), wrapping around. */
export function cycleActiveGroupTab(state: WorkbenchState, delta: 1 | -1): WorkbenchState {
  if (state.mode === "closed" || state.groups.length === 0) return state;
  const group = state.groups.find((g) => g.id === state.activeGroupId) ?? state.groups[0];
  if (!group || group.tabs.length <= 1) return state;

  const currentIdx = group.activeTabId ? group.tabs.findIndex((t) => t.id === group.activeTabId) : 0;
  const safeIdx = currentIdx >= 0 ? currentIdx : 0;
  const nextIdx = (safeIdx + delta + group.tabs.length) % group.tabs.length;
  const nextTab = group.tabs[nextIdx];
  if (!nextTab || nextTab.id === group.activeTabId) return state;

  return focusTab(state, group.id, nextTab.id);
}

/** Focus column group by 0-based index (0..3). */
export function focusGroupByIndex(state: WorkbenchState, index: number): WorkbenchState {
  if (state.mode === "closed" || !Number.isInteger(index) || index < 0 || index >= state.groups.length) {
    return state;
  }
  const target = state.groups[index];
  if (!target) return state;
  return setActiveGroup(state, target.id);
}

function directConversationTargetOf(tab: WorkbenchTab | undefined): ActiveConversationTarget | null {
  if (!tab) return null;
  if (tab.kind === "seat_chat" && tab.seatId) {
    return {
      kind: "seat",
      seatId: tab.seatId,
      ...(tab.childId !== undefined ? { childId: tab.childId } : {}),
      ...(tab.projectId !== undefined ? { projectId: tab.projectId } : {}),
    };
  }
  if (tab.kind === "project_talk" && tab.projectId) {
    return { kind: "project_talk", projectId: tab.projectId };
  }
  return null;
}

function fallbackConversationTargetOf(tab: WorkbenchTab | undefined): ActiveConversationTarget | null {
  if (!tab) return null;
  if (tab.seatId) {
    return {
      kind: "seat",
      seatId: tab.seatId,
      ...(tab.childId !== undefined ? { childId: tab.childId } : {}),
      ...(tab.projectId !== undefined ? { projectId: tab.projectId } : {}),
    };
  }
  if ((tab.kind === "whiteboard" || tab.kind === "project_changes") && tab.projectId) {
    return { kind: "project_talk", projectId: tab.projectId };
  }
  return null;
}

/**
 * Resolve the primary active conversation target (a seat chat or project talk) from workbench state.
 * Priority:
 * 1. Active tab in the primary (soloed or active) group if it is `seat_chat` or `project_talk`.
 * 2. Active tab of another visible group (skipped when `soloGroupId` hides other groups).
 * 3. Any open `seat_chat` or `project_talk` tab inside the primary group.
 * 4. Any open `seat_chat` or `project_talk` tab in remaining (hidden) groups (active tabs first).
 * 5. Seat-scoped or whiteboard active tab fallback in the primary group.
 */
export function resolveActiveConversationTarget(state: WorkbenchState): ActiveConversationTarget | null {
  if (state.mode === "closed" || state.groups.length === 0) return null;

  const soloGroup = state.soloGroupId !== null ? state.groups.find((g) => g.id === state.soloGroupId) : undefined;
  const primaryGroup = soloGroup ?? state.groups.find((g) => g.id === state.activeGroupId) ?? state.groups[0];
  const activeTab = primaryGroup?.tabs.find((t) => t.id === primaryGroup.activeTabId);

  const directActive = directConversationTargetOf(activeTab);
  if (directActive) return directActive;

  if (!soloGroup) {
    for (const group of state.groups) {
      if (group.id === primaryGroup?.id) continue;
      const tab = group.tabs.find((t) => t.id === group.activeTabId);
      const match = directConversationTargetOf(tab);
      if (match) return match;
    }
  }

  if (primaryGroup) {
    for (const tab of primaryGroup.tabs) {
      const match = directConversationTargetOf(tab);
      if (match) return match;
    }
  }

  for (const group of state.groups) {
    if (group.id === primaryGroup?.id) continue;
    const active = group.tabs.find((t) => t.id === group.activeTabId);
    const activeMatch = directConversationTargetOf(active);
    if (activeMatch) return activeMatch;
    for (const tab of group.tabs) {
      if (tab.id === group.activeTabId) continue;
      const match = directConversationTargetOf(tab);
      if (match) return match;
    }
  }

  return fallbackConversationTargetOf(activeTab);
}
