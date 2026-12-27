import type {
  ApprovalMode,
  CollaborationMode,
  DerivedAnimationState,
  HarnessKind,
  ProjectPod,
  SeatRole,
} from "@acr/shared-types";
import { Coins, ScrollText, Sparkles } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { formatQuotaPercent } from "../features/stats/quotaMath";
import { useI18n } from "../i18n";
import type { GuildButtonVariant, GuildTabItem } from "../ui";
import {
  ApprovalModeChip,
  CharacterPortraitFrame,
  CollaborationModeChip,
  GuildAssetIcon,
  GuildBadge,
  GuildButton,
  GuildGaugeBar,
  GuildPanel,
  GuildTabs,
  GuildTooltip,
  PodShapeGlyph,
} from "../ui";

interface DemoSeat {
  name: string;
  family: string;
  role: SeatRole;
  harness: HarnessKind;
  state: DerivedAnimationState;
}

const DEMO_SEATS: readonly DemoSeat[] = [
  { name: "Gemini", family: "gemini-2.5-pro", role: "lead", harness: "acp", state: "running_turn" },
  { name: "Claude", family: "claude-opus", role: "worker", harness: "claude_code", state: "awaiting_approval" },
  { name: "GPT", family: "gpt-5-codex", role: "worker", harness: "codex", state: "idle_sleeping" },
  { name: "Mirabel", family: "byok-local", role: "worker", harness: "byok", state: "ready_hot" },
];

const DEMO_PODS: readonly Pick<ProjectPod, "name" | "accentColor" | "shapeGlyph">[] = [
  { name: "Lumen Atelier", accentColor: "#F06E9C", shapeGlyph: "star" },
  { name: "Harbor API", accentColor: "#4DA8F0", shapeGlyph: "hexagon" },
  { name: "灯笼工坊", accentColor: "#45C48A", shapeGlyph: "◆" },
];

const APPROVAL_MODES: readonly ApprovalMode[] = ["manual", "auto_workspace", "full_control"];
const COLLABORATION_MODES: readonly CollaborationMode[] = ["guild_swarm", "native_team", "hybrid_isolated"];
const BUTTON_VARIANTS: readonly GuildButtonVariant[] = ["gold", "sky", "rose", "mint", "wood", "ghost"];

type DemoTab = "profile" | "chat" | "stats";

export function PortraitShowcase(): ReactElement {
  const { t } = useI18n();
  return (
    <GuildPanel title={t("campus.title")} headerIcon={<Sparkles size={18} />}>
      <div className="flex flex-wrap items-end justify-around gap-6 pt-4">
        {DEMO_SEATS.map((seat, index) => (
          <div key={seat.name} className="flex flex-col items-center gap-2">
            <CharacterPortraitFrame
              family={seat.family}
              name={seat.name}
              seatRole={seat.role}
              harness={seat.harness}
              animationState={seat.state}
              shape={index % 2 === 0 ? "hex" : "circle"}
              size={index === 0 ? "lg" : "md"}
            />
            <GuildBadge tone={seat.role === "lead" ? "gold" : "sky"} size="sm">
              {t(`campus.state.${seat.state}`)}
            </GuildBadge>
          </div>
        ))}
      </div>
    </GuildPanel>
  );
}

export function ControlsShowcase(): ReactElement {
  const { t } = useI18n();
  const [tab, setTab] = useState<DemoTab>("chat");
  const tabs: readonly GuildTabItem<DemoTab>[] = [
    { id: "profile", label: t("inspector.tab.profile") },
    { id: "chat", label: t("inspector.tab.chat"), badge: 3 },
    { id: "stats", label: t("inspector.tab.stats"), icon: <Coins size={14} /> },
  ];

  return (
    <GuildPanel variant="vellum" title={t("inspector.title")}>
      <div className="flex flex-col gap-4">
        <GuildTabs items={tabs} value={tab} onChange={setTab} aria-label={t("inspector.title")} />
        <div className="flex flex-wrap gap-3">
          {BUTTON_VARIANTS.map((variant) => (
            <GuildButton key={variant} variant={variant} size="sm">
              {variant}
            </GuildButton>
          ))}
          <GuildButton variant="sky" size="sm" loading>
            {t("common.loading")}
          </GuildButton>
          <GuildTooltip content={t("whiteboard.title")}>
            <GuildButton variant="wood" size="sm" iconOnly aria-label={t("whiteboard.title")}>
              <ScrollText />
            </GuildButton>
          </GuildTooltip>
        </div>
        <div className="flex flex-wrap gap-2">
          {APPROVAL_MODES.map((mode) => (
            <ApprovalModeChip key={mode} mode={mode} />
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          {COLLABORATION_MODES.map((mode) => (
            <CollaborationModeChip key={mode} mode={mode} size="sm" />
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-4">
          {DEMO_PODS.map((pod) => (
            <PodShapeGlyph key={pod.name} pod={pod} showName />
          ))}
          <GuildBadge tone="rose" variant="solid" count={12}>
            {t("approvals.title")}
          </GuildBadge>
        </div>
      </div>
    </GuildPanel>
  );
}

export function LedgerShowcase(): ReactElement {
  const { t, locale } = useI18n();
  const quotaRemaining = 0.5825;
  return (
    <GuildPanel title={t("ledgers.title")} headerIcon={<GuildAssetIcon name="coin" size={22} />}>
      <div className="flex flex-col gap-4">
        <GuildGaugeBar
          label={t("ledgers.accountQuota")}
          value={quotaRemaining}
          valueText={t("ledgers.quotaLeft", { value: formatQuotaPercent(quotaRemaining, locale) })}
          tone="mint"
          lowIsBad
          segments={10}
        />
        <GuildGaugeBar
          label={t("ledgers.sessionContext")}
          value={162_000}
          max={200_000}
          tone="lavender"
          valueText={t("ledgers.contextFill", { used: 162_000, limit: 200_000 })}
        />
        <GuildGaugeBar label={t("ledgers.spendToday")} value={0.94} tone="mint" size="lg" segments={4} />
        <GuildGaugeBar label={t("ledgers.confidence.unavailable")} value={null} size="sm" dimmed />
      </div>
    </GuildPanel>
  );
}
