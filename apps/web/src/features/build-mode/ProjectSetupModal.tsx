/**
 * Project Setup: founding a Project Pod when a new Project Carpet (or an unassigned coding desk) lands
 * on the floor. Name, repo folder, PCR jewel accent, accessible shape glyph (colour is never the only
 * signal), and the pod's default collaboration mode.
 */
import type { CollaborationMode, ProjectPod } from "@acr/shared-types";
import { Archive, Sparkles } from "lucide-react";
import type { ReactElement } from "react";
import { useRef, useState } from "react";

import type { BuildPlacementPreview } from "../../campus";
import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import type { ProjectPodDraft } from "../../services";
import { isValidProjectName, randomId } from "../../services";
import { useGuildStore, useUiStore } from "../../stores";
import { useTrustReview } from "../../stores/trustReviewStore";
import { GuildButton, GuildModal, GuildTextField, GuildToggle, PodShapeGlyph } from "../../ui";
import { CollaborationModeOptions } from "../shared/CollaborationModeOptions";
import { recordRecentRepoPath } from "../shared/localPathSuggestions";
import { AccentSwatchPicker, ShapeGlyphPicker } from "../shared/PodIdentityPickers";
import { POD_ACCENTS, POD_NAME_MAX_LENGTH, POD_SHAPES, sameAccent } from "../shared/podIdentityPalette";
import { RepoPathInput } from "../shared/RepoPathInput";
import { useDesktopCampusReady } from "./campusReadiness";

interface RestoreShelfOptionProps {
  preview: BuildPlacementPreview;
  campusReady: boolean;
  locked: boolean;
  tryAcquireLock: () => boolean;
  releaseLock: () => void;
  onClose: () => void;
}

/** Shelved projects can move straight onto the new anchor instead of founding a fresh pod. */
function RestoreShelfOption({ preview, campusReady, locked, tryAcquireLock, releaseLock, onClose }: RestoreShelfOptionProps): ReactElement | null {
  const { t } = useI18n();
  const orphaned = useGuildStore((state) => state.orphanedProjects);
  const editable = useGuildStore((state) => state.capabilities.buildEdit);
  const placeOrMoveObject = useGuildStore((state) => state.placeOrMoveObject);
  const [busyId, setBusyId] = useState<string | null>(null);
  if (orphaned.length === 0) return null;
  const canRestore = editable && campusReady;

  const restore = async (projectId: string): Promise<void> => {
    if (!canRestore || !tryAcquireLock()) return;
    setBusyId(projectId);
    try {
      const ok = await placeOrMoveObject({ ...preview, snappedProjectId: projectId, movingObjectId: null });
      if (ok) {
        useUiStore.getState().setBuildDraft(null);
        onClose();
      }
    } finally {
      setBusyId(null);
      releaseLock();
    }
  };

  return (
    <section className="flex flex-col gap-1.5 rounded-2xl border-2 border-dashed border-oak/50 bg-vellum/50 p-2.5">
      <h3 className="pcr-display flex items-center gap-1.5 text-[13px] text-ink-soft">
        <Archive size={14} aria-hidden="true" />
        {t("projectSetup.restoreTitle")}
      </h3>
      <ul className="flex flex-col gap-1">
        {orphaned.map((pod) => (
          <li key={pod.id} className="flex items-center gap-2">
            <PodShapeGlyph pod={pod} size={18} showName className="min-w-0 flex-1" />
            <GuildButton size="xs" variant="wood" loading={busyId === pod.id} disabled={!canRestore || (locked && busyId !== pod.id)} onClick={() => void restore(pod.id)}>
              {t("build.storage.restore")}
            </GuildButton>
          </li>
        ))}
      </ul>
    </section>
  );
}

interface ProjectSetupFormProps {
  draftId: string;
  preview: BuildPlacementPreview;
  campusReady: boolean;
  locked: boolean;
  tryAcquireLock: () => boolean;
  releaseLock: () => void;
  onClose: () => void;
  onCancel: () => void;
}

export function projectSetupTrustMatches(
  pod: Pick<ProjectPod, "id" | "repoPath">,
  retryPod: Pick<ProjectPod, "id" | "repoPath"> | null,
): boolean {
  return Boolean(pod.repoPath) && (!retryPod || (pod.id === retryPod.id && pod.repoPath === retryPod.repoPath));
}

