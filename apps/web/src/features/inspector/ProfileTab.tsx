/**
 * Profile tab: identity card (portrait, harness / model / role / approval mode, pod, current work or
 * subagent tier & status), seat mode & lifecycle controls (leads only), and 5-axis runtime diagnostics.
 */
import type { SeatInstance, SeatRuntimeSnapshot, SubagentSummary } from "@acr/shared-types";
import { ArrowLeft, Check, LogOut, Pencil, X } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useId, useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { useGuildStore, usePod, usePurseCoins, useUiStore } from "../../stores";
import { ApprovalModeChip, CharacterPortraitFrame, GuildAssetIcon, GuildBadge, GuildButton, PodShapeGlyph, seatVisualFamily } from "../../ui";
import { SeatModelButton, useSeatModelLabel } from "../agents";
import { isValidAgentName } from "../agents/agentDraft";
import { LaunchRejectionNote } from "../harness";
import { PersonaSection } from "../persona";
import { SeatLiveStatus } from "../shared/SeatLiveStatus";
import { RuntimeDiagnostics } from "./RuntimeDiagnostics";
import { SeatAppearanceAvatar, createAppearancePickGuard } from "./SeatAppearancePicker";
import { SeatBriefingButton } from "./SeatBriefingModal";
import { SeatModeControls } from "./SeatModeControls";
import { TIER_TONE } from "./tierMeta";

export interface ProfileTabProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
  child: SubagentSummary | null;
}

