/** Row under the prompt field: files, the agent's model and its approval mode. */
import type { SeatInstance } from "@acr/shared-types";
import { ChevronDown, Paperclip } from "lucide-react";
import type { ReactElement } from "react";
import { useRef, useState } from "react";

import { useI18n } from "../../../i18n";
import { healthFor, useHarnessHealth } from "../../../stores";
import { APPROVAL_MODE_VISUALS, GuildButton, GuildPopover, ShapeGlyph, cx, toneClass } from "../../../ui";
import { SeatModelButton } from "../../agents";
import { approvalEffectText } from "../../shared/approvalModes";
import { ApprovalModeSwitcher } from "../SeatModeControls";

function ModeButton({ seat }: { seat: SeatInstance }): ReactElement {
  const { t, locale } = useI18n();
  const health = useHarnessHealth((state) => healthFor(state.health, seat.harness));
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const visual = APPROVAL_MODE_VISUALS[seat.approvalMode];
  const label = `${t("approvalMode.label")}: ${t(visual.labelKey)}`;
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        title={approvalEffectText(health, seat.approvalMode, t, locale)}
        onClick={() => setOpen((value) => !value)}
        className={cx("pcr-badge pcr-badge--outline min-w-0 shrink", toneClass(visual.tone), seat.approvalMode === "full_control" && "pcr-chip-hazard")}
      >
        <ShapeGlyph shape={visual.shape} size={12} className="flex-none" />
        <span className="min-w-0 truncate">{t(visual.labelKey)}</span>
        <ChevronDown size={12} strokeWidth={3} aria-hidden="true" className="flex-none" />
      </button>
      <GuildPopover open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} prefer="above" label={t("approvalMode.label")} className="w-[19rem]">
        <ApprovalModeSwitcher seat={seat} layout="menu" />
      </GuildPopover>
    </>
  );
}

export interface ComposerToolbarProps {
  seat: SeatInstance | null;
  onPickFiles: (() => void) | null;
}

export function ComposerToolbar({ seat, onPickFiles }: ComposerToolbarProps): ReactElement | null {
  const { t } = useI18n();
  if (seat === null && onPickFiles === null) return null;
  return (
    <div role="group" aria-label={t("composer.toolbar")} className="flex min-w-0 items-center gap-1.5">
      {onPickFiles ? (
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("composer.files.add")} title={t("composer.files.add")} onClick={onPickFiles}>
          <Paperclip />
        </GuildButton>
      ) : null}
      {seat ? (
        <>
          <SeatModelButton seat={seat} prefer="above" className="shrink" />
          <ModeButton seat={seat} />
        </>
      ) : null}
    </div>
  );
}
