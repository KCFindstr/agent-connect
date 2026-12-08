/**
 * Editable project identity shared across two settings tabs: name, accent, and glyph live in Overview,
 * the repository folder in Workspace & Git. One draft (held above the tabs, so a tab switch keeps unsaved
 * edits) feeds one minimal `UpdateProjectRequest` patch, saved from either tab.
 */
import type { ProjectPod } from "@acr/shared-types";
import { FolderGit2, IdCard, RotateCcw, Save } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { createContext, useContext, useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { hasProjectChanges, isValidProjectName } from "../../services";
import { projectSavingKey, useGuildStore } from "../../stores";
import { GuildBadge, GuildButton, GuildTextField, PodShapeGlyph, pushToast } from "../../ui";
import { recordRecentRepoPath } from "../shared/localPathSuggestions";
import { AccentSwatchPicker, ShapeGlyphPicker } from "../shared/PodIdentityPickers";
import { POD_NAME_MAX_LENGTH } from "../shared/podIdentityPalette";
import { RepoPathInput } from "../shared/RepoPathInput";
import type { IdentityDraft } from "./projectDrafts";
import { identityDraftOf, identityPatch } from "./projectDrafts";
import { ShowcaseSection } from "./ShowcaseSection";

interface IdentityEditor {
  pod: ProjectPod;
  draft: IdentityDraft;
  change: <K extends keyof IdentityDraft>(key: K) => (value: IdentityDraft[K]) => void;
  dirty: boolean;
  nameError: string | null;
  editable: boolean;
  repoEditable: boolean;
  busy: boolean;
  save: () => Promise<void>;
  reset: () => void;
}

const IdentityEditorContext = createContext<IdentityEditor | null>(null);

function useIdentityEditor(): IdentityEditor {
  const editor = useContext(IdentityEditorContext);
  if (!editor) throw new Error("ProjectIdentityEditorProvider is missing above this section");
  return editor;
}

export function ProjectIdentityEditorProvider({ pod, confirmedKey, children }: { pod: ProjectPod; confirmedKey: string; children: ReactNode }): ReactElement {
  const { t } = useI18n();
  const demo = useGuildStore((state) => state.transportMode === "demo");
  const updateProject = useGuildStore((state) => state.updateProject);
  const editable = useGuildStore((state) => state.capabilities.projectEdit);
  const repoEditable = useGuildStore((state) => state.capabilities.projectRepoPathEdit);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const confirmedEpoch = useGuildStore((state) => state.confirmedEpoch);
  const savingKey = projectSavingKey(sessionGen, confirmedEpoch, pod.id);
  const savingProject = useGuildStore((state) => (state.savingProjectCounts[savingKey] ?? 0) > 0);
  const [draft, setDraft] = useState<IdentityDraft>(() => identityDraftOf(pod));
  const [draftKey, setDraftKey] = useState(confirmedKey);
  if (draftKey !== confirmedKey) {
    setDraftKey(confirmedKey);
    setDraft(identityDraftOf(pod));
  }
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const busy = busyKey === savingKey || savingProject;
  const patch = identityPatch(pod, draft, repoEditable);
  const dirty = hasProjectChanges(patch);
  const nameError = !draft.name.trim()
    ? t("projectSetup.nameRequired")
    : !isValidProjectName(draft.name)
      ? t("showcase.identity.nameInvalid")
      : null;

  const save = async (): Promise<void> => {
    if (!dirty || nameError !== null || busy) return;
    const submittedKey = savingKey;
    setBusyKey(submittedKey);
    const updated = await updateProject(patch);
    setBusyKey((current) => (current === submittedKey ? null : current));
    if (updated) {
      if (updated.repoPath) recordRecentRepoPath(updated.repoPath, demo);
      pushToast({ tone: "success", title: t("showcase.identity.saved", { name: updated.name }) });
    }
  };

  const editor: IdentityEditor = {
    pod,
    draft,
    change: (key) => (value) => setDraft((current) => ({ ...current, [key]: value })),
    dirty,
    nameError,
    editable,
    repoEditable,
    busy,
    save,
    reset: () => setDraft(identityDraftOf(pod)),
  };
  return <IdentityEditorContext.Provider value={editor}>{children}</IdentityEditorContext.Provider>;
}

function IdentitySaveBar(): ReactElement {
  const { t } = useI18n();
  const { dirty, busy, editable, nameError, reset } = useIdentityEditor();
  return (
    <>
      {editable ? null : (
        <p role="note" className="rounded-xl border-2 border-dashed border-rose/60 bg-rose/8 px-2.5 py-1.5 text-[12px] font-bold text-rose-deep">
          {t("showcase.unavailable")}
        </p>
      )}
      {dirty && nameError !== null ? <p role="alert" className="text-[12px] font-bold text-rose-deep">{nameError}</p> : null}
      <div className="flex justify-end gap-2">
        <GuildButton size="sm" variant="ghost" leadingIcon={<RotateCcw />} disabled={!dirty || busy} onClick={reset}>
          {t("showcase.identity.reset")}
        </GuildButton>
        <GuildButton type="submit" size="sm" variant="gold" leadingIcon={<Save />} loading={busy} disabled={!editable || !dirty || nameError !== null}>
          {t("common.save")}
        </GuildButton>
      </div>
    </>
  );
}

/** Name, accent swatch, and shape glyph. */
export function ProjectIdentityFields(): ReactElement {
  const { t } = useI18n();
  const ime = useImeGuard();
  const { pod, draft, change, editable, busy, nameError, save } = useIdentityEditor();
  return (
    <ShowcaseSection title={t("projectSettings.identity.title")} icon={<IdCard size={16} />} description={t("showcase.identity.description")}>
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
          <AccentSwatchPicker value={draft.accentColor} onChange={change("accentColor")} />
          <ShapeGlyphPicker value={draft.shapeGlyph} accent={draft.accentColor} onChange={change("shapeGlyph")} />
        </fieldset>
        <IdentitySaveBar />
      </form>
    </ShowcaseSection>
  );
}

/** Repository folder with local-path autocomplete (read-only note where the transport cannot bind a path). */
export function ProjectRepositoryFields(): ReactElement {
  const { t } = useI18n();
  const ime = useImeGuard();
  const { pod, draft, change, editable, repoEditable, busy, save } = useIdentityEditor();
  return (
    <ShowcaseSection title={t("projectSettings.repository.title")} icon={<FolderGit2 size={16} />}>
      <form className="flex flex-col gap-3" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void save())}>
        <fieldset disabled={!editable || busy} className="flex min-w-0 flex-col gap-3">
          {repoEditable ? (
            <RepoPathInput
              value={draft.repoPath}
              onChange={change("repoPath")}
              label={t("projectSetup.repo")}
              placeholder={t("projectSetup.repoPlaceholder")}
            />
          ) : (
            <div className="flex flex-col gap-1">
              <span className="pcr-display flex items-center gap-1.5 text-[13px] text-ink-soft">
                {t("projectSetup.repo")}
                <GuildBadge size="sm" tone="wood" variant="outline">{t("showcase.identity.repoDesktopOnly")}</GuildBadge>
              </span>
              <p className="flex min-h-9 items-center gap-2 rounded-xl border-2 border-dashed border-gold/50 bg-parchment-elevated/70 px-2.5 py-1.5 font-mono text-[12.5px] text-ink-muted">
                <FolderGit2 size={15} aria-hidden="true" className="flex-none" />
                <span className="truncate">{pod.repoPath ?? t("showcase.identity.repoHidden")}</span>
              </p>
              <p className="text-[11.5px] leading-snug text-ink-muted">{t("showcase.identity.repoRemoteNote")}</p>
            </div>
          )}
        </fieldset>
        <IdentitySaveBar />
      </form>
    </ShowcaseSection>
  );
}