function IdentityCard({ seat, runtime, child }: ProfileTabProps): ReactElement {
  const { t, locale } = useI18n();
  const purse = usePurseCoins(seat.seatId);
  const ime = useImeGuard();
  const selectChild = useUiStore((state) => state.selectChild);
  const updateSeat = useGuildStore((state) => state.updateSeat);
  const setSeatAvatarFamily = useGuildStore((state) => state.setSeatAvatarFamily);
  const canManageSeat = useGuildStore((state) => state.capabilities.seatLifecycle);
  const canRename = !child && seat.lifecycleState !== "retired" && canManageSeat;
  const modelLabel = useSeatModelLabel(seat);
  const pod = usePod(seat.projectId);
  const animation = runtime?.derivedAnimation ?? null;
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState(seat.displayName);
  const [savingName, setSavingName] = useState(false);
  const [appearanceBusy, setAppearanceBusy] = useState(false);
  const [appearanceGuard] = useState(() => createAppearancePickGuard(setAppearanceBusy));

  useEffect(() => {
    setRenaming(false);
    setNameDraft(seat.displayName);
  }, [seat.seatId]);

  useEffect(() => {
    if (!renaming) setNameDraft(seat.displayName);
  }, [renaming, seat.displayName]);

  const trimmed = nameDraft.trim();
  const nameValid = isValidAgentName(nameDraft);
  const nameDirty = trimmed !== seat.displayName;

  const commitRename = async (): Promise<void> => {
    if (savingName) return;
    if (!nameValid) return;
    if (!nameDirty) {
      setRenaming(false);
      return;
    }
    setSavingName(true);
    const updated = await updateSeat(seat.seatId, { displayName: trimmed });
    setSavingName(false);
    if (!updated) return;
    setRenaming(false);
  };

  return (
    <section aria-label={t("inspector.tab.profile")} className="flex flex-col gap-2.5 rounded-2xl bg-vellum/60 p-3">
      <div className="flex items-start gap-3">
        {canRename ? (
          <SeatAppearanceAvatar
            seat={seat}
            busy={appearanceBusy}
            onPick={(family) => void appearanceGuard(() => setSeatAvatarFamily(seat.seatId, family))}
            portrait={{
              family: seatVisualFamily(seat),
              name: seat.displayName,
              seatRole: seat.seatRole,
              roleMonogram: seat.roleMonogram,
              animationState: animation,
              size: "md",
            }}
          />
        ) : (
          <CharacterPortraitFrame
            family={seatVisualFamily(seat)}
            name={child ? child.nickname : seat.displayName}
            seatRole={child ? "worker" : seat.seatRole}
            roleMonogram={child ? null : seat.roleMonogram}
            animationState={animation}
            size={child ? "sm" : "md"}
          />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          {renaming && canRename ? (
            <form
              className="flex min-w-0 items-center gap-1"
              {...ime.compositionHandlers}
              onSubmit={ime.guardSubmit(() => void commitRename())}
            >
              <input
                type="text"
                autoFocus
                maxLength={64}
                value={nameDraft}
                disabled={savingName}
                aria-label={t("agents.field.name")}
                onChange={(event) => setNameDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && !ime.isComposing(event)) {
                    event.preventDefault();
                    setRenaming(false);
                    setNameDraft(seat.displayName);
                  }
                }}
                className="min-w-0 flex-1 rounded-lg border-2 border-gold/70 bg-parchment px-2 py-0.5 text-[14px] font-bold text-ink focus:border-sky focus:outline-none"
              />
              <GuildButton
                type="submit"
                size="xs"
                variant="gold"
                iconOnly
                loading={savingName}
                disabled={!nameValid || savingName}
                aria-label={t("common.save")}
                title={t("common.save")}
              >
                <Check />
              </GuildButton>
              <GuildButton
                type="button"
                size="xs"
                variant="ghost"
                iconOnly
                disabled={savingName}
                aria-label={t("common.cancel")}
                title={t("common.cancel")}
                onClick={() => {
                  setRenaming(false);
                  setNameDraft(seat.displayName);
                }}
              >
                <X />
              </GuildButton>
            </form>
          ) : (
            <div className="flex min-w-0 items-center gap-1">
              <p className="pcr-display truncate text-[15px] leading-tight text-ink">{child ? child.nickname : seat.displayName}</p>
              {canRename ? (
                <button
                  type="button"
                  aria-label={t("agents.rename.action", { name: seat.displayName })}
                  title={t("agents.rename.action", { name: seat.displayName })}
                  onClick={() => {
                    setNameDraft(seat.displayName);
                    setRenaming(true);
                  }}
                  className="inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-md text-ink-muted transition-colors hover:bg-parchment-elevated hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50"
                >
                  <Pencil size={12} strokeWidth={2.2} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1">
            <GuildBadge size="sm" tone="wood">{t(`harness.${seat.harness}`)}</GuildBadge>
            {child ? (
              <GuildBadge size="sm" tone="neutral" variant="outline">{modelLabel}</GuildBadge>
            ) : (
              <SeatModelButton key={seat.seatId} seat={seat} size="sm" />
            )}
            <GuildBadge size="sm" tone={seat.seatRole === "lead" ? "gold" : "sky"}>{t(`seat.role.${seat.seatRole}`)}</GuildBadge>
            {child ? null : <ApprovalModeChip mode={seat.approvalMode} size="sm" />}
            {child ? null : (
              <GuildBadge size="sm" tone="gold" variant="outline" icon={<GuildAssetIcon name="coin" size={12} />} title={t("treat.purse")} aria-label={`${t("treat.purse")}: ${purse}`} className="pcr-tabular">
                {purse.toLocaleString(locale)}
              </GuildBadge>
            )}
          </div>
          {child ? (
            <>
              <div className="flex flex-wrap items-center gap-1">
                <GuildBadge size="sm" tone={TIER_TONE[child.interactionTier]}>{t(`inspector.tier.${child.interactionTier}`)}</GuildBadge>
                <GuildBadge size="sm" tone="neutral" variant="outline">{child.roleLabel}</GuildBadge>
              </div>
              <p className="text-[12.5px] leading-snug text-ink-soft">
                {child.statusLabel}
                {child.activeTool ? <code className="ms-1 font-mono text-ink-muted">· {child.activeTool}</code> : null}
              </p>
              <GuildButton size="xs" variant="ghost" leadingIcon={<ArrowLeft />} className="self-start" onClick={() => selectChild(null)}>
                {t("inspector.backToLead", { name: seat.displayName })}
              </GuildButton>
            </>
          ) : (
            <>
              {pod ? <PodShapeGlyph pod={pod} size={16} showName /> : null}
              {runtime?.activeOperation?.summary ? (
                <p className="text-[12.5px] leading-snug text-ink-soft">
                  {runtime.activeOperation.state === "indeterminate"
                    ? runtime.activeOperation.summary
                    : t("inspector.workingOn", { summary: runtime.activeOperation.summary })}
                </p>
              ) : null}
              <SeatLiveStatus seatId={seat.seatId} projectId={seat.projectId} />
            </>
          )}
        </div>
      </div>
    </section>
  );
}

/** Clean standalone retire action (name & model/thinking are edited directly on the identity card). */
function RetireAgentAction({ seat }: { seat: SeatInstance }): ReactElement | null {
  const { t } = useI18n();
  const manageable =
    useGuildStore((state) => state.capabilities.seatLifecycle) &&
    seat.harness !== "byok" &&
    seat.lifecycleState !== "retired";
  const retireSeat = useGuildStore((state) => state.retireSeat);
  const closeInspector = useUiStore((state) => state.closeInspector);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setConfirming(false);
  }, [seat.seatId]);

  if (!manageable) return null;

  const retire = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    const done = await retireSeat(seat.seatId);
    setBusy(false);
    if (!done) return;
    closeInspector();
  };

  return (
    <div className="flex flex-col gap-2 px-0.5">
      {confirming ? (
        <div role="alertdialog" aria-label={t("agents.retire.confirm", { name: seat.displayName })} className="rounded-2xl border-2 border-rose bg-rose/10 p-3">
          <p className="pcr-display text-[14px] text-rose-deep">{t("agents.retire.confirm", { name: seat.displayName })}</p>
          <p className="mt-1 text-[12.5px] leading-snug text-ink-soft">{t("agents.retire.body")}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <GuildButton size="sm" variant="rose" loading={busy} disabled={busy} onClick={() => void retire()}>
              {t("agents.retire.open")}
            </GuildButton>
            <GuildButton size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
              {t("common.cancel")}
            </GuildButton>
          </div>
        </div>
      ) : (
        <GuildButton size="xs" variant="ghost" leadingIcon={<LogOut />} className="self-start text-ink-muted hover:text-rose-deep" onClick={() => setConfirming(true)}>
          {t("agents.retire.open")}
        </GuildButton>
      )}
    </div>
  );
}

export function ProfileTab({ seat, runtime, child }: ProfileTabProps): ReactElement {
  const { t } = useI18n();
  const controlsId = useId();
  return (
    <div className="flex flex-col gap-3">
      <IdentityCard seat={seat} runtime={runtime} child={child} />
      {child ? null : <LaunchRejectionNote seat={seat} />}
      {child ? null : (
        <section aria-labelledby={controlsId} className="flex flex-col gap-2 px-0.5">
          <h3 id={controlsId} className="pcr-display text-[12.5px] leading-none text-ink-soft">
            {t("inspector.controls")}
          </h3>
          <SeatModeControls seat={seat} runtime={runtime} />
          <SeatBriefingButton seat={seat} />
        </section>
      )}
      {child ? null : <PersonaSection seat={seat} />}
      <RuntimeDiagnostics seat={seat} runtime={runtime} />
      {child ? null : <RetireAgentAction seat={seat} />}
    </div>
  );
}
