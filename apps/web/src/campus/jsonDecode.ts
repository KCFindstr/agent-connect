/**
 * Minimal typed JSON decoder: turns `unknown` (from `fetch().json()`) into strictly typed values
 * without `any`, reporting the first failing path.
 */

export class ManifestDecodeError extends Error {
  readonly path: string;

  constructor(path: string, expected: string) {
    super(`Invalid manifest at "${path}": expected ${expected}`);
    this.name = "ManifestDecodeError";
    this.path = path;
  }
}

export type JsonRecord = Readonly<Record<string, unknown>>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function expectRecord(value: unknown, path: string): JsonRecord {
  if (!isRecord(value)) throw new ManifestDecodeError(path, "object");
  return value;
}

export function expectNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ManifestDecodeError(path, "finite number");
  }
  return value;
}

export function expectString(value: unknown, path: string): string {
  if (typeof value !== "string") throw new ManifestDecodeError(path, "string");
  return value;
}

export function expectBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new ManifestDecodeError(path, "boolean");
  return value;
}

export function optionalNumber(value: unknown, path: string, fallback: number): number {
  return value === undefined || value === null ? fallback : expectNumber(value, path);
}

export function optionalString(value: unknown, path: string): string | null {
  return value === undefined || value === null ? null : expectString(value, path);
}

export function optionalBoolean(value: unknown, path: string, fallback: boolean): boolean {
  return value === undefined || value === null ? fallback : expectBoolean(value, path);
}

export function expectArray<T>(
  value: unknown,
  path: string,
  decodeItem: (item: unknown, itemPath: string) => T,
): T[] {
  if (!Array.isArray(value)) throw new ManifestDecodeError(path, "array");
  return value.map((item: unknown, index) => decodeItem(item, `${path}[${index}]`));
}

export function expectRecordOf<T>(
  value: unknown,
  path: string,
  decodeEntry: (entry: unknown, entryPath: string, key: string) => T,
): Record<string, T> {
  const record = expectRecord(value, path);
  const out: Record<string, T> = {};
  for (const [key, entry] of Object.entries(record)) {
    out[key] = decodeEntry(entry, `${path}.${key}`, key);
  }
  return out;
}

/** `null` when the JSON value is explicitly `null`/missing, otherwise the decoded value. */
export function nullable<T>(
  value: unknown,
  path: string,
  decode: (inner: unknown, innerPath: string) => T,
): T | null {
  return value === undefined || value === null ? null : decode(value, path);
}

/** Decode `[t, v]` numeric pairs. */
export function expectPair(value: unknown, path: string): readonly [number, number] {
  if (!Array.isArray(value) || value.length !== 2) throw new ManifestDecodeError(path, "[number, number]");
  const pair: readonly unknown[] = value;
  return [expectNumber(pair[0], `${path}[0]`), expectNumber(pair[1], `${path}[1]`)];
}
