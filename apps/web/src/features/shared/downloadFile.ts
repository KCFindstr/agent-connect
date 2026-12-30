import type { FileSource } from "@acr/shared-types";

import { translateCurrent, useLocaleStore } from "../../i18n";
import { rejectionMessage, toDaemonClientError } from "../../services";
import { getClient } from "../../stores/guild/support";
import { pushToast } from "../../ui";
import { formatBytes } from "./format";

/** Saves a copy of `file`; a refusal or failure shows under its `name`. */
export async function downloadFile(file: FileSource, name: string): Promise<void> {
  try {
    const outcome = await getClient().downloadFile(file);
    if (outcome.state === "saved") {
      pushToast({ tone: "success", title: translateCurrent("richMenu.downloaded"), message: outcome.path });
    } else if (outcome.state === "too_large") {
      const { locale } = useLocaleStore.getState();
      pushToast({
        tone: "warning",
        title: name,
        message: translateCurrent("richMenu.downloadTooLarge", { size: formatBytes(locale, outcome.byteSize), limit: formatBytes(locale, outcome.limitBytes) }),
      });
    }
  } catch (error) {
    pushToast({ tone: "warning", title: name, message: rejectionMessage(toDaemonClientError(error)) });
  }
}
