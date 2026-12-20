/**
 * Profile tab character appearance: the harness default plus the four characters, one click each.
 * Lets a Codex seat that talks to a Gemini API look like Gemini, while the model family itself stays untouched.
 */
import type { SeatInstance } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { PortraitFamily } from "../../ui";
import { CharacterPortraitFrame, PORTRAIT_FAMILIES, cx, resolvePortraitFamily } from "../../ui";

/** The seat's explicit appearance override, or `null` when it wears the harness default. */
export function seatAppearanceOverride(seat: Pick<SeatInstance, "avatarFamily">): PortraitFamily | null {
  const raw = seat.avatarFamily?.trim().toLowerCase() ?? "";
  return PORTRAIT_FAMILIES.find((family) => family === raw) ?? null;
}

/**
 * One appearance change at a time: a pick while another is in flight is dropped (`false`), so rapid clicks never
 * race each other's optimistic update and rollback. `onBusy` brackets each run to disable the picker.
 */
export function createAppearancePickGuard(onBusy: (busy: boolean) => void): (run: () => Promise<unknown>) => Promise<boolean> {
  let inFlight = false;
  return async (run) => {
    if (inFlight) return false;
    inFlight = true;
    onBusy(true);
    try {
      await run();
      return true;
    } finally {
      inFlight = false;
      onBusy(false);
    }
  };
}

export interface SeatAppearancePickerProps {
  seat: Pick<SeatInstance, "seatId" | "displayName" | "harness" | "avatarFamily" | "canonicalModelFamily" | "modelSlug">;
  disabled?: boolean;
  onPick: (family: PortraitFamily | null) => void;
}

const OPTION_RING = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/60 disabled:cursor-not-allowed disabled:opacity-55";

export function SeatAppearancePicker({ seat, disabled = false, onPick }: SeatAppearancePickerProps): ReactElement {
  const { t } = useI18n();
  const override = seatAppearanceOverride(seat);
  const defaultFamily = resolvePortraitFamily(seat.canonicalModelFamily || seat.modelSlug);
  const harness = t(`harness.${seat.harness}`);
  const familyLabel = (family: PortraitFamily): string => t(`inspector.appearance.family.${family}`);
  const defaultTip = t("inspector.appearance.defaultTip", { harness, family: defaultFamily ? familyLabel(defaultFamily) : harness });

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-t border-gold/30 pt-2">
      <span className="flex-none text-[11px] leading-none font-bold text-ink-muted">
        {override ? t("inspector.appearance.titleActive", { family: familyLabel(override) }) : t("inspector.appearance.title")}
      </span>
      <div role="radiogroup" aria-label={t("inspector.appearance.group", { name: seat.displayName })} className="flex min-w-0 flex-wrap items-center gap-1.5">
        <button
          type="button"
          role="radio"
          aria-checked={override === null}
          disabled={disabled}
          title={defaultTip}
          onClick={() => {
            if (override !== null) onPick(null);
          }}
          className={cx(
            "inline-flex h-7 max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-full border-[1.5px] py-0.5 ps-0.5 pe-2 text-[11px] font-bold transition-colors",
            override === null
              ? "border-gold-deep bg-gold/15 text-ink"
              : "border-gold/45 bg-parchment-elevated text-ink-soft hover:border-gold hover:bg-vellum hover:text-ink",
            OPTION_RING,
          )}
        >
          <CharacterPortraitFrame
            as="span"
            family={defaultFamily ?? seat.canonicalModelFamily}
            name={defaultTip}
            size={20}
            showCrown={false}
            framed={false}
            className="flex-none"
          />
          <span className="min-w-0 truncate">{t("inspector.appearance.default", { harness })}</span>
        </button>
        {PORTRAIT_FAMILIES.map((family) => {
          const active = override === family;
          const label = t("inspector.appearance.pick", { family: familyLabel(family) });
          return (
            <button
              key={family}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={label}
              title={label}
              disabled={disabled}
              data-family={family}
              onClick={() => {
                if (!active) onPick(family);
              }}
              className={cx(
                "inline-flex size-7 flex-none cursor-pointer items-center justify-center rounded-full transition-[box-shadow,opacity,transform]",
                active
                  ? "opacity-100 ring-2 ring-gold-deep ring-offset-1 ring-offset-parchment"
                  : "opacity-75 ring-1 ring-gold/35 hover:scale-105 hover:opacity-100 hover:ring-gold",
                OPTION_RING,
              )}
            >
              <CharacterPortraitFrame as="span" family={family} name={familyLabel(family)} size={26} showCrown={false} framed={false} />
            </button>
          );
        })}
      </div>
    </div>
  );
}
