/**
 * `user_input_questions` picker: single / multi-select options, checkable freeform answers, secret masking.
 *
 * Answer rules (P1-14), mirroring the daemon's validation:
 *   · secret (`isSecret`) answers are sent byte-for-byte, never trimmed;
 *   · single-select questions submit at most ONE value: picking a preset unchecks the freeform radio,
 *     and selecting or typing in the freeform option clears any picked preset;
 *   · multi-select questions allow preset selections plus a checkable freeform answer simultaneously;
 *     unchecking freeform excludes it from submission while preserving the draft text;
 *   · optionless questions always accept direct freeform input (matching daemon validation);
 *   · a question's default answer is placed once when the card first shows, and answers outside a
 *     form field's limits (length, number range, format, item count) are flagged and never sent;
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
import { useId, useLayoutEffect, useRef, useState } from "react";

import { useImeGuard } from "../../../hooks";
import { useI18n } from "../../../i18n";
import type { QuestionDraft } from "../../../stores";
import {
  EMPTY_QUESTION_DRAFT,
  authoritativeAllowedChoices,
  clearQuestionDraft,
  getQuestionDraft,
  readFreeform,
  questionDraftKey,
  readFreeformEnabled,
  readSelected,
  seedQuestionDraft,
  setQuestionDraft,
  useGuildStore,
  useQuestionDraft,
} from "../../../stores";
import { GuildBadge, GuildButton, cx, useLatestRef } from "../../../ui";
import { IsolatedLabel } from "../../shared/bidiSafe";
import { BLOCK_MESSAGE, policyBlockOf, remoteAllowBlock } from "./approvalGate";
import { answerProblem, defaultQuestionDraft } from "./answerRules";
import { useApprovalPayloadLoader } from "./useApprovalPayloadLoader";

/** The answer choice, and the stop choices in preference order (the first the request allows is used). */
const ANSWER_CHOICE: ApprovalChoice = "allow_once";
const STOP_CHOICES: readonly ApprovalChoice[] = ["cancel", "reject_once"];

type RadioTarget = { kind: "option"; id: string } | { kind: "freeform" };

