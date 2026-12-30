import type { FileSource } from "@acr/shared-types";
import { Download, FileWarning } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { GuildButton } from "../../ui";
import { downloadFile } from "./downloadFile";
import { formatBytes } from "./format";

/** A file over the preview limit. */
export interface TooLargeFile {
  file: FileSource;
  name: string;
  byteSize: number;
  limitBytes: number;
}

/** Stands in for the preview of a file that is too large to show, which can still be downloaded. */
export function TooLargeNote({ file, name, byteSize, limitBytes }: TooLargeFile): ReactElement {
  const { t, locale } = useI18n();
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-[13px] text-ink-muted">
      <FileWarning size={28} aria-hidden="true" />
      <p role="status">{t("fileViewer.tooLarge", { size: formatBytes(locale, byteSize), limit: formatBytes(locale, limitBytes) })}</p>
      <GuildButton size="sm" variant="sky" leadingIcon={<Download />} onClick={() => void downloadFile(file, name)}>
        {t("richMenu.download")}
      </GuildButton>
    </div>
  );
}
