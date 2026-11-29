/**
 * Who can actually administer the Remote Companion on this connection (P0-05):
 *   · `daemon`: the desktop app; passphrase + pairing challenge go to the daemon over IPC;
 *   · `demo`: the Demo Sandbox simulates them locally (always badged "Demo Sandbox");
 *   · `unavailable`: e.g. a phone on the Companion itself; daemon administration is desktop-only.
 */
import { FlaskConical, MonitorSmartphone, ShieldCheck } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import { useGuildStore } from "../../../stores";
import { GuildBadge } from "../../../ui";

export type CompanionAdminMode = "daemon" | "demo" | "unavailable";

export function useCompanionAdminMode(): CompanionAdminMode {
  const transportMode = useGuildStore((state) => state.transportMode);
  const admin = useGuildStore((state) => state.capabilities.companionAdmin);
  if (!admin) return "unavailable";
  return transportMode === "demo" ? "demo" : "daemon";
}

export function CompanionAdminBadge({ mode }: { mode: CompanionAdminMode }): ReactElement {
  const { t } = useI18n();
  if (mode === "demo") {
    return (
      <GuildBadge size="sm" tone="lavender" variant="solid" icon={<FlaskConical size={11} strokeWidth={2.6} />}>
        {t("settings.companion.demoBadge")}
      </GuildBadge>
    );
  }
  if (mode === "daemon") {
    return (
      <GuildBadge size="sm" tone="mint" variant="outline" icon={<ShieldCheck size={11} strokeWidth={2.6} />}>
        {t("settings.companion.daemonBadge")}
      </GuildBadge>
    );
  }
  return (
    <GuildBadge size="sm" tone="neutral" variant="outline" icon={<MonitorSmartphone size={11} strokeWidth={2.6} />}>
      {t("settings.companion.desktopOnlyBadge")}
    </GuildBadge>
  );
}

/** Top-level banner explaining why Companion administration is simulated or desktop-only. */
export function CompanionAdminNote({ mode }: { mode: CompanionAdminMode }): ReactElement | null {
  const { t } = useI18n();
  if (mode === "daemon") return null;
  return (
    <div role="note" className="flex flex-wrap items-center gap-2 rounded-2xl border-2 border-lavender/55 bg-lavender/10 px-3 py-2 text-[12.5px] leading-snug text-ink-soft">
      <CompanionAdminBadge mode={mode} />
      <p className="min-w-0 flex-1">
        {mode === "demo" ? t("settings.companion.demoNote") : t("settings.companion.adminPending")}
      </p>
    </div>
  );
}
