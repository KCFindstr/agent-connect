/** Sends a message that failed or was stopped once more, with everything it named and took along. */
import type { DispatchTarget, SeatId } from "@acr/shared-types";

import type { ChatMessageEntry } from "../../../services";
import { openBtwMentions, useGuildStore } from "../../../stores";
import { isNativeTurnCommandId, matchCommandInvocation } from "./composerModel";
import { draftKey } from "./drafts";
import { editResendChatMessage } from "./editResendMessage";

/** `commandSeatId` is the agent whose `/` commands work in this chat, or null where there are none. */
export async function resendChatMessage(entry: ChatMessageEntry, target: DispatchTarget, commandSeatId: SeatId | null): Promise<void> {
  const attachments = (entry.attachments ?? []).filter(({ available }) => available !== false);
  if (entry.text.trim() === "" && attachments.length === 0) return;
  const { submitPrompt, invokeSlashCommand, commandCatalogsBySeat } = useGuildStore.getState();
  let command: { commandId: string; args: string; catalogRevision: number } | undefined;
  if (entry.isCommand && commandSeatId !== null) {
    const catalog = commandCatalogsBySeat[commandSeatId];
    const match = matchCommandInvocation(entry.text, catalog?.entries ?? []);
    if (!catalog || match?.kind !== "match") {
      // Not known any more, or several share the name: the message box lets the user choose.
      await editResendChatMessage(entry, draftKey("panel", target), commandSeatId);
      return;
    }
    if (!isNativeTurnCommandId(match.entry.commandId)) {
      await invokeSlashCommand(commandSeatId, match.entry, match.args);
      return;
    }
    command = { commandId: match.entry.commandId, args: match.args, catalogRevision: catalog.catalogRevision };
  }
  await submitPrompt(
    target,
    entry.text,
    {
      ...(command ? { command } : {}),
      attachmentIds: attachments.map(({ attachmentId }) => attachmentId),
      mentions: (entry.fileMentions ?? []).map((path) => ({ path })),
      artifactMentions: entry.artifactMentions ?? [],
      btwMentions: openBtwMentions(entry.btwMentions),
      sentComments: entry.comments ?? [],
    },
    attachments,
  );
}
