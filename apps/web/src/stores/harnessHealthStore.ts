/** Which coding CLIs work on this computer, and which agents the daemon could not start. State only: see `harnessHealthActions`. */
import type { CoreRejection, HarnessHealth, HarnessKind, HarnessSignInPhase, SeatId } from "@acr/shared-types";
import { create } from "zustand";

import type { TranslationKey } from "../i18n";
import { en, translateCurrent } from "../i18n";
import { rejectionMessage } from "../services/errors";
import { openExternalUrl } from "../services/externalLinks";

const openedSignInUrls = new Map<HarnessKind, string>();

/** Auto-opens a CLI's sign-in URL in the default browser once per sign-in attempt. */
export function autoOpenSignInUrl(harness: HarnessKind, url: string): void {
  if (openedSignInUrls.get(harness) === url) return;
  openedSignInUrls.set(harness, url);
  void openExternalUrl(url);
}

export interface HarnessSignInProgress {
  phase: HarnessSignInPhase;
  authUrl: string | null;
  acceptsCodeInput: boolean;
  needsInput: boolean;
  inputPrompt: string | null;
  userCode: string | null;
  message: string | null;
  submittingInput?: boolean;
  inputSubmitted?: boolean;
  inputError?: string | null;
}

export interface HarnessHealthState {
  /** `null` until the first answer. */
  health: readonly HarnessHealth[] | null;
  checking: boolean;
  /** Why the last check failed, if it did. */
  error: string | null;
  /** Active or recently ended in-app sign-in state per CLI. */
  signIns: Readonly<Partial<Record<HarnessKind, HarnessSignInProgress>>>;
  /** Agents whose CLI refused to start, until they connect. */
  rejections: Readonly<Record<SeatId, CoreRejection>>;
  apply: (health: readonly HarnessHealth[]) => void;
  updateSignIn: (harness: HarnessKind, progress: HarnessSignInProgress | null) => void;
  reject: (seatId: SeatId, rejection: CoreRejection) => void;
  clearRejection: (seatId: SeatId) => void;
  clearSignedOutRejections: (harness: HarnessKind, seats: readonly { seatId: SeatId; harness: HarnessKind }[]) => void;
  reset: () => void;
}

export const useHarnessHealth = create<HarnessHealthState>()((set) => ({
  health: null,
  checking: false,
  error: null,
  signIns: {},
  rejections: {},

  apply: (health) => set({ health: [...health], error: null }),
  updateSignIn: (harness, progress) => {
    if (progress === null || progress.phase === "starting" || progress.phase === "finished") {
      openedSignInUrls.delete(harness);
    }
    set((state) => {
      const signIns = { ...state.signIns };
      if (progress === null) delete signIns[harness];
      else signIns[harness] = progress;
      return { signIns };
    });
  },
  reject: (seatId, rejection) => set((state) => ({ rejections: { ...state.rejections, [seatId]: rejection } })),
  clearRejection: (seatId) =>
    set((state) => {
      if (!(seatId in state.rejections)) return state;
      const rejections = { ...state.rejections };
      delete rejections[seatId];
      return { rejections };
    }),
  clearSignedOutRejections: (harness, seats) =>
    set((state) => {
      let changed = false;
      const rejections = { ...state.rejections };
      for (const seat of seats) {
        if (seat.harness === harness && rejections[seat.seatId]?.code === "HARNESS_SIGNED_OUT") {
          delete rejections[seat.seatId];
          changed = true;
        }
      }
      return changed ? { rejections } : state;
    }),
  reset: () => {
    openedSignInUrls.clear();
    set({ health: null, checking: false, error: null, signIns: {}, rejections: {} });
  },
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
