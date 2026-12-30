/** What went along with a sent message besides its files: pinned artifacts, `/btw` side chats and review comments. */
import type { ChatMessageRefs, ProjectId } from "@acr/shared-types";
import { AtSign, ChevronDown, FileCode2, MessageSquareText } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { openBtw, useBtwStore } from "../../stores";
import { cx } from "../../ui";
import { openRichTarget } from "../workbench/openRichTarget";
import { BidiSafeText } from "./bidiSafe";
import { useCanOpenRichTargets } from "./useCanOpenRichTargets";

const CHIP =
  "inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-pill border-[1.5px] border-gold/60 bg-parchment-elevated px-2 text-[12px] font-bold text-ink-soft enabled:cursor-pointer enabled:hover:border-gold-deep enabled:hover:text-ink focus-visible:outline-2 focus-visible:outline-sky";

function OpenChip({ icon, name, disabled, onOpen }: { icon: ReactNode; name: string; disabled: boolean; onOpen: () => void }): ReactElement {
  const { t } = useI18n();
  return (
    <li className="flex min-w-0 max-w-full">
      <button type="button" disabled={disabled} title={t("composer.chips.open", { name })} onClick={onOpen} className={CHIP}>
        {icon}
        <span className="min-w-0 truncate">
          <BidiSafeText text={name} />
        </span>
      </button>
    </li>
  );
}

export function SentRefs({ refs, projectId }: { refs: ChatMessageRefs; projectId?: ProjectId }): ReactElement | null {
  const { t } = useI18n();
  const { artifactMentions = [], btwMentions = [], comments = [] } = refs;
  // Until the open side chats are known, a click could not tell a closed one from one still to load.
  const btwsListed = useBtwStore((state) => state.listed);
  const canOpen = useCanOpenRichTargets();
  const [showComments, setShowComments] = useState(false);
  if (artifactMentions.length + btwMentions.length + comments.length === 0) return null;
  return (
    <div className="flex min-w-0 max-w-full flex-col items-end gap-1">
      <ul aria-label={t("composer.chips.label")} className="flex min-w-0 max-w-full flex-wrap justify-end gap-1.5">
        {artifactMentions.map(({ artifactId, title }) => (
          <OpenChip
            key={artifactId}
            icon={<FileCode2 size={13} aria-hidden="true" className="flex-none" />}
            name={title || artifactId}
            disabled={!canOpen}
            onOpen={() => void openRichTarget({ kind: "artifact", artifactId }, { ...(projectId ? { projectId } : {}), ...(title ? { title } : {}) })}
          />
        ))}
        {btwMentions.map(({ btwId, title }) => (
          <OpenChip
            key={btwId}
            icon={<AtSign size={13} aria-hidden="true" className="flex-none" />}
            name={title || t("btw.title")}
            disabled={!btwsListed}
            onOpen={() => openBtw(btwId)}
          />
        ))}
        {comments.length > 0 ? (
          <li className="flex min-w-0 max-w-full">
            <button type="button" aria-expanded={showComments} onClick={() => setShowComments((shown) => !shown)} className={CHIP}>
              <MessageSquareText size={13} aria-hidden="true" className="flex-none" />
              {comments.length === 1 ? t("composer.chips.commentsCountOne") : t("composer.chips.commentsCount", { count: comments.length })}
              <ChevronDown size={13} strokeWidth={3} aria-hidden="true" className={cx("flex-none transition-transform", showComments && "rotate-180")} />
            </button>
          </li>
        ) : null}
      </ul>
      {showComments ? (
        <ul className="flex min-w-0 max-w-full flex-col gap-1.5 rounded-xl border-[1.5px] border-gold/60 bg-parchment-elevated px-2.5 py-1.5 text-[12px] leading-snug break-words text-ink">
          {comments.map(({ label, text }, index) => (
            <li key={index}>
              <p className="font-bold text-ink-muted">
                <BidiSafeText text={label} />
              </p>
              <p className="whitespace-pre-wrap">
                <BidiSafeText text={text} />
              </p>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
