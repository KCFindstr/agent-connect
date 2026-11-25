/** Pure composer parsing: `/` command & `@` mention tokens, filtering, and text replacement. */
import type { CommandEntry } from "@agc/shared-types";

import type { MentionDirectoryEntry } from "../../../services";

export type ComposerToken =
  | { kind: "command"; query: string }
  | { kind: "mention"; query: string; start: number; end: number }
  | { kind: "none" };

const MAX_COMMANDS = 8;
const MAX_MENTIONS = 6;

/** Token under the caret: a leading `/command` (before the first space) or an `@handle`. */
export function detectToken(value: string, caret: number): ComposerToken {
  const before = value.slice(0, caret);
  if (/^\/\S*$/.test(before)) return { kind: "command", query: before.slice(1).toLowerCase() };
  const mention = /(^|\s)@([^\s@]*)$/u.exec(before);
  if (mention) {
    const query = mention[2] ?? "";
    return { kind: "mention", query: query.toLowerCase(), start: caret - query.length - 1, end: caret };
  }
  return { kind: "none" };
}

function commandRank(entry: CommandEntry, query: string): number {
  const spelling = entry.nativeSpelling.replace(/^\//, "").toLowerCase();
  if (spelling === query) return 0;
  if (spelling.startsWith(query)) return 1;
  if (entry.displayName.toLowerCase().includes(query)) return 2;
  if ((entry.description ?? "").toLowerCase().includes(query)) return 3;
  return -1;
}

export function filterCommands(entries: readonly CommandEntry[], query: string): CommandEntry[] {
  return entries
    .map((entry) => ({ entry, rank: query ? commandRank(entry, query) : 1 }))
    .filter((item) => item.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.entry.nativeSpelling.localeCompare(b.entry.nativeSpelling))
    .slice(0, MAX_COMMANDS)
    .map((item) => item.entry);
}

export function filterMentions(directory: readonly MentionDirectoryEntry[], query: string): MentionDirectoryEntry[] {
  return directory
    .filter(
      (entry) =>
        !query ||
        entry.handle.toLowerCase().startsWith(query) ||
        entry.seat.displayName.toLowerCase().includes(query) ||
        (entry.pod?.name.toLowerCase().includes(query) ?? false),
    )
    .slice(0, MAX_MENTIONS);
}

/** A command the user explicitly picked from the suggestion list (disambiguates duplicate spellings). */
export interface SelectedCommand {
  commandId: string;
  catalogRevision: number;
  spelling: string;
}

export type CommandMatch =
  | { kind: "match"; entry: CommandEntry; args: string; catalogRevision: number | null }
  | { kind: "ambiguous"; entries: CommandEntry[]; args: string };

/** The leading `/token` of a draft, or `null` when the draft is not a slash invocation. */
function leadingCommandToken(value: string): string | null {
  const trimmed = value.trimStart();
  if (!trimmed.startsWith("/")) return null;
  return trimmed.split(/\s/, 1)[0] ?? null;
}

/** True when `value` still starts with the explicitly selected spelling (followed by space or end). */
export function selectionStillApplies(value: string, selected: SelectedCommand | null): boolean {
  if (!selected) return false;
  const token = leadingCommandToken(value);
  return token !== null && token.toLowerCase() === selected.spelling.toLowerCase();
}

/**
 * Resolve what Send would invoke for `value`:
 *   · the explicitly selected `(commandId, catalogRevision)` while the draft still starts with it;
 *   · otherwise the unique catalog entry with that exact spelling;
 *   · `ambiguous` when several entries share the spelling (never "first one wins");
 *   · `null` when the draft would be sent as plain text.
 */
export function matchCommandInvocation(
  value: string,
  entries: readonly CommandEntry[],
  selected: SelectedCommand | null = null,
): CommandMatch | null {
  const token = leadingCommandToken(value);
  if (token === null) return null;
  const args = value.trimStart().slice(token.length).trim();
  if (selected && token.toLowerCase() === selected.spelling.toLowerCase()) {
    const entry = entries.find((candidate) => candidate.commandId === selected.commandId);
    if (entry) return { kind: "match", entry, args, catalogRevision: selected.catalogRevision };
  }
  const matches = entries.filter((candidate) => candidate.nativeSpelling.toLowerCase() === token.toLowerCase());
  const [first] = matches;
  if (!first) return null;
  if (matches.length > 1) return { kind: "ambiguous", entries: matches, args };
  return { kind: "match", entry: first, args, catalogRevision: null };
}

/** Argument span of a `/command args` draft (UTF-16 offsets into `value`), for typed completion. */
export function argumentSpan(value: string): { offset: number; argText: string } | null {
  const token = leadingCommandToken(value);
  if (token === null) return null;
  const lead = value.length - value.trimStart().length;
  const afterToken = lead + token.length;
  const rest = value.slice(afterToken);
  if (!/^\s/.test(rest)) return null;
  const gap = rest.length - rest.trimStart().length;
  return { offset: afterToken + gap, argText: value.slice(afterToken + gap) };
}

export function replaceRange(value: string, start: number, end: number, insert: string): { value: string; caret: number } {
  const next = `${value.slice(0, start)}${insert}${value.slice(end)}`;
  return { value: next, caret: start + insert.length };
}
