/**
 * The search text of the developer log. `name=value` keeps the entries with that value, `-name=value`
 * drops them, and the rest is looked up as one phrase. A value with spaces is quoted. The daemon reads
 * the same form (`crates/acr-daemon/src/dev_log.rs`).
 */
import type { DevLogEntry } from "@acr/shared-types";

export interface DevLogTerm {
  name: string;
  value: string;
  hide: boolean;
}

export interface DevLogSearch {
  terms: readonly DevLogTerm[];
  /** What is left without the terms. */
  phrase: string;
}

/** A term, or a run of other text. */
const PART = /(-?)([A-Za-z_][\w.-]*)=(?:"((?:[^"\\]|\\.)*)"|([^\s"]\S*))(?!\S)|\S+/g;

export function parseDevLogSearch(text: string): DevLogSearch {
  const terms: DevLogTerm[] = [];
  const words: string[] = [];
  for (const [part, minus, name, quoted, bare] of text.matchAll(PART)) {
    if (name === undefined) words.push(part);
    else terms.push({ name, value: quoted === undefined ? (bare ?? "") : quoted.replace(/\\(.)/g, "$1"), hide: minus === "-" });
  }
  return { terms, phrase: words.join(" ") };
}

function formatTerm({ name, value, hide }: DevLogTerm): string {
  const shown = value === "" || /[\s"]/.test(value) ? `"${value.replace(/["\\]/g, "\\$&")}"` : value;
  return `${hide ? "-" : ""}${name}=${shown}`;
}

/** Adds a term. It replaces the ones it contradicts: another value to keep, or the same value hidden. */
export function addDevLogTerm(text: string, term: DevLogTerm): string {
  const { terms, phrase } = parseDevLogSearch(text);
  const kept = terms.filter((other) => other.name !== term.name || (other.value !== term.value && (term.hide || other.hide)));
  return [phrase, ...[...kept, term].map(formatTerm)].filter(Boolean).join(" ");
}

/** The fields that tie entries together: the same agent, operation or request. */
export function idFieldNames(entry: DevLogEntry): string[] {
  return Object.keys(entry.fields ?? {}).filter((name) => /(?:_id|Id)$/.test(name));
}

/** The words of an entry's own columns can be used like a field. */
export function matchesDevLogSearch(entry: DevLogEntry, { terms, phrase }: DevLogSearch): boolean {
  const own: Readonly<Record<string, string>> = { target: entry.target, message: entry.message, level: entry.level, source: entry.source };
  const values = Object.entries(entry.fields ?? {});
  const has = ({ name, value }: DevLogTerm): boolean =>
    [...Object.entries(own), ...values].some(([key, held]) => key.toLowerCase() === name.toLowerCase() && String(held).toLowerCase() === value.toLowerCase());
  if (!terms.every((term) => has(term) !== term.hide)) return false;
  const needle = phrase.toLowerCase();
  return needle === "" || [entry.target, entry.message, ...values.flatMap(([key, held]) => [key, String(held)])].some((held) => held.toLowerCase().includes(needle));
}
