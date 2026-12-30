/** What a sent message names or took along, read from its request as the daemon does it (`ChatMessageRefs` in acr-core). */
import type { AttributedContextBlock, ChatArtifactMention, ChatBtwMention, ChatMessageRefs, ChatSentComment, OperationAdmissionRequest } from "@acr/shared-types";

/** Line comments and image regions are written by `composerModel`, their text last. */
const COMMENT_KINDS: ReadonlySet<string> = new Set(["artifact_comment", "diff_comment", "file_comment", "image_annotation"]);
const COMMENT_TEXT = "\nComment: ";

/** A comment that already went out once, to send it again. */
export function sentCommentBlock({ label, text }: ChatSentComment): AttributedContextBlock {
  return { sourceKind: "file_comment", sourceLabel: label, content: `Target: ${label}${COMMENT_TEXT}${text}` };
}

export function messageRefs(
  { input, mentions = [] }: Pick<OperationAdmissionRequest, "input" | "mentions">,
  artifacts: readonly ChatArtifactMention[] = [],
  btws: readonly ChatBtwMention[] = [],
): ChatMessageRefs {
  const args = input.kind === "registry_command" ? input.request.structuredArgs : null;
  const blocks = input.kind === "literal_prompt" ? input.attributedContext : args?.kind === "context" ? args.blocks : [];
  const comments = blocks.flatMap(({ sourceKind, sourceLabel, content }) => {
    const at = COMMENT_KINDS.has(sourceKind) ? content.indexOf(COMMENT_TEXT) : -1;
    return at === -1 ? [] : [{ label: sourceLabel, text: content.slice(at + COMMENT_TEXT.length) }];
  });
  return {
    ...(input.kind === "registry_command" ? { isCommand: true } : {}),
    ...(mentions.length > 0 ? { fileMentions: mentions.map(({ path }) => path) } : {}),
    ...(artifacts.length > 0 ? { artifactMentions: artifacts.map(({ artifactId, title }) => ({ artifactId, title })) } : {}),
    ...(comments.length > 0 ? { comments } : {}),
    ...(btws.length > 0 ? { btwMentions: btws } : {}),
  };
}
