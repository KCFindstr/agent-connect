/**
 * `user_input_questions` picker: single / multi-select options, freeform answers, secret masking.
 *
 * Answer rules (P1-14), mirroring the daemon's validation:
 *   · secret (`isSecret`) answers are sent byte-for-byte, never trimmed;
 *   · single-select questions submit at most ONE value: picking an option clears the freeform text,
 *     and typing freeform clears the picked option;
 *   · local answer state (secrets included) is wiped as soon as the request resolves.
 *
 * Remote surfaces obey the same `RemoteApprovalPolicy` as tool approvals: `read_and_stop_only` (and
 * `low_and_medium_only` for a high-risk request) keeps answering on the desktop, and any answer needs
 * the freshly loaded authorized view with its server challenge. The gate is checked before answers are
 * built, on Submit and on Enter alike; the inputs lock so no secret is typed where it cannot be sent.
 * Submit / Cancel are offered only when the authoritative `allowedChoices` include them, and Cancel
 * stays available whenever the request offers it.
 */
import type { ApprovalChoice, ApprovalFullPayloadView, ApprovalRecord, InteractiveQuestion, RemoteApprovalPolicy } from "@acr/shared-types";
import { Check, Eye, EyeOff, FileDown, LockKeyhole, Monitor } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useRef, useState } from "react";

import { useImeGuard } from "../../../hooks";
import { useI18n } from "../../../i18n";
import type { QuestionDraft } from "../../../stores";
import {
  EMPTY_QUESTION_DRAFT,
  authoritativeAllowedChoices,
  clearQuestionDraft,
  getQuestionDraft,
  setQuestionDraft,
  useGuildStore,
  useQuestionDraft,
} from "../../../stores";
import { GuildBadge, GuildButton, cx, useLatestRef } from "../../../ui";
import { IsolatedLabel } from "../../shared/bidiSafe";
import { BLOCK_MESSAGE, policyBlockOf, remoteAllowBlock } from "./approvalGate";

/** The answer choice, and the stop choices in preference order (the first the request allows is used). */
const ANSWER_CHOICE: ApprovalChoice = "allow_once";
const STOP_CHOICES: readonly ApprovalChoice[] = ["cancel", "reject_once"];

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
  /** Remote (Companion / Pocket preview) surfaces obey `remotePolicy` and need the fetched view + challenge. */
  remote: boolean;
  remotePolicy: RemoteApprovalPolicy | null;
  requireStepUpForHighRisk?: boolean | null;
  /** The authorized full view, already checked against this approval's binding. */
  view: ApprovalFullPayloadView | undefined;
}

