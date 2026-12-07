/**
 * Project policy editors for the settings tabs: out-of-repo custom instructions (Overview), the worktree
 * policy (Workspace & Git), and automation defaults (Collaboration & Automation). Each section keeps its
 * own draft and saves one minimal `UpdateProjectRequest`; mount with a `key` on the confirmed values so a
 * saved change refreshes the draft.
 */
import type { AutonomyMode, ProjectPod, UpdateProjectRequest } from "@acr/shared-types";
import { FileText, GitFork, RotateCcw, Save, Timer } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useId, useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { hasProjectChanges } from "../../services";
import { normalizeCustomInstructions } from "../../services/projectPatch";
import { useGuildStore } from "../../stores";
import type { GuildSelectOption } from "../../ui";
import { GuildBadge, GuildButton, GuildSelect, GuildTextField, GuildToggle, cx, pushToast } from "../../ui";
import { ShowcaseSection } from "./ShowcaseSection";

export const CUSTOM_INSTRUCTIONS_MAX_BYTES = 8192;
const WAKE_DEBOUNCE_RANGE = { min: 0, max: 300 } as const;
const CONCURRENT_TURNS_RANGE = { min: 1, max: 16 } as const;
const AUTONOMY_MODES: readonly AutonomyMode[] = ["living", "work_focused", "silent"];
const INHERIT = "inherit";

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** Draft-to-patch save with the shared busy flag and success toast. */
function useProjectPatchSave(): { busy: boolean; save: (patch: UpdateProjectRequest) => Promise<void> } {
  const { t } = useI18n();
  const updateProject = useGuildStore((state) => state.updateProject);
  const [busy, setBusy] = useState(false);
  const save = async (patch: UpdateProjectRequest): Promise<void> => {
    if (busy || !hasProjectChanges(patch)) return;
    setBusy(true);
    try {
      const updated = await updateProject(patch);
      if (updated) pushToast({ tone: "success", title: t("showcase.identity.saved", { name: updated.name }) });
    } finally {
      setBusy(false);
    }
  };
  return { busy, save };
}

function SaveBar({ dirty, busy, editable, invalid, onReset, extra }: { dirty: boolean; busy: boolean; editable: boolean; invalid: boolean; onReset: () => void; extra?: ReactNode }): ReactElement {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {extra ? <span className="me-auto min-w-0">{extra}</span> : null}
      <GuildButton size="sm" variant="ghost" leadingIcon={<RotateCcw />} disabled={!dirty || busy} onClick={onReset}>
        {t("showcase.identity.reset")}
      </GuildButton>
      <GuildButton type="submit" size="sm" variant="gold" leadingIcon={<Save />} loading={busy} disabled={!editable || !dirty || invalid}>
        {t("common.save")}
      </GuildButton>
    </div>
  );
}

function DesktopOnlyBadge(): ReactElement {
  const { t } = useI18n();
  return (
    <GuildBadge size="sm" tone="wood" variant="outline" title={t("showcase.identity.repoRemoteNote")}>
      {t("showcase.identity.repoDesktopOnly")}
    </GuildBadge>
  );
}

function useDesktopProjectEdit(pod: ProjectPod): boolean {
  const editable = useGuildStore((state) => state.capabilities.projectEdit);
  const desktop = useGuildStore((state) => state.capabilities.projectRepoPathEdit);
  return editable && desktop && pod.orphanedAt === null;
}

// ── Custom instructions ──────────────────────────────────────────────────────

export function customInstructionsKey(pod: ProjectPod): string {
  return `instructions:${pod.id}:${pod.customInstructionsMd ?? ""}`;
}

