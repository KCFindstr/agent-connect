/**
 * Persistent, DB-isolated, per-entry, cross-tab serialized synchronization controller for
 * SQLite-backed custom personas.
 *
 * Isolation, durability & concurrency guarantees:
 *   1. Every SQLite database is identified by its non-sensitive persisted `store_id` UUID
 *      (`scopeKey = "store:<storeId>"`). Different `ACR_DATA_DIR` paths on desktop and different
 *      databases served on the same Companion origin never share pending mutations, migration
 *      markers, or display caches.
 *   2. Legacy v1 unscoped pending entries (`tauri:local`, `companion:<origin>`) with unknown
 *      target database are NEVER auto-replayed against any database.
 *   3. Frozen pre-SQLite `acr.persona.v1` customs are bound strictly to the FIRST target database
 *      whose `claimedByScopeKey` claim is persisted and verified under cross-tab mutual exclusion.
 *      If claiming cannot be persisted (e.g. `QuotaExceededError`), automatic import pauses with an
 *      explicit `"storage"` error without marking migration complete, preventing cross-DB copying.
 *   4. Each pending mutation lives under its own Storage key
 *      (`acr.persona.sync.v2.pending/<scopeKey>/<encodedPersonaId>`). If `Storage.setItem` throws,
 *      the latest mutation is preserved in memory, an explicit `"storage"` error is reported, and
 *      any stale Storage entry is removed or shielded by `suppressedStaleOpIds` even across ACK
 *      until the exact matching stale key is cleaned, never touching newer writes from other tabs.
 *   5. Same-`(scopeKey, personaId)` mutations are serialized across tabs/contexts even on LAN HTTP
 *      where `navigator.locks` is unavailable, using a Storage-backed lease mutex (with heartbeat
 *      and owner-verified release) in addition to Web Locks API and an in-realm FIFO queue.
 */
import type { CustomPersona } from "@acr/shared-types";

import { getSnapshotFetchStartedSeq, nextSnapshotOrderSeq } from "../services/snapshotOrder";
import type { TransportMode } from "../services/types";
import { PERSONA_LIMITS, parseCustomPersona, parsePersonaData } from "./personaModel";
import type { Persona } from "./types";

export const PERSONA_SYNC_KEY_PREFIX = "acr.persona.sync.v2.";
export const PERSONA_SYNC_LEGACY_KEY = `${PERSONA_SYNC_KEY_PREFIX}legacy`;
export const PERSONA_DISPLAY_CACHE_PREFIX = "acr.persona.cache.v2.";
/** Legacy monolithic key from pre-DB-ID builds; read strictly for `legacyImportSource`, never replayed. */
export const LEGACY_PERSONA_SYNC_V1_KEY = "acr.persona.sync.v1";
const LEGACY_PERSONA_STORAGE_KEY = "acr.persona.v1";
const LEGACY_CLAIM_LOCK_SCOPE = "__legacy_claim__";
const LEGACY_CLAIM_LOCK_ID = "v2";

const STORE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const STORAGE_LOCK_LEASE_MS = 15_000;
const STORAGE_LOCK_RENEW_MS = 5_000;
const STORAGE_LOCK_POLL_MS = 15;

