/**
 * Project Setup: founding a Project Pod when a new coding desk lands on an unassigned tile. Name,
 * repo folder, PCR jewel accent, accessible shape glyph (colour is never the only signal), and the
 * pod's default collaboration mode.
 */
import type { CollaborationMode } from "@agc/shared-types";
import { Archive, FolderGit2, Sparkles } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import type { BuildPlacementPreview } from "../../campus";
import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import type { ProjectPodDraft } from "../../services";
import { useGuildStore, useUiStore } from "../../stores";
import type { ShapeKind } from "../../ui";
import { COLLABORATION_MODE_VISUALS, GuildButton, GuildModal, GuildTextField, PodShapeGlyph, ShapeGlyph, cx, toneClass } from "../../ui";

const ACCENTS = [
  { id: "lavender", hex: "#8B74F5" },
  { id: "mint", hex: "#45C48A" },
  { id: "sky", hex: "#4DA8F0" },
  { id: "rose", hex: "#F06E9C" },
  { id: "amber", hex: "#F5A623" },
  { id: "coral", hex: "#F08A4B" },
  { id: "gold", hex: "#C99342" },
] as const;

const SHAPES: readonly ShapeKind[] = ["diamond", "star", "hexagon", "shield", "circle", "triangle"];
const MODES: readonly CollaborationMode[] = ["guild_swarm", "native_team", "hybrid_isolated"];

