/** Groups a trust inspection for reading: by CLI, with whatever can run programs first. */
import type { ManagedHarnessKind, WorkspaceTrustEntry } from "@acr/shared-types";

export const TRUST_KINDS = ["hooks", "mcp_servers", "command", "permission", "plugin", "skill", "instruction_file"] as const;
export type TrustKind = (typeof TRUST_KINDS)[number];

/** Kinds that start programs or loosen what an agent may do. The rest is text the agent reads. */
const ACTIVE_KINDS: ReadonlySet<TrustKind> = new Set<TrustKind>(["hooks", "mcp_servers", "command", "permission", "plugin"]);

const HARNESS_ORDER: readonly ManagedHarnessKind[] = ["claude_code", "codex", "acp", "grok"];

export interface TrustGroup {
  kind: TrustKind;
  active: boolean;
  items: readonly { name: string; path: string }[];
}

export interface TrustHarnessGroup {
  harness: ManagedHarnessKind;
  groups: readonly TrustGroup[];
}

function kindOf(raw: string): TrustKind {
  // A kind this build does not know is listed as a permission, never as harmless text.
  return (TRUST_KINDS as readonly string[]).includes(raw) ? (raw as TrustKind) : "permission";
}

export function groupTrustEntries(entries: readonly WorkspaceTrustEntry[]): TrustHarnessGroup[] {
  return HARNESS_ORDER.flatMap((harness) => {
    const groups = TRUST_KINDS.flatMap((kind): TrustGroup[] => {
      const seen = new Map<string, { name: string; path: string }>();
      for (const entry of entries) {
        if (entry.harness !== harness || kindOf(entry.kind) !== kind) continue;
        seen.set(`${entry.relativePath}\n${entry.name}`, { name: entry.name, path: entry.relativePath });
      }
      const items = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
      return items.length > 0 ? [{ kind, active: ACTIVE_KINDS.has(kind), items }] : [];
    });
    return groups.length > 0 ? [{ harness, groups }] : [];
  });
}

export function activeEntryCount(groups: readonly TrustHarnessGroup[]): number {
  return groups.reduce((sum, { groups: own }) => sum + own.reduce((n, group) => n + (group.active ? group.items.length : 0), 0), 0);
}
