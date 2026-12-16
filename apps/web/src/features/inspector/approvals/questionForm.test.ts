/** Optional questions (MCP form fields) may be left blank; required ones may not. */
import type { InteractiveQuestion } from "@acr/shared-types";

import { isPendingRequestPayload } from "../../../services/wireGuards";
import { questionsComplete } from "./QuestionCard";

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

  return { passed };
}
