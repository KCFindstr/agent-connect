/**
 * Editable project identity: name, accent swatch, shape glyph, repository folder with local-path
 * autocomplete, and inline Workspace Trust toggle.
 */
import type { ProjectPod } from "@acr/shared-types";
import { FolderGit2, IdCard, RotateCcw, Save, ShieldAlert, ShieldCheck } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { hasProjectChanges, isValidProjectName } from "../../services";
import { liveSeats, projectSavingKey, useGuildStore } from "../../stores";
import { GuildBadge, GuildButton, GuildTextField, PodShapeGlyph, pushToast } from "../../ui";
import { recordRecentRepoPath } from "../shared/localPathSuggestions";
import { AccentSwatchPicker, ShapeGlyphPicker } from "../shared/PodIdentityPickers";
import { POD_NAME_MAX_LENGTH } from "../shared/podIdentityPalette";
import { RepoPathInput } from "../shared/RepoPathInput";
import type { IdentityDraft } from "./projectDrafts";
import { identityDraftOf, identityPatch } from "./projectDrafts";
import { ShowcaseSection } from "./ShowcaseSection";

function RepoFolderField({ value, editable, onChange }: { value: string; editable: boolean; onChange: (value: string) => void }): ReactElement {
  const { t } = useI18n();
  if (editable) {
    return (
      <RepoPathInput
        value={value}
        onChange={onChange}
        label={t("projectSetup.repo")}
        placeholder={t("projectSetup.repoPlaceholder")}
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
    </div>
  );
}

export function ProjectIdentityForm({ pod }: { pod: ProjectPod }): ReactElement {
  const { t } = useI18n();
  const demo = useGuildStore((state) => state.transportMode === "demo");
  const snapshot = useGuildStore((state) => state.snapshot);
  const updateProject = useGuildStore((state) => state.updateProject);
  const setProjectTrust = useGuildStore((state) => state.setProjectTrust);
  const editable = useGuildStore((state) => state.capabilities.projectEdit);
  const repoEditable = useGuildStore((state) => state.capabilities.projectRepoPathEdit);
  const canTrust = useGuildStore((state) => state.capabilities.workspaceTrust);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const confirmedEpoch = useGuildStore((state) => state.confirmedEpoch);
  const savingKey = projectSavingKey(sessionGen, confirmedEpoch, pod.id);
  const savingProject = useGuildStore((state) => (state.savingProjectCounts[savingKey] ?? 0) > 0);
  const [draft, setDraft] = useState<IdentityDraft>(() => identityDraftOf(pod));
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [trustBusy, setTrustBusy] = useState(false);
  const localBusy = busyKey === savingKey;
  const busy = localBusy || savingProject || trustBusy;
  const ime = useImeGuard();
  const patch = identityPatch(pod, draft, repoEditable);
  const dirty = hasProjectChanges(patch);
  const nameError = !draft.name.trim()
    ? t("projectSetup.nameRequired")
    : !isValidProjectName(draft.name)
      ? t("showcase.identity.nameInvalid")
      : null;
  const change = <K extends keyof IdentityDraft>(key: K) => (value: IdentityDraft[K]): void => setDraft((current) => ({ ...current, [key]: value }));

  const podSeats = liveSeats(snapshot).filter((seat) => seat.projectId === pod.id);
  const trusted = pod.repoTrustHash !== null || (podSeats.length > 0 && podSeats.every((seat) => seat.trustProfile === "user_trusted"));
  const savedRepoPath = (pod.repoPath ?? "").trim();
  const canGrantTrust = savedRepoPath !== "" && draft.repoPath.trim() === savedRepoPath;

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

  const toggleTrust = async (): Promise<void> => {
    if (busy || !canTrust) return;
    const nextTrusted = !trusted;
    if (nextTrusted && !canGrantTrust) return;
    setTrustBusy(true);
    try {
      const updated = await setProjectTrust(pod.id, nextTrusted);
      if (updated) {
        pushToast({
          tone: "success",
          title: t(nextTrusted ? "workspace.trust.trustedToast" : "workspace.trust.untrustedToast"),
        });
      }
    } finally {
      setTrustBusy(false);
    }
  };

  return (
    <ShowcaseSection title={t("showcase.identity.title")} icon={<IdCard size={16} />}>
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
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-gold/45 bg-parchment-elevated/80 px-2.5 py-2">
            <GuildBadge
              size="sm"
              tone={trusted ? "mint" : "rose"}
              icon={trusted ? <ShieldCheck size={12} /> : <ShieldAlert size={12} />}
            >
              {t(trusted ? "seat.trust.user_trusted" : "seat.trust.untrusted")}
            </GuildBadge>
            <span className="min-w-0 flex-1 text-[11.5px] leading-snug text-ink-muted">
              {!savedRepoPath && !trusted
                ? t("workspace.trust.needsRepo")
                : t(trusted ? "settings.trust.explain.user_trusted" : "settings.trust.explain.untrusted")}
            </span>
            {canTrust ? (
              <GuildButton
                size="xs"
                variant={trusted ? "ghost" : "mint"}
                leadingIcon={trusted ? <ShieldAlert /> : <ShieldCheck />}
                loading={trustBusy}
                disabled={busy || (!trusted && !canGrantTrust)}
                onClick={() => void toggleTrust()}
              >
                {t(trusted ? "workspace.trust.revoke" : "workspace.trust.button")}
              </GuildButton>
            ) : null}
          </div>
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