export interface StorageLike {
  readonly length: number;
  key: (index: number) => string | null;
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export interface PendingSaveMutation {
  readonly kind: "save";
  readonly persona: Persona;
  readonly opId: string;
  readonly opGen: number;
  /** Authoritative server revision observed when authored (`0` = creating new; `undefined` = unreliable legacy baseline). */
  readonly baseRevision?: number;
  readonly fromLegacyImport?: boolean;
  readonly failed?: boolean;
  readonly conflict?: boolean;
}

export interface PendingDeleteMutation {
  readonly kind: "delete";
  readonly opId: string;
  readonly opGen: number;
  readonly baseRevision?: number;
  readonly failed?: boolean;
  readonly conflict?: boolean;
}

export type PendingCustomMutation = PendingSaveMutation | PendingDeleteMutation;

export interface FrozenLegacyRecord {
  readonly schemaVersion: 2;
  readonly customs: readonly Persona[];
  /** First SQLite `scopeKey` that claimed automatic one-time legacy import; prevents copying across DBs. */
  readonly claimedByScopeKey: string | null;
}

export interface CustomPersonaSyncSnapshot {
  readonly schemaVersion: 2;
  readonly legacyImportSource: readonly Persona[];
  readonly legacyClaimedByScopeKey: string | null;
  readonly migratedScopes: Readonly<Record<string, true>>;
  readonly pendingByScope: Readonly<Record<string, Readonly<Record<string, PendingCustomMutation>>>>;
}

export interface CustomPersonaTransport {
  saveCustomPersona?: (persona: CustomPersona, expectedRevision?: number) => Promise<CustomPersona>;
  deleteCustomPersona?: (personaId: string, expectedRevision?: number) => Promise<boolean>;
}

export interface CustomPersonaSyncError {
  readonly kind: "save" | "delete" | "storage" | "conflict";
  readonly scopeKey: string;
  readonly personaId: string;
  readonly persona?: Persona;
  readonly error: unknown;
}

export interface EnqueueSaveOptions {
  /** Database scopeKey frozen when the user opened the edit draft. */
  readonly expectedScopeKey?: string;
  /**
   * Authoritative revision frozen when the user opened the edit draft:
   * - `0`: creating a new persona
   * - `>= 1`: editing an existing persona at that server revision
   * - `null`: baseline was UNKNOWN when the draft was opened (e.g. opened from cache before first snapshot);
   *   MUST NOT silently fall back to capturing the latest server revision at save time!
   * - `undefined`: caller did not track a frozen baseline (captures current known revision).
   */
  readonly baseRevision?: number | null;
  /** Explicitly resolve a conflict by rebasing onto the current authoritative server revision. */
  readonly forceOverwrite?: boolean;
}

export interface EnqueueDeleteOptions {
  /** Database scopeKey frozen when the user initiated the delete. */
  readonly expectedScopeKey?: string;
  /** Authoritative revision frozen when the delete was initiated (`null` = unknown baseline). */
  readonly baseRevision?: number | null;
}

export interface CustomPersonaConflictInfo {
  readonly scopeKey: string;
  readonly personaId: string;
  readonly kind: "save" | "delete";
  readonly localDraft?: Persona;
  readonly serverPersona: Persona | null;
  readonly serverRevision: number | null;
  readonly baseRevision?: number;
}

export function toWireCustomPersona(persona: Persona): CustomPersona {
  return {
    schemaVersion: 1,
    id: persona.id,
    family: persona.family,
    builtIn: false,
    name: persona.name,
    archetype: persona.archetype,
    selfName: persona.selfName,
    userTitle: persona.userTitle,
    voice: persona.voice,
    accent: persona.accent,
    lines: persona.lines,
  };
}

/**
 * Resolves a DB-isolated scope key strictly from the SQLite-persisted non-sensitive `storeId`.
 * Returns `null` for demo sandboxes or when the backing database cannot be uniquely identified,
 * preventing cross-database pending replay.
 */
export function resolveCustomPersonaScopeKey(
  transportMode: TransportMode,
  storeId: string | null | undefined,
): string | null {
  if (transportMode === "demo") return null;
  if (typeof storeId !== "string") return null;
  const trimmed = storeId.trim();
  if (!STORE_ID_PATTERN.test(trimmed)) return null;
  return `store:${trimmed}`;
}

export function personaDisplayCacheKey(scopeKey: string): string {
  return `${PERSONA_DISPLAY_CACHE_PREFIX}${scopeKey}`;
}

export function personaMigratedKey(scopeKey: string): string {
  return `${PERSONA_SYNC_KEY_PREFIX}migrated/${scopeKey}`;
}

export function personaPendingPrefix(scopeKey: string): string {
  return `${PERSONA_SYNC_KEY_PREFIX}pending/${scopeKey}/`;
}

export function personaPendingKey(scopeKey: string, personaId: string): string {
  return `${personaPendingPrefix(scopeKey)}${encodeURIComponent(personaId)}`;
}

function personaLockKey(scopeKey: string, personaId: string): string {
  return `${PERSONA_SYNC_KEY_PREFIX}lock/${scopeKey}/${encodeURIComponent(personaId)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function createInMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    get length(): number {
      return map.size;
    },
    key(index: number): string | null {
      return [...map.keys()][index] ?? null;
    },
    getItem(key: string): string | null {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
    },
    removeItem(key: string): void {
      map.delete(key);
    },
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
  });
}

interface StorageLeaseRecord {
  readonly owner: string;
  readonly expiresAt: number;
}

function parseStorageLease(raw: string | null): StorageLeaseRecord | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed) &&
      typeof parsed.owner === "string" &&
      parsed.owner.length > 0 &&
      typeof parsed.expiresAt === "number" &&
      Number.isFinite(parsed.expiresAt)
    ) {
      return { owner: parsed.owner, expiresAt: parsed.expiresAt };
    }
  } catch {
    return null;
  }
  return null;
}

let storageLockSeq = 0;

/**
 * Storage-backed cross-context / cross-tab lease mutex.
 * Works across independent JS realms and LAN HTTP origins where `navigator.locks` is unavailable,
 * because lock state is stored directly in the shared Storage backing store under
 * `acr.persona.sync.v2.lock/<scopeKey>/<id>`.
 *
 * - Fast path: when unlocked, writes lease synchronously and enters `fn` with zero extra microtask delay.
 * - Contended path: polls until the active holder releases or its lease expires.
 * - Storage full path (`setItem` throws): falls back without hanging so online sync still proceeds.
 */
async function withStorageLeaseLock<T>(
  storage: StorageLike,
  storageKey: string,
  ownerPrefix: string,
  fn: () => Promise<T>,
): Promise<T> {
  storageLockSeq += 1;
  const token = `${ownerPrefix}:${storageLockSeq}:${Math.random().toString(36).slice(2, 8)}`;
  let acquired = false;

  for (;;) {
    const now = Date.now();
    const existing = parseStorageLease(safeGetItem(storage, storageKey));
    if (existing !== null && existing.owner !== token && existing.expiresAt > now) {
      await sleepMs(STORAGE_LOCK_POLL_MS);
      continue;
    }
    const write = trySetItem(
      storage,
      storageKey,
      JSON.stringify({ owner: token, expiresAt: now + STORAGE_LOCK_LEASE_MS }),
    );
    if (!write.ok) {
      // Storage full/blocked: fall through to in-realm / Web Locks serialization without deadlocking.
      break;
    }
    const verified = parseStorageLease(safeGetItem(storage, storageKey));
    if (verified?.owner === token) {
      acquired = true;
      break;
    }
    await sleepMs(STORAGE_LOCK_POLL_MS);
  }

  let heartbeat: ReturnType<typeof setInterval> | null = null;
  if (acquired) {
    heartbeat = setInterval(() => {
      const current = parseStorageLease(safeGetItem(storage, storageKey));
      if (current?.owner !== token) return;
      trySetItem(
        storage,
        storageKey,
        JSON.stringify({ owner: token, expiresAt: Date.now() + STORAGE_LOCK_LEASE_MS }),
      );
    }, STORAGE_LOCK_RENEW_MS);
    if (
      typeof heartbeat === "object" &&
      heartbeat !== null &&
      "unref" in heartbeat &&
      typeof (heartbeat as { unref?: () => void }).unref === "function"
    ) {
      (heartbeat as { unref: () => void }).unref();
    }
  }

  try {
    return await fn();
  } finally {
    if (heartbeat !== null) clearInterval(heartbeat);
    if (acquired) {
      const current = parseStorageLease(safeGetItem(storage, storageKey));
      if (current?.owner === token) {
        safeRemoveItem(storage, storageKey);
      }
    }
  }
}

/**
 * Layered cross-tab / cross-context mutex for one `(scopeKey, id)` key:
 *   1. In-realm FIFO queue per `StorageLike` object (zero polling delay within one JS context).
 *   2. Browser Web Locks API (`navigator.locks`) when available on secure contexts.
 *   3. Storage-backed lease mutex (`withStorageLeaseLock`) so separate JS contexts and LAN HTTP
 *      tabs without `navigator.locks` are ALSO strictly serialized!
 */
const sharedStorageLocks = new WeakMap<StorageLike, Map<string, Promise<void>>>();

async function withCrossTabLock<T>(
  storage: StorageLike,
  scopeKey: string,
  id: string,
  ownerPrefix: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lockKey = `${scopeKey}/${id}`;
  const storageKey = personaLockKey(scopeKey, id);
  let perStorage = sharedStorageLocks.get(storage);
  if (!perStorage) {
    perStorage = new Map<string, Promise<void>>();
    sharedStorageLocks.set(storage, perStorage);
  }

  const runLayered = async (): Promise<T> => {
    const winStorage = defaultStorage();
    const webLocks =
      winStorage !== null &&
      storage === winStorage &&
      typeof navigator !== "undefined" &&
      "locks" in navigator
        ? (navigator as Navigator & {
            locks?: { request: <R>(name: string, cb: () => Promise<R>) => Promise<R> };
          }).locks
        : undefined;
    if (webLocks && typeof webLocks.request === "function") {
      return webLocks.request(`acr.persona.sync:${lockKey}`, () =>
        withStorageLeaseLock(storage, storageKey, ownerPrefix, fn),
      );
    }
    return withStorageLeaseLock(storage, storageKey, ownerPrefix, fn);
  };

  const prev = perStorage.get(lockKey);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev ? prev.then(() => current) : current;
  perStorage.set(lockKey, chained);

  if (prev) {
    await prev;
  }
  try {
    return await runLayered();
  } finally {
    release();
    if (perStorage.get(lockKey) === chained) {
      perStorage.delete(lockKey);
    }
  }
}

function storageKeys(storage: StorageLike): string[] {
  const keys: string[] = [];
  try {
    const len = storage.length;
    for (let i = 0; i < len; i += 1) {
      const k = storage.key(i);
      if (typeof k === "string") keys.push(k);
    }
  } catch {
    return keys;
  }
  return keys;
}

function safeGetItem(storage: StorageLike, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function trySetItem(storage: StorageLike, key: string, value: string): { ok: true } | { ok: false; error: unknown } {
  try {
    storage.setItem(key, value);
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

function safeRemoveItem(storage: StorageLike, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // Storage blocked: ignore; caller re-reads storage to detect stuck keys.
  }
}

function parseLegacyList(raw: unknown): Persona[] {
  const legacy = new Map<string, Persona>();
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const persona = parseCustomPersona(entry);
      if (persona && legacy.size < PERSONA_LIMITS.customs) legacy.set(persona.id, persona);
    }
  }
  return [...legacy.values()];
}

function parseBaseRevision(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function makeRevisionConflictError(message: string): Error & { code: "REVISION_CONFLICT" } {
  const err = new Error(message) as Error & { code: "REVISION_CONFLICT" };
  err.name = "RevisionConflictError";
  err.code = "REVISION_CONFLICT";
  return err;
}

function isConflictError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === "REVISION_CONFLICT" || code === "CONFLICT") return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return msg.includes("REVISION_CONFLICT");
}

function parsePendingEntry(personaId: string, raw: string | null): PendingCustomMutation | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 2) return null;
  const opId = typeof parsed.opId === "string" && parsed.opId.trim().length > 0 ? parsed.opId.trim() : null;
  if (!opId) return null;
  const opGen = typeof parsed.opGen === "number" && Number.isInteger(parsed.opGen) && parsed.opGen > 0
    ? parsed.opGen
    : 1;
  const baseRevision = parseBaseRevision(parsed.baseRevision);
  const failed = parsed.failed === true;
  const conflict = parsed.conflict === true;
  if (parsed.kind === "delete") {
    return {
      kind: "delete",
      opId,
      opGen,
      ...(baseRevision !== undefined ? { baseRevision } : {}),
      ...(failed ? { failed: true } : {}),
      ...(conflict ? { conflict: true } : {}),
    };
  }
  if (parsed.kind === "save") {
    const persona = parseCustomPersona(parsed.persona);
    if (persona && persona.id === personaId) {
      const fromLegacyImport = parsed.fromLegacyImport === true;
      return {
        kind: "save",
        persona,
        opId,
        opGen,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        ...(fromLegacyImport ? { fromLegacyImport: true } : {}),
        ...(failed ? { failed: true } : {}),
        ...(conflict ? { conflict: true } : {}),
      };
    }
  }
  return null;
}

export function readLegacyImportRecord(storage: StorageLike | null): FrozenLegacyRecord {
  if (!storage) return { schemaVersion: 2, customs: [], claimedByScopeKey: null };
  const rawV2 = safeGetItem(storage, PERSONA_SYNC_LEGACY_KEY);
  if (rawV2 !== null) {
    try {
      const parsed: unknown = JSON.parse(rawV2);
      if (isRecord(parsed) && parsed.schemaVersion === 2) {
        const claimedByScopeKey =
          typeof parsed.claimedByScopeKey === "string" && parsed.claimedByScopeKey.trim().length > 0
            ? parsed.claimedByScopeKey.trim()
            : null;
        return {
          schemaVersion: 2,
          customs: parseLegacyList(parsed.customs),
          claimedByScopeKey,
        };
      }
    } catch {
      return { schemaVersion: 2, customs: [], claimedByScopeKey: null };
    }
  }

  let frozen: Persona[] = [];
  const rawV1 = safeGetItem(storage, LEGACY_PERSONA_SYNC_V1_KEY);
  if (rawV1 !== null) {
    try {
      const parsedV1: unknown = JSON.parse(rawV1);
      if (isRecord(parsedV1) && parsedV1.schemaVersion === 1) {
        frozen = parseLegacyList(parsedV1.legacyImportSource);
      }
    } catch {
      frozen = [];
    }
  } else {
    frozen = [...parsePersonaData(safeGetItem(storage, LEGACY_PERSONA_STORAGE_KEY)).customs];
  }

  const record: FrozenLegacyRecord = {
    schemaVersion: 2,
    customs: frozen,
    claimedByScopeKey: null,
  };
  trySetItem(storage, PERSONA_SYNC_LEGACY_KEY, JSON.stringify(record));
  return record;
}

/**
 * Ensures the one-time frozen pre-SQLite `legacyImportSource` is persisted under
 * `PERSONA_SYNC_LEGACY_KEY`. If a v1 sync record exists, ONLY its `legacyImportSource` is
 * carried forward; any v1 unscoped `pendingByScope` entries (`tauri:local`, `companion:<origin>`)
 * whose target database cannot be identified are intentionally NEVER imported or replayed.
 */
export function ensureLegacyImportSourceFrozen(storage: StorageLike | null): readonly Persona[] {
  return readLegacyImportRecord(storage).customs;
}

export function isScopeMigrated(storage: StorageLike, scopeKey: string): boolean {
  return safeGetItem(storage, personaMigratedKey(scopeKey)) === "1";
}

export function readPendingEntry(
  storage: StorageLike,
  scopeKey: string,
  personaId: string,
): PendingCustomMutation | null {
  return parsePendingEntry(personaId, safeGetItem(storage, personaPendingKey(scopeKey, personaId)));
}

export function listPendingForScope(
  storage: StorageLike,
  scopeKey: string,
): Readonly<Record<string, PendingCustomMutation>> | undefined {
  const prefix = personaPendingPrefix(scopeKey);
  const out: Record<string, PendingCustomMutation> = Object.create(null) as Record<
    string,
    PendingCustomMutation
  >;
  let count = 0;
  for (const key of storageKeys(storage)) {
    if (!key.startsWith(prefix)) continue;
    let personaId: string;
    try {
      personaId = decodeURIComponent(key.slice(prefix.length));
    } catch {
      continue;
    }
    if (!personaId) continue;
    const entry = parsePendingEntry(personaId, safeGetItem(storage, key));
    if (entry && count < PERSONA_LIMITS.customs * 2) {
      out[personaId] = entry;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

export function readSyncSnapshot(storage: StorageLike): CustomPersonaSyncSnapshot {
  const legacyRecord = readLegacyImportRecord(storage);
  const migratedPrefix = `${PERSONA_SYNC_KEY_PREFIX}migrated/`;
  const pendingPrefix = `${PERSONA_SYNC_KEY_PREFIX}pending/`;
  const migratedScopes: Record<string, true> = Object.create(null) as Record<string, true>;
  const pendingByScope: Record<string, Record<string, PendingCustomMutation>> = Object.create(null) as Record<
    string,
    Record<string, PendingCustomMutation>
  >;

  for (const key of storageKeys(storage)) {
    if (key.startsWith(migratedPrefix)) {
      const scopeKey = key.slice(migratedPrefix.length);
      if (scopeKey && safeGetItem(storage, key) === "1") {
        migratedScopes[scopeKey] = true;
      }
    } else if (key.startsWith(pendingPrefix)) {
      const rest = key.slice(pendingPrefix.length);
      const slash = rest.indexOf("/");
      if (slash <= 0) continue;
      const scopeKey = rest.slice(0, slash);
      let personaId: string;
      try {
        personaId = decodeURIComponent(rest.slice(slash + 1));
      } catch {
        continue;
      }
      if (!personaId) continue;
      const entry = parsePendingEntry(personaId, safeGetItem(storage, key));
      if (!entry) continue;
      if (!Object.hasOwn(pendingByScope, scopeKey)) {
        pendingByScope[scopeKey] = Object.create(null) as Record<string, PendingCustomMutation>;
      }
      pendingByScope[scopeKey]![personaId] = entry;
    }
  }

  return {
    schemaVersion: 2,
    legacyImportSource: legacyRecord.customs,
    legacyClaimedByScopeKey: legacyRecord.claimedByScopeKey,
    migratedScopes,
    pendingByScope,
  };
}

/**
 * Overlay non-conflicted scope-isolated pending local mutations on top of authoritative server
 * custom personas. Failed offline saves remain visible until synced and pending deletes stay hidden.
 * Conflicted mutations do NOT mask the authoritative server version so users can inspect the
 * server version first and decide whether to reload, overwrite, or save a copy.
 */
export function reconcileCustomPersonas(
  serverCustoms: readonly Persona[],
  pendingForScope: Readonly<Record<string, PendingCustomMutation>> | undefined,
): Persona[] {
  const merged = new Map<string, Persona>();
  for (const item of serverCustoms) {
    const pending = pendingForScope && Object.hasOwn(pendingForScope, item.id)
      ? pendingForScope[item.id]
      : undefined;
    if (pending && !pending.conflict) {
      if (pending.kind === "delete") continue;
      merged.set(item.id, pending.persona);
      continue;
    }
    merged.set(item.id, item);
  }
  if (pendingForScope) {
    for (const [id, pending] of Object.entries(pendingForScope)) {
      if (pending.kind === "save" && !pending.conflict && !merged.has(id) && merged.size < PERSONA_LIMITS.customs) {
        merged.set(id, pending.persona);
      }
    }
  }
  return [...merged.values()].slice(0, PERSONA_LIMITS.customs);
}

function generateInstanceId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID().slice(0, 12);
    }
  } catch {
    // Fall through to Math.random fallback.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface CustomPersonaSyncControllerOptions {
  storage?: StorageLike | null;
  instanceId?: string;
  onError?: (err: CustomPersonaSyncError) => void;
  onStateChange?: (state: CustomPersonaSyncSnapshot) => void;
}

interface ActiveContext {
  readonly scopeKey: string;
  readonly client: CustomPersonaTransport;
  readonly canStore: boolean;
  readonly isConnected: boolean;
}

interface MemoryPendingFallback {
  readonly scopeKey: string;
  readonly personaId: string;
  readonly mutation: PendingCustomMutation;
  /** Old `opId` that remained in Storage if `setItem` threw and `removeItem` couldn't clear it. */
  readonly supersededStorageOpId: string | null;
}

/**
 * Monotonic per-(scopeKey, personaId) server high-water mark so runtime patches (which copy the
 * outer `CampusSnapshot` while keeping the same `customPersonas` array reference), in-flight
 * snapshots started BEFORE a local write ACK, and out-of-order lower-revision snapshots can never
 * drop fresh ACKs, resurrect explicitly deleted personas, or revert v2 -> v1.
 */
interface AcceptedServerEntry {
  readonly revision: number;
  /** `null` represents an EXPLICIT local delete ACK tombstone (never written merely from snapshot omission). */
  readonly persona: Persona | null;
  /** `customPersonas` array reference observed when this entry was locally ACKed (null once observed in a fresh snapshot). */
  readonly ackedUnderCustomsRef: object | null;
  /** Monotonic order seq captured when this entry was locally ACKed (null if observed from a snapshot). */
  readonly ackedAtSeq: number | null;
  /** True while this entry originates from a local ACK not yet reflected in a post-ACK server snapshot. */
  readonly awaitingFreshSnapshot: boolean;
}

/**
 * DB-isolated, per-entry persisted, cross-tab/LAN-HTTP serialized sync controller for custom personas.
 */
export class CustomPersonaSyncController {
  private readonly storage: StorageLike;
  private readonly instanceId: string;
  private readonly onError?: (err: CustomPersonaSyncError) => void;
  private readonly onStateChange?: (state: CustomPersonaSyncSnapshot) => void;
  private nextOpGen = 0;
  private activeContext: ActiveContext | null = null;
  private readonly runningKeys = new Set<string>();
  private readonly pendingRetryKeys = new Set<string>();
  private readonly activeChains = new Map<string, Promise<void>>();
  private readonly memoryPending = new Map<string, MemoryPendingFallback>();
  /**
   * Tombstone shield for a stale Storage `opId` that was already superseded and ACKed while
   * `Storage.removeItem` was blocked. Shields and lazily removes ONLY that exact stale `opId`
   * once Storage recovers, and yields immediately if another tab writes a newer `opId`.
   */
  private readonly suppressedStaleOpIds = new Map<string, string>();
  private readonly memoryMigratedScopes = new Set<string>();
  private readonly scopesWithSnapshot = new Set<string>();
  private readonly serverRevisions = new Map<string, Map<string, number>>();
  private readonly serverPersonasByScope = new Map<string, Map<string, Persona>>();
  private readonly acceptedServerState = new Map<string, Map<string, AcceptedServerEntry>>();
  private readonly lastCustomsRefByScope = new Map<string, object | null>();
  private readonly confirmedLegacyIdsByScope = new Map<string, Set<string>>();
  private lastRetriedToken: string | null = null;

  constructor(options: CustomPersonaSyncControllerOptions = {}) {
    const resolvedStorage = options.storage !== undefined ? options.storage : defaultStorage();
    this.storage = resolvedStorage ?? createInMemoryStorage();
    this.instanceId = options.instanceId?.trim() || generateInstanceId();
    this.onError = options.onError;
    this.onStateChange = options.onStateChange;
    readLegacyImportRecord(this.storage);
  }

  private resolveEntry(scopeKey: string, personaId: string): PendingCustomMutation | null {
    const key = personaPendingKey(scopeKey, personaId);
    const mem = this.memoryPending.get(key);
    let stored = readPendingEntry(this.storage, scopeKey, personaId);

    const suppressedOpId = this.suppressedStaleOpIds.get(key);
    if (suppressedOpId !== undefined) {
      if (stored === null) {
        this.suppressedStaleOpIds.delete(key);
      } else if (stored.opId === suppressedOpId) {
        // Stale entry we already ACKed/superseded: lazily retry removing ONLY this exact opId.
        safeRemoveItem(this.storage, key);
        const afterRemove = readPendingEntry(this.storage, scopeKey, personaId);
        if (afterRemove === null) {
          this.suppressedStaleOpIds.delete(key);
        }
        stored = null;
      } else {
        // Another tab wrote a brand-new opId into Storage: drop tombstone and honor the new entry.
        this.suppressedStaleOpIds.delete(key);
      }
    }

    if (!mem) return stored;
    if (stored === null) return mem.mutation;
    if (stored.opId === mem.mutation.opId || stored.opId === mem.supersededStorageOpId) {
      return mem.mutation;
    }
    this.memoryPending.delete(key);
    return stored;
  }

  getState(): CustomPersonaSyncSnapshot {
    const base = readSyncSnapshot(this.storage);
    const migratedScopes: Record<string, true> = Object.assign(
      Object.create(null) as Record<string, true>,
      base.migratedScopes,
    );
    for (const scopeKey of this.memoryMigratedScopes) migratedScopes[scopeKey] = true;

    const pendingByScope: Record<string, Record<string, PendingCustomMutation>> = Object.create(null) as Record<
      string,
      Record<string, PendingCustomMutation>
    >;
    const allScopes = new Set<string>([
      ...Object.keys(base.pendingByScope),
      ...[...this.memoryPending.values()].map((m) => m.scopeKey),
    ]);
    for (const scopeKey of allScopes) {
      const resolvedScope = this.getPendingForScope(scopeKey);
      if (resolvedScope) {
        pendingByScope[scopeKey] = Object.assign(
          Object.create(null) as Record<string, PendingCustomMutation>,
          resolvedScope,
        );
      }
    }

    return {
      schemaVersion: 2,
      legacyImportSource: base.legacyImportSource,
      legacyClaimedByScopeKey: base.legacyClaimedByScopeKey,
      migratedScopes,
      pendingByScope,
    };
  }

  getPendingForScope(scopeKey: string): Readonly<Record<string, PendingCustomMutation>> | undefined {
    const stored = listPendingForScope(this.storage, scopeKey);
    const candidateIds = new Set<string>(stored ? Object.keys(stored) : []);
    for (const mem of this.memoryPending.values()) {
      if (mem.scopeKey === scopeKey) candidateIds.add(mem.personaId);
    }
    const out: Record<string, PendingCustomMutation> = Object.create(null) as Record<
      string,
      PendingCustomMutation
    >;
    for (const personaId of candidateIds) {
      const resolved = this.resolveEntry(scopeKey, personaId);
      if (resolved) out[personaId] = resolved;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  hasPendingDelete(scopeKey: string, personaId: string): boolean {
    return this.resolveEntry(scopeKey, personaId)?.kind === "delete";
  }

  setActiveContext(context: ActiveContext | null): void {
    this.activeContext = context;
  }

  private allocateMutationMeta(): { opId: string; opGen: number } {
    this.nextOpGen += 1;
    const opGen = this.nextOpGen;
    return { opId: `${this.instanceId}:${opGen}`, opGen };
  }

  private isOwnedOpId(opId: string): boolean {
    return opId.startsWith(`${this.instanceId}:`);
  }

  private writePending(
    scopeKey: string,
    personaId: string,
    mutation: PendingCustomMutation | null,
    notifyStorageFailure = true,
  ): void {
    const key = personaPendingKey(scopeKey, personaId);
    const prevStorage = readPendingEntry(this.storage, scopeKey, personaId);
    const prevMem = this.memoryPending.get(key);

    if (mutation === null) {
      const staleCandidates = new Set<string>();
      if (prevMem?.supersededStorageOpId) staleCandidates.add(prevMem.supersededStorageOpId);
      if (prevMem?.mutation.opId) staleCandidates.add(prevMem.mutation.opId);
      if (prevStorage && (prevMem === undefined || prevStorage.opId === prevMem.mutation.opId || prevStorage.opId === prevMem.supersededStorageOpId)) {
        staleCandidates.add(prevStorage.opId);
      }

      this.memoryPending.delete(key);
      safeRemoveItem(this.storage, key);
      const remaining = readPendingEntry(this.storage, scopeKey, personaId);
      if (remaining !== null && staleCandidates.has(remaining.opId)) {
        // `removeItem` could not clear the old Storage key: keep a targeted tombstone shield so
        // the old opId can never resurrect or overwrite newer server state after ACK.
        this.suppressedStaleOpIds.set(key, remaining.opId);
      } else {
        this.suppressedStaleOpIds.delete(key);
      }
      this.onStateChange?.(this.getState());
      return;
    }

    const persisted = trySetItem(
      this.storage,
      key,
      JSON.stringify({
        schemaVersion: 2,
        ...mutation,
      }),
    );

    if (persisted.ok) {
      this.memoryPending.delete(key);
      this.suppressedStaleOpIds.delete(key);
    } else {
      const sameOpInStorage =
        prevStorage !== null &&
        prevStorage.opId === mutation.opId &&
        prevStorage.kind === mutation.kind &&
        (mutation.kind === "delete" ||
          (prevStorage.kind === "save" && JSON.stringify(prevStorage.persona) === JSON.stringify(mutation.persona)));
      if (sameOpInStorage) {
        // Metadata-only update on the SAME opId & payload (e.g. appending `failed: true` or `conflict: true`):
        // preserve the existing durable Storage entry so restart/recovery never loses the last durable copy!
        this.memoryPending.set(key, {
          scopeKey,
          personaId,
          mutation,
          supersededStorageOpId: null,
        });
      } else {
        const supersededStorageOpId = prevStorage?.opId ?? prevMem?.supersededStorageOpId ?? null;
        safeRemoveItem(this.storage, key);
        this.memoryPending.set(key, {
          scopeKey,
          personaId,
          mutation,
          supersededStorageOpId,
        });
      }
      if (notifyStorageFailure) {
        this.onError?.({
          kind: "storage",
          scopeKey,
          personaId,
          ...(mutation.kind === "save" ? { persona: mutation.persona } : {}),
          error: persisted.error,
        });
      }
    }
    this.onStateChange?.(this.getState());
  }

  private recordServerRevision(scopeKey: string, personaId: string, revision: number, persona?: Persona): void {
    let revMap = this.serverRevisions.get(scopeKey);
    if (!revMap) {
      revMap = new Map<string, number>();
      this.serverRevisions.set(scopeKey, revMap);
    }
    revMap.set(personaId, revision);
    if (persona) {
      let personaMap = this.serverPersonasByScope.get(scopeKey);
      if (!personaMap) {
        personaMap = new Map<string, Persona>();
        this.serverPersonasByScope.set(scopeKey, personaMap);
      }
      personaMap.set(personaId, persona);
    }
  }

  private clearServerRevision(scopeKey: string, personaId: string): void {
    this.serverRevisions.get(scopeKey)?.delete(personaId);
    this.serverPersonasByScope.get(scopeKey)?.delete(personaId);
  }

  private getAcceptedMap(scopeKey: string): Map<string, AcceptedServerEntry> {
    let map = this.acceptedServerState.get(scopeKey);
    if (!map) {
      map = new Map<string, AcceptedServerEntry>();
      this.acceptedServerState.set(scopeKey, map);
    }
    return map;
  }

  private recordAcceptedSaveAck(scopeKey: string, personaId: string, persona: Persona, revision: number): void {
    const map = this.getAcceptedMap(scopeKey);
    const prev = map.get(personaId);
    if (prev && prev.persona === null) return;
    if (prev && prev.revision > revision) return;
    map.set(personaId, {
      revision,
      persona,
      ackedUnderCustomsRef: this.lastCustomsRefByScope.get(scopeKey) ?? null,
      ackedAtSeq: nextSnapshotOrderSeq(),
      awaitingFreshSnapshot: true,
    });
  }

  private recordAcceptedDeleteAck(scopeKey: string, personaId: string, expectedRevision: number): void {
    const map = this.getAcceptedMap(scopeKey);
    const prev = map.get(personaId);
    const tombRev = Math.max(prev?.revision ?? 0, expectedRevision) + 1;
    map.set(personaId, {
      revision: tombRev,
      persona: null,
      ackedUnderCustomsRef: this.lastCustomsRefByScope.get(scopeKey) ?? null,
      ackedAtSeq: nextSnapshotOrderSeq(),
      awaitingFreshSnapshot: true,
    });
  }

  /**
   * Monotonically merges a server `customPersonas` snapshot with the per-ID accepted high-water
   * mark so:
   * 1. Runtime patches reusing the same `customPersonas` array reference NEVER consume fresh ACKs.
   * 2. In-flight snapshots started BEFORE a local create/save ACK (`snapshotFetchSeq < ackedAtSeq`)
   *    NEVER misclassify the freshly created persona as deleted.
   * 3. Out-of-order lower-revision snapshots NEVER revert v2 back to v1 (even after v2 was already
   *    observed in an earlier snapshot).
   * 4. Explicit local delete ACKs remain permanently tombstoned against stale snapshots, whereas
   *    omission in a fresh post-ACK snapshot hides the persona immediately WITHOUT creating a
   *    permanent tombstone that could suppress later valid `[v1]` / `[v2]` snapshots.
   */
  private mergeSnapshotWithAcceptedState(
    scopeKey: string,
    snapshotCustoms: readonly Persona[],
    snapshotRevisions: Readonly<Record<string, number>> | undefined,
    mode: "authoritative_snapshot" | "cached_snapshot",
    customsRef?: object,
    snapshotFetchSeq?: number,
  ): { customs: Persona[]; revMap: Map<string, number>; personaMap: Map<string, Persona> } {
    const acceptedMap = this.getAcceptedMap(scopeKey);
    const revMap = new Map<string, number>();
    const personaMap = new Map<string, Persona>();
    const orderedIds: string[] = [];
    const rawSnapshotIds = new Set<string>();

    for (const item of snapshotCustoms) {
      rawSnapshotIds.add(item.id);
      const explicitRev =
        snapshotRevisions && Object.hasOwn(snapshotRevisions, item.id)
          ? snapshotRevisions[item.id]
          : (item as Persona & { revision?: unknown }).revision;
      const snapRev =
        typeof explicitRev === "number" && Number.isSafeInteger(explicitRev) && explicitRev >= 1
          ? explicitRev
          : 1;

      const hwm = acceptedMap.get(item.id);
      if (hwm?.persona === null) {
        // Explicit local delete ACK tombstone: never resurrect from a stale snapshot.
        continue;
      }
      if (hwm && hwm.persona !== null) {
        if (
          snapRev < hwm.revision ||
          (snapRev === hwm.revision &&
            (mode === "cached_snapshot" ||
              (customsRef !== undefined && hwm.ackedUnderCustomsRef === customsRef)))
        ) {
          // Snapshot lags behind or repeats the pre-ACK revision: keep the accepted body & revision in lockstep!
          revMap.set(item.id, hwm.revision);
          personaMap.set(item.id, hwm.persona);
          orderedIds.push(item.id);
          continue;
        }
      }

      if (mode === "authoritative_snapshot") {
        acceptedMap.set(item.id, {
          revision: snapRev,
          persona: item,
          ackedUnderCustomsRef: null,
          ackedAtSeq: null,
          awaitingFreshSnapshot: false,
        });
      }
      revMap.set(item.id, snapRev);
      personaMap.set(item.id, item);
      orderedIds.push(item.id);
    }

    for (const [id, hwm] of [...acceptedMap.entries()]) {
      // Distinguish "absent from the raw snapshot" vs "present in the raw snapshot and filtered out above"!
      if (rawSnapshotIds.has(id)) continue;

      const predatesAck =
        snapshotFetchSeq !== undefined &&
        hwm.ackedAtSeq !== null &&
        snapshotFetchSeq < hwm.ackedAtSeq;

      if (hwm.persona === null) {
        // Explicit local delete ACK AND genuinely absent from raw snapshot: keep permanent tombstone HWM,
        // only clearing `awaitingFreshSnapshot` once a post-ACK fresh `customPersonas` array confirms absence.
        if (
          mode === "authoritative_snapshot" &&
          hwm.awaitingFreshSnapshot &&
          !predatesAck &&
          !(customsRef !== undefined && hwm.ackedUnderCustomsRef === customsRef)
        ) {
          acceptedMap.set(id, {
            revision: hwm.revision,
            persona: null,
            ackedUnderCustomsRef: null,
            ackedAtSeq: null,
            awaitingFreshSnapshot: false,
          });
        }
        continue;
      }

      const sameUnchangedCustomsArray =
        mode === "cached_snapshot" ||
        (hwm.awaitingFreshSnapshot &&
          customsRef !== undefined &&
          hwm.ackedUnderCustomsRef === customsRef);
      if (sameUnchangedCustomsArray || (hwm.awaitingFreshSnapshot && predatesAck)) {
        // Cached snapshot, runtime patch reusing the same `customPersonas` array, OR an in-flight
        // snapshot request started BEFORE our create/save ACK: preserve the freshly ACKed persona!
        revMap.set(id, hwm.revision);
        personaMap.set(id, hwm.persona);
        orderedIds.push(id);
      } else if (mode === "authoritative_snapshot") {
        // Genuine post-ACK authoritative snapshot omits this ID (e.g. another device deleted it):
        // hide immediately by dropping the entry, WITHOUT writing a permanent tombstone so a later
        // valid `[v1]` / `[v2]` snapshot can never be permanently suppressed!
        acceptedMap.delete(id);
      }
    }

    const customs = orderedIds
      .map((id) => personaMap.get(id)!)
      .filter(Boolean)
      .slice(0, PERSONA_LIMITS.customs);
    return { customs, revMap, personaMap };
  }

  /**
   * Computes a consistent display list and matching authoritative revision map from the latest
   * known snapshot (for `onStateChange` and cross-tab `storage` handlers when a new Guild snapshot
   * has not arrived yet after a local ACK).
   */
  reconcileDisplayCustoms(
    scopeKey: string,
    snapshotCustoms: readonly Persona[],
    snapshotRevisions?: Readonly<Record<string, number>>,
  ): { customs: Persona[]; serverRevisions: Record<string, number> } {
    const merged = this.mergeSnapshotWithAcceptedState(
      scopeKey,
      snapshotCustoms,
      snapshotRevisions,
      "cached_snapshot",
    );
    const serverRevisions: Record<string, number> = Object.create(null) as Record<string, number>;
    for (const [id, rev] of merged.revMap.entries()) {
      serverRevisions[id] = rev;
    }
    const customs = reconcileCustomPersonas(merged.customs, this.getPendingForScope(scopeKey));
    return { customs, serverRevisions };
  }

  hasAuthoritativeSnapshot(scopeKey: string): boolean {
    return this.scopesWithSnapshot.has(scopeKey);
  }

  getServerRevisions(scopeKey: string): Record<string, number> {
    const out: Record<string, number> = Object.create(null) as Record<string, number>;
    const revMap = this.serverRevisions.get(scopeKey);
    if (revMap) {
      for (const [id, rev] of revMap.entries()) {
        out[id] = rev;
      }
    }
    return out;
  }

  getKnownBaseRevision(scopeKey: string, personaId: string): number | undefined {
    return this.captureBaseRevision(scopeKey, personaId);
  }

  getServerPersona(scopeKey: string, personaId: string): { persona: Persona; revision: number } | null {
    const persona = this.serverPersonasByScope.get(scopeKey)?.get(personaId);
    const revision = this.serverRevisions.get(scopeKey)?.get(personaId);
    if (!persona || revision === undefined) return null;
    return { persona, revision };
  }

  getConflictsForScope(scopeKey: string): Record<string, CustomPersonaConflictInfo> {
    const out: Record<string, CustomPersonaConflictInfo> = Object.create(null) as Record<
      string,
      CustomPersonaConflictInfo
    >;
    const pending = this.getPendingForScope(scopeKey);
    if (!pending) return out;
    for (const [personaId, entry] of Object.entries(pending)) {
      if (!entry.conflict) continue;
      const serverEntry = this.getServerPersona(scopeKey, personaId);
      out[personaId] = {
        scopeKey,
        personaId,
        kind: entry.kind,
        ...(entry.kind === "save" ? { localDraft: entry.persona } : {}),
        serverPersona: serverEntry?.persona ?? null,
        serverRevision: serverEntry?.revision ?? null,
        ...(entry.baseRevision !== undefined ? { baseRevision: entry.baseRevision } : {}),
      };
    }
    return out;
  }

  /** Explicitly discard a conflicted local draft/delete so the authoritative server version stands. */
  discardConflict(scopeKey: string, personaId: string): boolean {
    const current = this.resolveEntry(scopeKey, personaId);
    if (!current || !current.conflict) return false;
    this.writePending(scopeKey, personaId, null);
    return true;
  }

  private markLegacyIdConfirmed(scopeKey: string, personaId: string): void {
    let set = this.confirmedLegacyIdsByScope.get(scopeKey);
    if (!set) {
      set = new Set<string>();
      this.confirmedLegacyIdsByScope.set(scopeKey, set);
    }
    set.add(personaId);
  }

  private captureBaseRevision(scopeKey: string, personaId: string): number | undefined {
    const revMap = this.serverRevisions.get(scopeKey);
    const knownServerRev = revMap?.get(personaId);
    const existingPending = this.resolveEntry(scopeKey, personaId);
    if (
      existingPending &&
      !existingPending.conflict &&
      this.isOwnedOpId(existingPending.opId) &&
      existingPending.baseRevision !== undefined &&
      (knownServerRev === undefined || existingPending.baseRevision === knownServerRev)
    ) {
      return existingPending.baseRevision;
    }
    if (knownServerRev !== undefined) {
      return knownServerRev;
    }
    if (this.scopesWithSnapshot.has(scopeKey)) {
      return 0;
    }
    return undefined;
  }

  private isDurablyQueuedInStorage(scopeKey: string, personaId: string): boolean {
    const key = personaPendingKey(scopeKey, personaId);
    const stored = readPendingEntry(this.storage, scopeKey, personaId);
    if (!stored) return false;
    const suppressedOpId = this.suppressedStaleOpIds.get(key);
    if (suppressedOpId !== undefined && stored.opId === suppressedOpId) return false;
    const mem = this.memoryPending.get(key);
    if (mem && mem.supersededStorageOpId !== null && stored.opId === mem.supersededStorageOpId) return false;
    return true;
  }

  /**
   * Marks `scopeKey` migrated ONLY after every legacy persona is either confirmed on the server
   * or durably written into Storage `pending/<scopeKey>/<id>`, so a `QuotaExceededError` on
   * `pending/` plus a failed initial upload never strands unimported personas behind `migrated=1`.
   */
  private tryFinalizeLegacyMigration(scopeKey: string, recordOverride?: FrozenLegacyRecord): boolean {
    if (this.memoryMigratedScopes.has(scopeKey) || isScopeMigrated(this.storage, scopeKey)) {
      this.memoryMigratedScopes.add(scopeKey);
      return true;
    }
    const legacyRecord = recordOverride ?? readLegacyImportRecord(this.storage);
    if (legacyRecord.customs.length === 0) {
      this.memoryMigratedScopes.add(scopeKey);
      trySetItem(this.storage, personaMigratedKey(scopeKey), "1");
      return true;
    }
    if (legacyRecord.claimedByScopeKey !== scopeKey) {
      return false;
    }
    const confirmed = this.confirmedLegacyIdsByScope.get(scopeKey);
    let allConfirmedOnServer = true;
    for (const item of legacyRecord.customs) {
      const confirmedOnServer = confirmed?.has(item.id) ?? false;
      if (!confirmedOnServer) {
        allConfirmedOnServer = false;
        if (!this.isDurablyQueuedInStorage(scopeKey, item.id)) {
          return false;
        }
      }
    }
    const migratedWrite = trySetItem(this.storage, personaMigratedKey(scopeKey), "1");
    if (!migratedWrite.ok) {
      this.onError?.({
        kind: "storage",
        scopeKey,
        personaId: "__legacy_import__",
        error: migratedWrite.error,
      });
      if (allConfirmedOnServer) {
        this.memoryMigratedScopes.add(scopeKey);
      }
      return false;
    }
    if (isScopeMigrated(this.storage, scopeKey)) {
      this.memoryMigratedScopes.add(scopeKey);
      return true;
    }
    return false;
  }

  /** Record a user save mutation (persisted or in-memory fallback) and dispatch serially. */
  enqueueSave(scopeKey: string, persona: Persona, options?: EnqueueSaveOptions): Promise<void> {
    if (options?.expectedScopeKey !== undefined && options.expectedScopeKey !== scopeKey) {
      // Cross-DB mismatch: NEVER write into the active DB's pending queue or clobber its existing
      // pending entries! Surface an explicit conflict so the editor keeps the draft intact.
      const error = makeRevisionConflictError("Active database changed while editing this custom persona");
      this.onError?.({
        kind: "conflict",
        scopeKey: options.expectedScopeKey,
        personaId: persona.id,
        persona,
        error,
      });
      return Promise.resolve();
    }

    const { opId, opGen } = this.allocateMutationMeta();
    let baseRevision: number | undefined;
    if (options?.forceOverwrite === true) {
      const currentServerRev = this.serverRevisions.get(scopeKey)?.get(persona.id);
      if (currentServerRev !== undefined) {
        baseRevision = currentServerRev;
      } else if (this.scopesWithSnapshot.has(scopeKey)) {
        baseRevision = 0;
      }
    } else if (options?.baseRevision === null) {
      // Explicitly opened before any authoritative snapshot arrived (unknown baseline):
      // NEVER silently substitute the latest server revision that arrived while editing!
      baseRevision = undefined;
    } else if (options?.baseRevision !== undefined) {
      baseRevision = options.baseRevision;
    } else {
      baseRevision = this.captureBaseRevision(scopeKey, persona.id);
    }

    this.writePending(scopeKey, persona.id, {
      kind: "save",
      persona,
      opId,
      opGen,
      ...(baseRevision !== undefined ? { baseRevision } : {}),
    });
    return this.scheduleDispatch(scopeKey, persona.id, true);
  }

  /** Record a user delete mutation (persisted or in-memory fallback) and dispatch serially. */
  enqueueDelete(scopeKey: string, personaId: string, options?: EnqueueDeleteOptions): Promise<void> {
    if (options?.expectedScopeKey !== undefined && options.expectedScopeKey !== scopeKey) {
      // Cross-DB mismatch: NEVER touch or replace the active DB's pending queue!
      const error = makeRevisionConflictError("Active database changed before deleting this custom persona");
      this.onError?.({
        kind: "conflict",
        scopeKey: options.expectedScopeKey,
        personaId,
        error,
      });
      return Promise.resolve();
    }

    const { opId, opGen } = this.allocateMutationMeta();
    const baseRevision =
      options?.baseRevision === null
        ? undefined
        : options?.baseRevision !== undefined
          ? options.baseRevision
          : this.captureBaseRevision(scopeKey, personaId);
    this.writePending(scopeKey, personaId, {
      kind: "delete",
      opId,
      opGen,
      ...(baseRevision !== undefined ? { baseRevision } : {}),
    });
    return this.scheduleDispatch(scopeKey, personaId, true);
  }

  /**
   * Process an authoritative server snapshot for a DB-identified `scopeKey`:
   * 1. Monotonically merges the snapshot with newer locally-ACKed saves/deletes and records
   *    authoritative per-persona server revisions for optimistic concurrency checks.
   * 2. On the first authoritative snapshot for `scopeKey` (when `canStore`), attempts to claim
   *    frozen `legacyImportSource` under a cross-tab lock and verifies the persisted claim BEFORE
   *    enqueuing missing items; writes `migrated/<scopeKey>` ONLY once every missing item is
   *    durably persisted in Storage `pending/` or confirmed by the server.
   * 3. Retries non-conflicted persisted AND in-memory pending entries for THIS DB scope once per
   *    reconnect token (or immediately when the first authoritative snapshot arrives).
   * 4. Returns the reconciled custom persona list with live non-conflicted pending mutations overlaid.
   */
  applyAuthoritativeSnapshot(args: {
    scopeKey: string;
    serverCustoms: readonly Persona[];
    serverRevisions?: Readonly<Record<string, number>>;
    snapshotRef?: object;
    snapshotFetchSeq?: number;
    canStore: boolean;
    isConnected: boolean;
    retryToken: string;
  }): { customs: Persona[]; serverRevisions: Record<string, number>; dispatches: Promise<void>[] } {
    const { scopeKey, serverCustoms, serverRevisions, snapshotRef, snapshotFetchSeq, canStore, isConnected, retryToken } = args;
    const hadSnapshotBefore = this.scopesWithSnapshot.has(scopeKey);
    this.scopesWithSnapshot.add(scopeKey);
    const effectiveCustomsRef: object = snapshotRef ?? serverCustoms;
    this.lastCustomsRefByScope.set(scopeKey, effectiveCustomsRef);
    const resolvedFetchSeq = snapshotFetchSeq ?? getSnapshotFetchStartedSeq(effectiveCustomsRef);

    const merged = this.mergeSnapshotWithAcceptedState(
      scopeKey,
      serverCustoms,
      serverRevisions,
      "authoritative_snapshot",
      effectiveCustomsRef,
      resolvedFetchSeq,
    );
    const effectiveCustoms = merged.customs;
    const serverIds = new Set(effectiveCustoms.map((p) => p.id));
    this.serverRevisions.set(scopeKey, merged.revMap);
    this.serverPersonasByScope.set(scopeKey, merged.personaMap);
    for (const id of serverIds) {
      this.markLegacyIdConfirmed(scopeKey, id);
    }

    const newlyQueuedIds: string[] = [];
    const dispatches: Promise<void>[] = [];

    const alreadyMigrated =
      this.memoryMigratedScopes.has(scopeKey) || isScopeMigrated(this.storage, scopeKey);

    if (canStore && isConnected && !alreadyMigrated) {
      const legacyRecord = readLegacyImportRecord(this.storage);
      if (legacyRecord.customs.length === 0) {
        this.memoryMigratedScopes.add(scopeKey);
        trySetItem(this.storage, personaMigratedKey(scopeKey), "1");
        this.onStateChange?.(this.getState());
      } else if (legacyRecord.claimedByScopeKey !== null && legacyRecord.claimedByScopeKey !== scopeKey) {
        // Another database already persisted ownership of pre-SQLite legacy customs.
        this.memoryMigratedScopes.add(scopeKey);
        trySetItem(this.storage, personaMigratedKey(scopeKey), "1");
        this.onStateChange?.(this.getState());
      } else {
        const claimLockKey = personaLockKey(LEGACY_CLAIM_LOCK_SCOPE, LEGACY_CLAIM_LOCK_ID);
        const existingClaimLock = parseStorageLease(safeGetItem(this.storage, claimLockKey));
        const claimLockBusy = existingClaimLock !== null && existingClaimLock.expiresAt > Date.now();

        if (claimLockBusy) {
          // Another tab is mid-claim: defer to cross-tab lock asynchronously so both tabs never claim.
          const deferredClaim = withCrossTabLock(
            this.storage,
            LEGACY_CLAIM_LOCK_SCOPE,
            LEGACY_CLAIM_LOCK_ID,
            this.instanceId,
            async () => {
              const queued = this.tryClaimAndQueueLegacyLocked(scopeKey, serverIds);
              await Promise.all(queued.map((id) => this.scheduleDispatch(scopeKey, id, true)));
            },
          );
          dispatches.push(deferredClaim);
        } else {
          // Acquire brief synchronous claim lock, persist & verify `claimedByScopeKey`, then release.
          storageLockSeq += 1;
          const claimToken = `${this.instanceId}:claim:${storageLockSeq}`;
          const lockWrite = trySetItem(
            this.storage,
            claimLockKey,
            JSON.stringify({ owner: claimToken, expiresAt: Date.now() + STORAGE_LOCK_LEASE_MS }),
          );
          if (!lockWrite.ok) {
            // Storage cannot even persist a tiny lock/claim: pause import and surface explicit error!
            this.onError?.({
              kind: "storage",
              scopeKey,
              personaId: "__legacy_import__",
              error: lockWrite.error,
            });
          } else {
            try {
              const verifiedLock = parseStorageLease(safeGetItem(this.storage, claimLockKey));
              if (verifiedLock?.owner === claimToken) {
                newlyQueuedIds.push(...this.tryClaimAndQueueLegacyLocked(scopeKey, serverIds));
              }
            } finally {
              const current = parseStorageLease(safeGetItem(this.storage, claimLockKey));
              if (current?.owner === claimToken) {
                safeRemoveItem(this.storage, claimLockKey);
              }
            }
          }
        }
      }
    }

    if (canStore && isConnected) {
      const shouldRetryPending = !hadSnapshotBefore || this.lastRetriedToken !== retryToken;
      if (shouldRetryPending) this.lastRetriedToken = retryToken;

      const scopeMap = this.getPendingForScope(scopeKey);
      const idsToDispatch = new Set<string>(newlyQueuedIds);
      if (shouldRetryPending && scopeMap) {
        for (const [personaId, entry] of Object.entries(scopeMap)) {
          if (entry.conflict) continue;
          idsToDispatch.add(personaId);
        }
      }
      for (const personaId of idsToDispatch) {
        dispatches.push(this.scheduleDispatch(scopeKey, personaId, newlyQueuedIds.includes(personaId)));
      }
    }

    const customs = reconcileCustomPersonas(effectiveCustoms, this.getPendingForScope(scopeKey));
    const outRevisions: Record<string, number> = Object.create(null) as Record<string, number>;
    for (const [id, rev] of merged.revMap.entries()) {
      outRevisions[id] = rev;
    }
    return { customs, serverRevisions: outRevisions, dispatches };
  }

  /**
   * Caller MUST hold the `__legacy_claim__` lock.
   * Persists and read-back-verifies `claimedByScopeKey` BEFORE enqueuing any legacy persona, and
   * defers writing `migrated/<scopeKey>` until every missing persona is durably persisted in
   * Storage `pending/` or confirmed by the server.
   */
  private tryClaimAndQueueLegacyLocked(scopeKey: string, serverIds: ReadonlySet<string>): string[] {
    if (this.memoryMigratedScopes.has(scopeKey) || isScopeMigrated(this.storage, scopeKey)) {
      return [];
    }
    const legacyRecord = readLegacyImportRecord(this.storage);
    if (legacyRecord.customs.length === 0) {
      this.memoryMigratedScopes.add(scopeKey);
      trySetItem(this.storage, personaMigratedKey(scopeKey), "1");
      this.onStateChange?.(this.getState());
      return [];
    }
    if (legacyRecord.claimedByScopeKey !== null && legacyRecord.claimedByScopeKey !== scopeKey) {
      this.memoryMigratedScopes.add(scopeKey);
      trySetItem(this.storage, personaMigratedKey(scopeKey), "1");
      this.onStateChange?.(this.getState());
      return [];
    }

    let claimedRecord = legacyRecord;
    if (legacyRecord.claimedByScopeKey === null) {
      const updatedLegacy: FrozenLegacyRecord = {
        schemaVersion: 2,
        customs: legacyRecord.customs,
        claimedByScopeKey: scopeKey,
      };
      const claimWrite = trySetItem(
        this.storage,
        PERSONA_SYNC_LEGACY_KEY,
        JSON.stringify(updatedLegacy),
      );
      const verifiedClaim = claimWrite.ok
        ? readLegacyImportRecord(this.storage).claimedByScopeKey
        : null;
      if (!claimWrite.ok || verifiedClaim !== scopeKey) {
        this.onError?.({
          kind: "storage",
          scopeKey,
          personaId: "__legacy_import__",
          error: !claimWrite.ok ? claimWrite.error : new Error("Failed verifying legacy claim persistence"),
        });
        return [];
      }
      claimedRecord = updatedLegacy;
    }

    const queued: string[] = [];
    for (const item of claimedRecord.customs) {
      if (serverIds.has(item.id)) {
        this.markLegacyIdConfirmed(scopeKey, item.id);
        continue;
      }
      if (this.resolveEntry(scopeKey, item.id) !== null) continue;
      const { opId, opGen } = this.allocateMutationMeta();
      this.writePending(scopeKey, item.id, {
        kind: "save",
        persona: item,
        opId,
        opGen,
        baseRevision: 0,
        fromLegacyImport: true,
      });
      queued.push(item.id);
    }

    this.tryFinalizeLegacyMigration(scopeKey, claimedRecord);
    this.onStateChange?.(this.getState());
    return queued;
  }

  /** Wait for all currently scheduled dispatches to settle (helpful in tests). */
  async flush(): Promise<void> {
    while (this.activeChains.size > 0) {
      await Promise.allSettled([...this.activeChains.values()]);
    }
  }

  private scheduleDispatch(scopeKey: string, personaId: string, notifyOnError: boolean): Promise<void> {
    const chainKey = `${scopeKey}::${personaId}`;
    if (this.runningKeys.has(chainKey)) {
      this.pendingRetryKeys.add(chainKey);
      return this.activeChains.get(chainKey) ?? Promise.resolve();
    }
    this.runningKeys.add(chainKey);
    const run = this.drainPersonaQueue(scopeKey, personaId, notifyOnError).finally(() => {
      this.runningKeys.delete(chainKey);
      this.pendingRetryKeys.delete(chainKey);
      if (this.activeChains.get(chainKey) === run) {
        this.activeChains.delete(chainKey);
      }
    });
    this.activeChains.set(chainKey, run);
    return run;
  }

  private async drainPersonaQueue(
    scopeKey: string,
    personaId: string,
    notifyOnError: boolean,
  ): Promise<void> {
    const chainKey = `${scopeKey}::${personaId}`;
    let shouldNotify = notifyOnError;
    for (;;) {
      this.pendingRetryKeys.delete(chainKey);
      // Serialize same-(scopeKey, personaId) RPCs across tabs & independent LAN HTTP contexts
      // and re-verify latest intent inside the lock before executing the RPC.
      const step = await withCrossTabLock(
        this.storage,
        scopeKey,
        personaId,
        this.instanceId,
        async () => {
          const pending = this.resolveEntry(scopeKey, personaId);
          if (!pending || pending.conflict) return "done" as const;

          const reqOpId = pending.opId;
          const ctx = this.activeContext;
          const unavailableError = !ctx || ctx.scopeKey !== scopeKey || !ctx.canStore || !ctx.isConnected
            ? new Error("Daemon connection unavailable")
            : null;

          try {
            if (unavailableError) throw unavailableError;

            const hasSnapshot = this.scopesWithSnapshot.has(scopeKey);
            const knownServerRev = this.serverRevisions.get(scopeKey)?.get(personaId);
            let effectiveExpectedRevision: number;
            if (pending.baseRevision !== undefined) {
              if (hasSnapshot) {
                if (knownServerRev !== undefined && knownServerRev !== pending.baseRevision) {
                  throw makeRevisionConflictError("The custom persona was changed on the server meanwhile");
                }
                if (knownServerRev === undefined && pending.baseRevision > 0) {
                  throw makeRevisionConflictError("The custom persona was deleted on the server meanwhile");
                }
              }
              effectiveExpectedRevision = pending.baseRevision;
            } else {
              if (!hasSnapshot) {
                // Defer mutations that lack a frozen base revision until the first authoritative
                // snapshot arrives for this scopeKey so we NEVER send `expectedRevision: undefined`.
                return "done" as const;
              }
              if (knownServerRev !== undefined) {
                // Pending entry lacks a reliable base revision while the server already holds a live
                // persona with this ID: refuse blind overwrite, keep the local draft, and surface conflict.
                throw makeRevisionConflictError(
                  "Pending custom persona change has no reliable base revision for the current server version",
                );
              }
              effectiveExpectedRevision = 0;
            }

            let ackedRev: number | undefined;
            if (pending.kind === "save") {
              if (!ctx!.client.saveCustomPersona) throw new Error("Custom persona storage unsupported");
              const saved = await ctx!.client.saveCustomPersona(
                toWireCustomPersona(pending.persona),
                effectiveExpectedRevision,
              );
              const ackedPersona = parseCustomPersona(saved) ?? pending.persona;
              ackedRev =
                typeof saved?.revision === "number" && Number.isSafeInteger(saved.revision) && saved.revision >= 1
                  ? saved.revision
                  : effectiveExpectedRevision + 1;
              this.recordServerRevision(scopeKey, personaId, ackedRev, ackedPersona);
              this.recordAcceptedSaveAck(scopeKey, personaId, ackedPersona, ackedRev);
              if (pending.fromLegacyImport) {
                this.markLegacyIdConfirmed(scopeKey, personaId);
              }
            } else {
              if (!ctx!.client.deleteCustomPersona) throw new Error("Custom persona storage unsupported");
              await ctx!.client.deleteCustomPersona(personaId, effectiveExpectedRevision);
              this.clearServerRevision(scopeKey, personaId);
              this.recordAcceptedDeleteAck(scopeKey, personaId, effectiveExpectedRevision);
            }

            const latest = this.resolveEntry(scopeKey, personaId);
            if (!latest) {
              this.tryFinalizeLegacyMigration(scopeKey);
              return "done" as const;
            }
            if (latest.opId === reqOpId) {
              this.writePending(scopeKey, personaId, null);
              if (this.tryFinalizeLegacyMigration(scopeKey)) {
                this.onStateChange?.(this.getState());
              }
              return "done" as const;
            }
            if (!this.isOwnedOpId(latest.opId)) {
              return "done" as const;
            }
            if (
              pending.kind === "save" &&
              ackedRev !== undefined &&
              !latest.conflict &&
              latest.baseRevision === pending.baseRevision
            ) {
              // Advance this instance's queued follow-up mutation to the revision we just ACKed.
              this.writePending(scopeKey, personaId, { ...latest, baseRevision: ackedRev }, false);
            }
            return "continue" as const;
          } catch (error) {
            const latest = this.resolveEntry(scopeKey, personaId);
            if (!latest) return "done" as const;
            if (latest.opId !== reqOpId) {
              if (!this.isOwnedOpId(latest.opId)) {
                return "done" as const;
              }
              return "continue" as const;
            }
            if (isConflictError(error)) {
              if (latest.kind === "save" && latest.fromLegacyImport) {
                // Legacy auto-import collided with an existing or already-deleted persona on the server:
                // drop the obsolete import entry so a deleted persona is never resurrected as a conflict draft.
                this.markLegacyIdConfirmed(scopeKey, personaId);
                this.writePending(scopeKey, personaId, null);
                if (this.tryFinalizeLegacyMigration(scopeKey)) {
                  this.onStateChange?.(this.getState());
                }
                return "done" as const;
              }
              const firstConflict = !latest.conflict;
              if (firstConflict || !latest.failed) {
                this.writePending(scopeKey, personaId, { ...latest, failed: true, conflict: true }, false);
              }
              if (firstConflict || shouldNotify) {
                this.onError?.({
                  kind: "conflict",
                  scopeKey,
                  personaId,
                  ...(latest.kind === "save" ? { persona: latest.persona } : {}),
                  error,
                });
              }
              return "done" as const;
            }
            if (!latest.failed) {
              this.writePending(scopeKey, personaId, { ...latest, failed: true }, false);
            }
            if (shouldNotify) {
              this.onError?.({
                kind: latest.kind,
                scopeKey,
                personaId,
                ...(latest.kind === "save" ? { persona: latest.persona } : {}),
                error,
              });
            }
            return "done" as const;
          }
        },
      );

      if (step === "done") {
        if (this.pendingRetryKeys.delete(chainKey)) {
          continue;
        }
        return;
      }
      shouldNotify = true;
    }
  }
}
