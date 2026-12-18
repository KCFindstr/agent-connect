/** MCP form questions: optional ones may be left blank, defaults prefill, and field limits are checked. */
import type { AnswerRules, InteractiveQuestion } from "@acr/shared-types";

import { translate } from "../../../i18n";
import { isPendingRequestPayload } from "../../../services/wireGuards";
import { getQuestionDraft, seedQuestionDraft, setQuestionDraft } from "../../../stores";
import { answerFor, clearedQuestionDraft, questionsComplete } from "./QuestionCard";
import { answerProblem, defaultQuestionDraft, matchesAnswerFormat } from "./answerRules";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`questionForm: ${message}`);
}

const question = (questionId: string, optional?: boolean): InteractiveQuestion => ({
  questionId,
  prompt: questionId,
  options: [],
  multiSelect: false,
  allowFreeform: true,
  isSecret: false,
  ...(optional === undefined ? {} : { optional }),
});

export function runQuestionFormTests(): { passed: number } {
  let passed = 0;

  {
    const choice: InteractiveQuestion = {
      ...question("color", true),
      options: [
        { id: "r", label: "Red", description: "" },
        { id: "b", label: "Blue", description: "" },
      ],
      allowFreeform: true,
    };
    const picked = { selected: { color: ["b"] }, freeform: { color: "teal" }, freeformEnabled: { color: false } };
    const cleared = clearedQuestionDraft(picked, "color");
    assert(
      answerFor(choice, cleared.selected.color ?? [], cleared.freeform.color ?? "", cleared.freeformEnabled.color ?? false).length === 0,
      "a cleared optional choice goes back to unanswered",
    );
    const typed = clearedQuestionDraft({ selected: {}, freeform: { color: "teal" }, freeformEnabled: { color: true } }, "color");
    assert(
      answerFor(choice, typed.selected.color ?? [], typed.freeform.color ?? "", typed.freeformEnabled.color ?? false).length === 0,
      "clearing also drops a typed answer",
    );
    passed += 1;
  }

  const questions = [question("name"), question("notes", true)];
  const answers = (values: Record<string, string[]>) => (q: InteractiveQuestion) => values[q.questionId] ?? [];
  assert(questionsComplete(questions, answers({ name: ["Ada"] })), "an optional question can be left blank");
  assert(!questionsComplete(questions, answers({ notes: ["hi"] })), "a required question still needs an answer");
  assert(!questionsComplete([], answers({})), "an empty form is never complete");
  passed += 1;

  const payload = (q: Record<string, unknown>) => ({ kind: "user_input_questions", questions: [{ ...question("a"), ...q }] });
  assert(isPendingRequestPayload(payload({})), "a question without the optional flag still passes the guard");
  assert(isPendingRequestPayload(payload({ optional: true })), "the optional flag passes the guard");
  assert(!isPendingRequestPayload(payload({ optional: "yes" })), "a malformed optional flag is refused");
  passed += 1;

  // Field limits, mirroring the daemon's check.
  const ruled = (rules: AnswerRules): InteractiveQuestion => ({ ...question("q"), rules });
  const problem = (rules: AnswerRules, values: string[]) => answerProblem(ruled(rules), values)?.key ?? null;
  assert(problem({ minLength: 2 }, ["a"]) === "approvals.questions.tooShort", "too short");
  assert(problem({ maxLength: 3 }, ["日本語"]) === null, "length counts characters");
  assert(problem({ maxLength: 3 }, ["abcd"]) === "approvals.questions.tooLong", "too long");
  assert(problem({ minLength: 2 }, []) === null, "an empty answer is left to the required check");
  assert(problem({ valueType: "integer" }, ["2.5"]) === "approvals.questions.notInteger", "not a whole number");
  assert(problem({ valueType: "integer", minimum: 1, maximum: 5 }, ["5"]) === null, "in range");
  assert(problem({ valueType: "integer", minimum: 1 }, ["0"]) === "approvals.questions.tooSmall", "too small");
  assert(problem({ valueType: "number", maximum: 1.5 }, ["1.75"]) === "approvals.questions.tooLarge", "too large");
  assert(problem({ valueType: "number" }, ["1e3"]) === null, "exponent numbers are numbers");
  assert(problem({ valueType: "number" }, ["Infinity"]) === "approvals.questions.notNumber", "infinity is refused");
  assert(problem({ minItems: 2 }, ["a"]) === "approvals.questions.tooFewItems", "too few choices");
  assert(problem({ maxItems: 1 }, ["a", "b"]) === "approvals.questions.tooManyItems", "too many choices");
  assert(problem({ format: "email" }, ["ada@example"]) === "approvals.questions.badEmail", "bad email");
  const params = answerProblem(ruled({ minLength: 4 }), ["a"])?.params;
  assert(translate("en", "approvals.questions.tooShort", params).includes("4"), "the limit shows in the message");
  passed += 1;

  const formats: Array<[Parameters<typeof matchesAnswerFormat>[0], string, string]> = [
    ["email", "a.b+c@sub.example.org", "a@b@example.com"],
    ["uri", "https://example.com/x", "example.com"],
    ["uri", "mailto:ada@example.com", "1http://x"],
    ["date", "2024-02-29", "2026-02-30"],
    ["date", "2026-12-16", "2026-2-3"],
    ["date-time", "2026-12-16T09:30:00Z", "2026-12-16 09:30"],
    ["date-time", "2026-12-16T09:30:00.5-08:00", "2026-12-16T25:00:00Z"],
  ];
  for (const [format, good, bad] of formats) {
    assert(matchesAnswerFormat(format, good), `${format} accepts ${good}`);
    assert(!matchesAnswerFormat(format, bad), `${format} refuses ${bad}`);
  }
  passed += 1;

  // Defaults prefill the draft, never for a secret, and only once per request.
  const choice = (questionId: string, multiSelect: boolean, defaultAnswers: string[]): InteractiveQuestion => ({
    ...question(questionId),
    options: [
      { id: "red", label: "Red", description: null },
      { id: "blue", label: "Blue", description: null },
    ],
    multiSelect,
    allowFreeform: false,
    defaultAnswers,
  });
  const form = [
    { ...question("email"), defaultAnswers: ["ada@example.com"] },
    choice("color", false, ["blue"]),
    choice("tags", true, ["red", "blue", "green"]),
    { ...question("token"), isSecret: true, defaultAnswers: ["abc"] },
    question("plain"),
  ];
  const draft = defaultQuestionDraft(form);
  assert(draft !== null, "a form with defaults gives a draft");
  assert(draft.freeform.email === "ada@example.com", "a text default prefills the input");
  assert(draft.selected.color?.join() === "blue", "a choice default is picked");
  assert(draft.selected.tags?.join() === "red,blue", "only offered multi-select defaults are picked");
  assert(!("token" in draft.freeform), "a secret never gets a default");
  assert(!("plain" in draft.freeform), "a question without a default stays empty");
  assert(answerFor(form[0]!, [], draft.freeform.email ?? "").join() === "ada@example.com", "the default is what gets sent");
  assert(defaultQuestionDraft([question("plain")]) === null, "no defaults, no draft");

  const binding = { approvalId: "seed-test", daemonEpoch: 1, connGen: 1, canonicalActionDigest: "d" };
  seedQuestionDraft(binding, draft);
  assert(getQuestionDraft(binding)?.freeform.email === "ada@example.com", "the seed is placed");
  setQuestionDraft(binding, { selected: {}, freeform: {}, freeformEnabled: {} });
  seedQuestionDraft(binding, draft);
  assert(getQuestionDraft(binding) === undefined, "a default the user cleared does not come back");
  passed += 1;

  const withRules = payload({ defaultAnswers: ["x"], rules: { format: "date-time", minItems: 1, minimum: 0.5 } });
  assert(isPendingRequestPayload(withRules), "defaults and rules pass the guard");
  assert(!isPendingRequestPayload(payload({ rules: { format: "phone" } })), "an unknown format is refused");
  assert(!isPendingRequestPayload(payload({ rules: { maxLength: -1 } })), "a negative limit is refused");
  assert(!isPendingRequestPayload(payload({ defaultAnswers: [1] })), "a non-text default is refused");
  passed += 1;

  return { passed };
}
