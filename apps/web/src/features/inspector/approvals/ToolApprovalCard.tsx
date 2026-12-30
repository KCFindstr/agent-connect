/**
 * Tool approval: full non-truncated `canonicalPayload`, UTF-8 byte length (verified against the
 * daemon's `payloadByteLen`), digest, cwd, risk, and only the choices the daemon actually allows.
 *
 * A matching authorized full view is authoritative over the summary record: its payload, tagged
 * variant, and `allowedChoices` win. Vendor choices are offered only where their normalized choice is
 * in that allowed set (opaque `choiceId`s forwarded verbatim), and membership is re-checked at submit.
 *
 * Allow requires the full canonical payload and matching byte length. Remote Allow additionally
 * requires the authorized full view and remote policy clearance. Submission rechecks the gate and locks synchronously.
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
import { useRef, useState } from "react";

import { useKeptText } from "../../../hooks";
import type { TranslateFn } from "../../../i18n";
import { useI18n } from "../../../i18n";
import { authoritativeAllowedChoices, authoritativeRequestPayload, useGuildStore } from "../../../stores";
import type { GuildButtonVariant, JewelTone } from "../../../ui";
import { GuildBadge, GuildButton, cx, useLatestRef } from "../../../ui";
import { OakConsole } from "../../shared/OakConsole";
import { BidiSafeText, IsolatedLabel, countHiddenControls } from "../../shared/bidiSafe";
import { handleListKey } from "../../shared/listEditing";
import { MarkdownLite } from "../../shared/MarkdownLite";
import { formatCountdown, useNow } from "../../shared/useNow";
import { BLOCK_MESSAGE, approvalAllowBlock, policyBlockOf } from "./approvalGate";
import { useApprovalPayloadLoader } from "./useApprovalPayloadLoader";
import { isLongPayload, lineCount, utf8ByteLength } from "./remotePolicy";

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

type KnownChoiceLabelKey = "approvals.choice.allow_once" | "approvals.choice.allow_session" | "approvals.choice.reject_once" | "approvals.choice.cancel";

/** Standard driver choice IDs whose exact scope semantics we know (Codex, Claude, Demo). */
const KNOWN_CHOICE_LABEL_KEY: Readonly<Record<string, KnownChoiceLabelKey>> = {
  accept: "approvals.choice.allow_once",
  allow: "approvals.choice.allow_once",
  approved: "approvals.choice.allow_once",
  acceptForSession: "approvals.choice.allow_session",
  allowForSession: "approvals.choice.allow_session",
  approved_for_session: "approvals.choice.allow_session",
  decline: "approvals.choice.reject_once",
  deny: "approvals.choice.reject_once",
  denied: "approvals.choice.reject_once",
  cancel: "approvals.choice.cancel",
  abort: "approvals.choice.cancel",
};

/**
 * Only what the daemon allows: vendor choices within the authoritative allowed set, else that set itself.
 * Applies concise localized copy only to known standard driver choice IDs where scope semantics are
 * guaranteed, preserving verbatim vendor labels for ACP or custom choices whose scope is vendor-defined.
 * Beside a session-wide approval, the one-time approval reads "Approve once" so the two never blur.
 */
export function decisionOptions(approval: ApprovalRecord, view: ApprovalFullPayloadView | undefined, t: TranslateFn): DecisionOption[] {
  const allowed = authoritativeAllowedChoices(approval, view);
  const tagged = authoritativeRequestPayload(approval, view);
  const offered = tagged?.kind === "tool_approval" ? tagged.offeredChoices : approval.offeredChoices;
  if (offered && offered.length > 0) {
    const filtered = offered.filter((choice) => allowed.includes(choice.normalizedChoice));
    const counts = new Map<ApprovalChoice, number>();
    for (const choice of filtered) {
      counts.set(choice.normalizedChoice, (counts.get(choice.normalizedChoice) ?? 0) + 1);
    }
    const hasSessionChoice = filtered.some((choice) => KNOWN_CHOICE_LABEL_KEY[choice.choiceId] === "approvals.choice.allow_session");
    return filtered.map((choice) => {
      const knownKey = KNOWN_CHOICE_LABEL_KEY[choice.choiceId];
      const useKnownLabel = knownKey !== undefined && (counts.get(choice.normalizedChoice) ?? 0) === 1;
      const labelKey = knownKey === "approvals.choice.allow_once" && hasSessionChoice ? "approvals.choice.allow_once_only" : knownKey;
      return {
        key: `id:${choice.choiceId}`,
        choiceId: choice.choiceId,
        normalizedChoice: choice.normalizedChoice,
        label: useKnownLabel && labelKey !== undefined ? t(labelKey) : choice.label,
      };
    });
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
  /** Remote (Companion) surfaces: remote Allow needs the fetched view and obeys the policy. */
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
  const decideApproval = useGuildStore((state) => state.decideApproval);
  const [deciding, setDeciding] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const [note, setNote] = useKeptText(`plan:${approval.approvalId}`);

  const payload = view?.canonicalPayload ?? (remote ? "" : approval.canonicalPayload);
  const declaredBytes = view?.payloadByteLen ?? approval.payloadByteLen;
  const actualBytes = payload === "" ? null : utf8ByteLength(payload);
  const byteMismatch = actualBytes !== null && actualBytes !== declaredBytes;
  const riskClass = view?.riskClass ?? approval.riskClass;
  const gateInput = {
    payload,
    declaredByteLength: declaredBytes,
    remote,
    remotePolicy,
    requireStepUpForHighRisk,
    riskClass,
    hasFullView: Boolean(view),
  };
  const allowBlock = approvalAllowBlock(gateInput);
  const gateRef = useLatestRef({ approval, payload, allowBlock });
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

  const { cardRef, failed, load, loading } = useApprovalPayloadLoader(approval.approvalId, needsFetch, remote);

  const decide = async (option: DecisionOption): Promise<void> => {
    if (submittingRef.current) return;
    if (!allowedRef.current.includes(option.normalizedChoice)) return;
    const latest = gateRef.current;
    if (latest.approval !== approval || latest.payload !== payload) return;
    if (isAllow(option.normalizedChoice) && latest.allowBlock !== null) return;
    submittingRef.current = true;
    setDeciding(option.key);
    try {
      const outcome = await decideApproval(approval, {
        choice: option.normalizedChoice,
        choiceId: option.choiceId,
        ...(plan !== null && option.normalizedChoice === "reject_once" ? { note: planNoteOf(note) } : {}),
        remotePolicy,
        requireStepUpForHighRisk,
      });
      if (outcome !== null) setNote("");
    } finally {
      submittingRef.current = false;
      setDeciding(null);
    }
  };

  return (
    <article
      ref={cardRef}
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
          {t(failed ? "common.retry" : "approvals.loadPayload")}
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
            onKeyDown={(event) => void handleListKey(event)}
            className="pcr-scroll min-w-0 resize-none rounded-xl border-[1.5px] border-gold bg-parchment-elevated px-2 py-1 text-[13px] text-ink outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
          />
        </>
      ) : payload === "" ? null : (
        <OakConsole wrap maxHeightClassName="max-h-40" label={isLongPayload(payload) ? t("approvals.fullCommand", { size: declaredBytes }) : undefined}>
          <BidiSafeText text={payload} reveal="all" />
        </OakConsole>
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
        <div className="sticky bottom-0 z-10 -mx-3 -mb-3 mt-1 flex flex-wrap gap-1.5 rounded-b-[calc(var(--radius-2xl)-1px)] border-t border-gold/30 bg-parchment-elevated/95 px-3 py-2 backdrop-blur-xs">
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
