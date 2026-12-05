/**
 * Tool approval: full non-truncated `canonicalPayload`, UTF-8 byte length (verified against the
 * daemon's `payloadByteLen`), digest, cwd, risk, and only the choices the daemon actually allows.
 *
 * A matching authorized full view is authoritative over the summary record: its payload, tagged
 * variant, and `allowedChoices` win. Vendor choices are offered only where their normalized choice is
 * in that allowed set (opaque `choiceId`s forwarded verbatim), and membership is re-checked at submit.
 *
 * Allow requires the full canonical payload and matching byte length. Remote Allow additionally
 * requires a bound server challenge, remote policy clearance, and acknowledgement for commands
 * that need full review. Submission rechecks the gate and locks synchronously.
 */
import type {
  ApprovalChoice,
  ApprovalFullPayloadView,
  ApprovalRecord,
  ApprovalRiskClass,
  PendingRequestPayload,
  RemoteApprovalPolicy,
} from "@acr/shared-types";
import { FileDown, Monitor, ShieldAlert, TriangleAlert } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useRef, useState } from "react";

import type { TranslateFn } from "../../../i18n";
import { useI18n } from "../../../i18n";
import { authoritativeAllowedChoices, authoritativeRequestPayload, useGuildStore } from "../../../stores";
import type { GuildButtonVariant, JewelTone } from "../../../ui";
import { GuildBadge, GuildButton, cx, useLatestRef } from "../../../ui";
import { IsolatedLabel, countHiddenControls } from "../../shared/bidiSafe";
import { MarkdownLite } from "../../shared/MarkdownLite";
import { formatCountdown, useNow } from "../../shared/useNow";
import { BLOCK_MESSAGE, approvalAllowBlock, policyBlockOf } from "./approvalGate";
import { consoleOverflows, FullCommandGate } from "./FullCommandGate";
import { lineCount, reviewBindingKey, reviewIdentityKey, utf8ByteLength } from "./remotePolicy";

const RISK_TONE: Readonly<Record<ApprovalRiskClass, JewelTone>> = { low: "mint", medium: "gold", high: "rose" };
const CHOICE_VARIANT: Readonly<Record<ApprovalChoice, GuildButtonVariant>> = {
  allow_once: "mint",
  allow_always: "sky",
  reject_once: "rose",
  reject_always: "rose",
  cancel: "ghost",
};

const PLAN_LIMIT = 64 * 1024;
const NOTE_LIMIT = 4096;

/** The plan an agent asks to carry out (the CLI's own plan mode), bounded; null for every other request. */
export function planOf(payload: PendingRequestPayload | undefined): string | null {
  if (payload?.kind !== "plan") return null;
  return payload.plan.length > PLAN_LIMIT ? payload.plan.slice(0, PLAN_LIMIT) : payload.plan;
}

/** What "Keep planning" sends with the refusal: trimmed, at most 4096 UTF-8 bytes, none when empty. */
export function planNoteOf(text: string): string | undefined {
  const trimmed = text.trim();
  let bytes = 0;
  let end = 0;
  for (const char of trimmed) {
    const size = new TextEncoder().encode(char).length;
    if (bytes + size > NOTE_LIMIT) break;
    bytes += size;
    end += char.length;
  }
  const note = trimmed.slice(0, end).trimEnd();
  return note === "" ? undefined : note;
}

/** One renderable decision; `choiceId` is the opaque vendor id, or `null` when the vendor offered none. */
export interface DecisionOption {
  key: string;
  choiceId: string | null;
  normalizedChoice: ApprovalChoice;
  label: string;
}

/** Only what the daemon allows: vendor choices (verbatim) within the authoritative allowed set, else that set itself. */
export function decisionOptions(approval: ApprovalRecord, view: ApprovalFullPayloadView | undefined, t: TranslateFn): DecisionOption[] {
  const allowed = authoritativeAllowedChoices(approval, view);
  const tagged = authoritativeRequestPayload(approval, view);
  const offered = tagged?.kind === "tool_approval" ? tagged.offeredChoices : approval.offeredChoices;
  if (offered && offered.length > 0) {
    return offered
      .filter((choice) => allowed.includes(choice.normalizedChoice))
      .map((choice) => ({ key: `id:${choice.choiceId}`, choiceId: choice.choiceId, normalizedChoice: choice.normalizedChoice, label: choice.label }));
  }
  return allowed.map((choice) => ({ key: `n:${choice}`, choiceId: null, normalizedChoice: choice, label: t(`approvals.choice.${choice}`) }));
}

