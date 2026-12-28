/** Pure rules for files in a prompt: what can be added, how it reaches the CLI, and which mentioned files the draft still names. */
import type { AttachmentHandover, AttachmentKind, PromptAttachment, PromptOptions } from "@acr/shared-types";

export const MAX_FILES = 20;
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Sent through the remote link. */
export const MAX_FILE_BYTES_REMOTE = 10 * 1024 * 1024;

export interface DraftFile {
  key: string;
  name: string;
  kind: AttachmentKind;
  sizeBytes: number;
  state: "adding" | "ready" | "failed";
  /** Set once the daemon has it. */
  attachment: PromptAttachment | null;
  /** Object URL of a picture. */
  previewUrl: string | null;
  error: string | null;
}

export type RefusedFile = { name: string; reason: "empty" | "too_large" | "too_many" | "too_much" };

/** Only for the picture shown before the daemon answers; it decides the real type from the content. */
export function guessKind(mime: string, name: string): AttachmentKind {
  if (mime === "image/svg+xml") return "text";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (mime === "application/pdf" || /\.pdf$/i.test(name)) return "pdf";
  return mime.startsWith("text/") || mime === "application/json" ? "text" : "other";
}

export function sortFiles<T extends { name: string; size: number }>(current: readonly Pick<DraftFile, "sizeBytes" | "state">[], added: readonly T[], maxFile: number): { take: T[]; refused: RefusedFile[] } {
  const live = current.filter(({ state }) => state !== "failed");
  let count = live.length;
  let total = live.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
  const take: T[] = [];
  const refused: RefusedFile[] = [];
  for (const file of added) {
    const reason = file.size === 0 ? "empty" : file.size > maxFile ? "too_large" : count >= MAX_FILES ? "too_many" : total + file.size > MAX_TOTAL_BYTES ? "too_much" : null;
    if (reason !== null) {
      refused.push({ name: file.name, reason });
      continue;
    }
    count += 1;
    total += file.size;
    take.push(file);
  }
  return { take, refused };
}

export function handover(options: PromptOptions | null, kind: AttachmentKind): AttachmentHandover | null {
  return options?.attachments?.[kind] ?? null;
}

/** `@path`, quoted when the path has spaces. */
export function mentionText(path: string): string {
  return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}

/**
 * `text` with `@path` mentions written over `from..to`: separated by spaces, with one space after, and one
 * before when the character ahead is not already whitespace. The caret lands after them.
 */
export function withMentions(text: string, from: number, to: number, paths: readonly string[]): { value: string; caret: number } {
  const start = Math.min(Math.max(0, from), text.length);
  const end = Math.max(start, Math.min(to, text.length));
  const before = text[start - 1];
  const insert = `${before !== undefined && !/\s/u.test(before) ? " " : ""}${paths.map(mentionText).join(" ")} `;
  return { value: `${text.slice(0, start)}${insert}${text.slice(end)}`, caret: start + insert.length };
}

/** True when the text at `at` names this whole file. */
export function namesFileAt(text: string, at: number, path: string): boolean {
  const token = mentionText(path);
  return (
    text.startsWith(token, at) &&
    /\s|[([{"'，。（]/u.test(text[at - 1] ?? " ") &&
    /[\s.,;:!?)\]}"'，。；：！？）]/u.test(text[at + token.length] ?? " ")
  );
}

/** Files picked from the list that the draft still names. */
export function keptMentions(text: string, paths: readonly string[]): string[] {
  return [...new Set(paths)].filter((path) => {
    for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
      if (namesFileAt(text, at, path)) return true;
    }
    return false;
  });
}
