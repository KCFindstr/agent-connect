/**
 * Tool approval: full non-truncated `canonicalPayload`, UTF-8 byte length (verified against the
 * daemon's `payloadByteLen`), digest, cwd, risk, and only the choices the vendor actually offered.
 *
 * Gate (P0-03), identical on desktop, tablet, and phone: a long payload must be opened, scrolled to its
 * end, and acknowledged; the acknowledgement is bound to (approvalId, digest, daemonEpoch, connGen).
 * Remote Allow additionally needs the freshly fetched action-bound view and its server challenge, and
 * the `RemoteApprovalPolicy` may keep Allow desktop-only. The click handler re-verifies the gate and
 * takes a synchronous submission lock, so double clicks / Enter spam cannot bypass or duplicate.
 * Deny / Cancel are never gated.
 */
import type {
  ApprovalChoice,
  ApprovalFullPayloadView,
  ApprovalRecord,
  ApprovalRiskClass,
  RemoteApprovalPolicy,
} from "@agc/shared-types";
import { FileDown, Monitor, ShieldAlert, TriangleAlert } from "lucide-react";
import type { ReactElement } from "react";
import { useRef, useState } from "react";

import type { TranslateFn } from "../../../i18n";
import { useI18n } from "../../../i18n";
import { useGuildStore } from "../../../stores";
import type { GuildButtonVariant, JewelTone } from "../../../ui";
import { GuildBadge, GuildButton, cx, useLatestRef } from "../../../ui";
import { IsolatedLabel, countBidiControls } from "../../shared/bidiSafe";
import { formatCountdown, useNow } from "../../shared/useNow";
import type { ApprovalGateBlock } from "./approvalGate";
import { approvalAllowBlock } from "./approvalGate";
import { FullCommandGate } from "./FullCommandGate";
import { reviewBindingKey, utf8ByteLength } from "./remotePolicy";

const RISK_TONE: Readonly<Record<ApprovalRiskClass, JewelTone>> = { low: "mint", medium: "gold", high: "rose" };
const CHOICE_VARIANT: Readonly<Record<ApprovalChoice, GuildButtonVariant>> = {
  allow_once: "mint",
  allow_always: "sky",
  reject_once: "rose",
  reject_always: "rose",
  cancel: "ghost",
};

/** One renderable decision; `choiceId` is the opaque vendor id, or `null` when the vendor offered none. */
export interface DecisionOption {
  key: string;
  choiceId: string | null;
  normalizedChoice: ApprovalChoice;
  label: string;
}

/** Only what the daemon offered: vendor choices verbatim, else the server's allowed normalized choices. */
export function decisionOptions(approval: ApprovalRecord, view: ApprovalFullPayloadView | undefined, t: TranslateFn): DecisionOption[] {
  const tagged = approval.requestPayload ?? view?.payload;
  const offered = tagged?.kind === "tool_approval" ? tagged.offeredChoices : approval.offeredChoices;
  if (offered && offered.length > 0) {
    return offered.map((choice) => ({ key: `id:${choice.choiceId}`, choiceId: choice.choiceId, normalizedChoice: choice.normalizedChoice, label: choice.label }));
  }
  const allowed = approval.allowedChoices.length > 0 ? approval.allowedChoices : (view?.allowedChoices ?? []);
  return allowed.map((choice) => ({ key: `n:${choice}`, choiceId: null, normalizedChoice: choice, label: t(`approvals.choice.${choice}`) }));
}

function isAllow(choice: ApprovalChoice): boolean {
  return choice === "allow_once" || choice === "allow_always";
}

const BLOCK_MESSAGE: Readonly<Record<ApprovalGateBlock, Parameters<TranslateFn>[0]>> = {
  payload_not_loaded: "approvals.needsFullView",
  byte_length_mismatch: "approvals.byteMismatch",
  review_required: "approvals.gate",
  remote_view_required: "approvals.needsFullView",
  read_and_stop_only: "approvals.remote.readAndStop",
  high_risk: "approvals.remote.highRisk",
};

export interface ToolApprovalCardProps {
  approval: ApprovalRecord;
  childName: string | null;
  highlighted: boolean;
  /** Remote (Companion) surfaces: remote Allow needs the fetched view + challenge and obeys the policy. */
  remote: boolean;
  remotePolicy: RemoteApprovalPolicy | null;
  /** The authorized full view, already checked against this approval's binding. */
  view: ApprovalFullPayloadView | undefined;
}