function ProjectSetupForm({ draftId, preview, campusReady, locked, tryAcquireLock, releaseLock, onClose, onCancel }: ProjectSetupFormProps): ReactElement {
  const { t } = useI18n();
  const projects = useGuildStore((state) => state.snapshot?.projects);
  const pods = projects ?? [];
  const defaultMode = useGuildStore((state) => state.settings?.defaultCollaborationMode ?? "guild_swarm");
  const foundProjectPod = useGuildStore((state) => state.foundProjectPod);
  const openTrustReview = useTrustReview((state) => state.open);
  const pendingFoundedPod = useGuildStore((state) => state.pendingFoundedPod);
  const clearProjectFoundingDraft = useUiStore((state) => state.clearProjectFoundingDraft);
  const canFound = useGuildStore((state) => state.capabilities.podCreation && state.capabilities.buildEdit);
  /** Only the demo world has no disk: a real pod needs a repository folder for its agents to work in. */
  const repoRequired = useGuildStore((state) => state.transportMode !== "demo");
  const canTrust = useGuildStore((state) => state.capabilities.workspaceTrust);
  const retryPod = pendingFoundedPod?.draftId === draftId ? pendingFoundedPod.pod : null;
  const [name, setName] = useState(() => retryPod?.name ?? "");
  const [repoPath, setRepoPath] = useState(() => retryPod?.repoPath ?? "");
  const [trustWorkspace, setTrustWorkspace] = useState(false);
  const [accent, setAccent] = useState<string>(() => retryPod?.accentColor ?? (POD_ACCENTS.find((swatch) => !pods.some((pod) => sameAccent(pod.accentColor, swatch.hex)))?.hex ?? POD_ACCENTS[0].hex));
  const [shape, setShape] = useState<string>(() => retryPod?.shapeGlyph ?? (POD_SHAPES.find((kind) => !pods.some((pod) => pod.shapeGlyph === kind)) ?? "circle"));
  const [mode, setMode] = useState<CollaborationMode>(() => retryPod?.collaborationMode ?? defaultMode);
  const [submitting, setSubmitting] = useState(false);
  const requestId = useRef(draftId);
  const [touched, setTouched] = useState(false);
  const [repoTouched, setRepoTouched] = useState(false);
  const ime = useImeGuard();
  const trimmedName = name.trim();
  const nameError =
    touched && !trimmedName
      ? t("projectSetup.nameRequired")
      : name.length > 0 && !isValidProjectName(name)
        ? t("showcase.identity.nameInvalid")
        : null;
  const selectedRepoPath = retryPod ? retryPod.repoPath : repoPath.trim() || null;
  const repoMissing = repoRequired && !selectedRepoPath;
  const repoError = repoMissing && repoTouched ? t("projectSetup.repoRequired") : null;
  const draft: ProjectPodDraft = { name: trimmedName || t("projectSetup.namePlaceholder"), repoPath: selectedRepoPath, accentColor: accent, shapeGlyph: shape, collaborationMode: mode };

  const submit = async (): Promise<void> => {
    setTouched(true);
    setRepoTouched(true);
    if (!canFound || !campusReady || !trimmedName || repoMissing || !isValidProjectName(name) || !tryAcquireLock()) return;
    setSubmitting(true);
    let reviewPodId: string | null = null;
    try {
      const result = await foundProjectPod({ ...draft, name }, preview, draftId, requestId.current);
      if (result?.placed === false) requestId.current = randomId("found");
      if (result?.placed && result.pod.repoPath) {
        recordRecentRepoPath(result.pod.repoPath, useGuildStore.getState().transportMode === "demo");
      }
      if (result?.placed && trustWorkspace && canTrust) {
        const pod = retryPod
          ? useGuildStore.getState().snapshot?.projects.find(({ id }) => id === result.pod.id)
          : result.pod;
        if (pod && projectSetupTrustMatches(pod, retryPod)) {
          reviewPodId = pod.id;
        }
      }
      if (result?.placed) {
        clearProjectFoundingDraft();
        useUiStore.getState().setBuildDraft(null);
        onClose();
        if (reviewPodId !== null) openTrustReview(reviewPodId);
      }
    } finally {
      setSubmitting(false);
      releaseLock();
    }
  };

  return (
    <form className="flex flex-col gap-4" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void submit())}>
      {retryPod === null ? <RestoreShelfOption preview={preview} campusReady={campusReady} locked={locked} tryAcquireLock={tryAcquireLock} releaseLock={releaseLock} onClose={onClose} /> : null}
      <div className="flex items-center gap-3 rounded-2xl border-2 border-gold/50 bg-vellum/60 px-3 py-2">
        <PodShapeGlyph pod={draft} size={40} />
        <div className="min-w-0">
          <p className="pcr-display truncate text-[15px] text-ink">{draft.name}</p>
          <p className="truncate font-mono text-[11.5px] text-ink-muted">{draft.repoPath ?? t("projectSetup.noRepo")}</p>
        </div>
      </div>
      <fieldset disabled={retryPod !== null || locked} className="contents">
      <GuildTextField data-autofocus autoFocus label={t("projectSetup.name")} placeholder={t("projectSetup.namePlaceholder")} value={name} maxLength={POD_NAME_MAX_LENGTH} onValueChange={setName} onBlur={() => setTouched(true)} error={nameError} />
      <RepoPathInput
        label={t("projectSetup.repo")}
        placeholder={t("projectSetup.repoPlaceholder")}
        value={retryPod ? retryPod.repoPath ?? "" : repoPath}
        onChange={setRepoPath}
        disabled={retryPod !== null || locked}
        error={repoError}
        onBlur={() => setRepoTouched(true)}
      />
      {canTrust && selectedRepoPath ? (
        <GuildToggle
          size="sm"
          tone="mint"
          checked={trustWorkspace}
          onChange={setTrustWorkspace}
          label={t("projectSetup.trustNow")}
        />
      ) : null}
      <AccentSwatchPicker value={accent} onChange={setAccent} />
      <ShapeGlyphPicker value={shape} accent={accent} onChange={setShape} />
      <fieldset className="flex flex-col gap-1.5">
        <legend className="pcr-display mb-1 text-[13px] text-ink-soft">{t("collaborationMode.label")}</legend>
        <CollaborationModeOptions value={mode} onChange={setMode} />
      </fieldset>
      </fieldset>
      {canFound ? null : (
        <p role="note" className="rounded-xl border-2 border-dashed border-rose/60 bg-rose/8 px-2.5 py-1.5 text-[12px] font-bold text-rose-deep">
          {t("projectSetup.unavailable")}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <GuildButton variant="ghost" disabled={locked} onClick={onCancel}>
          {t("common.cancel")}
        </GuildButton>
        <GuildButton type="submit" variant="gold" leadingIcon={<Sparkles />} loading={submitting} disabled={!canFound || !campusReady || locked || nameError !== null || repoError !== null}>
          {retryPod ? t("common.retry") : t("projectSetup.submit")}
        </GuildButton>
      </div>
    </form>
  );
}

