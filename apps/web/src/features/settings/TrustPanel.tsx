/** Workspace Trust: what each level means, and which project has it. */
import type { ProjectPod, TrustProfile } from "@acr/shared-types";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { liveSeats, useGuildStore } from "../../stores";
import { useTrustReview } from "../../stores/trustReviewStore";
import { GuildBadge, GuildButton, PodShapeGlyph, ShapeGlyph, cx } from "../../ui";
import { isProjectTrusted } from "../shared/projectTrust";
import { useClientQuery } from "../shared/useClientQuery";
import { CodexTrustRow } from "./DataHealthTab";
import { SettingsSection } from "./SettingsSection";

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

export function TrustPanel(): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const canTrust = useGuildStore((state) => state.capabilities.workspaceTrust);
  const canDiagnose = useGuildStore((state) => state.capabilities.diagnostics);
  const revokeProjectTrust = useGuildStore((state) => state.revokeProjectTrust);
  const openTrustReview = useTrustReview((state) => state.open);
  const diagnostics = useClientQuery("diagnostics", canDiagnose, (client) => client.getDiagnostics());
  const [busyPodId, setBusyPodId] = useState<string | null>(null);
  const seats = useMemo(() => liveSeats(snapshot), [snapshot]);
  const pods = useMemo(() => (snapshot?.projects ?? []).filter((pod) => pod.orphanedAt === null), [snapshot]);
  const codexOnly = diagnostics.data?.codexTrustMismatch.folders ?? [];

  const togglePodTrust = async (pod: ProjectPod, nextTrusted: boolean): Promise<void> => {
    if (!canTrust || busyPodId !== null) return;
    if (nextTrusted) {
      if (pod.repoPath) openTrustReview(pod.id);
      return;
    }
    setBusyPodId(pod.id);
    await revokeProjectTrust(pod.id);
    setBusyPodId(null);
  };

  return (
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
      {codexOnly.length > 0 ? (
        <ul>
          <CodexTrustRow folders={codexOnly} />
        </ul>
      ) : null}
    </SettingsSection>
  );
}
