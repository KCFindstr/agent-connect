/** Trust review: shows what a project folder would make its agents load, before the person trusts it. */
import type { ProjectTrustInspection } from "@acr/shared-types";
import { FolderGit2, ShieldCheck } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { seatsInPod, useGuildStore, useOpenClis } from "../../stores";
import { useTrustReview } from "../../stores/trustReviewStore";
import { GuildBadge, GuildButton, GuildModal, cx } from "../../ui";
import { IsolatedLabel } from "../shared/bidiSafe";
import { ReleaseCliNote } from "../shared/ReleaseCliNote";
import type { TrustGroup } from "./trustReviewModel";
import { activeEntryCount, groupTrustEntries } from "./trustReviewModel";

type Phase = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; inspection: ProjectTrustInspection; stale: boolean };

const MAX_NAMES = 24;

function KindRow({ group }: { group: TrustGroup }): ReactElement {
  const { t } = useI18n();
  const hidden = group.items.length - MAX_NAMES;
  return (
    <div className={cx("grid gap-x-4 gap-y-1 border-s-4 ps-3 sm:grid-cols-[11rem_minmax(0,1fr)]", group.active ? "border-rose" : "border-gold/50")}>
      <dt className="min-w-0">
        <span className="pcr-display block text-[13.5px] leading-tight text-ink">{t(`trustReview.kind.${group.kind}`)}</span>
        <span className={cx("block text-[12px] leading-snug", group.active ? "font-bold text-rose-deep" : "text-ink-muted")}>
          {t(`trustReview.kind.${group.kind}.about`)}
        </span>
      </dt>
      <dd className="flex min-w-0 flex-wrap items-start gap-1">
        {group.items.slice(0, MAX_NAMES).map((item) => (
          <span key={`${item.path}/${item.name}`} title={item.path} className="max-w-full truncate rounded-lg bg-parchment-elevated px-2 py-0.5 font-mono text-[12px] text-ink">
            <IsolatedLabel text={item.name} />
          </span>
        ))}
        {hidden > 0 ? <span className="px-1 py-0.5 text-[12px] text-ink-muted">{t("trustReview.more", { count: hidden })}</span> : null}
      </dd>
    </div>
  );
}

