/**
 * Mirrors the daemon's `AnswerRules::check` (acr-core `runtime.rs`) so the question card can show
 * what is wrong with an answer before it is sent, and seeds a draft from each question's default.
 */
import type { AnswerFormat, InteractiveQuestion } from "@acr/shared-types";

import type { TranslationKey, TranslationParams } from "../../../i18n";
import type { QuestionDraft } from "../../../stores";

export interface AnswerProblem {
  key: TranslationKey;
  params?: TranslationParams;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-](\d{2}):(\d{2}))$/;
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:.+$/s;
const INTEGER = /^[+-]?\d+$/;
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

function validDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Whether `value` matches `format`: loosely for email and URI, strictly for dates. */
export function matchesAnswerFormat(format: AnswerFormat, value: string): boolean {
  if (/\s/u.test(value)) return false;
  switch (format) {
    case "email": {
      const parts = value.split("@");
      if (parts.length !== 2) return false;
      const [local = "", domain = ""] = parts;
      return local.length > 0 && domain.includes(".") && !domain.startsWith(".") && !domain.endsWith(".") && !domain.includes("..");
    }
    case "uri":
      return URI_SCHEME.test(value);
    case "date": {
      if (!DATE.test(value)) return false;
      const [year, month, day] = value.split("-").map(Number);
      return validDate(year ?? 0, month ?? 0, day ?? 0);
    }
    case "date-time": {
      const match = DATE_TIME.exec(value);
      if (!match) return false;
      const [, year, month, day, hour, minute, second, , zone, zoneHour, zoneMinute] = match;
      return (
        validDate(Number(year), Number(month), Number(day)) &&
        Number(hour) <= 23 && Number(minute) <= 59 && Number(second) <= 60 &&
        (zone === undefined || /^[Zz]$/.test(zone) || (Number(zoneHour) <= 23 && Number(zoneMinute) <= 59))
      );
    }
  }
}

const FORMAT_KEYS: Record<AnswerFormat, TranslationKey> = {
  email: "approvals.questions.badEmail",
  uri: "approvals.questions.badUri",
  date: "approvals.questions.badDate",
  "date-time": "approvals.questions.badDateTime",
};

/** What is wrong with a non-empty answer under the question's rules, or `null` when it may be sent. */
export function answerProblem(question: InteractiveQuestion, values: readonly string[]): AnswerProblem | null {
  const rules = question.rules;
  if (!rules || values.length === 0) return null;
  if (rules.minItems !== undefined && values.length < rules.minItems) {
    return { key: "approvals.questions.tooFewItems", params: { min: rules.minItems } };
  }
  if (rules.maxItems !== undefined && values.length > rules.maxItems) {
    return { key: "approvals.questions.tooManyItems", params: { max: rules.maxItems } };
  }
  for (const raw of values) {
    const value = raw.trim();
    const length = [...value].length;
    if (rules.minLength !== undefined && length < rules.minLength) {
      return { key: "approvals.questions.tooShort", params: { min: rules.minLength } };
    }
    if (rules.maxLength !== undefined && length > rules.maxLength) {
      return { key: "approvals.questions.tooLong", params: { max: rules.maxLength } };
    }
    if (rules.format !== undefined && !matchesAnswerFormat(rules.format, value)) {
      return { key: FORMAT_KEYS[rules.format] };
    }
    if (rules.valueType !== undefined) {
      const isInteger = rules.valueType === "integer";
      if (!(isInteger ? INTEGER : NUMBER).test(value) || (isInteger && !Number.isSafeInteger(Number(value)))) {
        return { key: isInteger ? "approvals.questions.notInteger" : "approvals.questions.notNumber" };
      }
      const number = Number(value);
      if (!Number.isFinite(number)) return { key: "approvals.questions.notNumber" };
      if (rules.minimum !== undefined && number < rules.minimum) {
        return { key: "approvals.questions.tooSmall", params: { min: rules.minimum } };
      }
      if (rules.maximum !== undefined && number > rules.maximum) {
        return { key: "approvals.questions.tooLarge", params: { max: rules.maximum } };
      }
    }
  }
  return null;
}

/** A draft holding each question's default answer, or `null` when no question has one. */
export function defaultQuestionDraft(questions: readonly InteractiveQuestion[]): QuestionDraft | null {
  const selected: Record<string, string[]> = {};
  const freeform: Record<string, string> = {};
  const freeformEnabled: Record<string, boolean> = {};
  let any = false;
  for (const question of questions) {
    const defaults = question.defaultAnswers ?? [];
    if (question.isSecret || defaults.length === 0) continue;
    const qid = question.questionId;
    const offered = defaults.filter((value) => question.options.some((option) => option.id === value));
    const typed = defaults.find((value) => !question.options.some((option) => option.id === value));
    if (question.options.length === 0) {
      if (typed === undefined) continue;
      freeform[qid] = typed;
    } else if (offered.length > 0) {
      selected[qid] = question.multiSelect ? offered : offered.slice(0, 1);
    } else if (typed !== undefined && question.allowFreeform) {
      freeform[qid] = typed;
      freeformEnabled[qid] = true;
    } else {
      continue;
    }
    any = true;
  }
  return any ? { selected, freeform, freeformEnabled } : null;
}