function isAllow(choice: ApprovalChoice): boolean {
  return choice === "allow_once" || choice === "allow_always";
}

export interface ToolApprovalCardProps {
  approval: ApprovalRecord;
  childName: string | null;
  highlighted: boolean;
  /** Remote (Companion) surfaces: remote Allow needs the fetched view + challenge and obeys the policy. */
  remote: boolean;
  remotePolicy: RemoteApprovalPolicy | null;
  requireStepUpForHighRisk?: boolean | null;
  /** The authorized full view, already checked against this approval's binding. */
  view: ApprovalFullPayloadView | undefined;
}

export function ToolApprovalCard({
  approval,
  childName,
  highlighted,
  remote,
  remotePolicy,
  requireStepUpForHighRisk = true,
  view,
}: ToolApprovalCardProps): ReactElement {
  const { t } = useI18n();
  const now = useNow(1000);
  const fetchApprovalPayload = useGuildStore((state) => state.fetchApprovalPayload);
  const decideApproval = useGuildStore((state) => state.decideApproval);
  const [loading, setLoading] = useState(false);
  const [deciding, setDeciding] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const consoleRef = useRef<HTMLPreElement>(null);
  const [acknowledgement, setAcknowledgement] = useState<{ key: string; payload: string } | null>(null);
  const [overflow, setOverflow] = useState<{ key: string; payload: string; value: boolean | null } | null>(null);
  const [note, setNote] = useState("");

  const payload = view?.canonicalPayload ?? (remote ? "" : approval.canonicalPayload);
  const declaredBytes = view?.payloadByteLen ?? approval.payloadByteLen;
  const reviewKey = reviewIdentityKey(reviewBindingKey(approval), declaredBytes, payload);
  const actualBytes = payload === "" ? null : utf8ByteLength(payload);
  const byteMismatch = actualBytes !== null && actualBytes !== declaredBytes;
  const riskClass = view?.riskClass ?? approval.riskClass;
  const reportOverflow = useCallback((value: boolean | null) => {
    setOverflow({ key: reviewKey, payload, value });
  }, [reviewKey, payload]);
  const gateInput = {
    payload,
    declaredByteLength: declaredBytes,
    reviewKey,
    renderedOverflow: overflow?.key === reviewKey && overflow.payload === payload ? overflow.value : null,
    acknowledgement,
    remote,
    remotePolicy,
    requireStepUpForHighRisk,
    riskClass,
    hasBoundChallenge: Boolean(view?.remoteChallengeToken),
  };
  const allowBlock = approvalAllowBlock(gateInput);
  const gateInputRef = useLatestRef(gateInput);
  const allowedRef = useLatestRef(authoritativeAllowedChoices(approval, view));
  // A plan to approve (the CLI's own plan mode): read as text on the desktop, answered with two plain choices.
  const plan = remote ? null : planOf(authoritativeRequestPayload(approval, view));
  const planChoices = plan === null ? [] : decisionOptions(approval, view, t).filter((option) => option.normalizedChoice === "allow_once" || option.normalizedChoice === "reject_once");
  const options =
    planChoices.length > 0
      ? planChoices.map((option) => ({ ...option, label: t(option.normalizedChoice === "allow_once" ? "plan.approve" : "plan.keepPlanning") }))
      : decisionOptions(approval, view, t);
  const policyBlock = policyBlockOf(allowBlock);
  const needsFetch = payload === "" || (remote && !view);
  const cwd = view?.payload?.kind === "tool_approval" ? view.payload.cwd : approval.cwd;
  const hiddenCount = countHiddenControls(payload, "all") + countHiddenControls(approval.title) + countHiddenControls(cwd ?? "", "all");

  const load = async (): Promise<void> => {
    setLoading(true);
    await fetchApprovalPayload(approval.approvalId);
    setLoading(false);
  };

  const decide = async (option: DecisionOption): Promise<void> => {
    if (submittingRef.current) return;
    // Read the live console size, including changes the observer hasn't reported yet.
    if (!allowedRef.current.includes(option.normalizedChoice)) return;
    const latest = gateInputRef.current;
    if (latest.reviewKey !== reviewKey || latest.payload !== payload) return;
    if (isAllow(option.normalizedChoice) && approvalAllowBlock({
      ...latest,
      renderedOverflow: latest.remote ? consoleOverflows(consoleRef.current) : null,
    }) !== null) return;
    submittingRef.current = true;
    setDeciding(option.key);
    try {
      await decideApproval(approval, {
        choice: option.normalizedChoice,
        choiceId: option.choiceId,
        ...(plan !== null && option.normalizedChoice === "reject_once" ? { note: planNoteOf(note) } : {}),
        remotePolicy,
        requireStepUpForHighRisk,
      });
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
        {plan === null ? (
          <GuildBadge size="sm" tone={RISK_TONE[riskClass]} variant="solid">
            {t(`approvals.risk.${riskClass}`)}
          </GuildBadge>
        ) : null}
      </header>
      <div className={cx("flex flex-wrap items-center gap-1.5 text-[12px]", plan !== null && !childName && approval.expiresAt === null && "hidden")}>
        {childName ? (
          <GuildBadge size="sm" tone="lavender">
            <IsolatedLabel text={t("approvals.fromChild", { name: childName })} />
          </GuildBadge>
        ) : null}
        {plan === null ? <GuildBadge size="sm" tone="neutral" variant="outline">{t("approvals.bytes", { size: declaredBytes })}</GuildBadge> : null}
        {payload === "" || plan !== null ? null : <GuildBadge size="sm" tone="neutral" variant="outline">{t("approvals.lines", { count: lineCount(payload) })}</GuildBadge>}
        {approval.expiresAt === null ? null : <span className="text-ink-muted">{t("approvals.expiresIn", { time: formatCountdown(Date.parse(approval.expiresAt), now) })}</span>}
      </div>
      {byteMismatch ? (
        <p role="alert" className="flex items-start gap-1.5 rounded-xl border-2 border-rose bg-rose/12 px-2.5 py-1.5 text-[12.5px] font-extrabold text-rose-deep">
          <ShieldAlert size={15} aria-hidden="true" className="mt-0.5 flex-none" />
          {t("approvals.byteMismatchDetail", { declared: declaredBytes, actual: actualBytes ?? 0 })}
        </p>
      ) : null}
      {hiddenCount > 0 ? (
        <p role="alert" className="flex items-start gap-1.5 rounded-xl border-2 border-amber bg-amber/12 px-2.5 py-1.5 text-[12px] font-bold text-ink">
          <TriangleAlert size={14} aria-hidden="true" className="mt-0.5 flex-none text-amber-deep" />
          {t("approvals.bidiWarning", { count: hiddenCount })}
        </p>
      ) : null}
      {needsFetch ? (
        <GuildButton size="sm" variant="sky" leadingIcon={<FileDown />} loading={loading} onClick={() => void load()}>
          {t("approvals.loadPayload")}
        </GuildButton>
      ) : null}
      {plan !== null ? (
        <>
          <div className="pcr-scroll max-h-80 overflow-y-auto rounded-xl border border-gold/40 bg-parchment px-3 py-2">
            <MarkdownLite text={plan} />
          </div>
          <textarea
            value={note}
            rows={Math.min(5, Math.max(2, note.split("\n").length))}
            placeholder={t("plan.notePlaceholder")}
            aria-label={t("plan.notePlaceholder")}
            disabled={deciding !== null}
            onChange={(event) => setNote(event.target.value)}
            className="pcr-scroll min-w-0 resize-none rounded-xl border-[1.5px] border-gold bg-parchment-elevated px-2 py-1 text-[13px] text-ink outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
          />
        </>
      ) : payload === "" ? null : (
        <FullCommandGate
          key={remote ? `remote:${reviewKey}` : `desktop:${reviewKey}`}
          payload={payload}
          byteLength={declaredBytes}
          review={remote ? {
            consoleRef,
            overflow: gateInput.renderedOverflow,
            acknowledged: acknowledgement?.key === reviewKey && acknowledgement.payload === payload,
            onOverflowChange: reportOverflow,
            onAcknowledge: () => setAcknowledgement({ key: reviewKey, payload }),
          } : undefined}
        />
      )}
      {cwd ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
          <dt className="font-bold text-ink-muted">{t("approvals.cwd")}</dt>
          <dd className="min-w-0 font-mono break-all text-ink">
            <IsolatedLabel text={cwd} reveal="all" />
          </dd>
        </dl>
      ) : null}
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
