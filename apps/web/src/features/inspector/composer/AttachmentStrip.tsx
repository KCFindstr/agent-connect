/** The files of a draft. */
import type { PromptOptions } from "@acr/shared-types";
import { LoaderCircle, TriangleAlert, X } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import { cx } from "../../../ui";
import { FILE_CARD, FileCardBody } from "../../shared/FileCard";
import { formatBytes } from "../../shared/format";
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
            <FileCardBody
              name={file.name}
              url={file.previewUrl}
              detail={
                <span className={cx("flex min-w-0 items-center gap-1", note !== null && "font-bold text-rose-deep")}>
                  {file.state === "adding" ? <LoaderCircle size={11} aria-hidden="true" className="flex-none animate-spin" /> : note !== null ? <TriangleAlert size={11} aria-hidden="true" className="flex-none" /> : null}
                  <span className="truncate">{file.state === "adding" ? t("composer.files.adding") : (note ?? formatBytes(locale, file.sizeBytes))}</span>
                </span>
              }
            />
            <button type="button" aria-label={t("composer.files.remove", { name: file.name })} onClick={() => onRemove(file.key)} className="grid size-5 flex-none place-items-center rounded-pill text-ink-muted hover:bg-vellum hover:text-ink focus-visible:outline-2 focus-visible:outline-sky">
              <X size={13} strokeWidth={3} aria-hidden="true" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
