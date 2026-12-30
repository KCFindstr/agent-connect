/** How the phone's squad list is grouped, sorted, and folded. Kept on this device, except which agents are open. */
import type { DerivedAnimationState, IsoTimestamp, ProjectPod, SeatId, SeatInstance, SeatRuntimeSnapshot } from "@acr/shared-types";
import { create } from "zustand";

import type { TranslationKey } from "../../i18n";

export const SQUAD_GROUPINGS = ["project", "status", "none"] as const;
export type SquadGrouping = (typeof SQUAD_GROUPINGS)[number];
export const SQUAD_SORTS = ["last_turn", "last_prompt", "created"] as const;
export type SquadSort = (typeof SQUAD_SORTS)[number];

/** Status groups, in the order that asks for the user first. */
const STATUS_ORDER = ["awaiting_approval", "running_turn", "ready_hot", "idle_sleeping", "paused", "unknown"] as const;
export type SquadStatus = DerivedAnimationState | "paused" | "unknown";

/** A summary-only transport tells only that an agent works or waits; anything else stays unknown. */
export function squadStatus(seat: SeatInstance, runtime: SeatRuntimeSnapshot | null, runtimeDetail: "full" | "summary"): SquadStatus {
  if (seat.userPaused) return "paused";
  const state = runtime?.derivedAnimation ?? "idle_sleeping";
  return runtimeDetail === "full" || state === "awaiting_approval" || state === "running_turn" ? state : "unknown";
}

export function squadStatusKey(status: SquadStatus): TranslationKey {
  if (status === "paused") return "seat.paused";
  if (status === "unknown") return "pocket.runtimeUnknown";
  return `campus.state.${status}`;
}

export interface SquadSeat {
  seat: SeatInstance;
  pod: ProjectPod;
  runtime: SeatRuntimeSnapshot | null;
  status: SquadStatus;
  /** The time the list is sorted by; null when sorted by creation, or when it never happened. */
  at: IsoTimestamp | null;
}

export interface SquadGroup {
  /** Names the group in the saved list of folded ones. */
  key: string;
  pod: ProjectPod | null;
  status: SquadStatus | null;
  seats: SquadSeat[];
}

function newestFirst(a: IsoTimestamp | null, b: IsoTimestamp | null): number {
  return (b === null ? 0 : Date.parse(b)) - (a === null ? 0 : Date.parse(a));
}

/** `pods` and `seats` arrive in creation order, which also settles ties. */
export function arrangeSquad(
  pods: readonly ProjectPod[],
  seats: readonly SeatInstance[],
  runtimes: readonly SeatRuntimeSnapshot[],
  runtimeDetail: "full" | "summary",
  grouping: SquadGrouping,
  sort: SquadSort,
): SquadGroup[] {
  const runtimeOf = new Map(runtimes.map((runtime) => [runtime.seatId, runtime]));
  const podOf = new Map(pods.map((pod) => [pod.id, pod]));
  const rows = seats
    .flatMap((seat): SquadSeat[] => {
      const pod = podOf.get(seat.projectId);
      if (!pod) return [];
      const runtime = runtimeOf.get(seat.seatId) ?? null;
      const at = sort === "created" ? null : ((sort === "last_turn" ? runtime?.lastTurnAt : runtime?.lastPromptAt) ?? null);
      return [{ seat, pod, runtime, status: squadStatus(seat, runtime, runtimeDetail), at }];
    })
    .sort((a, b) => newestFirst(a.at, b.at));
  switch (grouping) {
    case "project":
      return pods
        .map((pod): SquadGroup => ({ key: `project:${pod.id}`, pod, status: null, seats: rows.filter((row) => row.pod === pod) }))
        .sort((a, b) => newestFirst(a.seats[0]?.at ?? null, b.seats[0]?.at ?? null));
    case "status":
      return STATUS_ORDER.map((status): SquadGroup => ({ key: `status:${status}`, pod: null, status, seats: rows.filter((row) => row.status === status) })).filter(
        (group) => group.seats.length > 0,
      );
    case "none":
      return [{ key: "all", pod: null, status: null, seats: rows }];
  }
}

export interface SavedSquadView {
  grouping: SquadGrouping;
  sort: SquadSort;
  /** Keys of the folded groups. */
  folded: readonly string[];
}

const STORAGE_KEY = "acr.squad";
const DEFAULT_VIEW: SavedSquadView = { grouping: "project", sort: "last_turn", folded: [] };

/** An unknown value falls back to its default, the rest is kept. */
export function parseSquadView(raw: string | null): SavedSquadView {
  try {
    const saved: unknown = JSON.parse(raw ?? "null");
    if (typeof saved !== "object" || saved === null) return DEFAULT_VIEW;
    const { grouping, sort, folded } = saved as Partial<Record<keyof SavedSquadView, unknown>>;
    return {
      grouping: SQUAD_GROUPINGS.find((known) => known === grouping) ?? DEFAULT_VIEW.grouping,
      sort: SQUAD_SORTS.find((known) => known === sort) ?? DEFAULT_VIEW.sort,
      folded: Array.isArray(folded) ? folded.filter((key): key is string => typeof key === "string") : [],
    };
  } catch {
    return DEFAULT_VIEW;
  }
}

function load(): SavedSquadView {
  if (typeof window === "undefined") return DEFAULT_VIEW;
  try {
    return parseSquadView(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_VIEW;
  }
}

interface SquadViewStore extends SavedSquadView {
  openSeats: readonly SeatId[];
  setView: (patch: Partial<Pick<SavedSquadView, "grouping" | "sort">>) => void;
  toggleGroup: (key: string) => void;
  toggleSeat: (seatId: SeatId) => void;
}

function toggled(list: readonly string[], item: string): string[] {
  return list.includes(item) ? list.filter((known) => known !== item) : [...list, item];
}

export const useSquadViewStore = create<SquadViewStore>()((set, get) => {
  const save = (patch: Partial<SavedSquadView>): void => {
    set(patch);
    const { grouping, sort, folded } = get();
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ grouping, sort, folded } satisfies SavedSquadView));
    } catch {
      // Storage may be unavailable; the choice then lasts until the page closes.
    }
  };
  return {
    ...load(),
    openSeats: [],
    setView: save,
    toggleGroup: (key) => save({ folded: toggled(get().folded, key) }),
    toggleSeat: (seatId) => set({ openSeats: toggled(get().openSeats, seatId) }),
  };
});
