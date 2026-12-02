import { CheckCheck } from "lucide-react";
import type { ReactElement, RefObject } from "react";
import { useLayoutEffect, useRef, useState } from "react";

import { useI18n } from "../../../i18n";
import { GuildBadge, GuildButton } from "../../../ui";
import { BidiSafeText } from "../../shared/bidiSafe";
import { OakConsole } from "../../shared/OakConsole";
import { requiresFullReview } from "./approvalGate";
import { isLongPayload } from "./remotePolicy";

export function consoleOverflows(pre: HTMLPreElement | null): boolean | null {
  return pre ? pre.scrollHeight > pre.clientHeight : null;
}

function atConsoleEnd(pre: HTMLPreElement | null): boolean {
  return pre !== null && pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 1;
}

export interface FullCommandGateProps {
  payload: string;
  byteLength: number;
  review?: {
    consoleRef: RefObject<HTMLPreElement | null>;
    overflow: boolean | null;
    acknowledged: boolean;
    onOverflowChange: (overflow: boolean | null) => void;
    onAcknowledge: () => void;
  };
}

export function FullCommandGate({ payload, byteLength, review }: FullCommandGateProps): ReactElement {
  const { t } = useI18n();
  const contentRef = useRef<HTMLSpanElement>(null);
  const [reachedEnd, setReachedEnd] = useState(false);
  const consoleRef = review?.consoleRef;
  const reportOverflow = review?.onOverflowChange;
  useLayoutEffect(() => {
    const pre = consoleRef?.current;
    if (!pre || !reportOverflow) return;
    const measure = (): void => {
      reportOverflow(consoleOverflows(pre));
      setReachedEnd(atConsoleEnd(pre));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pre);
    if (contentRef.current) observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [consoleRef, payload, reportOverflow]);

  const reviewRequired = review && requiresFullReview(payload, review.overflow);
  return (
    <div className="flex flex-col gap-1.5">
      <OakConsole
        wrap
        maxHeightClassName="max-h-56"
        label={isLongPayload(payload) ? t("approvals.fullCommand", { size: byteLength }) : undefined}
        scrollRef={consoleRef}
        onScroll={review ? (event) => setReachedEnd(atConsoleEnd(event.currentTarget)) : undefined}
      >
        <span ref={contentRef} className="block"><BidiSafeText text={payload} reveal="all" /></span>
      </OakConsole>
      {reviewRequired && (review.acknowledged ? (
        <GuildBadge tone="mint" variant="solid" icon={<CheckCheck size={12} strokeWidth={3} />}>
          {t("approvals.reviewed")}
        </GuildBadge>
      ) : (
        <>
          <GuildButton
            size="sm"
            variant="mint"
            leadingIcon={<CheckCheck />}
            disabled={!reachedEnd}
            onClick={() => {
              if (atConsoleEnd(review.consoleRef.current)) review.onAcknowledge();
            }}
          >
            {t("approvals.acknowledgeFull")}
          </GuildButton>
          {!reachedEnd ? <p className="text-[11.5px] font-bold text-ink-muted">{t("approvals.scrollToEnd")}</p> : null}
        </>
      ))}
    </div>
  );
}
