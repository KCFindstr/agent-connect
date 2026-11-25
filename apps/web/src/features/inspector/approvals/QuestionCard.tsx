/**
 * `user_input_questions` picker: single / multi-select options, freeform answers, secret masking.
 *
 * Answer rules (P1-14), mirroring the daemon's validation:
 *   · secret (`isSecret`) answers are sent byte-for-byte — never trimmed;
 *   · single-select questions submit at most ONE value: picking an option clears the freeform text,
 *     and typing freeform clears the picked option;
 *   · local answer state (secrets included) is wiped as soon as the request resolves.
 * Remote surfaces must load the authorized view (and its challenge) before answering.
 */
import type { ApprovalRecord, InteractiveQuestion } from "@agc/shared-types";
import { Check, Eye, EyeOff, FileDown, LockKeyhole } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useRef, useState } from "react";

import { useImeGuard } from "../../../hooks";
import { useI18n } from "../../../i18n";
import { useGuildStore } from "../../../stores";
import { GuildBadge, GuildButton, cx } from "../../../ui";
import { IsolatedLabel } from "../../shared/bidiSafe";

type Selections = Record<string, string[]>;
type Freeform = Record<string, string>;

/** The submitted value list for one question (empty when unanswered). */
export function answerFor(question: InteractiveQuestion, selected: readonly string[], freeform: string): string[] {
  const text = question.isSecret ? freeform : freeform.trim();
  const typed = question.allowFreeform && text.length > 0 ? [text] : [];
  if (!question.multiSelect) {
    const picked = selected[0];
    return picked !== undefined ? [picked] : typed;
  }
  return [...selected, ...typed];
}

