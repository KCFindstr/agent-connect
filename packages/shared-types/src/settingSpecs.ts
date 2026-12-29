import type { HarnessKind } from "./domain";

/** A stored setting. `null` means "no limit" or "off" where the spec allows it. */
export type SettingValue = boolean | number | string | string[] | number[] | null;

export type SettingKind =
  | "switch"
  | "number"
  /** Several related numbers edited together, such as two warning levels. */
  | "numbers"
  /** One of `choices`. */
  | "choice"
  | "text"
  /** Several lines of text, such as a prompt. */
  | "long_text"
  /** A list of short texts, such as folder names. */
  | "list"
  /** A folder on the computer that runs the daemon. */
  | "folder"
  /** A model of this CLI. `null` follows the main chat. */
  | "model"
  /** A reasoning effort of this CLI. `null` follows the main chat. */
  | "effort";

/** When a changed value takes effect. */
export type SettingApplies = "now" | "next_session" | "app_restart";

/**
 * One setting the daemon supports. The daemon owns the default, the limits and the validation; the
 * UI owns the page, the wording and the unit. A key without a spec is not shown.
 */
export interface SettingSpec {
  /** Stable dotted key, for example `btw.timeoutSeconds`. */
  key: string;
  /** The CLI it belongs to; `null` for a Guild-wide setting. */
  harness: HarnessKind | null;
  kind: SettingKind;
  default: SettingValue;
  /** Guild-wide key whose value applies while this CLI has none of its own. */
  inherits?: string;
  min?: number;
  max?: number;
  step?: number;
  /** `null` may be stored and means "no limit" or "off". */
  nullable?: boolean;
  choices?: string[];
  applies: SettingApplies;
  /** Only the computer that runs the daemon may change it, like the remote approval policy. */
  localOnly?: boolean;
}

/** Changed settings only: a missing key follows its spec. */
export type SettingValues = Record<string, SettingValue>;

/** Sets the given keys and drops the ones in `reset`, so two devices can edit different settings. */
export interface PatchSettingsRequest {
  harness: HarnessKind | null;
  set?: SettingValues;
  reset?: string[];
}

/** An environment variable passed to one CLI. Its value is stored in the vault and never sent back. */
export interface CliEnvVar {
  name: string;
}
