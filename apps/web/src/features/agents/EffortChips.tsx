/** Thinking levels as badges, each with its own glyph. An empty level leaves the choice to `none`. */
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { ChoiceChip } from "../shared/ChoiceChips";
import { ChoiceChips } from "../shared/ChoiceChips";
import { EffortGlyph, effortTierVariant } from "./EffortGlyph";
import { effortLabelKey } from "./modelChoices";

export interface EffortChipsProps {
  efforts: readonly string[];
  effort: string;
  /** What no level of its own is called. */
  none: string;
  /** The level that then applies, when it is known. */
  defaultEffort: string | null;
  disabled?: boolean;
  end?: boolean;
  onChange: (effort: string | null) => void;
  "aria-label"?: string;
  "aria-labelledby"?: string;
}

export function EffortChips({ efforts, effort, none, defaultEffort, onChange, ...rest }: EffortChipsProps): ReactElement {
  const { t } = useI18n();
  const chipOf = (level: string): ChoiceChip<string> => {
    const key = effortLabelKey(level);
    const persistent = effortTierVariant(level) === "persistent";
    return {
      value: level,
      label: key === null ? level : t(key),
      ...(persistent ? { tone: "lavender", className: "pcr-effort-chip pcr-effort-persistent" } : {}),
      // A filled badge would swallow the glyph's own colours.
      glyph: (selected) => (selected && !persistent ? null : <EffortGlyph level={level} size={12} inverted={selected} />),
    };
  };
  return (
    <ChoiceChips
      {...rest}
      value={effort}
      onChange={(level) => onChange(level === "" ? null : level)}
      items={[{ value: "", label: none, glyph: (selected) => (defaultEffort === null || selected ? null : <EffortGlyph level={defaultEffort} size={12} />) }, ...efforts.map(chipOf)]}
    />
  );
}
