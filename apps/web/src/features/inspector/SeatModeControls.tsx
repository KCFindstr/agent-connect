/**
 * Approval-mode switcher (with an explicit Full Control confirmation banner), world-autonomy
 * selector, and Sleep / Wake / Stop seat controls.
 *
 * Every control reflects `capabilities` (P0-07): nothing is clickable that the transport cannot do.
 * On a remote Companion the approval-mode switcher mirrors the daemon: it only tightens a mode.
 * Everywhere, an untrusted project only offers Manual, and Smart only where the CLI has it.
 */
import type { ApprovalMode, AutonomyMode, SeatInstance, SeatRuntimeSnapshot } from "@acr/shared-types";
import { Check, Moon, OctagonX, Sun } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useId, useState } from "react";

import type { TranslationKey } from "../../i18n";
import { useI18n } from "../../i18n";
import { remoteApprovalModeBlock } from "../../services";
import { healthFor, useGuildStore, useHarnessHealth } from "../../stores";
import { APPROVAL_MODE_VISUALS, GuildButton, GuildSelect, ShapeGlyph, cx, toneClass } from "../../ui";
import { SeatAutoWakeCard } from "../auto-wake";
import { ApprovalModeChips } from "../shared/ApprovalModeChips";
import { SMART_MODE, approvalChoices, approvalEffectText, smartApprovalOf, smartBlockText } from "../shared/approvalModes";
import { modeNeedsTrust } from "../shared/projectTrust";
import { useSeatControls } from "./useSeatControls";

const AUTONOMY_MODES: readonly AutonomyMode[] = ["living", "work_focused", "silent"];

export interface SeatModeControlsProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
}

export interface ApprovalModeSwitcherProps {
  seat: SeatInstance;
  /** Chips for a panel; a menu that spells each mode out for a popover. */
  layout?: "chips" | "menu";
}