export function ProjectCustomInstructionsSection({ pod }: { pod: ProjectPod }): ReactElement | null {
  const { t, locale } = useI18n();
  const ime = useImeGuard();
  const fieldId = useId();
  const editable = useDesktopProjectEdit(pod);
  const desktop = useGuildStore((state) => state.capabilities.projectRepoPathEdit);
  const confirmed = pod.customInstructionsMd ?? "";
  const [draft, setDraft] = useState(confirmed);
  const { busy, save } = useProjectPatchSave();
  if (!desktop && !confirmed) return null;

  const bytes = utf8Bytes(draft.trim());
  const over = bytes > CUSTOM_INSTRUCTIONS_MAX_BYTES;
  const dirty = draft.trim() !== confirmed.trim();
  const number = new Intl.NumberFormat(locale);
  const submit = (): void => {
    if (over || !dirty) return;
    let next: string | null;
    try {
      next = normalizeCustomInstructions(draft);
    } catch {
      return;
    }
    void save({ projectId: pod.id, customInstructionsMd: next });
  };

  return (
    <ShowcaseSection
      title={t("projectSettings.customInstructions.title")}
      icon={<FileText size={16} />}
      actions={desktop ? undefined : <DesktopOnlyBadge />}
    >
      <form className="flex flex-col gap-2" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(submit)}>
        <label htmlFor={fieldId} className="pcr-display text-[13px] text-ink-soft">
          {t("projectSettings.customInstructions.label")}
        </label>
        <textarea
          id={fieldId}
          value={draft}
          disabled={!editable || busy}
          spellCheck={false}
          rows={7}
          placeholder={t("projectSettings.customInstructions.placeholder")}
          aria-invalid={over || undefined}
          aria-describedby={`${fieldId}-hint`}
          onChange={(event) => setDraft(event.target.value)}
          {...ime.compositionHandlers}
          className={cx(
            "pcr-scroll min-h-[7.5rem] w-full resize-y rounded-xl border-2 bg-parchment-elevated px-2.5 py-2 font-mono text-[12.5px] leading-relaxed text-ink outline-none",
            "placeholder:text-ink-muted focus-visible:ring-[3px] focus-visible:ring-sky/40 disabled:cursor-not-allowed disabled:opacity-70",
            over ? "border-rose" : "border-gold/60",
          )}
        />
        <div id={`${fieldId}-hint`} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[11.5px] leading-snug">
          <span className="min-w-0 flex-1 text-ink-muted">{t("projectSettings.customInstructions.hint")}</span>
          <span aria-live="polite" className={cx("flex-none font-mono tabular-nums", over ? "font-bold text-rose-deep" : "text-ink-muted")}>
            {t("projectSettings.customInstructions.counter", { used: number.format(bytes), limit: number.format(CUSTOM_INSTRUCTIONS_MAX_BYTES) })}
          </span>
        </div>
        {desktop ? <SaveBar dirty={dirty} busy={busy} editable={editable} invalid={over} onReset={() => setDraft(confirmed)} /> : null}
      </form>
    </ShowcaseSection>
  );
}

// ── Worktree policy ──────────────────────────────────────────────────────────

export function worktreePolicyKey(pod: ProjectPod): string {
  return ["worktree-policy", pod.id, pod.worktreeBaseBranch ?? "", pod.worktreeBranchPrefix ?? "", String(pod.autoCleanupWorktreesOnRetire ?? false)].join(":");
}

export function ProjectWorktreePolicySection({ pod }: { pod: ProjectPod }): ReactElement | null {
  const { t } = useI18n();
  const ime = useImeGuard();
  const editable = useDesktopProjectEdit(pod);
  const desktop = useGuildStore((state) => state.capabilities.projectRepoPathEdit);
  const worktrees = useGuildStore((state) => state.capabilities.projectWorktrees);
  const [baseBranch, setBaseBranch] = useState(pod.worktreeBaseBranch ?? "");
  const [branchPrefix, setBranchPrefix] = useState(pod.worktreeBranchPrefix ?? "");
  const [autoCleanup, setAutoCleanup] = useState(pod.autoCleanupWorktreesOnRetire ?? false);
  const { busy, save } = useProjectPatchSave();
  if (!desktop || !worktrees || pod.repoPath === null || pod.noWorktrees === true) return null;

  const nextBase = baseBranch.trim() || null;
  const nextPrefix = branchPrefix.trim() || null;
  const patch: UpdateProjectRequest = {
    projectId: pod.id,
    ...(nextBase !== (pod.worktreeBaseBranch ?? null) ? { worktreeBaseBranch: nextBase } : {}),
    ...(nextPrefix !== (pod.worktreeBranchPrefix ?? null) ? { worktreeBranchPrefix: nextPrefix } : {}),
    ...(autoCleanup !== (pod.autoCleanupWorktreesOnRetire ?? false) ? { autoCleanupWorktreesOnRetire: autoCleanup } : {}),
  };
  const dirty = hasProjectChanges(patch);
  const reset = (): void => {
    setBaseBranch(pod.worktreeBaseBranch ?? "");
    setBranchPrefix(pod.worktreeBranchPrefix ?? "");
    setAutoCleanup(pod.autoCleanupWorktreesOnRetire ?? false);
  };

  return (
    <ShowcaseSection title={t("projectSettings.worktreePolicy.title")} icon={<GitFork size={16} />}>
      <form className="flex flex-col gap-3" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void save(patch))}>
        <fieldset disabled={!editable || busy} className="flex min-w-0 flex-col gap-3">
          <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
            <GuildTextField
              label={t("projectSettings.worktreePolicy.baseBranch")}
              placeholder={t("projectSettings.worktreePolicy.baseBranchPlaceholder")}
              value={baseBranch}
              maxLength={128}
              spellCheck={false}
              autoComplete="off"
              mono
              size="sm"
              onValueChange={setBaseBranch}
            />
            <GuildTextField
              label={t("projectSettings.worktreePolicy.branchPrefix")}
              placeholder={t("projectSettings.worktreePolicy.branchPrefixPlaceholder")}
              value={branchPrefix}
              maxLength={64}
              spellCheck={false}
              autoComplete="off"
              mono
              size="sm"
              onValueChange={setBranchPrefix}
            />
          </div>
          <GuildToggle tone="sky" checked={autoCleanup} disabled={!editable || busy} label={t("projectSettings.worktreePolicy.autoCleanup")} onChange={setAutoCleanup} />
        </fieldset>
        <SaveBar dirty={dirty} busy={busy} editable={editable} invalid={false} onReset={reset} />
      </form>
    </ShowcaseSection>
  );
}

