/** Agent permissions for one project: the approval mode its agents run in, with Full Control (no sandbox) behind a warning. */
import type { ApprovalMode, ProjectPod } from "@acr/shared-types";
import { ShieldCheck, ShieldOff } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useState } from "react";

import type { TranslationKey } from "../../i18n";
import { useI18n } from "../../i18n";
import { remoteApprovalModeBlock } from "../../services";
import { GuildButton, cx, toneClass } from "../../ui";
import { ApprovalModeChips } from "../shared/ApprovalModeChips";
import { SMART_MODE, approvalChoices, smartBlockText } from "../shared/approvalModes";
import { modeNeedsTrust } from "../shared/projectTrust";
import { ShowcaseSection } from "./ShowcaseSection";
import { useProjectApproval } from "./useProjectApproval";

export function ProjectApprovalSection({ pod }: { pod: ProjectPod }): ReactElement {
  const { t } = useI18n();
  const approval = useProjectApproval(pod);
  const { value, others, trusted, editable, remote, smart } = approval;
  const [preview, setPreview] = useState<ApprovalMode | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const effectId = useId();
  const titleId = useId();

  const blockFor = (mode: ApprovalMode): TranslationKey | null => {
    if (modeNeedsTrust(mode, trusted)) return "approvalMode.needsTrust";
    if (mode === SMART_MODE && smart !== null && !smart.available) return smartBlockText(smart);
    return remote && remoteApprovalModeBlock(approval.remoteCeiling, mode) !== null ? "approvalMode.blocked.remote" : null;
  };
  const modes: readonly ApprovalMode[] = [...approvalChoices(smart, value), "full_control"];
  const shown = preview ?? value;

  const apply = async (mode: ApprovalMode): Promise<void> => {
    setBusy(true);
    try {
      await approval.choose(mode);
    } finally {
      setBusy(false);
    }
  };
  const choose = (mode: ApprovalMode): void => {
    if (busy || blockFor(mode) !== null || (mode === value && others === 0)) return;
    if (mode === "full_control") {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    void apply(mode);
  };

  return (
    <ShowcaseSection
      title={t("showcase.permissions.title")}
      icon={value === "full_control" ? <ShieldOff size={16} /> : <ShieldCheck size={16} />}
      description={t("showcase.permissions.description")}
    >
      <div className="flex flex-col gap-2">
        <ApprovalModeChips
          modes={modes}
          value={value}
          label={t("approvalMode.label")}
          describedBy={effectId}
          disabled={!editable || busy}
          blockFor={blockFor}
          onChoose={choose}
          onPreview={setPreview}
        />
        <div className="grid">
          {modes.map((mode) => {
            const active = mode === shown;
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
                {t(mode === "full_control" ? "showcase.permissions.full_control" : `approvalMode.${mode}.description`)}
              </p>
            );
          })}
        </div>
        {!trusted ? <p className="text-[11.5px] leading-snug text-ink-muted">{t("approvalMode.needsTrust")}</p> : null}
        {others > 0 && !confirming ? (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-gold/45 bg-parchment-elevated/80 px-2.5 py-1.5">
            <span className="min-w-0 flex-1 text-[12px] leading-snug text-ink-soft">
              {t(others === 1 ? "showcase.permissions.others.one" : "showcase.permissions.others", { count: others })}
            </span>
            <GuildButton size="xs" variant="ghost" loading={busy} disabled={!editable || blockFor(value) !== null} onClick={() => choose(value)}>
              {t("showcase.permissions.applyAll")}
            </GuildButton>
          </div>
        ) : null}
        {confirming ? (
          <div role="alertdialog" aria-labelledby={titleId} className={cx("rounded-2xl border-2 border-rose bg-rose/10 p-3", toneClass("rose"))}>
            <p id={titleId} className="pcr-display text-[14px] text-rose-deep">
              {t("inspector.fullControl.title")}
            </p>
            <p className="mt-1 text-[12.5px] leading-snug text-ink-soft">{t("showcase.permissions.confirm", { name: pod.name })}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <GuildButton
                size="sm"
                variant="rose"
                onClick={() => {
                  setConfirming(false);
                  if (blockFor("full_control") === null) void apply("full_control");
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
    </ShowcaseSection>
  );
}
