/**
 * Lightweight monotonic ordering fence shared between `snapshotRefresher` and persona sync
 * controllers so snapshots fetched BEFORE a local write ACK can be distinguished reliably from
 * snapshots fetched AFTER that ACK (e.g. a genuine cross-device deletion).
 */
let syncOrderSeq = 0;
const snapshotFetchSeq = new WeakMap<object, number>();

export function nextSnapshotOrderSeq(): number {
  syncOrderSeq += 1;
  return syncOrderSeq;
}

export function tagSnapshotFetchStartedSeq(target: object | null | undefined, seq: number): void {
  if (target && typeof target === "object") {
    snapshotFetchSeq.set(target, seq);
  }
}

export function getSnapshotFetchStartedSeq(target: object | null | undefined): number | undefined {
  if (!target || typeof target !== "object") return undefined;
  return snapshotFetchSeq.get(target);
}