// ── Automation defaults ──────────────────────────────────────────────────────

export function automationKey(pod: ProjectPod): string {
  return ["automation", pod.id, pod.defaultAutonomyMode ?? "", pod.wakeDebounceSeconds ?? "", pod.maxConcurrentTurns ?? ""].join(":");
}

/** Blank means "use the default" (`null`); anything else must be a whole number in range. */
function parseOptionalInteger(raw: string, range: { min: number; max: number }): number | null | "invalid" {
  const value = raw.trim();
  if (!value) return null;
  if (!/^\d+$/u.test(value)) return "invalid";
  const parsed = Number(value);
  return parsed >= range.min && parsed <= range.max ? parsed : "invalid";
}

export function ProjectAutomationSettingsSection({ pod }: { pod: ProjectPod }): ReactElement {
  const { t } = useI18n();
  const ime = useImeGuard();
  const editable = useGuildStore((state) => state.capabilities.projectEdit) && pod.orphanedAt === null;
  const [autonomy, setAutonomy] = useState<AutonomyMode | typeof INHERIT>(pod.defaultAutonomyMode ?? INHERIT);
  const [wakeDelay, setWakeDelay] = useState(pod.wakeDebounceSeconds == null ? "" : String(pod.wakeDebounceSeconds));
  const [maxTurns, setMaxTurns] = useState(pod.maxConcurrentTurns == null ? "" : String(pod.maxConcurrentTurns));
  const { busy, save } = useProjectPatchSave();

  const nextAutonomy = autonomy === INHERIT ? null : autonomy;
  const nextWake = parseOptionalInteger(wakeDelay, WAKE_DEBOUNCE_RANGE);
  const nextTurns = parseOptionalInteger(maxTurns, CONCURRENT_TURNS_RANGE);
  const invalid = nextWake === "invalid" || nextTurns === "invalid";
  const patch: UpdateProjectRequest = {
    projectId: pod.id,
    ...(nextAutonomy !== (pod.defaultAutonomyMode ?? null) ? { defaultAutonomyMode: nextAutonomy } : {}),
    ...(nextWake !== "invalid" && nextWake !== (pod.wakeDebounceSeconds ?? null) ? { wakeDebounceSeconds: nextWake } : {}),
    ...(nextTurns !== "invalid" && nextTurns !== (pod.maxConcurrentTurns ?? null) ? { maxConcurrentTurns: nextTurns } : {}),
  };
  const dirty =
    hasProjectChanges(patch) ||
    (nextWake === "invalid" && wakeDelay.trim() !== String(pod.wakeDebounceSeconds ?? "")) ||
    (nextTurns === "invalid" && maxTurns.trim() !== String(pod.maxConcurrentTurns ?? ""));
  const reset = (): void => {
    setAutonomy(pod.defaultAutonomyMode ?? INHERIT);
    setWakeDelay(pod.wakeDebounceSeconds == null ? "" : String(pod.wakeDebounceSeconds));
    setMaxTurns(pod.maxConcurrentTurns == null ? "" : String(pod.maxConcurrentTurns));
  };
  const autonomyOptions: GuildSelectOption<AutonomyMode | typeof INHERIT>[] = [
    { value: INHERIT, label: t("projectSettings.automation.inherit") },
    ...AUTONOMY_MODES.map((mode) => ({ value: mode, label: t(`autonomyMode.${mode}`) })),
  ];
  const inherit = t("projectSettings.automation.inherit");

  return (
    <ShowcaseSection title={t("projectSettings.automation.title")} icon={<Timer size={16} />}>
      <form className="flex flex-col gap-3" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => {
          if (!invalid) void save(patch);
        })}>
        <fieldset disabled={!editable || busy} className="flex min-w-0 flex-col gap-3">
          <GuildSelect<AutonomyMode | typeof INHERIT>
            label={t("projectSettings.automation.defaultAutonomy")}
            value={autonomy}
            options={autonomyOptions}
            disabled={!editable || busy}
            description={nextAutonomy ? t(`autonomyMode.${nextAutonomy}.description`) : undefined}
            onChange={setAutonomy}
          />
          <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
            <GuildTextField
              label={t("projectSettings.automation.wakeDebounce")}
              placeholder={inherit}
              value={wakeDelay}
              inputMode="numeric"
              autoComplete="off"
              size="sm"
              error={nextWake === "invalid" ? t("projectSettings.automation.range", WAKE_DEBOUNCE_RANGE) : undefined}
              onValueChange={setWakeDelay}
            />
            <GuildTextField
              label={t("projectSettings.automation.maxConcurrentTurns")}
              placeholder={inherit}
              value={maxTurns}
              inputMode="numeric"
              autoComplete="off"
              size="sm"
              error={nextTurns === "invalid" ? t("projectSettings.automation.range", CONCURRENT_TURNS_RANGE) : undefined}
              onValueChange={setMaxTurns}
            />
          </div>
        </fieldset>
        <SaveBar dirty={dirty} busy={busy} editable={editable} invalid={invalid} onReset={reset} />
      </form>
    </ShowcaseSection>
  );
}
