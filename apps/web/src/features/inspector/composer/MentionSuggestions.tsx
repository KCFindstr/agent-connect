/** Canonical mention handles with live campus spotlight, then files of the agent's working folder. */
import type { SeatId } from "@acr/shared-types";
import { FileCode, Folder } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import type { MentionDirectoryEntry } from "../../../services";
import { cx } from "../../../ui";
import type { ProjectFile } from "./projectFileSearch";
import { TargetSuggestions } from "../../shared/TargetSuggestions";

export interface MentionSuggestionsProps {
  listId: string;
  items: readonly MentionDirectoryEntry[];
  files?: readonly ProjectFile[];
  truncated?: boolean;
  activeIndex: number;
  onHover: (index: number, seatId: SeatId | null) => void;
  onPick: (entry: MentionDirectoryEntry) => void;
  onPickFile?: (file: ProjectFile) => void;
}

export function MentionSuggestions({ listId, items, files = [], truncated = false, activeIndex, onHover, onPick, onPickFile }: MentionSuggestionsProps): ReactElement {
  const { t } = useI18n();
  return (
    <TargetSuggestions
      listId={listId}
      title={t(files.length === 0 ? "composer.mentions.title" : items.length === 0 ? "composer.mentions.files" : "composer.mentions.both")}
      items={items.map((entry) => ({ ...entry, key: entry.seat.seatId, label: "@" + entry.handle }))}
      activeIndex={activeIndex}
      onHover={(index, entry) => onHover(index, entry?.seat.seatId ?? null)}
      onPick={onPick}
    >
      {files.map((file, offset) => {
        const index = items.length + offset;
        const folder = file.path.slice(0, Math.max(0, file.path.length - file.name.length - 1));
        const Icon = file.kind === "dir" ? Folder : FileCode;
        return (
          <li
            key={file.path}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === activeIndex}
            onMouseEnter={() => onHover(index, null)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPickFile?.(file)}
            className={cx("flex cursor-pointer items-center gap-2.5 rounded-xl px-2 py-1.5", index === activeIndex ? "bg-lavender/15" : "hover:bg-vellum")}
          >
            <span className="grid size-[34px] flex-none place-items-center rounded-lg bg-vellum text-ink-soft">
              <Icon size={17} aria-hidden="true" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-mono text-[13px] font-bold text-ink">{file.name}</span>
              {folder === "" ? null : (
                <span className="truncate font-mono text-[11.5px] text-ink-muted" dir="rtl">
                  <bdi dir="ltr">{folder}</bdi>
                </span>
              )}
            </span>
          </li>
        );
      })}
      {truncated ? <li role="presentation" className="px-2 py-1 text-[11.5px] text-ink-muted">{t("composer.mentions.narrow")}</li> : null}
    </TargetSuggestions>
  );
}
