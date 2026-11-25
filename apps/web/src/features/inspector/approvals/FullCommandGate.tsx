/**
 * Mandatory non-truncated full-command gate (§10.2), enforced on every surface — desktop Inspector,
 * tablet, and phone alike. A long payload (> 140 chars or > 3 lines) shows only a preview until
 * "View full command" opens all of it; the acknowledgement unlocks only after the full text has been
 * scrolled to its end. Short payloads are always shown in full. Mount it with `key={bindingKey}` so a
 * new action, digest, epoch, or connection generation starts the review from scratch.
 */
import { CheckCheck, Eye, EyeOff } from "lucide-react";
import type { ReactElement } from "react";
import { useLayoutEffect, useRef, useState } from "react";

import { useI18n } from "../../../i18n";
import { GuildBadge, GuildButton } from "../../../ui";
import { OakConsole } from "../../shared/OakConsole";
import { isLongPayload, payloadPreview } from "./remotePolicy";

const END_SLACK_PX = 6;

export interface FullCommandGateProps {
  payload: string;
  byteLength: number;
  acknowledged: boolean;
  onAcknowledge: () => void;
}

export function FullCommandGate({ payload, byteLength, acknowledged, onAcknowledge }: FullCommandGateProps): ReactElement {
  const { t } = useI18n();
  const frameRef = useRef<HTMLDivElement>(null);
  const reachedEndRef = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [reachedEnd, setReachedEnd] = useState(false);
  const gated = isLongPayload(payload);

  const checkEnd = (): void => {
    const pre = frameRef.current?.querySelector("pre");
    if (pre && pre.scrollTop + pre.clientHeight >= pre.scrollHeight - END_SLACK_PX) {
      reachedEndRef.current = true;
      setReachedEnd(true);
    }
  };

  useLayoutEffect(() => {
    if (expanded) checkEnd();
  }, [expanded]);

  if (!gated) return <OakConsole wrap>{payload}</OakConsole>;

  if (!expanded) {
    return (
      <div className="flex flex-col gap-1.5">
        <OakConsole wrap label={t("approvals.preview")}>
          {payloadPreview(payload)}
        </OakConsole>
        <GuildButton size="md" variant="sky" leadingIcon={<Eye />} onClick={() => setExpanded(true)} block>
          {t("approvals.viewFull")}
        </GuildButton>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div ref={frameRef} onScrollCapture={checkEnd}>
        <OakConsole wrap label={t("approvals.fullCommand", { size: byteLength })}>
          {payload}
        </OakConsole>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {acknowledged ? (
          <GuildBadge tone="mint" variant="solid" icon={<CheckCheck size={12} strokeWidth={3} />}>
            {t("approvals.reviewed")}
          </GuildBadge>
        ) : (
          <GuildButton
            size="sm"
            variant="mint"
            leadingIcon={<CheckCheck />}
            disabled={!reachedEnd}
            onClick={() => {
              // Re-verified synchronously: a stale enabled render can never acknowledge early.
              if (reachedEndRef.current) onAcknowledge();
            }}
          >
            {t("approvals.acknowledgeFull")}
          </GuildButton>
        )}
        <GuildButton size="sm" variant="ghost" leadingIcon={<EyeOff />} onClick={() => setExpanded(false)}>
          {t("approvals.collapse")}
        </GuildButton>
      </div>
      {!acknowledged && !reachedEnd ? <p className="text-[11.5px] font-bold text-ink-muted">{t("approvals.scrollToEnd")}</p> : null}
    </div>
  );
}
