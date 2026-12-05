/** Which coding CLIs work on this computer, and which agents the daemon could not start. State only: see `harnessHealthActions`. */
import type { CoreRejection, HarnessHealth, HarnessKind, SeatId } from "@acr/shared-types";
import { create } from "zustand";

import type { TranslationKey } from "../i18n";
import { en, translateCurrent } from "../i18n";
import { rejectionMessage } from "../services/errors";

export interface HarnessHealthState {
  /** `null` until the first answer. */
  health: readonly HarnessHealth[] | null;
  checking: boolean;
  /** Why the last check failed, if it did. */
  error: string | null;
  /** Agents whose CLI refused to start, until they connect. */
  rejections: Readonly<Record<SeatId, CoreRejection>>;
  apply: (health: readonly HarnessHealth[]) => void;
  reject: (seatId: SeatId, rejection: CoreRejection) => void;
  clearRejection: (seatId: SeatId) => void;
  reset: () => void;
}

export const useHarnessHealth = create<HarnessHealthState>()((set) => ({
  health: null,
  checking: false,
  error: null,
  rejections: {},

  apply: (health) => set({ health: [...health], error: null }),
  reject: (seatId, rejection) => set((state) => ({ rejections: { ...state.rejections, [seatId]: rejection } })),
  clearRejection: (seatId) =>
    set((state) => {
      if (!(seatId in state.rejections)) return state;
      const rejections = { ...state.rejections };
      delete rejections[seatId];
      return { rejections };
    }),
  reset: () => set({ health: null, checking: false, error: null, rejections: {} }),
}));

/** Why a CLI would not start, in the person's language where the reason is a known one. */
export function launchRejectionText(rejection: CoreRejection, agent?: string): string {
  if (rejection.code === "OWN_WRITER_LEASE_HELD" && agent !== undefined) {
    return translateCurrent("harness.launch.OWN_WRITER_LEASE_HELD", { agent });
  }
  if (rejection.code === "OWN_WRITER_LEASE_HELD") return rejection.message;
  if (rejection.code === "WORKSPACE_UNREADABLE" || rejection.code === "UNSUPPORTED_MODEL" || rejection.code === "model_not_available") {
    return rejectionMessage(rejection, agent);
  }
  const key = `harness.launch.${rejection.code}`;
  return Object.prototype.hasOwnProperty.call(en, key) ? translateCurrent(key as TranslationKey) : rejection.message;
}

export function healthFor(health: readonly HarnessHealth[] | null, harness: HarnessKind): HarnessHealth | null {
  return health?.find((item) => item.harness === harness) ?? null;
}