/** The submitted value list for one question (empty when unanswered). */
export function answerFor(
  question: InteractiveQuestion,
  selected: readonly string[],
  freeform: string,
  freeformEnabled: boolean = true,
): string[] {
  const hasOptions = question.options.length > 0;
  // Optionless questions always allow freeform input to match daemon validation (`approvals.rs`).
  const includeFreeform = !hasOptions || (question.allowFreeform && freeformEnabled);
  const text = question.isSecret ? freeform : freeform.trim();
  const typed = includeFreeform && text.length > 0 ? [text] : [];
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
  freeformEnabled,
  disabled,
  error,
  onToggle,
  onToggleFreeform,
  onFreeform,
  onEnter,
  onClear,
}: {
  question: InteractiveQuestion;
  selected: readonly string[];
  freeform: string;
  freeformEnabled: boolean;
  disabled: boolean;
  /** What is wrong with the current answer, shown under the question. */
  error: string | null;
  onToggle: (optionId: string) => void;
  onToggleFreeform: () => void;
  onFreeform: (value: string) => void;
  onEnter: () => void;
  /** Takes the answer back to blank; only optional single-choice questions show it. */
  onClear: () => void;
}): ReactElement {
  const { t } = useI18n();
  const promptId = useId();
  const errorId = useId();
  const invalidProps = error ? { "aria-invalid": true, "aria-describedby": errorId } : {};
  const ime = useImeGuard();
  const [revealed, setRevealed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hasOptions = question.options.length > 0;

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (ime.isComposing(event) || event.key !== "Enter") return;
    event.preventDefault();
    onEnter();
  };

  /** Toggle freeform; pointer clicks move focus to the input, while keyboard activation keeps focus on the toggle. */
  const handleToggleFreeform = (focusInputOnEnable: boolean): void => {
    if (disabled) return;
    const willEnable = question.multiSelect ? !freeformEnabled : true;
    onToggleFreeform();
    if (willEnable && focusInputOnEnable) inputRef.current?.focus();
  };

  // Single-select WAI-ARIA radiogroup: roving tabIndex + Arrow/Home/End navigation across presets & custom radio.
  const radioTargets: RadioTarget[] =
    !question.multiSelect && hasOptions
      ? [
          ...question.options.map((option): RadioTarget => ({ kind: "option", id: option.id })),
          ...(question.allowFreeform ? ([{ kind: "freeform" }] as RadioTarget[]) : []),
        ]
      : [];
  const activeRadioIndex = (() => {
    if (radioTargets.length === 0) return -1;
    if (freeformEnabled && question.allowFreeform) return radioTargets.length - 1;
    const pickedIdx = selected[0] !== undefined ? question.options.findIndex((option) => option.id === selected[0]) : -1;
    return pickedIdx >= 0 ? pickedIdx : 0;
  })();

  const onRadioKeyDown = (currentIndex: number) => (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled || question.multiSelect || radioTargets.length === 0) return;
    let nextIndex = -1;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowRight":
        nextIndex = (currentIndex + 1) % radioTargets.length;
        break;
      case "ArrowUp":
      case "ArrowLeft":
        nextIndex = (currentIndex - 1 + radioTargets.length) % radioTargets.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = radioTargets.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const target = radioTargets[nextIndex];
    if (target?.kind === "freeform") {
      onToggleFreeform();
    } else if (target?.kind === "option") {
      onToggle(target.id);
    }
    radioRefs.current[nextIndex]?.focus();
  };

  const renderSecretToggle = (stopPropagation: boolean): ReactElement | null =>
    question.isSecret ? (
      <GuildButton
        size="xs"
        variant="ghost"
        iconOnly
        aria-label={revealed ? t("approvals.questions.hide") : t("approvals.questions.reveal")}
        onClick={(event) => {
          if (stopPropagation) event.stopPropagation();
          setRevealed((value) => !value);
        }}
      >
        {revealed ? <EyeOff /> : <Eye />}
      </GuildButton>
    ) : null;

  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend id={promptId} className="mb-1 text-[13px] font-bold text-ink">
        <IsolatedLabel text={question.prompt} />
        {question.optional === true ? (
          <span className="ml-1.5 text-[11px] font-bold text-ink-muted">{t("approvals.questions.optional")}</span>
        ) : null}
      </legend>
      {hasOptions ? (
        <span className="flex items-center gap-2 text-[11px] font-bold text-ink-muted">
          {t(question.multiSelect ? "approvals.questions.multi" : "approvals.questions.single")}
          {question.optional === true && !question.multiSelect && (selected.length > 0 || freeformEnabled) ? (
            <GuildButton size="xs" variant="ghost" disabled={disabled} onClick={onClear}>
              {t("approvals.questions.clear")}
            </GuildButton>
          ) : null}
        </span>
      ) : null}
      {hasOptions ? (
        <>
          <div role={question.multiSelect ? "group" : "radiogroup"} aria-labelledby={promptId} className="flex flex-col gap-1">
            {question.options.map((option, index) => {
              const checked = selected.includes(option.id);
              return (
                <button
                  key={option.id}
                  ref={(node) => {
                    radioRefs.current[index] = node;
                  }}
                  type="button"
                  role={question.multiSelect ? "checkbox" : "radio"}
                  aria-checked={checked}
                  tabIndex={question.multiSelect ? undefined : index === activeRadioIndex ? 0 : -1}
                  onClick={() => onToggle(option.id)}
                  onKeyDown={onRadioKeyDown(index)}
                  className={cx(
                    "flex items-start gap-2 rounded-xl border-2 px-2.5 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--pcr-focus-ring)]",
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

            {/* Multi-select: inline checkbox + input row inside `role="group"`. */}
            {question.allowFreeform && question.multiSelect ? (
              <div
                onClick={(event) => {
                  if (disabled || event.target === inputRef.current) return;
                  handleToggleFreeform(true);
                }}
                className={cx(
                  "flex items-center gap-2 rounded-xl border-2 px-2.5 py-1.5 transition-colors",
                  "focus-within:border-[var(--pcr-focus-ring)] focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--pcr-focus-ring)]",
                  !disabled && "cursor-pointer",
                  freeformEnabled
                    ? "border-sky bg-sky/10"
                    : "border-gold/40 bg-parchment-elevated hover:bg-vellum",
                )}
              >
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={freeformEnabled}
                  aria-label={t("approvals.questions.freeformOption")}
                  onClick={(event) => {
                    event.stopPropagation();
                    handleToggleFreeform(event.detail !== 0);
                  }}
                  className={cx(
                    "grid size-4 flex-none place-items-center rounded-md border-2 border-sky-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--pcr-focus-ring)]",
                    freeformEnabled && "bg-sky text-white",
                  )}
                >
                  {freeformEnabled ? <Check size={11} strokeWidth={4} /> : null}
                </button>
                {question.isSecret ? <LockKeyhole size={14} aria-hidden="true" className="flex-none text-rose-deep" /> : null}
                <input
                  ref={inputRef}
                  type={question.isSecret && !revealed ? "password" : "text"}
                  value={freeform}
                  autoComplete={question.isSecret ? "off" : undefined}
                  spellCheck={!question.isSecret}
                  aria-label={question.prompt}
                  placeholder={question.isSecret ? t("approvals.questions.secret") : t("approvals.questions.freeform")}
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => onFreeform(event.target.value)}
                  onKeyDown={onInputKeyDown}
                  {...invalidProps}
                  {...ime.compositionHandlers}
                  className="min-w-0 flex-1 bg-transparent py-0.5 text-[13px] font-semibold text-ink placeholder:text-ink-muted outline-none"
                />
                {renderSecretToggle(true)}
              </div>
            ) : null}

            {/* Single-select: pure radio button inside `role="radiogroup"` (editor sits right below the group). */}
            {question.allowFreeform && !question.multiSelect ? (
              <button
                ref={(node) => {
                  radioRefs.current[question.options.length] = node;
                }}
                type="button"
                role="radio"
                aria-checked={freeformEnabled}
                tabIndex={question.options.length === activeRadioIndex ? 0 : -1}
                onClick={(event) => handleToggleFreeform(event.detail !== 0)}
                onKeyDown={onRadioKeyDown(question.options.length)}
                className={cx(
                  "flex items-center gap-2 rounded-xl border-2 px-2.5 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--pcr-focus-ring)]",
                  freeformEnabled ? "border-sky bg-sky/10" : "border-gold/40 bg-parchment-elevated hover:bg-vellum",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cx(
                    "grid size-4 flex-none place-items-center rounded-full border-2 border-sky-deep",
                    freeformEnabled && "bg-sky text-white",
                  )}
                >
                  {freeformEnabled ? <Check size={11} strokeWidth={4} /> : null}
                </span>
                <span className="text-[13px] font-bold text-ink">{t("approvals.questions.freeformOption")}</span>
              </button>
            ) : null}
          </div>

          {/* Single-select custom-answer text editor kept outside `role="radiogroup"` for clean WAI-ARIA tab stops. */}
          {question.allowFreeform && !question.multiSelect ? (
            <div className="flex items-center gap-1.5">
              {question.isSecret ? <LockKeyhole size={14} aria-hidden="true" className="flex-none text-rose-deep" /> : null}
              <input
                ref={inputRef}
                type={question.isSecret && !revealed ? "password" : "text"}
                value={freeform}
                autoComplete={question.isSecret ? "off" : undefined}
                spellCheck={!question.isSecret}
                aria-label={`${question.prompt} · ${t("approvals.questions.freeformOption")}`}
                placeholder={question.isSecret ? t("approvals.questions.secret") : t("approvals.questions.freeform")}
                onChange={(event) => onFreeform(event.target.value)}
                onKeyDown={onInputKeyDown}
                {...invalidProps}
                {...ime.compositionHandlers}
                className={cx(
                  "min-w-0 flex-1 rounded-xl border-2 bg-parchment-elevated px-2.5 py-1.5 text-[13px] font-semibold text-ink placeholder:text-ink-muted outline-none focus-visible:border-sky focus-visible:ring-[3px] focus-visible:ring-sky/45",
                  freeformEnabled ? "border-sky bg-sky/10" : "border-gold/60",
                )}
              />
              {renderSecretToggle(false)}
            </div>
          ) : null}
        </>
      ) : (
        <div className="flex items-center gap-1.5">
          {question.isSecret ? <LockKeyhole size={14} aria-hidden="true" className="flex-none text-rose-deep" /> : null}
          <input
            ref={inputRef}
            type={question.isSecret && !revealed ? "password" : "text"}
            value={freeform}
            autoComplete={question.isSecret ? "off" : undefined}
            spellCheck={!question.isSecret}
            aria-label={question.prompt}
            placeholder={question.isSecret ? t("approvals.questions.secret") : t("approvals.questions.freeform")}
            onChange={(event) => onFreeform(event.target.value)}
            onKeyDown={onInputKeyDown}
            {...invalidProps}
            {...ime.compositionHandlers}
            className="min-w-0 flex-1 rounded-xl border-2 border-gold bg-parchment-elevated px-2.5 py-1.5 text-[13px] text-ink outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
          />
          {renderSecretToggle(false)}
        </div>
      )}
      {error ? (
        <p id={errorId} role="alert" className="text-[12px] font-bold text-rose-deep">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

export interface QuestionCardProps {
  approval: ApprovalRecord;
  questions: readonly InteractiveQuestion[];
  seatName: string;
  highlighted: boolean;
  /** Remote (Companion / Pocket preview) surfaces obey `remotePolicy` and need the fetched view. */
  remote: boolean;
  remotePolicy: RemoteApprovalPolicy | null;
  requireStepUpForHighRisk?: boolean | null;
  /** The authorized full view, already checked against this approval's binding. */
  view: ApprovalFullPayloadView | undefined;
}

/** The draft with one question's answer taken back to blank: no option picked and no text. */
export function clearedQuestionDraft(current: QuestionDraft, questionId: string): QuestionDraft {
  return {
    selected: { ...current.selected, [questionId]: [] },
    freeform: { ...current.freeform, [questionId]: "" },
    freeformEnabled: { ...current.freeformEnabled, [questionId]: false },
  };
}

/** Every question is answered, except those marked optional, which may be left blank. */
export function questionsComplete(
  questions: readonly InteractiveQuestion[],
  answersOf: (question: InteractiveQuestion) => readonly string[],
): boolean {
  return questions.length > 0 && questions.every((question) => question.optional === true || answersOf(question).length > 0);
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
  // Reactive binding-keyed draft store is the single source of truth so confirmed clears reach every mounted card (R9 P2 #3).
  const { selected, freeform, freeformEnabled } = useQuestionDraft(approval);
  const [busy, setBusy] = useState<ApprovalChoice | null>(null);
  const submittingRef = useRef(false);

  const allowed = authoritativeAllowedChoices(approval, view);
  const remoteBlock = remoteAllowBlock({
    remote,
    remotePolicy,
    requireStepUpForHighRisk,
    riskClass: view?.riskClass ?? approval.riskClass,
    hasFullView: Boolean(view),
  });
  const policyBlock = policyBlockOf(remoteBlock);
  const needsView = remoteBlock === "remote_view_required";
  const canAnswer = allowed.includes(ANSWER_CHOICE);
  const stopChoice = STOP_CHOICES.find((choice) => allowed.includes(choice)) ?? null;
  const answerBlocked = remoteBlock !== null || !canAnswer;
  const answerBlockedRef = useLatestRef(answerBlocked);
  const allowedRef = useLatestRef(allowed);

  const answersOf = (question: InteractiveQuestion): string[] =>
    answerFor(
      question,
      readSelected(selected, question.questionId),
      readFreeform(freeform, question.questionId),
      readFreeformEnabled(freeformEnabled, question.questionId),
    );
  const complete = questionsComplete(questions, answersOf);
  const problems = new Map(questions.map((question) => [question.questionId, answerProblem(question, answersOf(question))]));
  const valid = [...problems.values()].every((problem) => problem === null);
  const ready = complete && valid;

  // Each question's default answer is placed once, before the user picks or types anything.
  const draftKey = questionDraftKey(approval);
  useLayoutEffect(() => {
    const seed = defaultQuestionDraft(questions);
    if (seed) seedQuestionDraft(approval, seed);
    // `seedQuestionDraft` places defaults once per binding, so a cleared default never comes back.
  }, [draftKey, questions]);
  const hasOptional = questions.some((question) => question.optional === true);

  const updateDraft = (updater: (current: QuestionDraft) => QuestionDraft): void => {
    const base = getQuestionDraft(approval) ?? EMPTY_QUESTION_DRAFT;
    setQuestionDraft(approval, updater(base));
  };

  const toggle = (question: InteractiveQuestion, optionId: string): void => {
    updateDraft((current) => {
      const qid = question.questionId;
      const existing = readSelected(current.selected, qid);
      const nextSelected = question.multiSelect
        ? existing.includes(optionId)
          ? existing.filter((id) => id !== optionId)
          : [...existing, optionId]
        : [optionId];
      // Single-select: preset option and freeform radio are mutually exclusive (never submit >1 value).
      const nextFreeformEnabled = question.multiSelect
        ? current.freeformEnabled
        : { ...current.freeformEnabled, [qid]: false };
      return {
        selected: { ...current.selected, [qid]: nextSelected },
        freeform: current.freeform,
        freeformEnabled: nextFreeformEnabled,
      };
    });
  };

  const toggleFreeform = (question: InteractiveQuestion): void => {
    updateDraft((current) => {
      const qid = question.questionId;
      if (question.multiSelect) {
        return {
          selected: current.selected,
          freeform: current.freeform,
          freeformEnabled: { ...current.freeformEnabled, [qid]: !readFreeformEnabled(current.freeformEnabled, qid) },
        };
      }
      // Single-select radio: selecting freeform clears any picked preset option.
      return {
        selected: { ...current.selected, [qid]: [] },
        freeform: current.freeform,
        freeformEnabled: { ...current.freeformEnabled, [qid]: true },
      };
    });
  };

  const clear = (question: InteractiveQuestion): void => {
    updateDraft((current) => clearedQuestionDraft(current, question.questionId));
  };

  const type = (question: InteractiveQuestion, value: string): void => {
    updateDraft((current) => {
      const qid = question.questionId;
      const hasText = value.length > 0;
      const nextEnabled = question.options.length > 0 ? { ...current.freeformEnabled, [qid]: hasText } : current.freeformEnabled;
      return {
        selected: !question.multiSelect && hasText ? { ...current.selected, [qid]: [] } : current.selected,
        freeform: { ...current.freeform, [qid]: value },
        freeformEnabled: nextEnabled,
      };
    });
  };

  const submit = async (): Promise<void> => {
    // The remote policy, challenge, and allowed set are re-checked before any answer is even built.
    if (submittingRef.current || answerBlockedRef.current || !allowedRef.current.includes(ANSWER_CHOICE) || !ready) return;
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

  const { cardRef, failed, load, loading } = useApprovalPayloadLoader(approval.approvalId, needsView, remote);

  return (
    <article
      ref={cardRef}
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
          {t(failed ? "common.retry" : "approvals.loadPayload")}
        </GuildButton>
      ) : null}
      {policyBlock !== null ? (
        <p role="note" className="flex items-start gap-1.5 rounded-xl border-2 border-dashed border-sky/60 px-2.5 py-1.5 text-[12px] font-bold text-ink-soft">
          <Monitor size={14} aria-hidden="true" className="mt-0.5 flex-none" />
          {t(BLOCK_MESSAGE[policyBlock])}
        </p>
      ) : null}
      <fieldset disabled={answerBlocked} className="flex min-w-0 flex-col gap-3 disabled:opacity-60">
        {questions.map((question) => (
          <QuestionField
            key={question.questionId}
            question={question}
            selected={readSelected(selected, question.questionId)}
            freeform={readFreeform(freeform, question.questionId)}
            freeformEnabled={readFreeformEnabled(freeformEnabled, question.questionId)}
            disabled={answerBlocked}
            error={(() => {
              const problem = problems.get(question.questionId);
              return problem ? t(problem.key, problem.params) : null;
            })()}
            onToggle={(optionId) => toggle(question, optionId)}
            onToggleFreeform={() => toggleFreeform(question)}
            onFreeform={(value) => type(question, value)}
            onEnter={() => void submit()}
            onClear={() => clear(question)}
          />
        ))}
      </fieldset>
      {complete || answerBlocked ? null : <p className="text-[12px] text-ink-muted">{t(hasOptional ? "approvals.questions.incompleteRequired" : "approvals.questions.incomplete")}</p>}
      {!complete || valid || answerBlocked ? null : <p className="text-[12px] text-ink-muted">{t("approvals.questions.fixAnswers")}</p>}
      {!canAnswer && remoteBlock === null ? <p className="text-[12px] text-ink-muted">{t("approvals.choicesDesktopOnly")}</p> : null}
      <div className="flex flex-wrap gap-1.5">
        {canAnswer && policyBlock === null ? (
          <GuildButton size="sm" variant="mint" disabled={!ready || answerBlocked || busy !== null} loading={busy === ANSWER_CHOICE} onClick={() => void submit()}>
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