function QuestionField({
  question,
  selected,
  freeform,
  onToggle,
  onFreeform,
  onEnter,
}: {
  question: InteractiveQuestion;
  selected: readonly string[];
  freeform: string;
  onToggle: (optionId: string) => void;
  onFreeform: (value: string) => void;
  onEnter: () => void;
}): ReactElement {
  const { t } = useI18n();
  const ime = useImeGuard();
  const [revealed, setRevealed] = useState(false);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (ime.isComposing(event) || event.key !== "Enter") return;
    event.preventDefault();
    onEnter();
  };

  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1 text-[13px] font-bold text-ink">
        <IsolatedLabel text={question.prompt} />
      </legend>
      {question.options.length > 0 ? (
        <span className="text-[11px] font-bold text-ink-muted">
          {t(question.multiSelect ? "approvals.questions.multi" : "approvals.questions.single")}
        </span>
      ) : null}
      <div role={question.multiSelect ? "group" : "radiogroup"} className="flex flex-col gap-1">
        {question.options.map((option) => {
          const checked = selected.includes(option.id);
          return (
            <button
              key={option.id}
              type="button"
              role={question.multiSelect ? "checkbox" : "radio"}
              aria-checked={checked}
              onClick={() => onToggle(option.id)}
              className={cx(
                "flex items-start gap-2 rounded-xl border-2 px-2.5 py-1.5 text-left transition-colors",
                checked ? "border-sky bg-sky/10" : "border-gold/40 bg-parchment-elevated hover:bg-vellum",
              )}
            >
              <span
                aria-hidden="true"
                className={cx(
                  "mt-0.5 grid size-4 flex-none place-items-center border-2 border-sky-deep",
                  question.multiSelect ? "rounded-md" : "rounded-full",
                  checked && "bg-sky text-white",
                )}
              >
                {checked ? <Check size={11} strokeWidth={4} /> : null}
              </span>
              <span className="min-w-0">
                <span className="block text-[13px] font-bold text-ink">
                  <IsolatedLabel text={option.label} />
                </span>
                {option.description ? (
                  <span className="block text-[12px] text-ink-muted">
                    <IsolatedLabel text={option.description} />
                  </span>
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
      {question.allowFreeform ? (
        <div className="flex items-center gap-1.5">
          {question.isSecret ? <LockKeyhole size={14} aria-hidden="true" className="flex-none text-rose-deep" /> : null}
          <input
            type={question.isSecret && !revealed ? "password" : "text"}
            value={freeform}
            autoComplete={question.isSecret ? "off" : undefined}
            spellCheck={!question.isSecret}
            aria-label={question.prompt}
            placeholder={question.isSecret ? t("approvals.questions.secret") : t("approvals.questions.freeform")}
            onChange={(event) => onFreeform(event.target.value)}
            onKeyDown={onKeyDown}
            {...ime.compositionHandlers}
            className="min-w-0 flex-1 rounded-xl border-2 border-gold bg-parchment-elevated px-2.5 py-1.5 text-[13px] text-ink outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
          />
          {question.isSecret ? (
            <GuildButton
              size="xs"
              variant="ghost"
              iconOnly
              aria-label={revealed ? t("approvals.questions.hide") : t("approvals.questions.reveal")}
              onClick={() => setRevealed((value) => !value)}
            >
              {revealed ? <EyeOff /> : <Eye />}
            </GuildButton>
          ) : null}
        </div>
      ) : null}
    </fieldset>
  );
}

export interface QuestionCardProps {
  approval: ApprovalRecord;
  questions: readonly InteractiveQuestion[];
  seatName: string;
  highlighted: boolean;
  /** Remote surfaces must load the authorized view + challenge before answering. */
  needsView: boolean;
}

export function QuestionCard({ approval, questions, seatName, highlighted, needsView }: QuestionCardProps): ReactElement {
  const { t } = useI18n();
  const decideApproval = useGuildStore((state) => state.decideApproval);
  const fetchApprovalPayload = useGuildStore((state) => state.fetchApprovalPayload);
  const [selected, setSelected] = useState<Selections>({});
  const [freeform, setFreeform] = useState<Freeform>({});
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const submittingRef = useRef(false);

  const answersOf = (question: InteractiveQuestion): string[] =>
    answerFor(question, selected[question.questionId] ?? [], freeform[question.questionId] ?? "");
  const complete = questions.length > 0 && questions.every((question) => answersOf(question).length > 0);

  const toggle = (question: InteractiveQuestion, optionId: string): void => {
    setSelected((current) => {
      const existing = current[question.questionId] ?? [];
      const next = question.multiSelect
        ? existing.includes(optionId)
          ? existing.filter((id) => id !== optionId)
          : [...existing, optionId]
        : [optionId];
      return { ...current, [question.questionId]: next };
    });
    // Single-select: an option and freeform text are mutually exclusive.
    if (!question.multiSelect) setFreeform((current) => ({ ...current, [question.questionId]: "" }));
  };

  const type = (question: InteractiveQuestion, value: string): void => {
    setFreeform((current) => ({ ...current, [question.questionId]: value }));
    if (!question.multiSelect && value.length > 0) setSelected((current) => ({ ...current, [question.questionId]: [] }));
  };

  const clearAnswers = (): void => {
    setSelected({});
    setFreeform({});
  };

  const submit = async (): Promise<void> => {
    if (submittingRef.current || !complete || needsView) return;
    submittingRef.current = true;
    setBusy(true);
    const answers: Record<string, string[]> = Object.fromEntries(questions.map((question) => [question.questionId, answersOf(question)]));
    const containsSecret = questions.some((question) => question.isSecret && (answers[question.questionId]?.length ?? 0) > 0);
    try {
      const outcome = await decideApproval(approval, { choice: "allow_once", resolution: { kind: "user_input", answers, containsSecret } });
      if (outcome !== null) clearAnswers();
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  const cancel = async (): Promise<void> => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setBusy(true);
    try {
      const outcome = await decideApproval(approval, { choice: "cancel" });
      if (outcome !== null) clearAnswers();
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  const load = async (): Promise<void> => {
    setLoading(true);
    await fetchApprovalPayload(approval.approvalId);
    setLoading(false);
  };

  return (
    <article
      aria-label={approval.title}
      className={cx("flex flex-col gap-3 rounded-2xl border-2 bg-parchment-elevated p-3 shadow-sm", highlighted ? "border-rose" : "border-sky/70")}
    >
      <header className="flex items-center gap-2">
        <h3 className="pcr-display min-w-0 flex-1 text-[14px] text-ink">
          <IsolatedLabel text={approval.title} />
        </h3>
        <GuildBadge size="sm" tone="sky">
          <IsolatedLabel text={seatName} />
        </GuildBadge>
      </header>
      {needsView ? (
        <GuildButton size="sm" variant="sky" leadingIcon={<FileDown />} loading={loading} onClick={() => void load()}>
          {t("approvals.loadPayload")}
        </GuildButton>
      ) : null}
      {questions.map((question) => (
        <QuestionField
          key={question.questionId}
          question={question}
          selected={selected[question.questionId] ?? []}
          freeform={freeform[question.questionId] ?? ""}
          onToggle={(optionId) => toggle(question, optionId)}
          onFreeform={(value) => type(question, value)}
          onEnter={() => void submit()}
        />
      ))}
      {complete ? null : <p className="text-[12px] text-ink-muted">{t("approvals.questions.incomplete")}</p>}
      <div className="flex flex-wrap gap-1.5">
        <GuildButton size="sm" variant="mint" disabled={!complete || needsView || busy} loading={busy} onClick={() => void submit()}>
          {t("approvals.questions.submit")}
        </GuildButton>
        <GuildButton size="sm" variant="ghost" disabled={busy} onClick={() => void cancel()}>
          {t("approvals.choice.cancel")}
        </GuildButton>
      </div>
    </article>
  );
}