/** Shelved projects can move straight onto the new desk instead of founding a fresh pod. */
function RestoreShelfOption({ preview, onClose }: { preview: BuildPlacementPreview; onClose: () => void }): ReactElement | null {
  const { t } = useI18n();
  const orphaned = useGuildStore((state) => state.orphanedProjects);
  const placeOrMoveObject = useGuildStore((state) => state.placeOrMoveObject);
  const [busyId, setBusyId] = useState<string | null>(null);
  if (orphaned.length === 0) return null;

  const restore = async (projectId: string): Promise<void> => {
    setBusyId(projectId);
    const ok = await placeOrMoveObject({ ...preview, snappedProjectId: projectId, movingObjectId: null });
    setBusyId(null);
    if (ok) {
      useUiStore.getState().setBuildDraft(null);
      onClose();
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
            <GuildButton size="xs" variant="wood" loading={busyId === pod.id} disabled={busyId !== null && busyId !== pod.id} onClick={() => void restore(pod.id)}>
              {t("build.storage.restore")}
            </GuildButton>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ProjectSetupForm({ preview, onClose }: { preview: BuildPlacementPreview; onClose: () => void }): ReactElement {
  const { t } = useI18n();
  const projects = useGuildStore((state) => state.snapshot?.projects);
  const pods = projects ?? [];
  const defaultMode = useGuildStore((state) => state.settings?.defaultCollaborationMode ?? "guild_swarm");
  const foundProjectPod = useGuildStore((state) => state.foundProjectPod);
  const canFound = useGuildStore((state) => state.capabilities.podCreation && state.capabilities.buildEdit);
  const [name, setName] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [accent, setAccent] = useState<string>(() => ACCENTS.find((swatch) => !pods.some((pod) => pod.accentColor.toLowerCase() === swatch.hex.toLowerCase()))?.hex ?? ACCENTS[0].hex);
  const [shape, setShape] = useState<ShapeKind>(() => SHAPES.find((kind) => !pods.some((pod) => pod.shapeGlyph === kind)) ?? "circle");
  const [mode, setMode] = useState<CollaborationMode>(defaultMode);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const ime = useImeGuard();
  const nameError = touched && !name.trim() ? t("projectSetup.nameRequired") : null;
  const draft: ProjectPodDraft = { name: name.trim() || t("projectSetup.namePlaceholder"), repoPath: repoPath.trim() || null, accentColor: accent, shapeGlyph: shape, collaborationMode: mode };

  const submit = async (): Promise<void> => {
    setTouched(true);
    if (!name.trim() || busy) return;
    setBusy(true);
    const pod = await foundProjectPod({ ...draft, name: name.trim() }, preview);
    setBusy(false);
    if (pod) {
      useUiStore.getState().setBuildDraft(null);
      onClose();
    }
  };

  return (
    <form className="flex flex-col gap-4" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void submit())}>
      <RestoreShelfOption preview={preview} onClose={onClose} />
      <div className="flex items-center gap-3 rounded-2xl border-2 border-gold/50 bg-vellum/60 px-3 py-2">
        <PodShapeGlyph pod={draft} size={40} />
        <div className="min-w-0">
          <p className="pcr-display truncate text-[15px] text-ink">{draft.name}</p>
          <p className="truncate font-mono text-[11.5px] text-ink-muted">{draft.repoPath ?? t("projectSetup.noRepo")}</p>
        </div>
      </div>
      <GuildTextField data-autofocus autoFocus label={t("projectSetup.name")} placeholder={t("projectSetup.namePlaceholder")} value={name} maxLength={60} onValueChange={setName} onBlur={() => setTouched(true)} error={nameError} />
      <GuildTextField
        mono
        label={t("projectSetup.repo")}
        placeholder={t("projectSetup.repoPlaceholder")}
        description={t("projectSetup.repoHint")}
        leadingIcon={<FolderGit2 size={15} />}
        value={repoPath}
        onValueChange={setRepoPath}
      />
      <fieldset className="flex flex-col gap-1.5">
        <legend className="pcr-display mb-1 text-[13px] text-ink-soft">{t("projectSetup.accent")}</legend>
        <div role="radiogroup" aria-label={t("projectSetup.accent")} className="flex flex-wrap gap-2">
          {ACCENTS.map((swatch) => (
            <button
              key={swatch.id}
              type="button"
              role="radio"
              aria-checked={accent === swatch.hex}
              aria-label={t(`projectSetup.color.${swatch.id}`)}
              title={t(`projectSetup.color.${swatch.id}`)}
              onClick={() => setAccent(swatch.hex)}
              style={{ backgroundColor: swatch.hex }}
              className={cx("size-8 rounded-full border-[3px] shadow-sm transition-transform", accent === swatch.hex ? "scale-110 border-ink" : "border-parchment-elevated hover:scale-105")}
            />
          ))}
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-1.5">
        <legend className="pcr-display mb-1 text-[13px] text-ink-soft">{t("projectSetup.shape")}</legend>
        <div role="radiogroup" aria-label={t("projectSetup.shape")} className="grid grid-cols-3 gap-2 sm:grid-cols-6">
          {SHAPES.map((kind) => (
            <button
              key={kind}
              type="button"
              role="radio"
              aria-checked={shape === kind}
              onClick={() => setShape(kind)}
              className={cx(
                "flex flex-col items-center gap-1 rounded-2xl border-2 px-1 py-2 text-[11.5px] font-bold",
                shape === kind ? "border-sky bg-sky/12 text-ink" : "border-gold/40 bg-parchment-elevated text-ink-soft hover:bg-vellum",
              )}
            >
              <ShapeGlyph shape={kind} size={26} fill={accent} />
              {t(`projectSetup.shape.${kind}`)}
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-1.5">
        <legend className="pcr-display mb-1 text-[13px] text-ink-soft">{t("collaborationMode.label")}</legend>
        <div role="radiogroup" aria-label={t("collaborationMode.label")} className="flex flex-col gap-1.5">
          {MODES.map((candidate) => {
            const visual = COLLABORATION_MODE_VISUALS[candidate];
            const selected = candidate === mode;
            return (
              <button
                key={candidate}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setMode(candidate)}
                className={cx(
                  "flex items-start gap-2.5 rounded-2xl border-2 px-3 py-2 text-left",
                  toneClass(visual.tone),
                  selected ? "border-[var(--tone)] bg-[var(--tone)]/12" : "border-gold/40 bg-parchment-elevated hover:bg-vellum",
                )}
              >
                <ShapeGlyph shape={visual.shape} size={16} className="mt-0.5" />
                <span className="min-w-0">
                  <span className="pcr-display block text-[13px] text-ink">{t(visual.labelKey)}</span>
                  <span className="block text-[11.5px] leading-snug text-ink-muted">{t(visual.descriptionKey)}</span>
                </span>
              </button>
            );
          })}
        </div>
      </fieldset>
      {canFound ? null : (
        <p role="note" className="rounded-xl border-2 border-dashed border-rose/60 bg-rose/8 px-2.5 py-1.5 text-[12px] font-bold text-rose-deep">
          {t("projectSetup.unavailable")}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <GuildButton variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </GuildButton>
        <GuildButton type="submit" variant="gold" leadingIcon={<Sparkles />} loading={busy} disabled={!canFound}>
          {t("projectSetup.submit")}
        </GuildButton>
      </div>
    </form>
  );
}

export function ProjectSetupModal(): ReactElement {
  const { t } = useI18n();
  const preview = useUiStore((state) => state.projectSetupPreview);
  const closeProjectSetup = useUiStore((state) => state.closeProjectSetup);
  return (
    <GuildModal open={preview !== null} onClose={closeProjectSetup} size="md" title={t("projectSetup.title")} subtitle={t("projectSetup.subtitle")} tone="mint">
      {preview ? <ProjectSetupForm key={`${preview.gx}:${preview.gz}:${preview.rot}`} preview={preview} onClose={closeProjectSetup} /> : null}
    </GuildModal>
  );
}
