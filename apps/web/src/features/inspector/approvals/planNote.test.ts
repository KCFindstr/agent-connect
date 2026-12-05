/** "Keep planning" on a plan carries an optional note; Approve never does. */
import type { ApprovalDecisionRequest } from "@acr/shared-types";

import { createDemoSandboxClient } from "../../../services/demoSandbox";
import type { DaemonClient } from "../../../services/types";
import { collectPendingApprovals } from "../../../stores/selectors";
import { installClient } from "../../../stores/guild/support";
import { useGuildStore } from "../../../stores/guildStore";
import { useToastStore } from "../../../ui";
import { planNoteOf } from "./ToolApprovalCard";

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
  } finally {
    client.dispose();
    useGuildStore.setState(initialState);
    useToastStore.getState().clearToasts();
  }
  return { passed };
}
