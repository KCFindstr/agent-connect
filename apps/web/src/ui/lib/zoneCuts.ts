/** Handles on one bar, lowest first. They may meet but never pass each other. */

/** The values after one handle moved towards `wanted`, as far as its neighbours and its own end let it. */
export function moveCut(values: readonly number[], index: number, wanted: number, min: number, max: number): number[] {
  const next = Math.min(values[index + 1] ?? max, max, Math.max(values[index - 1] ?? min, wanted));
  return values.map((value, at) => (at === index ? next : value));
}

/** Where a drag from `from` to `wanted` lands: on a step, and never against the drag when `from` lies between two. */
export function snapCut(from: number, wanted: number, min: number, step: number): number {
  const snapped = min + Math.round((wanted - min) / step) * step;
  return (snapped - from) * (wanted - from) < 0 ? from : snapped;
}

/** The step next to `from` on one side. */
export function nextCut(from: number, direction: 1 | -1, min: number, step: number): number {
  // The small margin keeps a value on a step from counting as just below it.
  const at = (from - min) / step;
  return min + (direction > 0 ? Math.floor(at + 1e-6) + 1 : Math.ceil(at - 1e-6) - 1) * step;
}

/** The values after one is set outright: it is kept as given, and the others make way. */
export function setCut(values: readonly number[], index: number, value: number): number[] {
  return values.map((other, at) => (at < index ? Math.min(other, value) : at > index ? Math.max(other, value) : value));
}

/** Of the handles that share a place, the one that is free to go towards `wanted`. */
export function freeCut(values: readonly number[], index: number, wanted: number): number {
  const at = values[index] ?? 0;
  return wanted > at ? values.lastIndexOf(at) : values.indexOf(at);
}
