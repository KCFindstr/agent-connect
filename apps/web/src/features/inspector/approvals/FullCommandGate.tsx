/**
 * Mandatory non-truncated full-command gate (§10.2), enforced on every surface: desktop Inspector,
 * tablet, and phone alike. Every hidden character (controls, `\r`, `\u2028` / `\u2029`, zero-width and
 * bidi format characters) renders as a visible `[MARKER]`, while the canonical bytes stay untouched.
 *
 *   · A long payload (characters, lines, or UTF-8 bytes) shows only a preview until "View full
 *     command" opens all of it.
 *   · The full text is measured with a `ResizeObserver` (width / content changes): whenever it
 *     overflows its console, or carries hidden characters, the review must reach the end of the
 *     content and be explicitly acknowledged before Allow unlocks.
 *
 * Mount it with `key={reviewIdentityKey(...)}` so a new action, digest, epoch, connection generation,
 * byte length, or text starts the review from scratch.
 */
import { CheckCheck, Eye, EyeOff } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { useI18n } from "../../../i18n";
import { GuildBadge, GuildButton, useLatestRef } from "../../../ui";
import { BidiSafeText } from "../../shared/bidiSafe";
import { OakConsole } from "../../shared/OakConsole";
import { requiresFullReview } from "./approvalGate";
import { isLongPayload, payloadPreview } from "./remotePolicy";

const END_SLACK_PX = 6;
/** `scrollHeight` beyond `clientHeight` by more than this counts as overflow (sub-pixel rounding). */
const OVERFLOW_SLACK_PX = 1;

export interface FullCommandGateProps {
  payload: string;
  byteLength: number;
  acknowledged: boolean;
  onAcknowledge: () => void;
  /** Whether the full payload overflows its console, re-reported on every width / content change. */
  onOverflowChange: (overflowing: boolean) => void;
}

export function FullCommandGate({ payload, byteLength, acknowledged, onAcknowledge, onOverflowChange }: FullCommandGateProps): ReactElement {
  const { t } = useI18n();
  const preRef = useRef<HTMLPreElement>(null);
  const contentRef = useRef<HTMLSpanElement>(null);
  const reachedEndRef = useRef(false);
  const reportOverflow = useLatestRef(onOverflowChange);
  const [expanded, setExpanded] = useState(false);
  const [reachedEnd, setReachedEnd] = useState(false);
  const [overflowing, setOverflowing] = useState<boolean | null>(null);
  const long = isLongPayload(payload);
  const showFull = !long || expanded;
  const reviewRequired = requiresFullReview(payload, overflowing);

  const checkEnd = useCallback((): void => {
    const pre = preRef.current;
    if (pre && pre.scrollTop + pre.clientHeight >= pre.scrollHeight - END_SLACK_PX) {
      reachedEndRef.current = true;
      setReachedEnd(true);
    }
  }, []);

  // Re-measure whenever the console or its content changes size (drawer resize, wrapping, fonts).
  useLayoutEffect(() => {
    const pre = preRef.current;
    const content = contentRef.current;
    if (!showFull || !pre) return undefined;
    const measure = (): void => {
      const next = pre.scrollHeight > pre.clientHeight + OVERFLOW_SLACK_PX;
      setOverflowing(next);
      reportOverflow.current(next);
      checkEnd();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pre);
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [showFull, payload, checkEnd, reportOverflow]);

  if (!showFull) {
    return (
      <div className="flex flex-col gap-1.5">
        <OakConsole wrap label={t("approvals.preview")}>
          <BidiSafeText text={payloadPreview(payload)} reveal="all" />
        </OakConsole>
        <GuildButton size="md" variant="sky" leadingIcon={<Eye />} onClick={() => setExpanded(true)} block>
          {t("approvals.viewFull")}
        </GuildButton>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <OakConsole wrap scrollRef={preRef} onScroll={checkEnd} label={long ? t("approvals.fullCommand", { size: byteLength }) : undefined}>
        <span ref={contentRef} className="block">
          <BidiSafeText text={payload} reveal="all" />
        </span>
      </OakConsole>
      {reviewRequired || long ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {!reviewRequired ? null : acknowledged ? (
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
          {long ? (
            <GuildButton size="sm" variant="ghost" leadingIcon={<EyeOff />} onClick={() => setExpanded(false)}>
              {t("approvals.collapse")}
            </GuildButton>
          ) : null}
        </div>
      ) : null}
      {reviewRequired && !acknowledged && !reachedEnd ? <p className="text-[11.5px] font-bold text-ink-muted">{t("approvals.scrollToEnd")}</p> : null}
    </div>
  );
}
