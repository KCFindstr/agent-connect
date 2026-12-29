/** Inspector persona card: who she is, how strongly it shows, and the way into the persona studio. */
import type { SeatInstance } from "@acr/shared-types";
import { Sparkles } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useState } from "react";

import { useI18n } from "../../i18n";
import type { PersonaStrength } from "../../persona";
import { PERSONA_STRENGTHS, assignmentFor, effectiveStrength, pickText, resolvePersona, usePersonaStore, withResolvedUserTitle } from "../../persona";
import { useGuildStore } from "../../stores";
import { GuildButton, GuildSelect, seatVisualFamily } from "../../ui";
import { PersonaStudioModal } from "./PersonaStudioModal";

export function PersonaSection({ seat }: { seat: SeatInstance }): ReactElement {
  const { t, locale } = useI18n();
  const headingId = useId();
  const [studioOpen, setStudioOpen] = useState(false);
  const customs = usePersonaStore((state) => state.customs);
  const seats = usePersonaStore((state) => state.seats);
  const assign = usePersonaStore((state) => state.assign);
  const canChange = useGuildStore((state) => state.capabilities.seatPersona);
  const preferredUserName = useGuildStore((state) => state.settings?.preferredUserName ?? "");
  const data = { customs, seats };
  const persona = resolvePersona(data, seat.seatId, seatVisualFamily(seat));
  const { strength } = assignmentFor(data, seat.seatId);
  const effective = effectiveStrength(strength, seat.autonomyMode);

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2 px-0.5">
      <h3 id={headingId} className="pcr-display text-[12.5px] leading-none text-ink-soft">
        {t("persona.section")}
      </h3>
      {persona === null ? (
        <p className="text-[12.5px] leading-snug text-ink-muted">{t("persona.unknownFamily")}</p>
      ) : (
        <>
          <div className="flex flex-col gap-2 rounded-2xl border-s-4 bg-vellum/60 p-3" style={{ borderInlineStartColor: persona.accent }}>
            <div className="min-w-0">
              <p className="pcr-display text-[14px] leading-tight text-ink">{pickText(persona.name, locale)}</p>
              <p className="text-[12.5px] leading-snug text-ink-soft">{pickText(persona.archetype, locale)}</p>
            </div>
            {effective === "off" ? null : (
              <p className="rounded-xl bg-parchment-elevated px-2.5 py-1.5 text-[12.5px] leading-snug text-ink">{pickText(withResolvedUserTitle(persona, preferredUserName).lines.done, locale)}</p>
            )}
            {canChange ? (
              <GuildButton size="xs" variant="gold" leadingIcon={<Sparkles />} className="self-start" onClick={() => setStudioOpen(true)}>
                {t("persona.change")}
              </GuildButton>
            ) : null}
          </div>
          <GuildSelect<PersonaStrength>
            size="sm"
            label={t("persona.strength")}
            description={effective === strength ? t(`persona.strength.${strength}.description`) : t("persona.capped")}
            value={strength}
            disabled={!canChange}
            options={PERSONA_STRENGTHS.map((value) => ({ value, label: t(`persona.strength.${value}`) }))}
            onChange={(next) => assign(seat.seatId, { strength: next })}
          />
          {canChange ? null : <p className="text-[11.5px] leading-snug text-ink-muted">{t("persona.readOnly")}</p>}
          <PersonaStudioModal open={studioOpen} onClose={() => setStudioOpen(false)} seat={seat} current={persona} />
        </>
      )}
    </section>
  );
}
