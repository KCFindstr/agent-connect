/** Panels that are more than rows, shown above a page's settings. */
import type { HarnessKind, SeatInstance } from "@acr/shared-types";
import { WandSparkles } from "lucide-react";
import type { ComponentType, ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { findRuntime, liveSeats, useGuildStore, useUiStore } from "../../stores";
import type { SettingsTab } from "../../stores";
import { useSetupWizard } from "../../stores/setupWizardStore";
import { GuildButton } from "../../ui";
import { HarnessHealthList } from "../harness";
import { DevLogPanel } from "../dev-log/DevLogPane";
import { AllQuotaResets, QuotaResetsSection } from "../quota/QuotaResets";
import { AboutTab } from "./AboutTab";
import { DataHealthTab } from "./DataHealthTab";
import { RemoteCompanionTab } from "./RemoteCompanionTab";
import { ShortcutsTab } from "./ShortcutsTab";
import { TrustPanel } from "./TrustPanel";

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

/** Whether this CLI works, who is signed in, where the program is, and what is left of its limits. */
export function CliPanel({ harness }: { harness: HarnessKind }): ReactElement {
  const snapshot = useGuildStore((state) => state.snapshot);
  const seats = useMemo(() => liveSeats(snapshot), [snapshot]);
  const harnesses = useMemo(() => [harness], [harness]);
  return (
    <>
      <HarnessHealthList key={harness} harnesses={harnesses} footerFor={(item) => <SeatCount harness={item} seats={seats} />} />
      <QuotaResetsSection harness={harness} />
    </>
  );
}

function AboutPanel(): ReactElement {
  const { t } = useI18n();
  const canSetUp = useGuildStore((state) => state.capabilities.setupState);
  return (
    <>
      <AboutTab />
      {canSetUp ? (
        <GuildButton
          size="sm"
          variant="gold"
          leadingIcon={<WandSparkles />}
          title={t("setup.run.description")}
          className="self-start"
          onClick={() => {
            useUiStore.getState().setSettingsOpen(false);
            void useSetupWizard.getState().start();
          }}
        >
          {t("setup.run")}
        </GuildButton>
      ) : null}
    </>
  );
}

export const PAGE_PANELS: Readonly<Partial<Record<SettingsTab, ComponentType>>> = {
  quota: AllQuotaResets,
  developer: DevLogPanel,
  trust: TrustPanel,
  shortcuts: ShortcutsTab,
  companion: RemoteCompanionTab,
  data: DataHealthTab,
  about: AboutPanel,
};
