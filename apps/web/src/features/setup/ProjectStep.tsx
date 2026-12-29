/** Setup step: which project, what it is called, and the folder its agents work in. */
import type { ProjectId, ProjectPod, RepositoryInspection } from "@acr/shared-types";
import { Check, Plus } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { isValidProjectName } from "../../services";
import { seatsInPod, useGuildStore, useOpenClis } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { useSetupWizard } from "../../stores/setupWizardStore";
import { GuildButton, GuildTextField, PodShapeGlyph, cx } from "../../ui";
import { beginProjectCarpetPlacement } from "../build-mode";
import { ReleaseCliNote } from "../shared/ReleaseCliNote";
import { RepoPathInput } from "../shared/RepoPathInput";
import { recordRecentRepoPath } from "../shared/localPathSuggestions";
import { POD_NAME_MAX_LENGTH } from "../shared/podIdentityPalette";
import { StepFrame, StepNote } from "./StepFrame";
import { activePods, repositoryNote } from "./setupModel";

const INSPECT_DELAY_MS = 350;

type Inspection = { path: string; result: RepositoryInspection | null };

function RepositoryLine({ path, onUnreadableChange }: { path: string; onUnreadableChange: (unreadable: boolean) => void }): ReactElement | null {
  const { t } = useI18n();
  const [inspection, setInspection] = useState<Inspection | null>(null);

  useEffect(() => {
    if (path === "") {
      onUnreadableChange(false);
      return;
    }
    onUnreadableChange(false);
    let cancelled = false;
    const timer = window.setTimeout(() => {
      getClient()
        .inspectRepository(path)
        .then((result) => {
          if (!cancelled) {
            setInspection({ path, result });
            onUnreadableChange(false);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setInspection({ path, result: null });
            onUnreadableChange(true);
          }
        });
    }, INSPECT_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [path, onUnreadableChange]);

  if (path === "" || inspection?.path !== path) return null;
  if (inspection.result === null) return <p role="status" className="text-[13px] font-bold leading-snug text-rose-deep">{t("setup.project.unreadable")}</p>;
  return (
    <p role="status" className="text-[13px] leading-snug text-ink-soft">
      {repositoryNote(inspection.result).map(({ key, params, tone }) => (
        <span key={key} className={cx("me-2", tone === "warn" && "font-bold text-ink")}>
          {t(key, params)}
        </span>
      ))}
    </p>
  );
}

/** Remounts per project, so switching projects never mixes drafts. */
function ProjectForm({ pod, onDirty }: { pod: ProjectPod; onDirty: (dirty: boolean) => void }): ReactElement {
  const { t } = useI18n();
  const ime = useImeGuard();
  const updateProject = useGuildStore((state) => state.updateProject);
  const canEditPath = useGuildStore((state) => state.capabilities.projectRepoPathEdit);
  const demo = useGuildStore((state) => state.transportMode === "demo");
  const [name, setName] = useState(pod.name);
  const [path, setPath] = useState(pod.repoPath ?? "");
  const [pathUnreadable, setPathUnreadable] = useState(false);
  const [busy, setBusy] = useState(false);
  const nextPath = path.trim() === "" ? null : path.trim();
  const nameOk = name.trim() !== "" && isValidProjectName(name);
  const movesFolder = canEditPath && nextPath !== pod.repoPath;
  const snapshot = useGuildStore((state) => state.snapshot);
  const releaseIdleClis = useGuildStore((state) => state.releaseIdleClis);
  const seatIds = seatsInPod(snapshot, pod.id).map(({ seatId }) => seatId);
  const clis = useOpenClis(seatIds);
  const dirty = name.trim() !== pod.name || movesFolder;
  const canSave = dirty && nameOk && !pathUnreadable && !busy && !(movesFolder && clis.busy.length > 0);

  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);

  const save = async (): Promise<void> => {
    if (!canSave) return;
    setBusy(true);
    // An open CLI works in the old folder.
    const updated = movesFolder && !(await releaseIdleClis(seatIds)) ? null : await updateProject({
      projectId: pod.id,
      ...(name.trim() === pod.name ? {} : { name: name.trim() }),
      ...(movesFolder ? { repoPath: nextPath } : {}),
    });
    setBusy(false);
    if (!updated) return;
    if (updated.repoPath) recordRecentRepoPath(updated.repoPath, demo);
  };

  return (
    <form className="flex min-w-0 flex-col gap-3" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void save())}>
      <GuildTextField label={t("setup.project.name")} value={name} maxLength={POD_NAME_MAX_LENGTH} onValueChange={setName} error={nameOk ? null : t("showcase.identity.nameInvalid")} />
      <RepoPathInput label={t("setup.project.folder")} value={path} onChange={setPath} disabled={!canEditPath || busy} />
      <RepositoryLine path={path.trim()} onUnreadableChange={setPathUnreadable} />
      {movesFolder ? <ReleaseCliNote {...clis} /> : null}
      <GuildButton type="submit" size="sm" variant="gold" leadingIcon={<Check />} className="self-start" loading={busy} disabled={!canSave}>
        {t("setup.project.save")}
      </GuildButton>
    </form>
  );
}

