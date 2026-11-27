/** Companion transport selector. Unauthenticated Cloudflare Quick Tunnels are refused by the daemon. */
import type { CompanionTransportMode } from "@acr/shared-types";
import { Check, Globe, ShieldBan } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import { companionOrigin, useCompanionConfigStore } from "../../../stores";
import type { ShapeKind, ToneName } from "../../../ui";
import { GuildTextField, ShapeGlyph, cx, toneClass } from "../../../ui";
import { SettingsSection } from "../SettingsSection";

const MODES: ReadonlyArray<{ mode: CompanionTransportMode; tone: ToneName; shape: ShapeKind }> = [
  { mode: "disabled", tone: "neutral", shape: "square" },
  { mode: "lan_https", tone: "mint", shape: "circle" },
  { mode: "tailscale_https", tone: "sky", shape: "diamond" },
  { mode: "cloudflare_named_tunnel", tone: "gold", shape: "hexagon" },
];

export function TransportModeCard(): ReactElement {
  const { t } = useI18n();
  const config = useCompanionConfigStore((state) => state.config);
  const setTransportMode = useCompanionConfigStore((state) => state.setTransportMode);
  const setAllowedOrigin = useCompanionConfigStore((state) => state.setAllowedOrigin);
  const origin = companionOrigin(config);

  return (
    <SettingsSection title={t("companion.transport")} description={t("settings.companion.transport.subtitle")} icon={<Globe size={16} />}>
      <div role="radiogroup" aria-label={t("companion.transport")} className="grid gap-2 sm:grid-cols-2">
        {MODES.map(({ mode, tone, shape }) => {
          const selected = config.transportMode === mode;
          return (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => setTransportMode(mode)}
              className={cx(
                "flex items-start gap-2 rounded-2xl border-2 px-3 py-2 text-left transition-colors",
                toneClass(tone),
                selected
                  ? mode === "disabled"
                    ? "border-oak bg-oak/10 ring-2 ring-gold/40"
                    : "border-[var(--tone)] bg-[var(--tone)]/12"
                  : "border-gold/40 bg-parchment-elevated hover:bg-vellum",
              )}
            >
              <ShapeGlyph shape={shape} size={16} className="mt-0.5 flex-none" />
              <span className="min-w-0 flex-1">
                <span className="pcr-display block text-[13px] text-ink">{t(`companion.transport.${mode}`)}</span>
                <span className="block text-[11.5px] leading-snug text-ink-muted">{t(`settings.companion.transport.${mode}.description`)}</span>
              </span>
              {selected ? (
                <span
                  aria-hidden="true"
                  className={cx(
                    "mt-0.5 grid size-5 flex-none place-items-center rounded-full text-white shadow-xs",
                    mode === "disabled" ? "bg-oak" : "bg-[var(--tone)]",
                  )}
                >
                  <Check size={12} strokeWidth={3.5} />
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      <div role="note" className="flex items-start gap-2 rounded-2xl border-2 border-rose/50 bg-rose/8 px-3 py-2">
        <ShieldBan size={16} aria-hidden="true" className="mt-0.5 flex-none text-rose-deep" />
        <p className="text-[12px] leading-snug text-ink">{t("settings.companion.quickTunnelRefused")}</p>
      </div>
      {config.transportMode !== "disabled" ? (
        <GuildTextField
          mono
          size="sm"
          label={t("settings.companion.origin")}
          description={t("settings.companion.origin.description", { origin: origin ?? "-" })}
          placeholder={origin ?? ""}
          value={config.allowedOrigin ?? ""}
          onValueChange={(value) => setAllowedOrigin(value)}
        />
      ) : null}
    </SettingsSection>
  );
}
