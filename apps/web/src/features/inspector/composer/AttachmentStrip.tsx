/** The files of a draft. */
import type { PromptOptions } from "@acr/shared-types";
import { LoaderCircle, TriangleAlert, X } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import { cx } from "../../../ui";
import { formatBytes } from "../../shared/format";
import { FILE_CARD, FileThumb } from "../../shared/SentFiles";
import type { DraftFile } from "./attachmentModel";
import { handover } from "./attachmentModel";

export function DraftFiles({ files, options, onRemove }: { files: readonly DraftFile[]; options: PromptOptions | null; onRemove: (key: string) => void }): ReactElement | null {
  const { t, locale } = useI18n();
  if (files.length === 0) return null;
  return (
    <ul data-draft-files aria-label={t("composer.files.label")} className="flex min-w-0 flex-wrap gap-1.5">
      {files.map((file) => {
        const note = file.state === "failed" ? file.error : handover(options, file.kind) === "none" ? t("composer.files.notTaken") : null;
        return (
          <li key={file.key} title={note === null ? file.name : `${file.name}\n${note}`} className={cx(FILE_CARD, note === null ? "border-gold/60" : "border-rose")}>
            <FileThumb kind={file.kind} url={file.previewUrl} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-[12.5px] font-bold text-ink">{file.name}</span>
              <span className={cx("flex min-w-0 items-center gap-1 text-[11px]", note === null ? "text-ink-muted" : "font-bold text-rose-deep")}>
                {file.state === "adding" ? <LoaderCircle size={11} aria-hidden="true" className="flex-none animate-spin" /> : note !== null ? <TriangleAlert size={11} aria-hidden="true" className="flex-none" /> : null}
                <span className="truncate">{file.state === "adding" ? t("composer.files.adding") : (note ?? formatBytes(locale, file.sizeBytes))}</span>
              </span>
            </span>
            <button type="button" aria-label={t("composer.files.remove", { name: file.name })} onClick={() => onRemove(file.key)} className="grid size-5 flex-none place-items-center rounded-full text-ink-muted hover:bg-vellum hover:text-ink focus-visible:outline-2 focus-visible:outline-sky">
              <X size={13} strokeWidth={3} aria-hidden="true" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