export function TrustReviewModal(): ReactElement {
  const { t } = useI18n();
  const projectId = useTrustReview((state) => state.projectId);
  const close = useTrustReview((state) => state.close);
  const pod = useGuildStore((state) => state.snapshot?.projects.find(({ id }) => id === projectId) ?? null);
  const inspect = useGuildStore((state) => state.inspectProjectTrust);
  const grant = useGuildStore((state) => state.grantProjectTrust);
  const snapshot = useGuildStore((state) => state.snapshot);
  const releaseIdleClis = useGuildStore((state) => state.releaseIdleClis);
  const seatIds = projectId === null ? [] : seatsInPod(snapshot, projectId).map(({ seatId }) => seatId);
  const clis = useOpenClis(seatIds);
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  const repoPath = pod?.repoPath ?? null;

  const load = useCallback(
    async (stale: boolean): Promise<void> => {
      if (projectId === null) return;
      const own = ++request.current;
      setPhase({ kind: "loading" });
      const result = await inspect(projectId);
      if (own !== request.current) return;
      setPhase(result.ok ? { kind: "ready", inspection: result.inspection, stale } : { kind: "error", message: result.message });
    },
    [inspect, projectId],
  );

  useEffect(() => {
    void load(false);
    return () => {
      request.current += 1;
    };
  }, [load, repoPath]);

  const groups = useMemo(() => (phase.kind === "ready" ? groupTrustEntries(phase.inspection.entries) : []), [phase]);
  const activeCount = activeEntryCount(groups);

  const confirm = async (): Promise<void> => {
    if (phase.kind !== "ready" || repoPath === null || busy) return;
    setBusy(true);
    // An open CLI was started without this trust. The daemon only grants it once none is left.
    const outcome = (await releaseIdleClis(seatIds)) ? await grant(phase.inspection, repoPath) : "failed";
    setBusy(false);
    if (outcome === "stale") await load(true);
    else if (outcome === "granted") close();
  };

  return (
    <GuildModal
      open={projectId !== null && pod !== null}
      onClose={() => {
        if (!busy) close();
      }}
      size="lg"
      tone="mint"
      title={t("trustReview.title")}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="me-auto text-[12px] text-ink-muted">{t("trustReview.revocable")}</span>
          <GuildButton size="sm" variant="ghost" disabled={busy} onClick={close}>
            {t("trustReview.notNow")}
          </GuildButton>
          {phase.kind === "error" ? (
            <GuildButton size="sm" variant="sky" onClick={() => void load(false)}>
              {t("common.retry")}
            </GuildButton>
          ) : (
            <GuildButton size="sm" variant="mint" leadingIcon={<ShieldCheck />} loading={busy} disabled={phase.kind !== "ready" || repoPath === null || clis.busy.length > 0} onClick={() => void confirm()}>
              {t("trustReview.confirm")}
            </GuildButton>
          )}
        </div>
      }
    >
      <div className="flex min-w-0 flex-col gap-4">
        <p className="flex min-w-0 items-center gap-2 rounded-xl bg-vellum/60 px-3 py-2 font-mono text-[12.5px] text-ink">
          <FolderGit2 size={16} aria-hidden="true" className="flex-none text-ink-soft" />
          <span className="min-w-0 truncate" title={repoPath ?? undefined}>{repoPath}</span>
        </p>
        {phase.kind === "loading" ? (
          <p role="status" className="py-6 text-center text-[13.5px] text-ink-soft">{t("trustReview.loading")}</p>
        ) : phase.kind === "error" ? (
          <div role="alert" className="rounded-2xl border-2 border-rose bg-rose/10 p-3">
            <p className="pcr-display text-[14px] text-rose-deep">{t("trustReview.failed")}</p>
            <p className="mt-1 text-[12.5px] leading-snug text-ink-soft">{phase.message}</p>
          </div>
        ) : (
          <>
            {phase.stale ? (
              <p role="status" className="rounded-xl border-2 border-amber bg-amber/10 px-3 py-2 text-[13px] font-bold text-ink">{t("trustReview.stale")}</p>
            ) : null}
            <p className="max-w-[68ch] text-[14px] leading-relaxed text-ink">
              {groups.length === 0 ? t("trustReview.none") : activeCount === 0 ? t("trustReview.leadText") : t("trustReview.lead")}
            </p>
            {phase.inspection.untrustedLaunchLimits.length > 0 ? (
              <div className="rounded-2xl border-2 border-dashed border-amber bg-amber/10 p-3">
                <p className="pcr-display text-[13.5px] leading-tight text-ink">{t("trustReview.limits")}</p>
                {phase.inspection.untrustedLaunchLimits.map(({ harness }) => (
                  <p key={harness} className="mt-1 max-w-[68ch] text-[12.5px] leading-snug text-ink-soft">
                    {t("trustReview.limits.PROJECT_CUSTOMIZATIONS_MAY_LOAD", { name: t(`settings.harness.name.${harness}`) })}
                  </p>
                ))}
              </div>
            ) : null}
            {groups.map(({ harness, groups: own }) => (
              <section key={harness} className="flex min-w-0 flex-col gap-2.5">
                <h3 className="flex items-center gap-2">
                  <span className="pcr-display text-[15px] text-ink">{t(`settings.harness.name.${harness}`)}</span>
                  <GuildBadge size="sm" tone="neutral">{own.reduce((sum, group) => sum + group.items.length, 0)}</GuildBadge>
                </h3>
                <dl className="flex min-w-0 flex-col gap-3">
                  {own.map((group) => (
                    <KindRow key={group.kind} group={group} />
                  ))}
                </dl>
              </section>
            ))}
            <ReleaseCliNote {...clis} />
          </>
        )}
      </div>
    </GuildModal>
  );
}
