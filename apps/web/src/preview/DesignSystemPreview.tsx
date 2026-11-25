import type { SnackType } from "@agc/shared-types";
import { Hammer, Sparkles } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";

import type { Locale } from "../i18n";
import { SUPPORTED_LOCALES, useI18n } from "../i18n";
import type { LightingMood, ToastTone } from "../ui";
import {
  GuildButton,
  GuildDrawer,
  GuildModal,
  GuildPanel,
  GuildRibbonHeader,
  GuildSelect,
  GuildToggle,
  LIGHTING_MOODS,
  applyLightingMood,
  applyMotionPreference,
  fireRewardBurst,
  pushToast,
} from "../ui";
import { ControlsShowcase, LedgerShowcase, PortraitShowcase } from "./PreviewShowcase";

const TOAST_TONES: readonly ToastTone[] = ["info", "success", "warning", "danger"];
const SNACKS: readonly SnackType[] = ["guild_coin", "mana_parfait", "honey_scone", "mvp_crown"];

/** Phase A design-system preview; replaced by the real shell in Phases C & D. */
export function DesignSystemPreview(): ReactElement {
  const { t, locale, setLocale } = useI18n();
  const [mood, setMood] = useState<LightingMood>("morning");
  const [reduceMotion, setReduceMotion] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => applyLightingMood(mood), [mood]);
  useEffect(() => applyMotionPreference(reduceMotion ? "reduce" : "system"), [reduceMotion]);

  const localeOptions = SUPPORTED_LOCALES.map((value: Locale) => ({
    value,
    label: t(`settings.language.${value}`),
  }));
  const moodOptions = LIGHTING_MOODS.map((value) => ({
    value,
    label: t(`settings.lightingMood.${value}`),
  }));

  return (
    <div className="pcr-scroll pcr-vignette h-full overflow-y-auto">
      <main className="mx-auto flex max-w-6xl flex-col gap-6 p-4 sm:p-8">
        <GuildRibbonHeader
          title={t("app.title")}
          subtitle={t("app.tagline")}
          emblem={<Sparkles size={20} />}
          headingLevel={1}
          tone="rose"
        />
        <div className="grid gap-6 lg:grid-cols-2">
          <PortraitShowcase />
          <ControlsShowcase />
          <LedgerShowcase />
          <GuildPanel variant="glass" title={t("settings.title")}>
            <div className="flex flex-col gap-4">
              <GuildSelect label={t("settings.language")} value={locale} onChange={setLocale} options={localeOptions} />
              <GuildSelect label={t("settings.lightingMood")} value={mood} onChange={setMood} options={moodOptions} />
              <GuildToggle
                label={t("settings.reduceMotion")}
                description={t("settings.reduceMotion.description")}
                checked={reduceMotion}
                onChange={setReduceMotion}
              />
              <div className="flex flex-wrap gap-2">
                <GuildButton variant="gold" size="sm" onClick={() => setModalOpen(true)}>
                  {t("approvals.title")}
                </GuildButton>
                <GuildButton variant="wood" size="sm" onClick={() => setDrawerOpen(true)}>
                  {t("inspector.title")}
                </GuildButton>
                {TOAST_TONES.map((tone) => (
                  <GuildButton key={tone} variant="ghost" size="xs" onClick={() => pushToast({ tone, message: t("app.tagline") })}>
                    {t(`toast.${tone}`)}
                  </GuildButton>
                ))}
                {SNACKS.map((snackType) => (
                  <GuildButton
                    key={snackType}
                    variant="mint"
                    size="xs"
                    onClick={() => fireRewardBurst({ snackType, amount: snackType === "guild_coin" ? 50 : 1, recipientName: "Claude" })}
                  >
                    {t(`reward.snack.${snackType}`)}
                  </GuildButton>
                ))}
              </div>
            </div>
          </GuildPanel>
        </div>
      </main>

      <GuildModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={t("approvals.title")}
        subtitle={t("approvals.risk.high")}
        emblem={<Hammer size={18} />}
        tone="rose"
        footer={
          <>
            <GuildButton variant="ghost" onClick={() => setModalOpen(false)}>
              {t("approvals.choice.reject_once")}
            </GuildButton>
            <GuildButton variant="mint" onClick={() => setModalOpen(false)} data-autofocus>
              {t("approvals.choice.allow_once")}
            </GuildButton>
          </>
        }
      >
        <p className="text-[14px] leading-relaxed text-ink-soft">{t("approvals.payloadTruncated", { size: "12 KB" })}</p>
      </GuildModal>

      <GuildDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} title={t("inspector.title")} subtitle="Claude · claude-opus" resizable>
        <p className="text-[14px] text-ink-soft">{t("inspector.noSelection")}</p>
      </GuildDrawer>
    </div>
  );
}