export function ProjectSetupModal(): ReactElement {
  const { t } = useI18n();
  const preview = useUiStore((state) => state.projectSetupPreview);
  const draftId = useUiStore((state) => state.projectFoundingDraftId);
  const closeProjectSetup = useUiStore((state) => state.closeProjectSetup);
  const campusReady = useDesktopCampusReady();
  /** Shared synchronous lock covering Submit, Restore, AND modal dismissal (Escape / backdrop / ×, P2 #7). */
  const actionLockRef = useRef(false);
  const [locked, setLocked] = useState(false);

  const tryAcquireLock = (): boolean => {
    if (actionLockRef.current) return false;
    actionLockRef.current = true;
    setLocked(true);
    return true;
  };

  const releaseLock = (): void => {
    actionLockRef.current = false;
    setLocked(false);
  };

  const cancel = async (): Promise<void> => {
    if (!tryAcquireLock()) return;
    closeProjectSetup();
    releaseLock();
    const store = useGuildStore.getState();
    if (store.pendingFoundedPod?.draftId === draftId && !(await store.abandonPendingFounding())) return;
    const ui = useUiStore.getState();
    if (ui.projectSetupPreview === null && ui.projectFoundingDraftId === draftId) ui.clearProjectFoundingDraft();
  };

  return (
    <GuildModal open={preview !== null} onClose={() => void cancel()} size="md" title={t("projectSetup.title")} tone="mint">
      {preview && draftId ? (
        <ProjectSetupForm
          key={draftId}
          draftId={draftId}
          preview={preview}
          campusReady={campusReady}
          locked={locked}
          tryAcquireLock={tryAcquireLock}
          releaseLock={releaseLock}
          onClose={closeProjectSetup}
          onCancel={() => void cancel()}
        />
      ) : null}
    </GuildModal>
  );
}
