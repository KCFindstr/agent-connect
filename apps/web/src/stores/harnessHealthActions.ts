/** Asks the daemon about the installed CLIs, and keeps the answers tied to the session they came from. */
import type { HarnessHealth, HarnessKind } from "@acr/shared-types";

import { translateCurrent } from "../i18n";
import { toDaemonClientError } from "../services";
import { pushToast } from "../ui";
import { captureScopeOrigin, getClient, isScopeOriginActive } from "./guild/support";
import { useGuildStore } from "./guildStore";
import { useHarnessHealth } from "./harnessHealthStore";
import { useSetupWizard } from "./setupWizardStore";
import { useUiStore } from "./uiStore";

const DRIFT_STORAGE_KEY = "acr.harness.driftSeen.v1";
const DRIFT_KEPT = 12;

function readSeenDrift(): string[] {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(DRIFT_STORAGE_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string").slice(-DRIFT_KEPT) : [];
  } catch {
    return [];
  }
}

/** A CLI newer than the tested version gets one notice per version, not one per launch. */
function announceDrift(health: readonly HarnessHealth[]): void {
  if (typeof window === "undefined") return;
  const seen = readSeenDrift();
  const fresh = health.filter(
    (item) => item.state === "untested_version" && item.version !== null && item.reasonCode !== "INVALID_CLI_VERSION" && !seen.includes(`${item.harness}@${item.version}`),
  );
  if (fresh.length === 0) return;
  try {
    const next = [...seen, ...fresh.map((item) => `${item.harness}@${item.version}`)].slice(-DRIFT_KEPT);
    window.localStorage.setItem(DRIFT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage blocked: the notice simply comes back next time.
  }
  // Setup and the CLI settings already list the version next to the CLI.
  const ui = useUiStore.getState();
  if (useSetupWizard.getState().open || (ui.settingsOpen && ui.settingsTab === "harnesses")) return;
  for (const item of fresh) {
    pushToast({
      tone: "info",
      title: translateCurrent("harness.drift.title", { name: item.displayName, version: item.version ?? "" }),
      message: translateCurrent("harness.drift.body", { tested: item.testedVersion ?? "" }),
    });
  }
}

let probeRun = 0;

/** `refresh` asks every CLI again instead of reading the daemon's last answer. */
export async function probeHarnesses(refresh: boolean): Promise<void> {
  const guild = useGuildStore.getState;
  if (!guild().capabilities.harnessHealth || useHarnessHealth.getState().checking) return;
  const run = ++probeRun;
  useHarnessHealth.setState({ checking: true, error: null });
  try {
    const origin = captureScopeOrigin(guild);
    const health = await getClient().probeHarnesses(refresh);
    if (run === probeRun && isScopeOriginActive(guild, origin)) useHarnessHealth.getState().apply(health);
  } catch (error) {
    if (run === probeRun) useHarnessHealth.setState({ error: toDaemonClientError(error).message });
  } finally {
    if (run === probeRun) useHarnessHealth.setState({ checking: false });
  }
}

/** Runs the CLI's own interactive browser sign-in flow inside the app and refreshes health when done. */
export async function startHarnessSignIn(harness: HarnessKind): Promise<boolean> {
  const guild = useGuildStore.getState;
  const client = getClient();
  if (!client.startHarnessSignIn) return false;
  const current = useHarnessHealth.getState().signIns[harness];
  if (current && current.phase !== "finished") return false;
  const origin = captureScopeOrigin(guild);
  useHarnessHealth.getState().updateSignIn(harness, {
    phase: "starting",
    authUrl: null,
    acceptsCodeInput: false,
    needsInput: false,
    inputPrompt: null,
    userCode: null,
    message: null,
    submittingInput: false,
    inputSubmitted: false,
    inputError: null,
  });
  try {
    const result = await client.startHarnessSignIn(harness);
    if (!isScopeOriginActive(guild, origin)) return false;
    useHarnessHealth.getState().apply(result.health);
    if (result.status === "succeeded") {
      useHarnessHealth.getState().updateSignIn(harness, null);
      const seats = guild().snapshot?.seats ?? [];
      useHarnessHealth.getState().clearSignedOutRejections(harness, seats);
      pushToast({
        tone: "success",
        title: translateCurrent("harness.signIn.succeeded", { name: translateCurrent(`settings.harness.name.${harness}`) }),
      });
      return true;
    }
    if (result.status === "cancelled") {
      useHarnessHealth.getState().updateSignIn(harness, null);
      return false;
    }
    const message =
      result.status === "timed_out"
        ? translateCurrent("harness.signIn.timedOut")
        : (result.message ?? translateCurrent("harness.signIn.failed"));
    useHarnessHealth.getState().updateSignIn(harness, {
      phase: "finished",
      authUrl: result.authUrl,
      acceptsCodeInput: false,
      needsInput: false,
      inputPrompt: null,
      userCode: null,
      message,
    });
    return false;
  } catch (error) {
    if (isScopeOriginActive(guild, origin)) {
      useHarnessHealth.getState().updateSignIn(harness, {
        phase: "finished",
        authUrl: null,
        acceptsCodeInput: false,
        needsInput: false,
        inputPrompt: null,
        userCode: null,
        message: toDaemonClientError(error).message,
      });
    }
    return false;
  }
}

export async function submitHarnessSignInInput(harness: HarnessKind, rawInput: string): Promise<boolean> {
  const client = getClient();
  const input = rawInput.trim();
  if (!input || !client.submitHarnessSignInInput) return false;
  const current = useHarnessHealth.getState().signIns[harness];
  if (!current || current.phase === "finished" || current.submittingInput || current.inputSubmitted) return false;
  useHarnessHealth.getState().updateSignIn(harness, { ...current, submittingInput: true, inputError: null });
  try {
    await client.submitHarnessSignInInput(harness, input);
    const latest = useHarnessHealth.getState().signIns[harness];
    if (latest && latest.phase !== "finished") {
      useHarnessHealth.getState().updateSignIn(harness, {
        ...latest,
        submittingInput: false,
        inputSubmitted: true,
        inputError: null,
      });
    }
    return true;
  } catch (error) {
    const latest = useHarnessHealth.getState().signIns[harness];
    if (latest && latest.phase !== "finished") {
      useHarnessHealth.getState().updateSignIn(harness, {
        ...latest,
        submittingInput: false,
        inputSubmitted: false,
        inputError: toDaemonClientError(error).message,
      });
    }
    return false;
  }
}

export async function cancelHarnessSignIn(harness: HarnessKind): Promise<void> {
  const client = getClient();
  if (!client.cancelHarnessSignIn) return;
  try {
    await client.cancelHarnessSignIn(harness);
  } catch {
    // Ignore cancellation race if the CLI already exited.
  }
}

useHarnessHealth.subscribe((state, previous) => {
  if (state.health !== null && state.health !== previous.health) announceDrift(state.health);
});

useGuildStore.subscribe((state, previous) => {
  if (state.sessionGen !== previous.sessionGen || state.transportMode !== previous.transportMode) {
    probeRun += 1;
    useHarnessHealth.getState().reset();
  }
  if (state.snapshot === previous.snapshot || state.snapshot === null) return;
  const { rejections, clearRejection } = useHarnessHealth.getState();
  for (const seatId of Object.keys(rejections)) {
    const connected = state.snapshot.runtimes.some((runtime) => runtime.seatId === seatId && runtime.transport === "connected");
    if (connected || !state.snapshot.seats.some((seat) => seat.seatId === seatId)) clearRejection(seatId);
  }
});
