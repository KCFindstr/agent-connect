/** One sound per event, with a button to hear it. */
import { Play } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { playChime } from "../../services";
import type { SoundChoice, SoundEvent } from "../../stores";
import { SOUND_EVENTS, SOUND_OPTIONS, getSoundChoices, setSoundChoice } from "../../stores";
import { GuildButton, GuildSelect } from "../../ui";

export function SoundChoicesList({ disabled }: { disabled: boolean }): ReactElement {
  const { t } = useI18n();
  const [choices, setChoices] = useState(getSoundChoices);
  const optionsFor = (event: SoundEvent): Array<{ value: SoundChoice; label: string }> => [
    { value: "default", label: t("settings.sounds.default") },
    ...(event === "build" ? [] : SOUND_OPTIONS.filter((option) => option !== event).map((option) => ({ value: option as SoundChoice, label: t("settings.sounds.like", { event: t(`settings.sounds.event.${option}`) }) }))),
    { value: "off", label: t("settings.sounds.off") },
  ];
  return (
    <ul className="grid min-w-0 gap-x-4 gap-y-2 sm:grid-cols-2">
      {SOUND_EVENTS.map((event) => {
        const choice = choices[event] ?? "default";
        const name = t(`settings.sounds.event.${event}`);
        return (
          <li key={event} className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 text-[13px] font-bold text-ink">{name}</span>
            <GuildSelect<SoundChoice> size="sm" aria-label={name} value={choice} options={optionsFor(event)} disabled={disabled} onChange={(next) => setChoices(setSoundChoice(event, next))} className="w-40 flex-none" />
            <GuildButton
              size="xs"
              variant="ghost"
              iconOnly
              disabled={disabled || choice === "off"}
              aria-label={t("settings.sounds.play", { event: name })}
              title={t("settings.sounds.play", { event: name })}
              onClick={() => {
                if (choice === "off") return;
                playChime(choice !== "default" ? choice : event === "build" ? "build_place" : event);
              }}
            >
              <Play />
            </GuildButton>
          </li>
        );
      })}
    </ul>
  );
}
