/** Chains of one project or of all of them, kept current by the daemon's events. */
import type { CausalChain, ProjectId } from "@acr/shared-types";
import { useEffect, useMemo, useState } from "react";

import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { chainUpdate } from "../shared/chainsWire";
import type { PagedQuery } from "../shared/usePagedQuery";
import { usePagedQuery } from "../shared/usePagedQuery";
import { mergeChains } from "./chainMath";

const PAGE = 20;
const REMEMBERED = 200;
const NONE: ReadonlyMap<string, CausalChain> = new Map();

export interface Chains extends Omit<PagedQuery<CausalChain>, "items"> {
  chains: CausalChain[];
  supported: boolean;
  put: (chain: CausalChain) => void;
}

export function useChains(projectId: ProjectId | null, activeOnly: boolean): Chains {
  const supported = useGuildStore((state) => state.capabilities.agentChains);
  const session = useGuildStore((state) => `${state.sessionGen}:${state.confirmedEpoch ?? "-"}`);
  const query = usePagedQuery(`chains:${projectId ?? "all"}:${activeOnly}`, supported, (client, cursor) =>
    client.listCausalChains({ activeOnly, limit: PAGE, ...(projectId === null ? {} : { projectId }), ...(cursor === undefined ? {} : { cursor }) }),
  );
  const [live, setLive] = useState<{ session: string; chains: ReadonlyMap<string, CausalChain> }>({ session, chains: NONE });

  const put = useMemo(
    () =>
      (chain: CausalChain): void =>
        setLive((previous) => {
          const next = new Map(previous.session === session ? previous.chains : NONE);
          next.delete(chain.rootId);
          next.set(chain.rootId, chain);
          const oldest = next.size > REMEMBERED ? next.keys().next().value : undefined;
          if (oldest !== undefined) next.delete(oldest);
          return { session, chains: next };
        }),
    [session],
  );

  useEffect(() => {
    if (!supported) return undefined;
    return getClient().subscribe((event) => {
      if (event.kind === "desktop_resynced") {
        setLive({ session, chains: NONE });
        return;
      }
      const chain = chainUpdate(event);
      if (chain !== null) put(chain);
    });
  }, [supported, put, session]);

  const { items, ...rest } = query;
  const chains = useMemo(() => mergeChains(items, live.session === session ? live.chains : NONE, projectId, activeOnly), [items, live, session, projectId, activeOnly]);
  return { ...rest, chains, supported, put };
}
