/** Theme and lighting cards, shared by Settings and the first setup step. Each pick applies at once. */
import type { LucideIcon } from "lucide-react";
import { Building2, Castle, Clock, Coffee, Cpu, Flame, Sun } from "lucide-react";
import type { CSSProperties, KeyboardEvent, ReactElement, ReactNode } from "react";
import { useRef } from "react";

import { useI18n } from "../../i18n";
import { useUiStore } from "../../stores";
import type { GuildTheme, LightingMood } from "../../ui";
import { GUILD_THEMES, LIGHTING_MOODS, cx } from "../../ui";

interface PreviewSpec {
  bg: CSSProperties;
  icon: LucideIcon;
  badgeStyle: CSSProperties;
}

const THEME_PREVIEW: Readonly<Record<GuildTheme, PreviewSpec & { swatches: readonly [string, string, string] }>> = {
  modern: {
    bg: { background: "linear-gradient(150deg, #ffffff 0%, #eaf2ff 55%, #cfe2ff 100%)" },
    icon: Building2,
    badgeStyle: { background: "#1e2e49", color: "#60b8ff", border: "1.5px solid #2388ff" },
    swatches: ["#ffffff", "#2388ff", "#243249"],
  },
  fantasy: {
    bg: { background: "linear-gradient(150deg, #fff9ee 0%, #f5e6c8 55%, #e2b76b 100%)" },
    icon: Castle,
    badgeStyle: { background: "#fff9ee", color: "#8b5e3c", border: "1.5px solid #c99342" },
    swatches: ["#fff4de", "#c99342", "#8b5e3c"],
  },
  cyberpunk: {
    bg: { background: "linear-gradient(150deg, #0b0f20 0%, #161d3a 58%, #28143e 100%)" },
    icon: Cpu,
    badgeStyle: { background: "#0e152e", color: "#5cf2ff", border: "1.5px solid #00d8f5", boxShadow: "0 0 12px rgba(0, 216, 245, 0.35)" },
    swatches: ["#0b0f20", "#00d8f5", "#ff2a85"],
  },
};

const MOOD_PREVIEW: Readonly<Record<LightingMood, PreviewSpec>> = {
  morning: {
    bg: { background: "linear-gradient(160deg, #7ec4fa 0%, #eaf5ff 75%)" },
    icon: Sun,
    badgeStyle: { background: "rgba(255, 255, 255, 0.88)", color: "#b86b04", border: "1.5px solid rgba(201, 147, 66, 0.55)" },
  },
  afternoon: {
    bg: { background: "linear-gradient(160deg, #ffd066 0%, #d4963f 78%)" },
    icon: Coffee,
    badgeStyle: { background: "rgba(255, 249, 238, 0.9)", color: "#6b4428", border: "1.5px solid rgba(139, 94, 60, 0.45)" },
  },
  "lantern-evening": {
    bg: { background: "linear-gradient(160deg, #1b1730 0%, #5842a8 82%)" },
    icon: Flame,
    badgeStyle: { background: "rgba(24, 18, 42, 0.72)", color: "#ffd066", border: "1.5px solid rgba(255, 208, 102, 0.55)" },
  },
};

const AUTO_PREVIEW: PreviewSpec = {
  bg: { background: "linear-gradient(110deg, #7ec4fa 0%, #ffd066 50%, #5842a8 100%)" },
  icon: Clock,
  badgeStyle: { background: "rgba(255, 255, 255, 0.88)", color: "#4a3a7a", border: "1.5px solid rgba(88, 66, 168, 0.45)" },
};

interface CardChoice<T extends string> {
  value: T;
  preview: ReactNode;
  title: string;
  description: string;
}

interface CardRadioGroupProps<T extends string> {
  label: string;
  value: T;
  choices: readonly CardChoice<T>[];
  onChange: (value: T) => void;
}

