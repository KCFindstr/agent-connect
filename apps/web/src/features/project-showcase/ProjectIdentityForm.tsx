/**
 * Editable project identity: name, accent swatch, shape glyph, and the repository folder. The folder
 * is host authority, so it is editable only where `capabilities.projectRepoPathEdit` (the desktop) and
 * read-only with a "Desktop only" badge on the Remote Companion. Save / Reset follow the dirty state,
 * and submission is IME-safe (Enter confirming a Pinyin candidate never saves).
 */
import type { ProjectPod } from "@acr/shared-types";
import { FolderGit2, IdCard, RotateCcw, Save } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { hasProjectChanges, isValidProjectName } from "../../services";
import { projectSavingKey, useGuildStore } from "../../stores";
import { GuildBadge, GuildButton, GuildTextField, PodShapeGlyph, pushToast } from "../../ui";
import { AccentSwatchPicker, ShapeGlyphPicker } from "../shared/PodIdentityPickers";
import { POD_NAME_MAX_LENGTH } from "../shared/podIdentityPalette";
import type { IdentityDraft } from "./projectDrafts";
import { identityDraftOf, identityPatch } from "./projectDrafts";
import { ShowcaseSection } from "./ShowcaseSection";

function RepoFolderField({ value, editable, onChange }: { value: string; editable: boolean; onChange: (value: string) => void }): ReactElement {
  const { t } = useI18n();
  if (editable) {
    return (
      <GuildTextField
        mono
        label={t("projectSetup.repo")}
        placeholder={t("projectSetup.repoPlaceholder")}
        description={t("projectSetup.repoHint")}
        leadingIcon={<FolderGit2 size={15} />}
        value={value}
        onValueChange={onChange}
      />
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <span className="pcr-display flex items-center gap-1.5 text-[13px] text-ink-soft">
        {t("projectSetup.repo")}
        <GuildBadge size="sm" tone="wood" variant="outline">{t("showcase.identity.repoDesktopOnly")}</GuildBadge>
      </span>
      <p className="flex min-h-9 items-center gap-2 rounded-xl border-2 border-dashed border-gold/50 bg-parchment-elevated/70 px-2.5 py-1.5 font-mono text-[12.5px] text-ink-muted">
        <FolderGit2 size={15} aria-hidden="true" className="flex-none" />
        <span className="truncate">{value || t("showcase.identity.repoHidden")}</span>
      </p>
      <p className="text-[11.5px] leading-snug text-ink-muted">{t("showcase.identity.repoRemoteNote")}</p>
    </div>
  );
}

export function ProjectIdentityForm({ pod }: { pod: ProjectPod }): ReactElement {
  const { t } = useI18n();
  const updateProject = useGuildStore((state) => state.updateProject);
  const editable = useGuildStore((state) => state.capabilities.projectEdit);
  const repoEditable = useGuildStore((state) => state.capabilities.projectRepoPathEdit);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const confirmedEpoch = useGuildStore((state) => state.confirmedEpoch);
  const savingKey = projectSavingKey(sessionGen, confirmedEpoch, pod.id);
  const savingProject = useGuildStore((state) => (state.savingProjectCounts[savingKey] ?? 0) > 0);
  const [draft, setDraft] = useState<IdentityDraft>(() => identityDraftOf(pod));
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const localBusy = busyKey === savingKey;
  const busy = localBusy || savingProject;
  const ime = useImeGuard();
  const patch = identityPatch(pod, draft, repoEditable);
  const dirty = hasProjectChanges(patch);
  const nameError = !draft.name.trim()
    ? t("projectSetup.nameRequired")
    : !isValidProjectName(draft.name)
      ? t("showcase.identity.nameInvalid")
      : null;
  const change = <K extends keyof IdentityDraft>(key: K) => (value: IdentityDraft[K]): void => setDraft((current) => ({ ...current, [key]: value }));

  const save = async (): Promise<void> => {
    if (!dirty || nameError !== null || busy) return;
    const submittedKey = savingKey;
    setBusyKey(submittedKey);
    const updated = await updateProject(patch);
    setBusyKey((current) => (current === submittedKey ? null : current));
    if (updated) pushToast({ tone: "success", title: t("showcase.identity.saved", { name: updated.name }) });
  };

  return (
    <ShowcaseSection title={t("showcase.identity.title")} icon={<IdCard size={16} />} description={t("showcase.identity.description")}>
      <form className="flex flex-col gap-3" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void save())}>
        <fieldset disabled={!editable || busy} className="flex min-w-0 flex-col gap-3">
          <div className="flex items-end gap-3">
            <PodShapeGlyph pod={{ name: draft.name.trim() || pod.name, accentColor: draft.accentColor, shapeGlyph: draft.shapeGlyph }} size={40} className="mb-0.5 flex-none" />
            <GuildTextField
              label={t("projectSetup.name")}
              placeholder={t("projectSetup.namePlaceholder")}
              value={draft.name}
              maxLength={POD_NAME_MAX_LENGTH}
              onValueChange={change("name")}
              error={nameError}
              className="min-w-0 flex-1"
            />
          </div>
          <RepoFolderField value={repoEditable ? draft.repoPath : (pod.repoPath ?? "")} editable={repoEditable} onChange={change("repoPath")} />
          <AccentSwatchPicker value={draft.accentColor} onChange={change("accentColor")} />
          <ShapeGlyphPicker value={draft.shapeGlyph} accent={draft.accentColor} onChange={change("shapeGlyph")} />
        </fieldset>
        {editable ? null : (
          <p role="note" className="rounded-xl border-2 border-dashed border-rose/60 bg-rose/8 px-2.5 py-1.5 text-[12px] font-bold text-rose-deep">
            {t("showcase.unavailable")}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <GuildButton size="sm" variant="ghost" leadingIcon={<RotateCcw />} disabled={!dirty || busy} onClick={() => setDraft(identityDraftOf(pod))}>
            {t("showcase.identity.reset")}
          </GuildButton>
          <GuildButton type="submit" size="sm" variant="gold" leadingIcon={<Save />} loading={busy} disabled={!editable || !dirty || nameError !== null}>
            {t("common.save")}
          </GuildButton>
        </div>
      </form>
    </ShowcaseSection>
  );
}
