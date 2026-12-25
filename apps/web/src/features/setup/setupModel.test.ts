import type { HarnessHealth, RepositoryInspection } from "@acr/shared-types";

import { en, translate, zhCN } from "../../i18n";
import type { TranslateFn } from "../../i18n";
import type { ChatEntry } from "../../services";
import { createDemoSandboxClient } from "../../services/demoSandbox";
import { rejectionMessage } from "../../services/errors";
import { canEditSeatModel } from "../agents/SeatModelButton";
import { launchRejectionText, useHarnessHealth } from "../../stores";
import { SETUP_STEPS, isSetupStep } from "../../stores/setupWizardStore";
import { defaultModelLabel, effortHints, effortsUnverified, formatQuotaWindowLabel, healthAdvice, isUsable, modelHints, modelLabel, quotaWindowLabel, signInCommand } from "../harness/harnessModel";
import { neighbourStep, repositoryNote, testProgress } from "./setupModel";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`setup: ${message}`);
}

const health = (over: Partial<HarnessHealth>): HarnessHealth => ({
  harness: "codex",
  displayName: "Codex",
  state: "ready",
  version: "2.0.0",
  testedVersion: "1.0.0",
  minimumVersion: "0.9.0",
  displayPath: null,
  auth: "signed_in",
  accountLabel: null,
  quota: [],
  models: [],
  reasonCode: null,
  checkedAt: "2026-12-03T00:00:00Z",
  ...over,
});

const reply = (turnId: string, text: string, turnStatus?: "streaming" | "completed" | "failed"): ChatEntry =>
  ({ kind: "message", id: turnId, turnId, createdAt: "2026-12-03T00:00:00Z", author: "agent", authorLabel: "", seatId: "s", text, turnStatus }) as ChatEntry;

