/** "Keep planning" on a plan carries an optional note; Approve never does. */
import type { ApprovalChoice, ApprovalDecisionRequest, ApprovalRecord } from "@acr/shared-types";

import { translate } from "../../../i18n";
import { createDemoSandboxClient } from "../../../services/demoSandbox";
import type { DaemonClient } from "../../../services/types";
import { collectPendingApprovals } from "../../../stores/selectors";
import { installClient } from "../../../stores/guild/support";
import { useGuildStore } from "../../../stores/guildStore";
import { useToastStore } from "../../../ui";
import { decisionOptions, planNoteOf } from "./ToolApprovalCard";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`planNote: ${message}`);
}

export async function runPlanNoteTests(): Promise<{ passed: number }> {
  let passed = 0;

  assert(planNoteOf("") === undefined && planNoteOf("  \n ") === undefined, "an empty note is left out");
  assert(planNoteOf("  Keep the old API  ") === "Keep the old API", "the note is trimmed");
  const long = "改".repeat(2000);
  const cut = planNoteOf(long);
  assert(cut !== undefined && new TextEncoder().encode(cut).length <= 4096, "the note fits 4096 bytes");
  assert(cut === "改".repeat(1365), "and is cut on a character boundary");
  const emoji = planNoteOf("a".repeat(4094) + "🙂");
  assert(emoji === "a".repeat(4094), "a character that does not fit is dropped whole");
  passed += 1;

  const initialState = useGuildStore.getState();
  const client = createDemoSandboxClient();
  const sent: ApprovalDecisionRequest[] = [];
  const wrapped: DaemonClient = {
    ...client,
    subscribe: () => () => undefined,
    decideApproval: async (request) => {
      sent.push(request);
      return "delivered";
    },
  };
  installClient(wrapped, () => undefined);
  const start = await client.getCampusSnapshot();
  const reset = (): void => {
    useGuildStore.setState({ capabilities: client.capabilities, confirmedEpoch: start.daemonEpoch, snapshot: start });
  };
  try {
    const approval = collectPendingApprovals(start).find((item) => item.allowedChoices.includes("reject_once") && item.allowedChoices.includes("allow_once"));
    assert(approval, "the demo has an approval that can be refused");
    const decide = async (choice: "allow_once" | "reject_once", note: string): Promise<ApprovalDecisionRequest | undefined> => {
      reset();
      await useGuildStore.getState().decideApproval(approval, { choice, choiceId: null, note: planNoteOf(note), remotePolicy: null });
      return sent.at(-1);
    };
    assert((await decide("reject_once", " Smaller steps "))?.note === "Smaller steps", "Keep planning sends the note");
    const empty = await decide("reject_once", "");
    assert(empty && !("note" in empty), "an empty note is not sent");
    const approve = await decide("allow_once", "Ignored");
    assert(approve?.choice === "allow_once" && !("note" in approve), "Approve never sends a note");
    assert(useToastStore.getState().toasts.every((toast) => toast.tone !== "danger"), "no error was shown");
    passed += 1;

    const enT = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]): string => translate("en", key, params);
    const zhT = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]): string => translate("zh-CN", key, params);
    const codexApproval: ApprovalRecord = {
      ...approval,
      requestPayload: undefined,
      allowedChoices: ["allow_once", "allow_always", "reject_once", "cancel"] satisfies ApprovalChoice[],
      offeredChoices: [
        { choiceId: "accept", normalizedChoice: "allow_once", label: "Allow once" },
        { choiceId: "acceptForSession", normalizedChoice: "allow_always", label: "Allow for session" },
        { choiceId: "decline", normalizedChoice: "reject_once", label: "Decline" },
        { choiceId: "cancel", normalizedChoice: "cancel", label: "Cancel turn" },
      ],
    };
    const standardEn = decisionOptions(codexApproval, undefined, enT);
    assert(
      standardEn.map((opt) => `${opt.choiceId}:${opt.label}`).join("|") ===
        "accept:Approve once|acceptForSession:Always approve in session|decline:Deny|cancel:Cancel",
      "real Codex offered choices use concise localized labels while keeping opaque choiceIds",
    );
    const standardZh = decisionOptions(codexApproval, undefined, zhT);
    assert(
      standardZh.map((opt) => opt.label).join("|") === "仅批准一次|本会话始终批准|拒绝|取消",
      "real Codex offered choices localize cleanly into zh-CN",
    );
    const acpApproval: ApprovalRecord = {
      ...approval,
      requestPayload: undefined,
      allowedChoices: ["allow_once", "allow_always", "reject_once"] satisfies ApprovalChoice[],
      offeredChoices: [
        { choiceId: "opt_once", normalizedChoice: "allow_once", label: "Allow once" },
        { choiceId: "opt_always_workspace", normalizedChoice: "allow_always", label: "Always allow in workspace" },
        { choiceId: "opt_reject", normalizedChoice: "reject_once", label: "Reject" },
      ],
    };
    const acpEn = decisionOptions(acpApproval, undefined, enT);
    assert(
      acpEn.map((opt) => opt.label).join("|") === "Allow once|Always allow in workspace|Reject",
      "unknown/ACP vendor choiceIds preserve verbatim vendor scope labels instead of misstating session scope",
    );
    const fallbackApproval: ApprovalRecord = {
      ...approval,
      requestPayload: undefined,
      allowedChoices: ["allow_once", "allow_always", "reject_once", "cancel"] satisfies ApprovalChoice[],
      offeredChoices: [],
    };
    assert(
      decisionOptions(fallbackApproval, undefined, enT).map((opt) => opt.label).join("|") === "Approve|Always approve|Deny|Cancel",
      "generic fallback allow_always avoids falsely claiming session-only scope",
    );
    const multiScopeApproval: ApprovalRecord = {
      ...approval,
      requestPayload: undefined,
      allowedChoices: ["allow_always", "reject_once"] satisfies ApprovalChoice[],
      offeredChoices: [
        { choiceId: "allow_dir", normalizedChoice: "allow_always", label: "Allow in /tmp" },
        { choiceId: "allow_all", normalizedChoice: "allow_always", label: "Allow everywhere" },
        { choiceId: "deny", normalizedChoice: "reject_once", label: "Decline" },
      ],
    };
    const multiEn = decisionOptions(multiScopeApproval, undefined, enT);
    assert(
      multiEn.map((opt) => opt.label).join("|") === "Allow in /tmp|Allow everywhere|Deny",
      "duplicate normalizedChoice variants keep verbatim vendor labels so users can tell them apart",
    );
    const onceOnlyApproval: ApprovalRecord = {
      ...approval,
      requestPayload: undefined,
      allowedChoices: ["allow_once", "reject_once", "cancel"] satisfies ApprovalChoice[],
      offeredChoices: [
        { choiceId: "accept", normalizedChoice: "allow_once", label: "Allow once" },
        { choiceId: "decline", normalizedChoice: "reject_once", label: "Decline" },
        { choiceId: "cancel", normalizedChoice: "cancel", label: "Cancel turn" },
      ],
    };
    assert(
      decisionOptions(onceOnlyApproval, undefined, enT).map((opt) => opt.label).join("|") === "Approve|Deny|Cancel",
      "without a session choice the one-time approval keeps the plain label",
    );
    const claudeSessionApproval: ApprovalRecord = {
      ...approval,
      requestPayload: undefined,
      allowedChoices: ["allow_once", "allow_always", "reject_once", "cancel"] satisfies ApprovalChoice[],
      offeredChoices: [
        { choiceId: "allow", normalizedChoice: "allow_once", label: "Allow" },
        { choiceId: "allowForSession", normalizedChoice: "allow_always", label: "Always allow in session" },
        { choiceId: "deny", normalizedChoice: "reject_once", label: "Deny" },
        { choiceId: "cancel", normalizedChoice: "cancel", label: "Deny & Interrupt" },
      ],
    };
    assert(
      decisionOptions(claudeSessionApproval, undefined, zhT).map((opt) => opt.label).join("|") === "仅批准一次|本会话始终批准|拒绝|取消",
      "Claude's session choice reads as a session-wide approval beside a one-time one",
    );
    passed += 1;
  } finally {
    client.dispose();
    useGuildStore.setState(initialState);
    useToastStore.getState().clearToasts();
  }
  return { passed };
}
