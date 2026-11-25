/**
 * Compatibility shim: the campus snapshot now lives in the guild domain store.
 * `useCampusStore((s) => s.snapshot)` and `setSnapshot(...)` keep working unchanged.
 */
import { useGuildStore, type GuildStore } from "../stores/guildStore";

export type CampusStoreState = Pick<GuildStore, "snapshot" | "setSnapshot">;

export const useCampusStore = useGuildStore;
