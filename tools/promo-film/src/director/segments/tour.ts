// Exploration only: opens each real UI surface in turn (3 s apart) so stills show what the demo's
// seeded data looks like there. Not part of the film.
import type { ProjectId, SeatId } from "@acr/shared-types";
import { useSetupWizard } from "../../../../../apps/web/src/stores/setupWizardStore";
import type { App } from "../app";
import { Film } from "../core";
import type { Segment } from "./index";

const G = "seat-gemini" as SeatId;
const C = "seat-claude" as SeatId;
const D = "seat-gpt-dragon" as SeatId;
const POD = "pod-acr-core" as ProjectId;

function build(film: Film, app: App): void {
  const ui = () => app.ui.getState();
  const reset = (): void => {
    ui().setWorkbenchMode("closed");
    ui().closeProjectShowcase();
    ui().setBuildMode(false);
    ui().setPaletteOpen(false);
    ui().setSearchOpen(false);
    ui().setStatsOpen(false);
    ui().setSettingsOpen(false);
    useSetupWizard.setState({ open: false });
  };
  const steps: Array<[string, () => void]> = [
    ["chat-gemini", () => ui().openInspector(G, { tab: "chat" })],
    ["chat-gpt", () => ui().openInspector(D, { tab: "chat" })],
    ["changes-claude", () => ui().openInspector(C, { tab: "artifacts" })],
    ["subagents-claude", () => ui().openInspector(C, { tab: "subagents" })],
    ["reward-gemini", () => ui().openInspector(G, { tab: "reward" })],
    ["profile-gpt", () => ui().openInspector(D, { tab: "profile" })],
    ["split4", () => {
      ui().openInspector(G, { tab: "chat" });
      ui().setWorkbenchMode("fullscreen");
      ui().openWorkbenchTab({ kind: "seat_chat", seatId: C, title: "Claude" }, { preview: false });
      ui().splitWorkbenchTabRight();
      ui().openWhiteboard(POD);
      ui().splitWorkbenchTabRight();
      ui().openProjectTalk(POD);
      ui().splitWorkbenchTabRight();
    }],
    ["whiteboard-full", () => {
      ui().openWhiteboard(POD);
      ui().setWorkbenchMode("fullscreen");
    }],
    ["showcase", () => ui().openProjectShowcase(POD)],
    ["build", () => ui().setBuildMode(true)],
    ["palette", () => ui().setPaletteOpen(true)],
    ["search", () => ui().setSearchOpen(true)],
    ["stats", () => ui().setStatsOpen(true, "quotas")],
    ["settings", () => ui().setSettingsOpen(true, "appearance")],
    ["roster", () => ui().openRoster()],
    ["activity", () => ui().openActivity()],
    ["setup-welcome", () => void useSetupWizard.getState().start("welcome")],
    ["setup-clis", () => void useSetupWizard.getState().start("clis")],
    ["setup-test", () => void useSetupWizard.getState().start("test")],
    ["cyberpunk", () => {
      ui().setGuildTheme("cyberpunk");
      ui().setLightingMood("lantern-evening");
    }],
    ["modern", () => {
      ui().setGuildTheme("modern");
      ui().setLightingMood("morning");
    }],
  ];
  steps.forEach(([name, run], i) => {
    film.at(0.5 + i * 3, () => {
      reset();
      console.log(`[tour] ${(0.5 + i * 3 + 2).toFixed(2)} ${name}`);
      try {
        run();
      } catch (error) {
        console.error(`[tour] ${name} failed`, error);
      }
    });
  });
  film.duration = 0.5 + steps.length * 3;
}

export const tour: Segment = { build };