/** A row of picture cards that act as one radio group (arrow keys, Home and End move the choice). */
function CardRadioGroup<T extends string>({ label, value, choices, onChange }: CardRadioGroupProps<T>): ReactElement {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const count = choices.length;
    const next =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? (index + 1) % count
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? (index - 1 + count) % count
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? count - 1
              : null;
    const choice = next === null ? undefined : choices[next];
    if (next === null || !choice) return;
    event.preventDefault();
    onChange(choice.value);
    refs.current[next]?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} className="grid gap-2 sm:grid-cols-[repeat(auto-fit,minmax(9rem,1fr))]">
      {choices.map((choice, index) => {
        const selected = choice.value === value;
        return (
          <button
            key={choice.value}
            ref={(el) => {
              refs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(choice.value)}
            onKeyDown={(event) => onKeyDown(event, index)}
            className={cx(
              "flex flex-col overflow-hidden rounded-2xl border-[3px] bg-parchment-elevated text-left transition-transform",
              selected ? "scale-[1.02] border-sky shadow-md" : "border-gold/40 hover:-translate-y-0.5",
            )}
          >
            {choice.preview}
            <span className="flex flex-col gap-0.5 px-2.5 py-2">
              <span className="pcr-display text-[13.5px] text-ink">{choice.title}</span>
              <span className="text-[11.5px] leading-snug text-ink-muted">{choice.description}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function PreviewBand({ spec, children }: { spec: PreviewSpec; children?: ReactNode }): ReactElement {
  const Icon = spec.icon;
  return (
    <span aria-hidden="true" className="relative grid h-16 place-items-center" style={spec.bg}>
      <span className="grid size-10 place-items-center rounded-full shadow-sm" style={spec.badgeStyle}>
        <Icon size={20} strokeWidth={2.3} />
      </span>
      {children}
    </span>
  );
}

export function ThemeChoices(): ReactElement {
  const { t } = useI18n();
  const guildTheme = useUiStore((state) => state.guildTheme);
  const setGuildTheme = useUiStore((state) => state.setGuildTheme);
  return (
    <CardRadioGroup
      label={t("settings.theme")}
      value={guildTheme}
      onChange={setGuildTheme}
      choices={GUILD_THEMES.map((theme) => ({
        value: theme,
        title: t(`settings.theme.${theme}`),
        description: t(`settings.theme.${theme}.description`),
        preview: (
          <PreviewBand spec={THEME_PREVIEW[theme]}>
            <span className="absolute right-2 bottom-1.5 flex items-center gap-1">
              {THEME_PREVIEW[theme].swatches.map((hex) => (
                <span key={hex} className="size-2.5 rounded-full border border-white/70 shadow-xs" style={{ backgroundColor: hex }} />
              ))}
            </span>
          </PreviewBand>
        ),
      }))}
    />
  );
}

export function LightingChoices(): ReactElement {
  const { t } = useI18n();
  const lightingMood = useUiStore((state) => state.lightingMood);
  const lightingAuto = useUiStore((state) => state.lightingAuto);
  const setLightingMood = useUiStore((state) => state.setLightingMood);
  const setLightingAuto = useUiStore((state) => state.setLightingAuto);
  return (
    <CardRadioGroup<LightingMood | "auto">
      label={t("settings.lightingMood")}
      value={lightingAuto ? "auto" : lightingMood}
      onChange={(choice) => (choice === "auto" ? setLightingAuto(true) : setLightingMood(choice))}
      choices={[
        {
          value: "auto",
          title: t("settings.lightingMood.auto"),
          description: t("settings.lightingMood.auto.description"),
          preview: <PreviewBand spec={AUTO_PREVIEW} />,
        },
        ...LIGHTING_MOODS.map((mood) => ({
          value: mood,
          title: t(`settings.lightingMood.${mood}`),
          description: t(`settings.lightingMood.${mood}.description`),
          preview: <PreviewBand spec={MOOD_PREVIEW[mood]} />,
        })),
      ]}
    />
  );
}