export function runSetupTests(): { passed: number } {
  let passed = 0;

  // Steps
  assert(SETUP_STEPS.length === 8 && new Set(SETUP_STEPS).size === 8, "eight different steps");
  assert(SETUP_STEPS.every((step) => /^[A-Za-z0-9_-]{1,32}$/.test(step)), "every step id fits what the daemon stores");
  assert(neighbourStep("welcome", -1) === null && neighbourStep("finish", 1) === null && neighbourStep("clis", 1) === "project", "steps follow each other and stop at the ends");
  assert(isSetupStep("test") && !isSetupStep("nope") && !isSetupStep(null), "an unknown remembered step is ignored");
  passed += 1;

  // Health wording: every state and every known reason has advice in both languages
  assert(
    healthAdvice(health({})) === null && isUsable(health({})) && isUsable(health({ state: "untested_version" })) && isUsable(health({ state: "outdated" })),
    "ready, newer, and older CLIs can all be used",
  );
  for (const state of ["untested_version", "outdated"] as const) {
    for (const reasonCode of [null, "BELOW_MINIMUM", "INVALID_CLI_VERSION"]) {
      const advice = healthAdvice(health({ state, reasonCode }));
      assert(advice !== null && advice.key in en && advice.key in zhCN, `${state}/${reasonCode} has advice`);
    }
    assert(isUsable(health({ state })), `${state} remains usable with a visual notice`);
  }
  for (const state of ["signed_out", "handshake_failed", "blocked", "missing"] as const) {
    for (const reasonCode of [null, "NOT_FOUND", "DACL_UNSAFE", "PATH_NOT_TRUSTED", "PROBE_TIMEOUT", "DRIVER_UNAVAILABLE", "SOMETHING_NEW"]) {
      const advice = healthAdvice(health({ state, reasonCode }));
      assert(advice !== null && advice.key in en && advice.key in zhCN, `${state}/${reasonCode} has advice`);
    }
    assert(!isUsable(health({ state })), `${state} cannot be used`);
  }
  assert(healthAdvice(health({ state: "signed_out" }))?.signIn === true && !isUsable(null), "signed out offers the sign-in command");
  assert(signInCommand("codex login") === "codex login", "auto-detected sign-in uses the normal command");
  assert(signInCommand("claude auth login", "C:\\My CLI's\\claude.exe") === "& 'C:\\My CLI''s\\claude.exe' auth login", "PowerShell quoting for a custom executable");
  assert(signInCommand("agy acp --login", "/opt/my cli/agy") === "'/opt/my cli/agy' acp --login", "POSIX quoting for a custom executable");
  passed += 1;

  // Quota windows
  const window = (windowMinutes: number | null, label = "primary") => quotaWindowLabel({ label, usedPercent: 1, windowMinutes, resetsAt: null });
  const five = window(300);
  const week = window(10_080);
  const none = window(null);
  assert("key" in five && five.key === "harness.quota.hours" && five.count === 5 && five.scope === null, "300 minutes is the 5-hour limit");
  assert("key" in week && week.key === "harness.quota.days" && week.count === 7 && week.scope === null, "10080 minutes is the 7-day limit");
  assert("text" in none && none.text === "primary", "without a length the CLI's own label is kept");
  const tEn: TranslateFn = (key, params) => translate("en", key, params);
  const tZh: TranslateFn = (key, params) => translate("zh-CN", key, params);
  assert(
    formatQuotaWindowLabel(tEn, { label: "gemini-weekly", usedPercent: 83, windowMinutes: 10_080, resetsAt: null }) === "Gemini · 7-day limit",
    "Agy Gemini weekly limit shows Gemini scope in EN",
  );
  assert(
    formatQuotaWindowLabel(tEn, { label: "3p-5h", usedPercent: 0, windowMinutes: 300, resetsAt: null }) === "3rd-party · 5-hour limit",
    "Agy 3p 5h limit shows 3rd-party scope in EN",
  );
  assert(
    formatQuotaWindowLabel(tZh, { label: "gemini-5h", usedPercent: 7, windowMinutes: 300, resetsAt: null }) === "Gemini · 5 小时额度",
    "Agy Gemini 5h limit shows Gemini scope in zh-CN",
  );
  assert(
    formatQuotaWindowLabel(tZh, { label: "3p-weekly", usedPercent: 0, windowMinutes: 10_080, resetsAt: null }) === "第三方模型 · 7 天额度",
    "Agy 3p weekly limit shows 第三方模型 scope in zh-CN",
  );
  assert(
    formatQuotaWindowLabel(tEn, { label: "seven_day_opus", usedPercent: 10, windowMinutes: 10_080, resetsAt: null }) === "Opus · 7-day limit",
    "Claude model-scoped weekly limit shows model scope",
  );
  assert(
    formatQuotaWindowLabel(tEn, { label: "five_hour", usedPercent: 10, windowMinutes: 300, resetsAt: null }) === "5-hour limit",
    "Claude main 5h limit stays unscoped",
  );
  assert(
    formatQuotaWindowLabel(tEn, { label: "weekly", usedPercent: 1, windowMinutes: 10_080, resetsAt: null }) === "7-day limit"
      && formatQuotaWindowLabel(tZh, { label: "weekly", usedPercent: 1, windowMinutes: 10_080, resetsAt: null }) === "7 天额度"
      && formatQuotaWindowLabel(tEn, { label: "monthly", usedPercent: 25, windowMinutes: 31 * 1440, resetsAt: null }) === "Monthly limit"
      && formatQuotaWindowLabel(tZh, { label: "monthly", usedPercent: 25, windowMinutes: 31 * 1440, resetsAt: null }) === "月度额度",
    "Grok weekly and monthly quota windows format cleanly in EN and zh-CN",
  );
  passed += 1;

  // Models
  const offered = health({ models: [{ id: "a", label: "Model A", isDefault: true, efforts: ["low", "max"], defaultEffort: null, description: null, inputs: null }, { id: "b", label: "Model B", isDefault: false, efforts: [], defaultEffort: null, description: null, inputs: null }] });
  const claudeOffered = health({ harness: "claude_code", displayName: "Claude Code", models: offered.models });
  const acpOffered = health({ harness: "acp", displayName: "Antigravity (agy)", models: offered.models });
  const synthCodex = health({
    models: [
      { id: "gpt-6.3-astra", label: "gpt-6.3-astra", isDefault: true, efforts: ["low", "medium", "high", "xhigh"], effortsUnverified: true, defaultEffort: "medium", description: null, inputs: null },
      ...offered.models.map((m) => ({ ...m, isDefault: false })),
    ],
  });
  assert(modelHints(offered, ["", "b", "z"]).map(({ id }) => id).join() === "a,b,z", "the CLI's models come first, used ones follow, nothing repeats");
  assert(modelHints(health({ models: [{ id: "default", label: "Default", isDefault: true, efforts: ["low"], defaultEffort: null, description: null, inputs: null }] }), []).length === 0, "the CLI's own default entry is the empty choice");
  assert(defaultModelLabel(offered) === "Model A" && defaultModelLabel(null) === null, "the default model's name");
  const alias = (id: string, resolvedModel: string, label: string, isDefault = false): HarnessHealth["models"][number] =>
    ({ id, resolvedModel, label, isDefault, efforts: ["low", "max"], defaultEffort: null, description: null, inputs: null });
  const aliased = health({ harness: "claude_code", models: [alias("default", "claude-opus-5-5", "Default (recommended)", true), alias("claude-opus-5-6", "claude-opus-5-6", "Opus 5.6"), alias("opus", "claude-opus-5-5", "Opus 5.5")] });
  assert(defaultModelLabel(aliased) === "Opus 5.5", "Claude's default entry is named after the model it stands for");
  assert(modelLabel(aliased, "claude-opus-5-5") === "Opus 5.5" && modelLabel(aliased, "claude-opus-5.6") === "claude-opus-5.6", "a full id is named like its alias, an unknown one stays as typed");
  assert(effortHints(aliased, "claude-opus-5-5").join() === "low,max", "a full id gets its alias's levels");
  assert(
    effortHints(offered, "").join() === "low,max"
      && effortHints(offered, "b").length === 0
      && effortHints(offered, "gpt-6.3-astra").join() === "low,max"
      && effortHints(claudeOffered, "custom-claude-preview").length === 0
      && effortHints(acpOffered, "custom-gemini-preview").length === 0
      && effortHints(null, "a").length === 0,
    "levels come from the chosen or default model; only Codex falls back to catalog levels for unlisted models",
  );
  assert(
    !effortsUnverified(offered, "")
      && !effortsUnverified(offered, "a")
      && effortsUnverified(offered, "gpt-6.3-astra")
      && effortsUnverified(synthCodex, "")
      && effortsUnverified(synthCodex, "gpt-6.3-astra")
      && !effortsUnverified(synthCodex, "a")
      && !effortsUnverified(claudeOffered, "custom-claude-preview")
      && !effortsUnverified(acpOffered, "custom-gemini-preview"),
    "effortsUnverified flags only unlisted or synthesized Codex fallback models",
  );
  passed += 1;

  // Repository note
  const repo = (over: Partial<RepositoryInspection>): RepositoryInspection => ({ isGit: true, branch: "main", dirty: false, remoteHost: null, displayName: "x", ...over });
  assert(repositoryNote(repo({})).map(({ key }) => key).join() === "setup.project.git,setup.project.clean", "a clean repository");
  assert(repositoryNote(repo({ dirty: true, branch: null })).map(({ key }) => key).join() === "setup.project.gitDetached,setup.project.dirty", "a dirty repository without a branch");
  assert(repositoryNote(repo({ isGit: false }))[0]?.tone === "warn", "a plain folder is a warning");
  passed += 1;

  // Test prompt
  const history = [reply("other-turn", "An unrelated reply arrived while the test was queued.", "completed")];
  const prompt = { kind: "message", id: "user", createdAt: "2026-12-03T00:00:00Z", author: "human", authorLabel: "", seatId: null, text: "Hello", clientRequestId: "test" } as const;
  const queued: ChatEntry = { ...prompt, delivery: "queued" };
  const delivered: ChatEntry = { ...prompt, delivery: "delivered", turnId: "test-turn" };
  assert(testProgress("test", null, history, false).phase === "sending", "the request is still being sent");
  assert(testProgress("test", true, [...history, queued], false).phase === "queued", "another turn cannot complete the test");
  assert(testProgress("test", true, [delivered], false, true).phase === "queued", "a daemon chat entry can arrive while the operation is still in the queue");
  assert(testProgress("test", true, [...history, delivered, reply("test-turn", "I am", "streaming")], false).phase === "working", "a streaming reply is still running");
  const streaming = testProgress("test", true, [{ ...prompt, delivery: "delivered", turnId: "op-id" }, reply("native-turn", "I am", "streaming")], false, false, "native-turn");
  assert(streaming.text === "I am" && streaming.phase === "working", "the active operation links the native stream before chat history settles");
  const answered = testProgress("test", true, [...history, delivered, reply("test-turn", "In repo.", "completed")], false);
  assert(answered.phase === "answered" && answered.text === "In repo.", "only the test turn's completed answer is shown");
  assert(testProgress("test", true, [delivered], true).phase === "approval", "an approval from the test turn is reported");
  assert(testProgress("test", false, history, false).phase === "failed", "admission failure is reported");
  assert(testProgress("test", true, [delivered, reply("test-turn", "half", "failed")], false).phase === "failed", "a failed turn is not an answer");
  assert(testProgress("test", true, [{ ...delivered, turnStatus: "interrupted" }], false).phase === "interrupted", "a stopped test preserves its interrupted status");
  assert(testProgress("test", true, [{ ...delivered, delivery: "unknown" }], false).phase === "unconfirmed", "a lost connection is not reported as a definite refusal");
  passed += 1;

  // Launch refusals
  useHarnessHealth.getState().reset();
  useHarnessHealth.getState().reject("s1", { code: "UNSUPPORTED_MODEL", message: "raw" });
  const expected = "GPT can't use this model. Choose another in the agent's model menu.";
  for (const code of ["UNSUPPORTED_MODEL"] as const) {
    const rejection = { code, message: "raw" };
    assert(rejectionMessage(rejection, "GPT") === expected && launchRejectionText(rejection, "GPT") === expected, "the seat notice and transport errors name the agent");
  }
  const seat = { harness: "codex", lifecycleState: "active" } as const;
  const writable = createDemoSandboxClient({ companionPreview: "write" });
  const readOnly = createDemoSandboxClient({ companionPreview: "read" });
  assert(!writable.capabilities.seatLifecycle && canEditSeatModel(writable.capabilities.seatModel, seat), "a Companion write grant works without seat lifecycle");
  assert(!canEditSeatModel(readOnly.capabilities.seatModel, seat) && !canEditSeatModel(true, { ...seat, lifecycleState: "retired" }), "the model stays read-only without its grant or for a retired seat");
  writable.dispose();
  readOnly.dispose();
  assert(launchRejectionText({ code: "NOT_FOUND", message: "raw" }) === "raw", "an unknown one keeps the daemon's message");
  assert(launchRejectionText({ code: "OWN_WRITER_LEASE_HELD", message: "raw" }, "GPT") === "GPT's last process may still be running in this folder. Nothing was sent.", "a blocked writer explains that the prompt was never sent");
  useHarnessHealth.getState().clearRejection("other");
  assert(useHarnessHealth.getState().rejections["s1"] !== undefined, "clearing one agent leaves the others");
  useHarnessHealth.getState().clearRejection("s1");
  assert(Object.keys(useHarnessHealth.getState().rejections).length === 0, "cleared");
  useHarnessHealth.getState().reset();
  passed += 1;

  return { passed };
}
