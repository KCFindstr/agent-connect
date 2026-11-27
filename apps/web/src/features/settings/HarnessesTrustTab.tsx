/**
 * Harness discovery (Codex · Claude Code · Antigravity ACP · BYOK), the per-pod Workspace Trust
 * Profile (untrusted is fail-closed), and the opt-in `world_look` screenshot policy.
 */
import type { HarnessKind, SeatInstance, TrustProfile } from "@acr/shared-types";
import { Camera, PlugZap, ShieldAlert, ShieldCheck } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { findRuntime, liveSeats, useGuildStore } from "../../stores";
import type { ToneName } from "../../ui";
import { GuildBadge, GuildToggle, PodShapeGlyph, ShapeGlyph, cx, toneClass } from "../../ui";
import { SettingsSection } from "./SettingsSection";

const HARNESSES: readonly HarnessKind[] = ["codex", "claude_code", "acp", "byok"];

type DiscoveryState = "connected" | "detected" | "missing";

const STATE_TONE: Readonly<Record<DiscoveryState, ToneName>> = { connected: "mint", detected: "gold", missing: "neutral" };

function HarnessCard({ harness, seats, connected }: { harness: HarnessKind; seats: readonly SeatInstance[]; connected: number }): ReactElement {
  const { t } = useI18n();
  const state: DiscoveryState = connected > 0 ? "connected" : seats.length > 0 ? "detected" : "missing";
  const models = [...new Set(seats.map((seat) => seat.modelSlug))];
  return (
    <li className={cx("flex flex-col gap-1.5 rounded-2xl border-2 bg-parchment-elevated p-3", toneClass(STATE_TONE[state]), state === "missing" ? "border-gold/30" : "border-[var(--tone)]/70")}>
      <div className="flex items-center gap-2">
        <PlugZap size={16} aria-hidden="true" className="flex-none text-ink-soft" />
        <span className="pcr-display min-w-0 flex-1 truncate text-[14px] text-ink">{t(`settings.harness.name.${harness}`)}</span>
        <GuildBadge size="sm" tone={STATE_TONE[state]} shape={state === "connected" ? "circle" : state === "detected" ? "diamond" : "square"}>
          {t(`settings.harness.state.${state}`)}
        </GuildBadge>
      </div>
      <p className="text-[12px] leading-snug text-ink-muted">{t(`settings.harness.description.${harness}`)}</p>
      <div className="flex flex-wrap gap-1">
        <GuildBadge size="sm" tone="neutral" variant="outline">
          {seats.length === 1
            ? t("settings.harness.seatOne", { connected })
            : t("settings.harness.seats", { count: seats.length, connected })}
        </GuildBadge>
        {models.map((model) => (
          <GuildBadge key={model} size="sm" tone="sky" variant="outline" className="font-mono">{model}</GuildBadge>
        ))}
      </div>
    </li>
  );
}

function TrustRow({ trust, count }: { trust: TrustProfile; count: number }): ReactElement {
  const { t } = useI18n();
  const trusted = trust === "user_trusted";
  return (
    <div className={cx("flex items-start gap-2 rounded-2xl border-2 px-3 py-2", trusted ? "border-mint/60 bg-mint/8" : "border-rose/50 bg-rose/8")}>
      {trusted ? <ShieldCheck size={18} aria-hidden="true" className="mt-0.5 flex-none text-mint-deep" /> : <ShieldAlert size={18} aria-hidden="true" className="mt-0.5 flex-none text-rose-deep" />}
      <div className="min-w-0 flex-1">
        <p className="pcr-display flex items-center gap-1.5 text-[13px] text-ink">
          {t(`seat.trust.${trust}`)}
          <GuildBadge size="sm" tone={trusted ? "mint" : "rose"} variant="outline">
            {count === 1 ? t("settings.trust.countOne") : t("settings.trust.count", { count })}
          </GuildBadge>
        </p>
        <p className="text-[12px] leading-snug text-ink-soft">{t(`settings.trust.explain.${trust}`)}</p>
      </div>
    </div>
  );
}

export function HarnessesTrustTab(): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const allowWorldLook = useGuildStore((state) => state.settings?.allowWorldLookScreenshots ?? false);
  const hasSettings = useGuildStore((state) => state.settings !== null);
  const updateSettings = useGuildStore((state) => state.updateSettings);
  const seats = useMemo(() => liveSeats(snapshot), [snapshot]);
  const pods = useMemo(() => (snapshot?.projects ?? []).filter((pod) => pod.orphanedAt === null), [snapshot]);

  return (
    <div className="flex flex-col gap-3">
      <SettingsSection title={t("settings.harness.title")} description={t("settings.harness.subtitle")} icon={<PlugZap size={16} />}>
        <ul className="grid gap-2 sm:grid-cols-2">
          {HARNESSES.map((harness) => {
            const own = seats.filter((seat) => seat.harness === harness);
            const connected = own.filter((seat) => findRuntime(snapshot, seat.seatId)?.transport === "connected").length;
            return <HarnessCard key={harness} harness={harness} seats={own} connected={connected} />;
          })}
        </ul>
      </SettingsSection>
      <SettingsSection title={t("settings.trust.title")} description={t("settings.trust.subtitle")} icon={<ShieldCheck size={16} />}>
        <TrustRow trust="untrusted" count={seats.filter((seat) => seat.trustProfile === "untrusted").length} />
        <TrustRow trust="user_trusted" count={seats.filter((seat) => seat.trustProfile === "user_trusted").length} />
        <ul className="flex flex-col gap-1.5">
          {pods.map((pod) => {
            const podSeats = seats.filter((seat) => seat.projectId === pod.id);
            const trusted = podSeats.length > 0 && podSeats.every((seat) => seat.trustProfile === "user_trusted");
            return (
              <li key={pod.id} className="flex flex-wrap items-center gap-2 rounded-xl bg-parchment-elevated px-2.5 py-1.5">
                <PodShapeGlyph pod={pod} size={18} showName className="min-w-0" />
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-muted">{pod.repoPath ?? t("projectTalk.noRepo")}</span>
                <GuildBadge size="sm" tone={trusted ? "mint" : "rose"} icon={<ShapeGlyph shape={trusted ? "shield" : "triangle"} size={11} />}>
                  {t(trusted ? "seat.trust.user_trusted" : "seat.trust.untrusted")}
                </GuildBadge>
              </li>
            );
          })}
        </ul>
      </SettingsSection>
      <SettingsSection title={t("settings.worldLook")} icon={<Camera size={16} />}>
        <GuildToggle
          tone="lavender"
          checked={allowWorldLook}
          disabled={!hasSettings}
          onChange={(allow) => void updateSettings({ allowWorldLookScreenshots: allow })}
          label={allowWorldLook ? t("settings.worldLook.on") : t("settings.worldLook.off")}
          description={t("settings.worldLook.description")}
        />
      </SettingsSection>
    </div>
  );
}
