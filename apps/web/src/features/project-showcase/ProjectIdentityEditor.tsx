/**
 * Editable project identity shared across two settings tabs: name, accent, and glyph live in Overview,
 * the repository folder in Workspace & Git. One draft (held above the tabs, so a tab switch keeps unsaved
 * edits) feeds one minimal `UpdateProjectRequest` patch, saved from either tab.
 */
import type { ProjectPod } from "@acr/shared-types";
import { FolderGit2, IdCard, RotateCcw, Save } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { createContext, useContext, useEffect, useId, useRef, useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { hasProjectChanges, isValidProjectName } from "../../services";
import { projectSavingKey, seatsInPod, useGuildStore, useOpenClis } from "../../stores";
import { GuildBadge, GuildButton, GuildTextField, PodShapeGlyph, cx, toneClass } from "../../ui";
import { recordRecentRepoPath } from "../shared/localPathSuggestions";
import { AccentSwatchPicker, ShapeGlyphPicker } from "../shared/PodIdentityPickers";
import { POD_NAME_MAX_LENGTH } from "../shared/podIdentityPalette";
import { ReleaseCliNote } from "../shared/ReleaseCliNote";
import { RepoPathInput } from "../shared/RepoPathInput";
import type { IdentityDraft } from "./projectDrafts";
import { identityDraftOf, identityPatch } from "./projectDrafts";
import { ShowcaseSection } from "./ShowcaseSection";

type SaveOrigin = "identity" | "repository";

interface IdentityEditor {
  pod: ProjectPod;
  draft: IdentityDraft;
  change: <K extends keyof IdentityDraft>(key: K) => (value: IdentityDraft[K]) => void;
  dirty: boolean;
  nameError: string | null;
  editable: boolean;
  repoEditable: boolean;
  busy: boolean;
  confirmingFrom: SaveOrigin | null;
  nextRepoPath: string | null | undefined;
  requestSave: (origin: SaveOrigin) => Promise<void>;
  confirmSave: () => Promise<void>;
  cancelConfirm: () => void;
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
  const releaseIdleClis = useGuildStore((state) => state.releaseIdleClis);
  const editable = useGuildStore((state) => state.capabilities.projectEdit);
  const repoEditable = useGuildStore((state) => state.capabilities.projectRepoPathEdit);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const confirmedEpoch = useGuildStore((state) => state.confirmedEpoch);
  const savingKey = projectSavingKey(sessionGen, confirmedEpoch, pod.id);
  const savingProject = useGuildStore((state) => (state.savingProjectCounts[savingKey] ?? 0) > 0);
  const [draft, setDraft] = useState<IdentityDraft>(() => identityDraftOf(pod));
  const [draftKey, setDraftKey] = useState(confirmedKey);
  const [confirmingFrom, setConfirmingFrom] = useState<SaveOrigin | null>(null);
  if (draftKey !== confirmedKey) {
    setDraftKey(confirmedKey);
    setDraft(identityDraftOf(pod));
    setConfirmingFrom(null);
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

  const commitSave = async (): Promise<void> => {
    if (!dirty || nameError !== null || busy) return;
    setConfirmingFrom(null);
    const submittedKey = savingKey;
    setBusyKey(submittedKey);
    // An open CLI works in the old folder.
    const released = patch.repoPath === undefined || (await releaseIdleClis(seatsInPod(useGuildStore.getState().snapshot, pod.id).map(({ seatId }) => seatId)));
    const updated = released ? await updateProject(patch) : null;
    setBusyKey((current) => (current === submittedKey ? null : current));
    if (updated?.repoPath) {
      recordRecentRepoPath(updated.repoPath, demo);
    }
  };

  const requestSave = async (origin: SaveOrigin): Promise<void> => {
    if (!dirty || nameError !== null || busy) return;
    if (patch.repoPath !== undefined) {
      setConfirmingFrom(origin);
      return;
    }
    await commitSave();
  };

  const editor: IdentityEditor = {
    pod,
    draft,
    change: (key) => (value) => {
      setConfirmingFrom(null);
      setDraft((current) => ({ ...current, [key]: value }));
    },
    dirty,
    nameError,
    editable,
    repoEditable,
    busy,
    confirmingFrom,
    nextRepoPath: patch.repoPath,
    requestSave,
    confirmSave: commitSave,
    cancelConfirm: () => setConfirmingFrom(null),
    reset: () => {
      setConfirmingFrom(null);
      setDraft(identityDraftOf(pod));
    },
  };
  return <IdentityEditorContext.Provider value={editor}>{children}</IdentityEditorContext.Provider>;
}

function IdentitySaveBar({ origin }: { origin: SaveOrigin }): ReactElement {
  const { t } = useI18n();
  const titleId = useId();
  const { pod, dirty, busy, editable, nameError, confirmingFrom, nextRepoPath, confirmSave, cancelConfirm, reset } = useIdentityEditor();
  const confirming = confirmingFrom === origin && nextRepoPath !== undefined;
  const clearing = nextRepoPath === null;
  const snapshot = useGuildStore((state) => state.snapshot);
  const clis = useOpenClis(confirming ? seatsInPod(snapshot, pod.id).map(({ seatId }) => seatId) : []);
  const confirmation = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!confirming) return;
    confirmation.current?.scrollIntoView({ block: "nearest" });
    confirmation.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [confirming]);
  return (
    <>
      {editable ? null : (
        <p role="note" className="rounded-xl border-2 border-dashed border-rose/60 bg-rose/8 px-2.5 py-1.5 text-[12px] font-bold text-rose-deep">
          {t("showcase.unavailable")}
        </p>
      )}
      {dirty && nameError !== null ? <p role="alert" className="text-[12px] font-bold text-rose-deep">{nameError}</p> : null}
      {confirming ? (
        <div ref={confirmation} role="alertdialog" aria-labelledby={titleId} className={cx("flex flex-col gap-2 rounded-xl border-2 border-rose bg-rose/10 p-2.5", toneClass("rose"))}>
          <p id={titleId} className="pcr-display text-[13.5px] text-rose-deep">
            {t(clearing ? "showcase.identity.repoConfirm.clearTitle" : "showcase.identity.repoConfirm.changeTitle")}
          </p>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2 gap-y-0.5 text-[12px]">
            <dt className="font-bold text-ink-soft">{t("showcase.identity.repoConfirm.old")}</dt>
            <dd className={cx("truncate text-ink", pod.repoPath && "font-mono")} title={pod.repoPath ?? undefined}>
              {pod.repoPath ?? t("projectTalk.noRepo")}
            </dd>
            <dt className="font-bold text-ink-soft">{t("showcase.identity.repoConfirm.new")}</dt>
            <dd className={cx("truncate text-ink", nextRepoPath && "font-mono")} title={nextRepoPath ?? undefined}>
              {nextRepoPath ?? t("projectTalk.noRepo")}
            </dd>
          </dl>
          <p className="text-[12px] leading-snug text-ink-soft">{t("showcase.identity.repoConfirm.body")}</p>
          <ReleaseCliNote {...clis} />
          <div className="flex flex-wrap justify-end gap-2">
            <GuildButton size="sm" variant="ghost" disabled={busy} onClick={cancelConfirm}>
              {t("common.cancel")}
            </GuildButton>
            <GuildButton size="sm" variant="rose" loading={busy} disabled={clis.busy.length > 0} onClick={() => void confirmSave()}>
              {t(clearing ? "showcase.identity.repoConfirm.clearAction" : "showcase.identity.repoConfirm.changeAction")}
            </GuildButton>
          </div>
        </div>
      ) : (
        <div className="flex justify-end gap-2">
          <GuildButton size="sm" variant="ghost" leadingIcon={<RotateCcw />} disabled={!dirty || busy} onClick={reset}>
            {t("showcase.identity.reset")}
          </GuildButton>
          <GuildButton type="submit" size="sm" variant="gold" leadingIcon={<Save />} loading={busy} disabled={!editable || !dirty || nameError !== null}>
            {t("common.save")}
          </GuildButton>
        </div>
      )}
    </>
  );
}

/** Name, accent swatch, and shape glyph. */
export function ProjectIdentityFields(): ReactElement {
  const { t } = useI18n();
  const ime = useImeGuard();
  const { pod, draft, change, editable, busy, nameError, requestSave } = useIdentityEditor();
  return (
    <ShowcaseSection title={t("projectSettings.identity.title")} icon={<IdCard size={16} />} description={t("showcase.identity.description")}>
      <form className="flex flex-col gap-3" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void requestSave("identity"))}>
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
        <IdentitySaveBar origin="identity" />
      </form>
    </ShowcaseSection>
  );
}

/** Repository folder with local-path autocomplete (read-only note where the transport cannot bind a path). */
export function ProjectRepositoryFields(): ReactElement {
  const { t } = useI18n();
  const ime = useImeGuard();
  const { pod, draft, change, editable, repoEditable, busy, requestSave } = useIdentityEditor();
  return (
    <ShowcaseSection title={t("projectSettings.repository.title")} icon={<FolderGit2 size={16} />}>
      <form className="flex flex-col gap-3" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void requestSave("repository"))}>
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
        <IdentitySaveBar origin="repository" />
      </form>
    </ShowcaseSection>
  );
}