export function ToolApprovalCard({ approval, childName, highlighted, remote, remotePolicy, view }: ToolApprovalCardProps): ReactElement {
  const { t } = useI18n();
  const now = useNow(1000);
  const fetchApprovalPayload = useGuildStore((state) => state.fetchApprovalPayload);
  const decideApproval = useGuildStore((state) => state.decideApproval);
  const bindingKey = reviewBindingKey(approval);
  const [acknowledgedKey, setAcknowledgedKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [deciding, setDeciding] = useState<string | null>(null);
  const submittingRef = useRef(false);

  const payload = approval.canonicalPayload !== "" ? approval.canonicalPayload : (view?.canonicalPayload ?? "");
  const declaredBytes = view?.payloadByteLen ?? approval.payloadByteLen;
  const actualBytes = payload === "" ? null : utf8ByteLength(payload);
  const byteMismatch = actualBytes !== null && actualBytes !== declaredBytes;
  const riskClass = view?.riskClass ?? approval.riskClass;
  const allowBlock = approvalAllowBlock({
    payload,
    declaredByteLength: declaredBytes,
    bindingKey,
    acknowledgedKey,
    remote,
    remotePolicy,
    riskClass,
    hasBoundChallenge: Boolean(view?.remoteChallengeToken),
  });
  const allowBlockRef = useLatestRef(allowBlock);
  const options = decisionOptions(approval, view, t);
  const policyBlock = allowBlock === "read_and_stop_only" || allowBlock === "high_risk" ? allowBlock : null;
  const needsFetch = payload === "" || (remote && !view);
  const bidiCount = countBidiControls(payload) + countBidiControls(approval.title) + countBidiControls(approval.cwd ?? "");

  const load = async (): Promise<void> => {
    setLoading(true);
    await fetchApprovalPayload(approval.approvalId);
    setLoading(false);
  };

  const decide = async (option: DecisionOption): Promise<void> => {
    if (submittingRef.current) return;
    // Re-verify the gate at submission time, not just at render time.
    if (isAllow(option.normalizedChoice) && allowBlockRef.current !== null) return;
    submittingRef.current = true;
    setDeciding(option.key);
    try {
      await decideApproval(approval, { choice: option.normalizedChoice, choiceId: option.choiceId });
    } finally {
      submittingRef.current = false;
      setDeciding(null);
    }
  };

  return (
    <article
      aria-label={approval.title}
      className={cx("flex flex-col gap-2.5 rounded-2xl border-2 bg-parchment-elevated p-3 shadow-sm", highlighted ? "border-rose" : "border-gold/70")}
    >
      <header className="flex flex-wrap items-center gap-1.5">
        <h3 className="pcr-display min-w-0 flex-1 text-[14px] text-ink">
          <IsolatedLabel text={approval.title} />
        </h3>
        <GuildBadge size="sm" tone={RISK_TONE[riskClass]} variant="solid">
          {t(`approvals.risk.${riskClass}`)}
        </GuildBadge>
      </header>
      <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
        {childName ? (
          <GuildBadge size="sm" tone="lavender">
            <IsolatedLabel text={t("approvals.fromChild", { name: childName })} />
          </GuildBadge>
        ) : null}
        <GuildBadge size="sm" tone="neutral" variant="outline">{t("approvals.bytes", { size: declaredBytes })}</GuildBadge>
        {payload === "" ? null : <GuildBadge size="sm" tone="neutral" variant="outline">{t("approvals.lines", { count: payload.split("\n").length })}</GuildBadge>}
        <span className="text-ink-muted">{t("approvals.expiresIn", { time: formatCountdown(Date.parse(approval.expiresAt), now) })}</span>
      </div>
      {byteMismatch ? (
        <p role="alert" className="flex items-start gap-1.5 rounded-xl border-2 border-rose bg-rose/12 px-2.5 py-1.5 text-[12.5px] font-extrabold text-rose-deep">
          <ShieldAlert size={15} aria-hidden="true" className="mt-0.5 flex-none" />
          {t("approvals.byteMismatchDetail", { declared: declaredBytes, actual: actualBytes ?? 0 })}
        </p>
      ) : null}
      {bidiCount > 0 ? (
        <p role="alert" className="flex items-start gap-1.5 rounded-xl border-2 border-amber bg-amber/12 px-2.5 py-1.5 text-[12px] font-bold text-ink">
          <TriangleAlert size={14} aria-hidden="true" className="mt-0.5 flex-none text-amber-deep" />
          {t("approvals.bidiWarning", { count: bidiCount })}
        </p>
      ) : null}
      {needsFetch ? (
        <GuildButton size="sm" variant="sky" leadingIcon={<FileDown />} loading={loading} onClick={() => void load()}>
          {t("approvals.loadPayload")}
        </GuildButton>
      ) : null}
      {payload === "" ? null : (
        <FullCommandGate
          key={bindingKey}
          payload={payload}
          byteLength={declaredBytes}
          acknowledged={acknowledgedKey === bindingKey}
          onAcknowledge={() => setAcknowledgedKey(bindingKey)}
        />
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
        {approval.cwd ? (
          <>
            <dt className="font-bold text-ink-muted">{t("approvals.cwd")}</dt>
            <dd className="min-w-0 font-mono break-all text-ink">
              <IsolatedLabel text={approval.cwd} />
            </dd>
          </>
        ) : null}
        <dt className="font-bold text-ink-muted">{t("approvals.digest")}</dt>
        <dd className="min-w-0 font-mono break-all text-ink">{approval.canonicalActionDigest}</dd>
      </dl>
      {allowBlock !== null && policyBlock === null && !needsFetch ? (
        <p className="text-[12px] font-bold text-rose-deep">{t(BLOCK_MESSAGE[allowBlock])}</p>
      ) : null}
      {options.length === 0 ? (
        <p role="note" className="flex items-start gap-1.5 rounded-xl border-2 border-dashed border-sky/60 px-2.5 py-1.5 text-[12px] text-ink-soft">
          <Monitor size={14} aria-hidden="true" className="mt-0.5 flex-none" />
          {needsFetch ? t("approvals.choicesAfterLoad") : t("approvals.choicesDesktopOnly")}
        </p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {policyBlock !== null && options.some((option) => isAllow(option.normalizedChoice)) ? (
            <GuildButton size="sm" variant="ghost" leadingIcon={<Monitor />} disabled>
              {t(BLOCK_MESSAGE[policyBlock])}
            </GuildButton>
          ) : null}
          {options
            .filter((option) => !(policyBlock !== null && isAllow(option.normalizedChoice)))
            .map((option) => (
              <GuildButton
                key={option.key}
                size="sm"
                variant={CHOICE_VARIANT[option.normalizedChoice]}
                disabled={(isAllow(option.normalizedChoice) && allowBlock !== null) || (deciding !== null && deciding !== option.key)}
                loading={deciding === option.key}
                onClick={() => void decide(option)}
              >
                <IsolatedLabel text={option.label} />
              </GuildButton>
            ))}
        </div>
      )}
    </article>
  );
}
