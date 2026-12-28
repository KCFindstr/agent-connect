import type { DaemonClient } from "../../services";
import { useSessionStableLoad } from "./useSessionStableLoad";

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
