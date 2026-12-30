/**
 * Guild-channel post composer: IME-safe Enter / Tab / Esc, and the shared `@mention` picker
 * (same parsing + suggestion list as the Inspector composer) scoped to this pod's seats.
 */
import type { ProjectId } from "@acr/shared-types";
import { AtSign, SendHorizontal } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useId, useMemo, useRef, useState } from "react";

import { useImeGuard, useRegisterFocusScope } from "../../hooks";
import { useI18n } from "../../i18n";
import type { MentionDirectoryEntry } from "../../services";
import { useGuildStore, useMentionDirectory, useUiStore } from "../../stores";
import { GuildButton, cx } from "../../ui";
import { shouldAcceptSuggestion, shouldSendOnKeyDown } from "../inspector/composer/composerKeyPolicy";
import { detectToken, filterMentions, replaceRange } from "../inspector/composer/composerModel";
import { MentionSuggestions } from "../inspector/composer/MentionSuggestions";
import { useAutosizeTextarea } from "../inspector/composer/useAutosizeTextarea";
import { CaretMenu } from "../shared/CaretMenu";
import { applyText, handleListKey } from "../shared/listEditing";
import { DEFAULT_COMMS_DRAFT, useWhiteboardDraftStore } from "./whiteboardDrafts";

export function WhiteboardComposer({ projectId }: { projectId: ProjectId }): ReactElement {
  const { t } = useI18n();
  const listId = useId();
  const ime = useImeGuard();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const directory = useMentionDirectory();
  const postWhiteboardMessage = useGuildStore((state) => state.postWhiteboardMessage);
  const enterToSend = useUiStore((state) => state.enterToSend);
  const commsDraft = useWhiteboardDraftStore((state) => state.commsByPod[projectId] ?? DEFAULT_COMMS_DRAFT);
  const setCommsDraft = useWhiteboardDraftStore((state) => state.setCommsDraft);
  const beginCommsSend = useWhiteboardDraftStore((state) => state.beginCommsSend);
  const finishCommsSend = useWhiteboardDraftStore((state) => state.finishCommsSend);
  const value = commsDraft.text;
  const busy = commsDraft.sending;
  const setValue = (next: string): void => setCommsDraft(projectId, next);
  const [caret, setCaret] = useState(value.length);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [focused, setFocused] = useState(false);
  useRegisterFocusScope("composer", focused);
  useAutosizeTextarea(textareaRef, value);

  const podDirectory = useMemo(() => directory.filter((entry) => entry.seat.projectId === projectId), [directory, projectId]);
  const token = detectToken(value, caret);
  const items = token.kind === "mention" && !dismissed ? filterMentions(podDirectory, token.query) : [];
  const open = items.length > 0;
  const index = Math.min(activeIndex, Math.max(items.length - 1, 0));

  const update = (next: string, nextCaret: number): void => {
    setValue(next);
    setCaret(nextCaret);
    setDismissed(false);
    setActiveIndex(0);
  };

  /** Typed into the field, so Ctrl+Z takes it back. */
  const type = (start: number, end: number, insert: string): void => {
    const { value: next, caret: nextCaret } = replaceRange(value, start, end, insert);
    if (textareaRef.current) applyText(textareaRef.current, next, nextCaret);
  };

  const acceptMention = (entry: MentionDirectoryEntry): void => {
    if (token.kind === "mention") type(token.start, token.end, `@${entry.handle} `);
  };

  const insertAt = (): void => {
    const before = value.slice(0, caret);
    type(caret, caret, before === "" || /\s$/u.test(before) ? "@" : " @");
  };

  const submit = async (): Promise<void> => {
    if (!value.trim() || busy) return;
    const submittedRevision = beginCommsSend(projectId);
    if (submittedRevision === null) return;
    const ok = await postWhiteboardMessage(projectId, value);
    const cleared = finishCommsSend(projectId, submittedRevision, ok);
    if (cleared) {
      setCaret(0);
      setDismissed(false);
      setActiveIndex(0);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (ime.isComposing(event)) return;
    if (open) {
      const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
      if (step !== 0) {
        event.preventDefault();
        setActiveIndex((index + step + items.length) % items.length);
        return;
      }
      const picked = items[index];
      const isAccept = shouldAcceptSuggestion(event, enterToSend);
      if (isAccept && picked) {
        event.preventDefault();
        acceptMention(picked);
        return;
      }
    }
    if (handleListKey(event, enterToSend ? "shift-enter" : "enter")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (open) setDismissed(true);
      else textareaRef.current?.blur();
      return;
    }
    if (shouldSendOnKeyDown(event, enterToSend)) {
      event.preventDefault();
      void submit();
    }
  };

  return (
    <div className="relative flex flex-col gap-1.5">
      {open ? (
        <CaretMenu input={textareaRef}>
          <MentionSuggestions
            listId={listId}
            items={items}
            activeIndex={index}
            onHover={(hovered) => setActiveIndex(hovered)}
            onPick={acceptMention}
          />
        </CaretMenu>
      ) : null}
      <div className="flex items-end gap-2">
        <GuildButton size="sm" variant="ghost" iconOnly aria-label={t("whiteboard.composer.mention")} onClick={insertAt}>
          <AtSign />
        </GuildButton>
        <textarea
          ref={textareaRef}
          value={value}
          rows={2}
          placeholder={t("whiteboard.postPlaceholder")}
          aria-label={t("whiteboard.composer.label")}
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open ? `${listId}-${index}` : undefined}
          // Not `disabled`: that would take the focus away with every post.
          readOnly={busy}
          onChange={(event) => update(event.target.value, event.target.selectionStart)}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          {...ime.compositionHandlers}
          className={cx(
            "pcr-scroll max-h-36 min-h-[3rem] min-w-0 flex-1 resize-none rounded-2xl border-2 border-gold bg-parchment-elevated px-3 py-2 text-[13.5px] text-ink shadow-xs outline-none",
            "placeholder:text-ink-muted focus-visible:border-gold-deep focus-visible:ring-[3px] focus-visible:ring-sky/40",
          )}
        />
        <GuildButton
          variant="gold"
          size="sm"
          iconOnly
          aria-label={t("whiteboard.composer.post")}
          title={t(enterToSend ? "whiteboard.composer.post.enter" : "whiteboard.composer.post.ctrlEnter")}
          loading={busy}
          disabled={!value.trim()}
          // The field keeps the focus, ready for the next post.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void submit()}
        >
          <SendHorizontal />
        </GuildButton>
      </div>
    </div>
  );
}
