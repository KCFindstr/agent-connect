/**
 * Profile tab character appearance: the big portrait is the trigger, and a popover offers the harness default plus
 * the five characters, one click each. Lets a Codex seat that talks to a Gemini API look like Gemini, while the
 * model family itself stays untouched.
 */
import type { SeatInstance } from "@acr/shared-types";
import { Check, LoaderCircle, Repeat2 } from "lucide-react";
import type { KeyboardEvent, ReactElement, RefObject } from "react";
import { useEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import type { CharacterPortraitFrameProps, PortraitFamily } from "../../ui";
import { CharacterPortraitFrame, GuildPopover, PORTRAIT_FAMILIES, cx, resolvePortraitFamily } from "../../ui";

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

type AppearanceSeat = Pick<SeatInstance, "seatId" | "displayName" | "harness" | "avatarFamily" | "canonicalModelFamily" | "modelSlug">;

export interface SeatAppearanceMenuProps {
  seat: AppearanceSeat;
  disabled?: boolean;
  onPick: (family: PortraitFamily | null) => void;
  /** Receives the checked option so the popover can focus it when it opens. */
  activeRef?: RefObject<HTMLButtonElement | null>;
}

/** Up / Down / Home / End move between the options, like a native radio group. */
function moveFocus(event: KeyboardEvent<HTMLDivElement>): void {
  const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
  if (!keys.includes(event.key)) return;
  const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]')];
  if (options.length === 0) return;
  event.preventDefault();
  const at = options.findIndex((option) => option === document.activeElement);
  const next =
    event.key === "Home" ? 0
    : event.key === "End" ? options.length - 1
    : event.key === "ArrowDown" ? (at + 1) % options.length
    : (at - 1 + options.length) % options.length;
  options[next]?.focus();
}

/** Popover content: a short header, then Default (harness) and the five characters with the active one checked. */
export function SeatAppearanceMenu({ seat, disabled = false, onPick, activeRef }: SeatAppearanceMenuProps): ReactElement {
  const { t } = useI18n();
  const override = seatAppearanceOverride(seat);
  const defaultFamily = resolvePortraitFamily(seat.canonicalModelFamily || seat.modelSlug);
  const harness = t(`harness.${seat.harness}`);
  const familyLabel = (family: PortraitFamily): string => t(`inspector.appearance.family.${family}`);
  const defaultTip = t("inspector.appearance.defaultTip", { harness, family: defaultFamily ? familyLabel(defaultFamily) : harness });

  const option = (key: string, family: PortraitFamily | null, active: boolean, label: string, title: string, hint: string | null): ReactElement => (
    <button
      key={key}
      ref={active ? activeRef : undefined}
      type="button"
      role="radio"
      aria-checked={active}
      aria-label={hint ? `${label} · ${hint}` : label}
      title={title}
      disabled={disabled}
      data-family={family ?? "default"}
      onClick={() => onPick(family)}
      className="pcr-menu-item min-h-9 gap-2 disabled:cursor-not-allowed disabled:opacity-55"
    >
      <CharacterPortraitFrame
        as="span"
        family={family ?? defaultFamily ?? seat.canonicalModelFamily}
        name={label}
        size={28}
        showCrown={false}
        framed={false}
        className={cx("flex-none rounded-full transition-shadow", active ? "ring-2 ring-gold-deep ring-offset-1 ring-offset-parchment-elevated" : "ring-1 ring-gold/40")}
      />
      <span className="flex min-w-0 flex-1 flex-col leading-tight">
        <span className="truncate">{label}</span>
        {hint ? <span className="truncate text-[10.5px] font-semibold text-ink-muted">{hint}</span> : null}
      </span>
      <Check size={14} strokeWidth={2.8} aria-hidden="true" className={cx("flex-none text-gold-deep", active ? "opacity-100" : "opacity-0")} />
    </button>
  );

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-col gap-0.5 px-2 pt-1 pb-0.5">
        <p className="pcr-display text-[12.5px] leading-tight text-ink">{t("inspector.appearance.heading")}</p>
        {override ? (
          <p className="text-[11px] leading-snug text-ink-muted">{t("inspector.appearance.overrideNote", { family: familyLabel(override), harness })}</p>
        ) : null}
      </div>
      <div
        role="radiogroup"
        aria-label={t("inspector.appearance.group", { name: seat.displayName })}
        onKeyDown={moveFocus}
        className="flex flex-col gap-px border-t border-gold/35 pt-1"
      >
        {option("default", null, override === null, t("inspector.appearance.default", { harness }), defaultTip, defaultFamily ? familyLabel(defaultFamily) : null)}
        {PORTRAIT_FAMILIES.map((family) => {
          const label = familyLabel(family);
          return option(family, family, override === family, label, t("inspector.appearance.pick", { family: label }), null);
        })}
      </div>
    </div>
  );
}