export interface ProjectStepProps {
  onDirty: (dirty: boolean) => void;
  onChooseProject?: (projectId: ProjectId) => void;
  onNewProject?: () => void;
}

export function ProjectStep({ onDirty, onChooseProject, onNewProject }: ProjectStepProps): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const canFound = useGuildStore((state) => state.capabilities.podCreation && state.capabilities.buildEdit);
  const projectId = useSetupWizard((state) => state.projectId);
  const chooseProject = useSetupWizard((state) => state.chooseProject);
  const leaveForProject = useSetupWizard((state) => state.leaveForProject);
  const pods = activePods(snapshot);
  const pod = pods.find(({ id }) => id === projectId) ?? null;

  return (
    <StepFrame heading={t("setup.project.heading")} body={t("setup.project.body")}>
      {pods.length === 0 ? <StepNote>{t("setup.project.none")}</StepNote> : null}
      <div className="grid min-w-0 gap-5 md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-2">
          <ul role="radiogroup" aria-label={t("setup.step.project")} className="flex min-w-0 flex-col gap-1.5">
            {pods.map((candidate) => {
              const selected = candidate.id === projectId;
              return (
                <li key={candidate.id} className="min-w-0">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => {
                      if (candidate.id === projectId) return;
                      if (onChooseProject) onChooseProject(candidate.id);
                      else chooseProject(candidate.id);
                    }}
                    className={cx(
                      "flex w-full min-w-0 items-center gap-2.5 rounded-xl px-3 py-2 text-start outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40",
                      selected ? "bg-parchment-elevated shadow-md" : "bg-vellum/50 hover:bg-vellum",
                    )}
                  >
                    <PodShapeGlyph pod={candidate} size={22} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="pcr-display truncate text-[14px] text-ink">{candidate.name}</span>
                      <span className={cx("truncate text-[12px] text-ink-muted", candidate.repoPath && "font-mono")} title={candidate.repoPath ?? undefined}>
                        {candidate.repoPath ?? t("setup.project.noFolder")}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {canFound ? (
            <>
              <GuildButton
                size="sm"
                variant="ghost"
                leadingIcon={<Plus />}
                className="self-start"
                onClick={() => {
                  if (onNewProject) {
                    onNewProject();
                  } else {
                    leaveForProject();
                    beginProjectCarpetPlacement();
                  }
                }}
              >
                {t("setup.project.new")}
              </GuildButton>
              <p className="text-[12px] leading-snug text-ink-muted">{t("setup.project.newHint")}</p>
            </>
          ) : null}
        </div>
        {pod ? <ProjectForm key={pod.id} pod={pod} onDirty={onDirty} /> : null}
      </div>
    </StepFrame>
  );
}
