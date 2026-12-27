/** Row under the prompt field: files, the agent's model and its approval mode. */
import type { SeatInstance } from "@acr/shared-types";
import { ChevronDown, Paperclip } from "lucide-react";
import type { ReactElement } from "react";
import { useRef, useState } from "react";

import { useI18n } from "../../../i18n";
import { healthFor, useHarnessHealth, useRuntime, useGuildStore } from "../../../stores";
import { APPROVAL_MODE_VISUALS, GuildButton, GuildPopover, ShapeGlyph, cx, toneClass } from "../../../ui";
import { SeatModelButton } from "../../agents";
import { approvalEffectText } from "../../shared/approvalModes";
import { WorkspaceCheckoutActionsMenu } from "../WorkspaceCheckoutActionsMenu";
import { ApprovalModeSwitcher } from "../SeatModeControls";
import { ContextFillPill } from "./ContextFillPill";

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
        <span className="min-w-0 truncate @max-[26rem]/composer:hidden">{t(visual.labelKey)}</span>
        <ChevronDown size={12} strokeWidth={3} aria-hidden="true" className="flex-none" />
      </button>
      <GuildPopover open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} prefer="above" label={t("approvalMode.label")} className="w-[19rem]">
        <ApprovalModeSwitcher seat={seat} layout="menu" />
      </GuildPopover>
    </>
  );
}

export { ContextFillPill } from "./ContextFillPill";

function CheckoutPill({ seat }: { seat: SeatInstance }): ReactElement | null {
  const { t } = useI18n();
  const workspace = useRuntime(seat.seatId)?.workspace;
  const split = useGuildStore((s) => s.snapshot?.projects.find((pod) => pod.id === seat.projectId)?.useWorktrees);
  if (!workspace) return null;
  const kind = t(workspace.kind === "worktree" ? "composer.isolated" :
    workspace.kind === "repository" && split ? "composer.main" : "composer.shared");
  const label = [kind, workspace.branch].filter(Boolean).join(" · ");
  return <WorkspaceCheckoutActionsMenu projectId={seat.projectId} seatId={seat.seatId} label={label} path={workspace.displayPath} branch={workspace.branch} />;
}

export interface ComposerToolbarProps {
  seat: SeatInstance | null;
  onPickFiles: (() => void) | null;
  onPrefillCompact?: (() => void) | null;
  /** True when the composer holds unsent input (`!composer.empty`). */
  hasInput?: boolean;
}

export function ComposerToolbar({ seat, onPickFiles, onPrefillCompact = null, hasInput = false }: ComposerToolbarProps): ReactElement | null {
  const { t } = useI18n();
  if (seat === null && onPickFiles === null) return null;
  return (
    // In a narrow panel the mode and the checkout keep only their icons, so the model stays readable.
    <div role="group" aria-label={t("composer.toolbar")} className="@container/composer flex min-w-0 items-center gap-1.5">
      {onPickFiles ? (
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("composer.files.add")} title={t("composer.files.add")} onClick={onPickFiles}>
          <Paperclip />
        </GuildButton>
      ) : null}
      {seat ? (
        <>
          <SeatModelButton seat={seat} prefer="above" className="shrink" />
          <ModeButton seat={seat} />
          <CheckoutPill seat={seat} />
          <ContextFillPill seat={seat} onPrefillCompact={onPrefillCompact} hasInput={hasInput} />
        </>
      ) : null}
    </div>
  );
}