export interface SeatAppearanceAvatarProps {
  seat: AppearanceSeat;
  /** An appearance change is in flight: options are disabled and the badge spins. */
  busy?: boolean;
  onPick: (family: PortraitFamily | null) => void;
  /** Forwarded to the portrait (family, role, monogram, state, size). */
  portrait: Omit<CharacterPortraitFrameProps, "as">;
}

/** The identity card portrait as a button: hover ring and swap badge, then a popover with the appearance options. */
export function SeatAppearanceAvatar({ seat, busy = false, onPick, portrait }: SeatAppearanceAvatarProps): ReactElement {
  const { t } = useI18n();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const override = seatAppearanceOverride(seat);
  const label = t("inspector.appearance.change", { name: seat.displayName });

  // GuildPopover stays `visibility: hidden` until its layout pass places it, and a hidden element ignores focus,
  // so move focus onto the checked option a frame later, once the panel is visible.
  useEffect(() => {
    if (!open || typeof requestAnimationFrame !== "function") return undefined;
    const frame = requestAnimationFrame(() => activeRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const pick = (family: PortraitFamily | null): void => {
    setOpen(false);
    anchorRef.current?.focus({ preventScroll: true });
    if (family !== override) onPick(family);
  };

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-busy={busy || undefined}
        aria-label={label}
        title={label}
        data-appearance-trigger=""
        onClick={() => setOpen((value) => !value)}
        className="group/avatar relative inline-flex flex-none cursor-pointer rounded-full outline-none transition-transform duration-200 ease-out hover:scale-[1.04] focus-visible:scale-[1.04] active:scale-[0.98] aria-expanded:scale-[1.04] motion-reduce:transition-none motion-reduce:hover:scale-100 motion-reduce:focus-visible:scale-100 motion-reduce:aria-expanded:scale-100"
      >
        <CharacterPortraitFrame as="span" {...portrait} />
        {/* Hover / focus / open ring that hugs the medallion. */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -inset-[3px] rounded-full opacity-0 shadow-[0_0_0_2px_var(--color-gold),0_0_16px_2px_color-mix(in_srgb,var(--color-gold)_55%,transparent)] transition-opacity duration-200 group-hover/avatar:opacity-100 group-aria-expanded/avatar:opacity-100 group-focus-visible/avatar:opacity-100 group-focus-visible/avatar:shadow-[0_0_0_3px_var(--pcr-focus-ring),0_0_16px_2px_color-mix(in_srgb,var(--color-gold)_45%,transparent)]"
        />
        {/* Swap badge bottom-left: the role monogram sits bottom-right and state bubbles top-right. */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-0.5 -left-0.5 grid size-[22px] place-items-center rounded-full border-2 border-parchment bg-parchment-elevated text-gold-deep opacity-85 shadow-[0_1px_3px_rgb(0_0_0/0.25)] transition-[opacity,transform,background-color,color] duration-200 group-hover/avatar:scale-110 group-hover/avatar:bg-gold group-hover/avatar:text-ink group-hover/avatar:opacity-100 group-focus-visible/avatar:scale-110 group-focus-visible/avatar:bg-gold group-focus-visible/avatar:text-ink group-focus-visible/avatar:opacity-100 group-aria-expanded/avatar:bg-gold group-aria-expanded/avatar:text-ink group-aria-expanded/avatar:opacity-100 motion-reduce:group-hover/avatar:scale-100 motion-reduce:group-focus-visible/avatar:scale-100"
        >
          {busy ? <LoaderCircle size={12} strokeWidth={2.8} className="animate-spin" /> : <Repeat2 size={12} strokeWidth={2.8} />}
        </span>
      </button>
      <GuildPopover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        initialFocusRef={activeRef}
        align="start"
        label={t("inspector.appearance.heading")}
        className="w-60"
      >
        <SeatAppearanceMenu seat={seat} disabled={busy} onPick={pick} activeRef={activeRef} />
      </GuildPopover>
    </>
  );
}
