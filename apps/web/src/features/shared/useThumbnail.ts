import type { GuildSettings } from "@acr/shared-types";

import type { DaemonClient } from "../../services";
import { previewLimitBytes } from "../../services/fileLimits";
import { useSessionStableLoad } from "./useSessionStableLoad";

/** A card is not worth reading more than this for its picture, however high the preview limit is. */
const MAX_THUMBNAIL_BYTES = 25 * 1024 * 1024;

/** Whether a picture of this size shows on its card; a larger one keeps its icon. */
export function thumbnailFits(settings: GuildSettings | null, byteSize: number): boolean {
  return byteSize <= Math.min(MAX_THUMBNAIL_BYTES, previewLimitBytes(settings));
}

/** Chat and board cards own their preview until the source changes or the view closes. */
export function useThumbnail(
  key: string | null,
  mimeHint: string,
  read: (client: DaemonClient) => Promise<{ mime: string; bytes: Uint8Array }>,
): string | null {
  const load = useSessionStableLoad(
    key,
    async (client) => {
      const { mime, bytes } = await read(client);
      return URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime || mimeHint }));
    },
    { dispose: (url) => URL.revokeObjectURL(url) },
  );
  return load.state === "ready" ? load.value : null;
}