export function QuestionCard({
  approval,
  questions,
  seatName,
  highlighted,
  remote,
  remotePolicy,
  requireStepUpForHighRisk = true,
  view,
}: QuestionCardProps): ReactElement {
  const { t } = useI18n();
  const decideApproval = useGuildStore((state) => state.decideApproval);
  const fetchApprovalPayload = useGuildStore((state) => state.fetchApprovalPayload);
  // Reactive binding-keyed draft store is the single source of truth so confirmed clears reach every mounted card (R9 P2 #3).
  const { selected, freeform } = useQuestionDraft(approval);
  const [busy, setBusy] = useState<ApprovalChoice | null>(null);
  const [loading, setLoading] = useState(false);
  const submittingRef = useRef(false);

  const allowed = authoritativeAllowedChoices(approval, view);
  const remoteBlock = remoteAllowBlock({
    remote,
    remotePolicy,
    requireStepUpForHighRisk,
    riskClass: view?.riskClass ?? approval.riskClass,
    hasBoundChallenge: Boolean(view?.remoteChallengeToken),
  });
  const policyBlock = policyBlockOf(remoteBlock);
  const needsView = remoteBlock === "remote_view_required";
  const canAnswer = allowed.includes(ANSWER_CHOICE);
  const stopChoice = STOP_CHOICES.find((choice) => allowed.includes(choice)) ?? null;
  const answerBlocked = remoteBlock !== null || !canAnswer;
  const answerBlockedRef = useLatestRef(answerBlocked);
  const allowedRef = useLatestRef(allowed);

  const answersOf = (question: InteractiveQuestion): string[] =>
    answerFor(question, selected[question.questionId] ?? [], freeform[question.questionId] ?? "");
  const complete = questions.length > 0 && questions.every((question) => answersOf(question).length > 0);

  const updateDraft = (updater: (current: QuestionDraft) => QuestionDraft): void => {
    const base = getQuestionDraft(approval) ?? EMPTY_QUESTION_DRAFT;
    setQuestionDraft(approval, updater(base));
  };

  const toggle = (question: InteractiveQuestion, optionId: string): void => {
    updateDraft((current) => {
      const existing = current.selected[question.questionId] ?? [];
      const nextSelected = question.multiSelect
        ? existing.includes(optionId)
          ? existing.filter((id) => id !== optionId)
          : [...existing, optionId]
        : [optionId];
      // Single-select: an option and freeform text are mutually exclusive.
      const nextFreeform = question.multiSelect
        ? current.freeform
        : { ...current.freeform, [question.questionId]: "" };
      return {
        selected: { ...current.selected, [question.questionId]: nextSelected },
        freeform: nextFreeform,
      };
    });
  };

  const type = (question: InteractiveQuestion, value: string): void => {
    updateDraft((current) => ({
      selected:
        !question.multiSelect && value.length > 0
          ? { ...current.selected, [question.questionId]: [] }
          : current.selected,
      freeform: { ...current.freeform, [question.questionId]: value },
    }));
  };

  const submit = async (): Promise<void> => {
    // The remote policy, challenge, and allowed set are re-checked before any answer is even built.
    if (submittingRef.current || answerBlockedRef.current || !allowedRef.current.includes(ANSWER_CHOICE) || !complete) return;
    submittingRef.current = true;
    setBusy(ANSWER_CHOICE);
    const submittedBinding = approval;
    const answers: Record<string, string[]> = Object.fromEntries(questions.map((question) => [question.questionId, answersOf(question)]));
    const containsSecret = questions.some((question) => question.isSecret && (answers[question.questionId]?.length ?? 0) > 0);
    try {
      const outcome = await decideApproval(submittedBinding, {
        choice: ANSWER_CHOICE,
        resolution: { kind: "user_input", answers, containsSecret },
        remotePolicy,
        requireStepUpForHighRisk,
      });
      if (outcome !== null) clearQuestionDraft(submittedBinding);
    } finally {
      submittingRef.current = false;
      setBusy(null);
    }
  };

  const stop = async (choice: ApprovalChoice): Promise<void> => {
    if (submittingRef.current || !allowedRef.current.includes(choice)) return;
    submittingRef.current = true;
    setBusy(choice);
    const submittedBinding = approval;
    try {
      const outcome = await decideApproval(submittedBinding, { choice, remotePolicy });
      if (outcome !== null) clearQuestionDraft(submittedBinding);
    } finally {
      submittingRef.current = false;
      setBusy(null);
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
      {policyBlock !== null ? (
        <p role="note" className="flex items-start gap-1.5 rounded-xl border-2 border-dashed border-sky/60 px-2.5 py-1.5 text-[12px] font-bold text-ink-soft">
          <Monitor size={14} aria-hidden="true" className="mt-0.5 flex-none" />
          {t(BLOCK_MESSAGE[policyBlock])}
        </p>
      ) : null}
      <fieldset disabled={answerBlocked} className="flex min-w-0 flex-col gap-3">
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
      </fieldset>
      {complete || answerBlocked ? null : <p className="text-[12px] text-ink-muted">{t("approvals.questions.incomplete")}</p>}
      {!canAnswer && remoteBlock === null ? <p className="text-[12px] text-ink-muted">{t("approvals.choicesDesktopOnly")}</p> : null}
      <div className="flex flex-wrap gap-1.5">
        {canAnswer && policyBlock === null ? (
          <GuildButton size="sm" variant="mint" disabled={!complete || answerBlocked || busy !== null} loading={busy === ANSWER_CHOICE} onClick={() => void submit()}>
            {t("approvals.questions.submit")}
          </GuildButton>
        ) : null}
        {stopChoice ? (
          <GuildButton size="sm" variant="ghost" disabled={busy !== null} loading={busy === stopChoice} onClick={() => void stop(stopChoice)}>
            {t(`approvals.choice.${stopChoice}`)}
          </GuildButton>
        ) : null}
      </div>
    </article>
  );
}
