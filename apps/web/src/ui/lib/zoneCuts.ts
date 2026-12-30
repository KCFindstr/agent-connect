/** Handles on one bar, lowest first. They may meet but never pass each other. */

/** The values after one handle moved towards `wanted`, as far as its neighbours and its own end let it. */
export function moveCut(values: readonly number[], index: number, wanted: number, min: number, max: number): number[] {
  const next = Math.min(values[index + 1] ?? max, max, Math.max(values[index - 1] ?? min, wanted));
  return values.map((value, at) => (at === index ? next : value));
}

/** Of the handles that share a place, the one that is free to go towards `wanted`. */
export function freeCut(values: readonly number[], index: number, wanted: number): number {
  const at = values[index] ?? 0;
  return wanted > at ? values.lastIndexOf(at) : values.indexOf(at);
}
