/** Standing grants (pre-approved command patterns): scope, worktree binding, expiry, and revoke. */
import type { StandingGrant } from "@acr/shared-types";
import { GitBranch, Stamp, Unplug } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../../i18n";
import { findPod, findSeat, useGuildStore } from "../../../stores";
import { GuildBadge, GuildButton, PodShapeGlyph, cx } from "../../../ui";
import { useFormatters } from "../../shared/format";
import { SettingsSection } from "../SettingsSection";

function GrantRow({ grant }: { grant: StandingGrant }): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const snapshot = useGuildStore((state) => state.snapshot);
  const revokeStandingGrant = useGuildStore((state) => state.revokeStandingGrant);
  const [busy, setBusy] = useState(false);
  const pod = findPod(snapshot, grant.projectId);
  const seat = findSeat(snapshot, grant.seatId);
  const expired = Date.parse(grant.expiresAt) <= Date.now();
  const inactive = grant.revokedAt !== null || expired;

  const revoke = async (): Promise<void> => {
    setBusy(true);
    await revokeStandingGrant(grant.grantId);
    setBusy(false);
  };

  return (
    <tr className={cx("border-b border-gold/20 last:border-b-0", inactive && "opacity-60")}>
      <td className="px-2 py-1.5 align-middle">
        <code className={cx("font-mono text-[12px] break-all text-ink", grant.revokedAt && "line-through")}>{grant.commandPattern}</code>
        {grant.canonicalWorkspacePath ? <p className="truncate font-mono text-[10.5px] text-ink-muted">{grant.canonicalWorkspacePath}</p> : null}
      </td>
      <td className="px-2 py-1.5 align-middle text-[12px] text-ink">
        <span className="flex flex-col gap-0.5">
          {pod ? <PodShapeGlyph pod={pod} size={14} showName /> : grant.projectId}
          <span className="text-[11px] text-ink-muted">{seat?.displayName ?? t("settings.companion.grants.anySeat")}</span>
        </span>
      </td>
      <td className="px-2 py-1.5 align-middle">
        {grant.worktreeScoped ? (
          <GuildBadge size="sm" tone="mint" icon={<GitBranch size={11} strokeWidth={2.6} />}>{t("settings.companion.grants.worktree")}</GuildBadge>
        ) : (
          <GuildBadge size="sm" tone="gold" variant="outline">{t("settings.companion.grants.workspace")}</GuildBadge>
        )}
      </td>
      <td className="px-2 py-1.5 align-middle text-[12px] whitespace-nowrap text-ink-soft">
        {grant.revokedAt ? (
          <GuildBadge size="sm" tone="rose" variant="solid">{t("companion.revoked")}</GuildBadge>
        ) : expired ? (
          <GuildBadge size="sm" tone="neutral">{t("approvals.expired")}</GuildBadge>
        ) : (
          t("settings.companion.grants.expires", { time: relative(grant.expiresAt) })
        )}
      </td>
      <td className="px-2 py-1.5 text-end align-middle">
        {inactive ? null : (
          <GuildButton size="xs" variant="rose" leadingIcon={<Unplug />} loading={busy} onClick={() => void revoke()} aria-label={`${t("companion.revoke")}: ${grant.commandPattern}`}>
            {t("companion.revoke")}
          </GuildButton>
        )}
      </td>
    </tr>
  );
}

export function StandingGrantsCard(): ReactElement {
  const { t } = useI18n();
  const grants = useGuildStore((state) => state.standingGrants);
  return (
    <SettingsSection title={t("settings.companion.grants.title")} description={t("settings.companion.grants.subtitle")} icon={<Stamp size={16} />}>
      {grants.length === 0 ? (
        <p className="text-[12.5px] text-ink-muted">{t("settings.companion.grants.empty")}</p>
      ) : (
        <div className="pcr-scroll overflow-x-auto">
          <table className="w-full min-w-[620px] border-collapse">
            <caption className="sr-only">{t("settings.companion.grants.title")}</caption>
            <thead className="border-b-2 border-gold/40">
              <tr className="text-start text-[11px] font-extrabold tracking-wide text-ink-muted uppercase">
                <th scope="col" className="px-2 py-1.5 text-start">{t("settings.companion.grants.pattern")}</th>
                <th scope="col" className="px-2 py-1.5 text-start">{t("settings.companion.grants.scope")}</th>
                <th scope="col" className="px-2 py-1.5 text-start">{t("settings.companion.grants.binding")}</th>
                <th scope="col" className="px-2 py-1.5 text-start">{t("settings.companion.grants.expiry")}</th>
                <th scope="col" className="px-2 py-1.5"><span className="sr-only">{t("companion.revoke")}</span></th>
              </tr>
            </thead>
            <tbody>
              {grants.map((grant) => (
                <GrantRow key={grant.grantId} grant={grant} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </SettingsSection>
  );
}
