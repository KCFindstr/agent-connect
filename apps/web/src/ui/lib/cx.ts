export type ClassValue = string | false | null | undefined;

/** Join truthy class names. */
export function cx(...values: readonly ClassValue[]): string {
  return values.filter(Boolean).join(" ");
}
