/** Loads the arcade runtime on first use (a dynamic import, so rooms without matches never fetch it). */
export type ArcadeRuntime = typeof import("./arcadeRuntime");

let runtime: ArcadeRuntime | null = null;
let pending: Promise<ArcadeRuntime> | null = null;

/** The loaded runtime, or `null` until `loadArcadeRuntime` resolves. */
export function arcadeRuntimeNow(): ArcadeRuntime | null {
  return runtime;
}

export function loadArcadeRuntime(): Promise<ArcadeRuntime> {
  if (runtime) return Promise.resolve(runtime);
  pending ??= import("./arcadeRuntime").then(
    (mod) => {
      runtime = mod;
      return mod;
    },
    (error: unknown) => {
      pending = null;
      throw error;
    },
  );
  return pending;
}
