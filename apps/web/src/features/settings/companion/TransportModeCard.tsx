import { Globe } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";

import { useI18n } from "../../../i18n";
import { tauriInvoke } from "../../../services/tauriBridge";
import { reportError } from "../../../stores/guild/support";
import { useCompanionConfigStore } from "../../../stores";
import { GuildBadge, GuildButton, GuildTextField } from "../../../ui";
import { SettingsSection } from "../SettingsSection";
import { useCompanionAdminMode } from "./adminMode";

export function TransportModeCard(): ReactElement | null {
  const { t } = useI18n();
  const mode = useCompanionAdminMode();
  const { setup, setupBusy, loadSetup, saveSetup } = useCompanionConfigStore();
  const [restarting, setRestarting] = useState(false);
  const [origin, setOrigin] = useState(setup.savedOrigin ?? "");
  useEffect(() => { void loadSetup(); }, [loadSetup, mode]);
  useEffect(() => setOrigin(setup.savedOrigin ?? ""), [setup.savedOrigin]);

  if (mode === "unavailable") return null;

  const pending = setup.restartNeeded;
  const value = origin.trim();
  const dirty = value !== (setup.savedOrigin ?? "");
  const restart = async (): Promise<void> => {
    setRestarting(true);
    try {
      await tauriInvoke("restart_for_companion", {});
    } catch (error) {
      setRestarting(false);
      reportError(error);
    }
  };
  return (
    <SettingsSection
      title={t("settings.companion.setup.title")}
      description={t(mode === "demo" ? "settings.companion.setup.demo" : "settings.companion.setup.lan")}
      icon={<Globe size={16} />}
      actions={<GuildBadge tone={setup.startupError ? "rose" : pending ? "gold" : setup.activeOrigin ? "mint" : "neutral"} size="sm">
        {t(setup.startupError ? "settings.companion.setup.failed" : pending ? "settings.companion.setup.pending" : setup.activeOrigin ?
          (mode === "demo" ? "settings.companion.setup.demoReady" : "settings.companion.setup.active") : "companion.transport.disabled")}
      </GuildBadge>}
    >
      <div className="flex flex-wrap items-center gap-2">
        <GuildButton
          variant={setup.enabled ? "ghost" : "gold"}
          loading={setupBusy}
          onClick={() => void saveSetup(!setup.enabled, setup.enabled ? null : setup.savedOrigin)}
        >
          {t(setup.enabled
            ? (mode === "demo" ? "settings.companion.setup.disableDemo" : "settings.companion.setup.disable")
            : "settings.companion.setup.enable")}
        </GuildButton>
        {setup.activeOrigin ? (
          <p className="flex flex-wrap items-baseline gap-x-2 text-[12.5px] text-ink-soft">
            {t("settings.companion.setup.phoneAddress")}
            <bdi className="select-all break-all font-mono text-ink">{setup.activeOrigin}</bdi>
          </p>
        ) : null}
      </div>
      {mode === "daemon" ? (
        <details className="text-[12.5px] text-ink-soft">
          <summary className="cursor-pointer">{t("settings.companion.setup.custom")}</summary>
          <p className="my-2">{t("settings.companion.setup.customDescription")}</p>
          <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
            event.preventDefault();
            if (dirty && !setupBusy) void saveSetup(true, value || null);
          }}>
            <GuildTextField className="min-w-56 flex-1" label={t("settings.companion.setup.address")}
              placeholder="http://192.168.1.20:41732" value={origin} onValueChange={setOrigin}
              disabled={setupBusy} inputMode="url" mono />
            <GuildButton type="submit" variant="gold" disabled={!dirty || setupBusy}>
              {t(setup.enabled ? "common.save" : "settings.companion.setup.enable")}
            </GuildButton>
          </form>
        </details>
      ) : null}
      {setup.startupError ? <p role="alert" className="text-[12.5px] text-rose-deep">{setup.startupError}</p> : null}
      {pending && mode === "daemon" ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-[12.5px] text-ink-soft">{t("settings.companion.setup.restart")}</p>
          <GuildButton size="sm" variant="sky" loading={restarting} disabled={setupBusy} onClick={() => void restart()}>
            {t("settings.companion.setup.restartNow")}
          </GuildButton>
        </div>
      ) : null}
    </SettingsSection>
  );
}
