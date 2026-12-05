/** CLI health and setup, per-project Workspace Trust controls, and the opt-in `world_look` screenshot policy. */
import type { HarnessKind, ProjectPod, SeatInstance, TrustProfile } from "@acr/shared-types";
import { Camera, PlugZap, ShieldAlert, ShieldCheck, WandSparkles } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { findRuntime, liveSeats, useGuildStore, useUiStore } from "../../stores";
import { useSetupWizard } from "../../stores/setupWizardStore";
import { useTrustReview } from "../../stores/trustReviewStore";
import { GuildBadge, GuildButton, GuildToggle, PodShapeGlyph, ShapeGlyph, cx, pushToast } from "../../ui";
import { HarnessHealthList, MANAGED_HARNESSES } from "../harness";
import { isProjectTrusted } from "../shared/projectTrust";
import { SettingsSection } from "./SettingsSection";
import { ThisComputerSection } from "./ThisComputerSection";

function SeatCount({ harness, seats }: { harness: HarnessKind; seats: readonly SeatInstance[] }): ReactElement | null {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const own = seats.filter((seat) => seat.harness === harness);
  if (own.length === 0) return null;
  const connected = own.filter((seat) => findRuntime(snapshot, seat.seatId)?.transport === "connected").length;
  return (
    <p className="text-[12.5px] leading-snug text-ink-muted">
      {own.length === 1 ? t("settings.harness.seatOne", { connected }) : t("settings.harness.seats", { count: own.length, connected })}
    </p>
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
  const canTrust = useGuildStore((state) => state.capabilities.workspaceTrust);
  const canSetUp = useGuildStore((state) => state.capabilities.setupState);
  const updateSettings = useGuildStore((state) => state.updateSettings);
  const revokeProjectTrust = useGuildStore((state) => state.revokeProjectTrust);
  const openTrustReview = useTrustReview((state) => state.open);
  const [busyPodId, setBusyPodId] = useState<string | null>(null);
  const seats = useMemo(() => liveSeats(snapshot), [snapshot]);
  const harnesses = useMemo<readonly HarnessKind[]>(() => (seats.some((seat) => seat.harness === "byok") ? [...MANAGED_HARNESSES, "byok"] : MANAGED_HARNESSES), [seats]);
  const pods = useMemo(() => (snapshot?.projects ?? []).filter((pod) => pod.orphanedAt === null), [snapshot]);

  const runSetup = (): void => {
    useUiStore.getState().setSettingsOpen(false);
    void useSetupWizard.getState().start();
  };

  const togglePodTrust = async (pod: ProjectPod, nextTrusted: boolean): Promise<void> => {
    if (!canTrust || busyPodId !== null) return;
    if (nextTrusted) {
      if (pod.repoPath) openTrustReview(pod.id);
      return;
    }
    setBusyPodId(pod.id);
    const updated = await revokeProjectTrust(pod.id);
    setBusyPodId(null);
    if (updated) pushToast({ tone: "success", title: t("workspace.trust.untrustedToast") });
  };

  return (
    <div className="flex flex-col gap-3">
      <SettingsSection
        title={t("settings.harness.title")}
        icon={<PlugZap size={16} />}
        actions={
          canSetUp ? (
            <GuildButton size="xs" variant="gold" leadingIcon={<WandSparkles />} title={t("setup.run.description")} onClick={runSetup}>
              {t("setup.run")}
            </GuildButton>
          ) : undefined
        }
      >
        <HarnessHealthList harnesses={harnesses} footerFor={(harness) => <SeatCount harness={harness} seats={seats} />} />
      </SettingsSection>
      <SettingsSection title={t("settings.trust.title")} icon={<ShieldCheck size={16} />}>
        <TrustRow trust="untrusted" count={seats.filter((seat) => seat.trustProfile === "untrusted").length} />
        <TrustRow trust="user_trusted" count={seats.filter((seat) => seat.trustProfile === "user_trusted").length} />
        <ul className="flex flex-col gap-1.5">
          {pods.map((pod) => {
            const trusted = isProjectTrusted(pod);
            return (
              <li key={pod.id} className="flex flex-wrap items-center gap-2 rounded-xl bg-parchment-elevated px-2.5 py-1.5">
                <PodShapeGlyph pod={pod} size={18} showName className="min-w-0" />
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-muted">{pod.repoPath ?? t("projectTalk.noRepo")}</span>
                <GuildBadge size="sm" tone={trusted ? "mint" : "rose"} icon={<ShapeGlyph shape={trusted ? "shield" : "triangle"} size={11} />}>
                  {t(trusted ? "seat.trust.user_trusted" : "seat.trust.untrusted")}
                </GuildBadge>
                {canTrust ? (
                  <GuildButton
                    size="xs"
                    variant={trusted ? "ghost" : "mint"}
                    leadingIcon={trusted ? <ShieldAlert /> : <ShieldCheck />}
                    loading={busyPodId === pod.id}
                    disabled={busyPodId !== null || (!trusted && !pod.repoPath)}
                    onClick={() => void togglePodTrust(pod, !trusted)}
                  >
                    {t(trusted ? "workspace.trust.revoke" : "workspace.trust.button")}
                  </GuildButton>
                ) : null}
              </li>
            );
          })}
        </ul>
      </SettingsSection>
      <ThisComputerSection />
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