export function ApprovalModeSwitcher({ seat, layout = "chips" }: ApprovalModeSwitcherProps): ReactElement {
  const { t, locale } = useI18n();
  const health = useHarnessHealth((state) => state.health);
  const harness = healthFor(health, seat.harness);
  const smart = smartApprovalOf(seat) ?? smartApprovalOf(harness);
  const [preview, setPreview] = useState<ApprovalMode | null>(null);
  const smartBlock = smartBlockText(smart);
  const setSeatApprovalMode = useGuildStore((state) => state.setSeatApprovalMode);
  const remote = useGuildStore((state) => !state.capabilities.desktopAuthority);
  const [confirming, setConfirming] = useState(false);
  const titleId = useId();
  const effectId = useId();
  const trusted = seat.trustProfile === "user_trusted";
  const blockFor = (mode: ApprovalMode): TranslationKey | null => {
    if (modeNeedsTrust(mode, trusted)) return "approvalMode.needsTrust";
    if (mode === SMART_MODE && smartBlock !== null) return smartBlock;
    return remote && remoteApprovalModeBlock(seat.approvalMode, mode) !== null ? "approvalMode.blocked.remote" : null;
  };
  const modes: readonly ApprovalMode[] = [...approvalChoices(smart, seat.approvalMode), "full_control"];
  const activeMode = preview ?? seat.approvalMode;
  const effectEntries = modes
    .map((mode) => ({ mode, text: approvalEffectText(harness, mode, t, locale) }))
    .filter((entry): entry is { mode: ApprovalMode; text: string } => Boolean(entry.text));
  const hasEffect = effectEntries.some((entry) => entry.mode === activeMode);

  const choose = (mode: ApprovalMode): void => {
    if (mode === seat.approvalMode || blockFor(mode) !== null) return;
    if (mode === "full_control") {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    void setSeatApprovalMode(seat.seatId, mode);
  };

  return (
    <div className="flex flex-col gap-2">
      {layout === "chips" ? (
        <ApprovalModeChips modes={modes} value={seat.approvalMode} label={t("approvalMode.label")} describedBy={hasEffect ? effectId : undefined} blockFor={blockFor} onChoose={choose} onPreview={setPreview} />
      ) : (
        <div role="radiogroup" data-touch-hover="" aria-label={t("approvalMode.label")} aria-describedby={hasEffect ? effectId : undefined} onPointerLeave={() => setPreview(null)} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setPreview(null); }} className="flex min-w-0 flex-col">
          {modes.map((mode) => {
            const visual = APPROVAL_MODE_VISUALS[mode];
            const selected = seat.approvalMode === mode;
            const block = blockFor(mode);
            const previewMode = { onPointerEnter: () => setPreview(mode), onFocus: () => setPreview(mode) };
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={block !== null}
                {...previewMode}
                onClick={() => choose(mode)}
                className={cx("pcr-menu-item items-start py-1.5", toneClass(visual.tone), block !== null && "cursor-not-allowed opacity-55")}
              >
                <span className="flex h-4 flex-none items-center text-[color:var(--tone-deep)]">
                  <ShapeGlyph shape={visual.shape} size={13} />
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-[13px] text-ink">{t(visual.labelKey)}</span>
                  {block ? <span className="text-[12px] leading-snug font-normal text-ink-soft">{t(block)}</span> : null}
                </span>
                <span className="pcr-menu-check" aria-hidden="true">
                  {selected ? <Check size={16} strokeWidth={2.6} /> : null}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {effectEntries.length > 0 ? (
        <div className={cx("grid", layout === "menu" && "px-2 pb-0.5")}>
          {effectEntries.map(({ mode, text }) => {
            const active = mode === activeMode;
            return (
              <p
                key={mode}
                id={active ? effectId : undefined}
                aria-hidden={active ? undefined : true}
                className={cx(
                  "col-start-1 row-start-1 text-[12px] leading-snug text-ink-muted",
                  !active && "invisible pointer-events-none select-none",
                )}
              >
                {text}
              </p>
            );
          })}
        </div>
      ) : null}
      {!trusted && layout === "chips" ? (
        <p className="text-[11.5px] leading-snug text-ink-muted">{t("approvalMode.needsTrust")}</p>
      ) : null}
      {confirming ? (
        <div role="alertdialog" aria-labelledby={titleId} className={cx("rounded-2xl border-2 border-rose bg-rose/10 p-3", toneClass("rose"))}>
          <p id={titleId} className="pcr-display text-[14px] text-rose-deep">
            {t("inspector.fullControl.title")}
          </p>
          <p className="mt-1 text-[12.5px] leading-snug text-ink-soft">{t("inspector.fullControl.body", { name: seat.displayName })}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <GuildButton
              size="sm"
              variant="rose"
              onClick={() => {
                setConfirming(false);
                if (blockFor("full_control") === null) void setSeatApprovalMode(seat.seatId, "full_control");
              }}
            >
              {t("inspector.fullControl.confirm")}
            </GuildButton>
            <GuildButton size="sm" variant="ghost" onClick={() => setConfirming(false)}>
              {t("common.cancel")}
            </GuildButton>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Count of active CLI-native background tasks that sending the seat to nap would stop. */
export function activeBackgroundTaskCount(runtime: SeatRuntimeSnapshot | null): number {
  const tasks = runtime?.backgroundTasks;
  if (!tasks || tasks.length === 0) return 0;
  let count = 0;
  for (const task of tasks) {
    if (task.status === "running" || task.status === "waiting") count += 1;
  }
  return count;
}

/** True only when sending an awake seat to nap would stop active background tasks. */
export function shouldWarnOnSeatNap(awake: boolean, runtime: SeatRuntimeSnapshot | null): boolean {
  return awake && activeBackgroundTaskCount(runtime) > 0;
}

export function SeatModeControls({ seat, runtime }: SeatModeControlsProps): ReactElement {
  const { t } = useI18n();
  const setSeatAutonomyMode = useGuildStore((state) => state.setSeatAutonomyMode);
  const controls = useSeatControls(seat, runtime);
  const { lifecycle, awake } = controls;
  const [confirmingSleep, setConfirmingSleep] = useState(false);
  const sleepTitleId = useId();
  const activeBgTasks = activeBackgroundTaskCount(runtime);
  const warnBeforeNap = shouldWarnOnSeatNap(awake, runtime);
  const showSleepConfirm = confirmingSleep && lifecycle && warnBeforeNap;
  const autonomyOptions = AUTONOMY_MODES.map((mode) => ({ value: mode, label: t(`autonomyMode.${mode}`) }));
  const unsupported = t("inspector.controls.unsupported");

  useEffect(() => {
    setConfirmingSleep(false);
  }, [seat.seatId]);

  useEffect(() => {
    if (confirmingSleep && (!lifecycle || !warnBeforeNap)) {
      setConfirmingSleep(false);
    }
  }, [confirmingSleep, lifecycle, warnBeforeNap]);

  const handleSleepToggle = (): void => {
    if (warnBeforeNap) {
      setConfirmingSleep(true);
      return;
    }
    setConfirmingSleep(false);
    controls.setAwake(!awake);
  };

  return (
    <div className="flex flex-col gap-2.5">
      <ApprovalModeSwitcher seat={seat} />
      <GuildSelect
        size="sm"
        label={t("autonomyMode.label")}
        description={lifecycle ? t(`autonomyMode.${seat.autonomyMode}.description`) : unsupported}
        value={seat.autonomyMode}
        options={autonomyOptions}
        disabled={!lifecycle}
        onChange={(mode) => void setSeatAutonomyMode(seat.seatId, mode)}
      />
      <SeatAutoWakeCard seat={seat} runtime={runtime} disabled={!lifecycle} />
      <div role="group" aria-label={t("inspector.controls")} className="flex flex-wrap gap-1.5">
        <GuildButton
          size="xs"
          variant="wood"
          leadingIcon={awake ? <Moon /> : <Sun />}
          disabled={!lifecycle}
          title={lifecycle ? undefined : unsupported}
          onClick={handleSleepToggle}
        >
          {awake ? t("inspector.sleep") : t("inspector.wake")}
        </GuildButton>
        <GuildButton
          size="xs"
          variant="rose"
          leadingIcon={<OctagonX />}
          disabled={!controls.interruptible}
          title={controls.interruptSupported ? undefined : unsupported}
          onClick={controls.interrupt}
        >
          {t("inspector.interrupt")}
        </GuildButton>
      </div>
      {showSleepConfirm ? (
        <div role="alertdialog" aria-labelledby={sleepTitleId} className={cx("rounded-2xl border-2 border-gold/80 bg-gold/10 p-2.5", toneClass("gold"))}>
          <p id={sleepTitleId} className="pcr-display text-[13px] text-gold-deep">
            {t("inspector.sleep.backgroundTasks.title")}
          </p>
          <p className="mt-1 text-[12px] leading-snug text-ink-soft">
            {t(
              activeBgTasks === 1
                ? "inspector.sleep.backgroundTasks.bodyOne"
                : "inspector.sleep.backgroundTasks.body",
              { name: seat.displayName, count: activeBgTasks },
            )}
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <GuildButton
              size="xs"
              variant="wood"
              onClick={() => {
                setConfirmingSleep(false);
                controls.setAwake(false);
              }}
            >
              {t("inspector.sleep.backgroundTasks.confirm")}
            </GuildButton>
            <GuildButton size="xs" variant="ghost" onClick={() => setConfirmingSleep(false)}>
              {t("common.cancel")}
            </GuildButton>
          </div>
        </div>
      ) : null}
    </div>
  );
}
