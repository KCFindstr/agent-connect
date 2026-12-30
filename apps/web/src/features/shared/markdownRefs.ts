/**
 * Pure resolution of the live references inside a parsed Markdown document: `@mentions`, agent
 * links, and artifact refs. `collectMarkdownRefs` walks the AST once; `resolveMarkdownRefs` maps the
 * refs onto the current seats and pinned artifacts; `markdownRefsSignature` turns a resolution into a
 * primitive so a store subscription re-renders a message only when what it shows actually changes.
 */
import type { CampusSnapshot, ProjectId } from "@acr/shared-types";

import type { MentionDirectoryEntry } from "../../services";
import { MENTION_SEPARATOR, buildMentionDirectory, podSlug, resolveMention } from "../../services";
import { seatVisualFamily } from "../../ui/lib/assets";
import type { MarkdownAstBlock, MarkdownInlineNode } from "./markdownParser";

export interface MarkdownMentionRef {
  /** Stable lookup key shared by collection and rendering. */
  key: string;
  seatId?: string;
  handle: string;
  /** `Name·Pod` when the text right after the mention continues the canonical handle. */
  fullHandle?: string;
}

export interface MarkdownRefs {
  mentions: MarkdownMentionRef[];
  agentSeatIds: string[];
  artifactIds: string[];
  /** The document contains a `standalone_artifacts` block or an artifact ref / link. */
  hasArtifacts: boolean;
}

export interface ResolvedSeatRef {
  seatId: string;
  displayName: string;
  modelFamily: string;
  /** Text after the mention that belongs to the resolved handle (e.g. `·Core`), hidden in the chip. */
  consumed: string;
}

export interface ResolvedMarkdownRefs {
  mentions: ReadonlyMap<string, ResolvedSeatRef>;
  agents: ReadonlyMap<string, ResolvedSeatRef>;
  /** Pinned artifact titles by id (only artifacts that exist). */
  artifacts: ReadonlyMap<string, string>;
}

export const EMPTY_MARKDOWN_REFS: MarkdownRefs = Object.freeze({ mentions: [], agentSeatIds: [], artifactIds: [], hasArtifacts: false });

export const EMPTY_RESOLVED_REFS: ResolvedMarkdownRefs = Object.freeze({
  mentions: new Map<string, ResolvedSeatRef>(),
  agents: new Map<string, ResolvedSeatRef>(),
  artifacts: new Map<string, string>(),
});

/** Handle characters that may follow the `·` separator of a canonical `Name·Pod` handle. */
const POD_SLUG_RE = /^[\p{L}\p{N}_-]{1,64}/u;

/** The `·Pod` continuation of a mention, read from the text node that follows it. */
export function mentionContinuation(next: MarkdownInlineNode | undefined): string {
  if (!next || next.kind !== "text" || !next.text.startsWith(MENTION_SEPARATOR)) return "";
  const slug = POD_SLUG_RE.exec(next.text.slice(MENTION_SEPARATOR.length));
  return slug ? `${MENTION_SEPARATOR}${slug[0]}` : "";
}

/** Lookup key for one mention node (with the continuation it may absorb). */
export function mentionKey(node: Extract<MarkdownInlineNode, { kind: "agent_mention" }>, continuation: string): string {
  return node.seatId !== undefined ? `id:${node.seatId}` : `h:${node.handle.toLowerCase()}${continuation.toLowerCase()}`;
}

interface RefCollector {
  mentions: Map<string, MarkdownMentionRef>;
  agents: Set<string>;
  artifacts: Set<string>;
  hasArtifacts: boolean;
}

function collectInline(nodes: readonly MarkdownInlineNode[], out: RefCollector): void {
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!node) continue;
    switch (node.kind) {
      case "agent_mention": {
        const continuation = node.seatId === undefined ? mentionContinuation(nodes[i + 1]) : "";
        const key = mentionKey(node, continuation);
        if (!out.mentions.has(key)) {
          out.mentions.set(key, {
            key,
            handle: node.handle,
            ...(node.seatId !== undefined ? { seatId: node.seatId } : {}),
            ...(continuation ? { fullHandle: `${node.handle}${continuation}` } : {}),
          });
        }
        break;
      }
      case "artifact_ref":
        out.artifacts.add(node.artifactId);
        out.hasArtifacts = true;
        break;
      case "link":
        if (node.target.kind === "agent") out.agents.add(node.target.seatId);
        if (node.target.kind === "artifact") {
          out.artifacts.add(node.target.artifactId);
          out.hasArtifacts = true;
        }
        collectInline(node.children, out);
        break;
      case "strong":
      case "em":
      case "del":
        collectInline(node.children, out);
        break;
      case "image":
        if (node.source.kind === "artifact") out.hasArtifacts = true;
        break;
      case "text":
      case "code_span":
      case "directive":
        break;
    }
  }
}

function collectBlocks(blocks: readonly MarkdownAstBlock[], out: RefCollector): void {
  for (const block of blocks) {
    switch (block.kind) {
      case "heading":
      case "paragraph":
        collectInline(block.children, out);
        break;
      case "blockquote":
        collectBlocks(block.children, out);
        break;
      case "list":
        for (const item of block.items) {
          collectInline(item.children, out);
          if (item.blocks) collectBlocks(item.blocks, out);
        }
        break;
      case "table":
        for (const cell of block.headers) collectInline(cell, out);
        for (const row of block.rows) for (const cell of row) collectInline(cell, out);
        break;
      case "standalone_artifacts":
        for (const ref of block.refs) out.artifacts.add(ref.artifactId);
        out.hasArtifacts = true;
        break;
      case "code":
      case "hr":
        break;
    }
  }
}

/** Every mention, agent link, and artifact reference in a document, de-duplicated. */
export function collectMarkdownRefs(blocks: readonly MarkdownAstBlock[]): MarkdownRefs {
  const out: RefCollector = { mentions: new Map(), agents: new Set(), artifacts: new Set(), hasArtifacts: false };
  collectBlocks(blocks, out);
  if (out.mentions.size === 0 && out.agents.size === 0 && out.artifacts.size === 0 && !out.hasArtifacts) return EMPTY_MARKDOWN_REFS;
  return { mentions: [...out.mentions.values()], agentSeatIds: [...out.agents], artifactIds: [...out.artifacts], hasArtifacts: out.hasArtifacts };
}

/** True when resolving these refs needs the campus snapshot (seats). */
export function refsNeedSeats(refs: MarkdownRefs): boolean {
  return refs.mentions.length > 0 || refs.agentSeatIds.length > 0;
}

type BoardLookup = Readonly<Record<string, { artifacts: ReadonlyArray<{ artifactId: string; title: string }> }>>;

function seatRef(entry: MentionDirectoryEntry, consumed: string): ResolvedSeatRef {
  return { seatId: entry.seat.seatId, displayName: entry.seat.displayName, modelFamily: seatVisualFamily(entry.seat), consumed };
}

/**
 * Resolves refs against live seats (scoped to `projectId` for mentions when given) and pinned
 * artifacts (that project's board when given, else every loaded board). With `everyProject` a mention
 * reaches agents of other projects too, as it does in the message box.
 */
export function resolveMarkdownRefs(
  refs: MarkdownRefs,
  snapshot: CampusSnapshot | null,
  boards: BoardLookup,
  projectId?: ProjectId,
  everyProject = false,
): ResolvedMarkdownRefs {
  if (refs === EMPTY_MARKDOWN_REFS) return EMPTY_RESOLVED_REFS;
  const mentions = new Map<string, ResolvedSeatRef>();
  const agents = new Map<string, ResolvedSeatRef>();
  const artifacts = new Map<string, string>();

  if (snapshot && refsNeedSeats(refs)) {
    const directory = buildMentionDirectory(snapshot.seats, snapshot.projects);
    const scoped = projectId && !everyProject ? directory.filter((entry) => entry.seat.projectId === projectId) : directory;
    for (const ref of refs.mentions) {
      if (ref.seatId !== undefined) {
        const entry = scoped.find((candidate) => candidate.seat.seatId === ref.seatId);
        if (entry) mentions.set(ref.key, seatRef(entry, ""));
        continue;
      }
      const full = ref.fullHandle ? resolveMention(ref.fullHandle, scoped, projectId) : null;
      if (full && ref.fullHandle) {
        mentions.set(ref.key, seatRef(full, ref.fullHandle.slice(ref.handle.length)));
        continue;
      }
      const bare = resolveMention(ref.handle, scoped, projectId);
      if (bare) {
        // Only hide the continuation when it really is this seat's pod slug.
        const tail = ref.fullHandle ? ref.fullHandle.slice(ref.handle.length) : "";
        const ownTail = `${MENTION_SEPARATOR}${podSlug(bare.pod)}`;
        mentions.set(ref.key, seatRef(bare, tail && tail.toLowerCase() === ownTail.toLowerCase() ? tail : ""));
      }
    }
    for (const seatId of refs.agentSeatIds) {
      const entry = directory.find((candidate) => candidate.seat.seatId === seatId);
      if (entry) agents.set(seatId, seatRef(entry, ""));
    }
  }

  if (refs.artifactIds.length > 0) {
    const lists = projectId ? [boards[projectId]?.artifacts ?? []] : Object.values(boards).map((board) => board.artifacts);
    for (const artifactId of refs.artifactIds) {
      for (const list of lists) {
        const found = list.find((artifact) => artifact.artifactId === artifactId);
        if (found) {
          artifacts.set(artifactId, found.title);
          break;
        }
      }
    }
  }

  if (mentions.size === 0 && agents.size === 0 && artifacts.size === 0) return EMPTY_RESOLVED_REFS;
  return { mentions, agents, artifacts };
}

/** Primitive fingerprint of a resolution (changes exactly when the rendered chips would). */
export function markdownRefsSignature(resolved: ResolvedMarkdownRefs): string {
  if (resolved === EMPTY_RESOLVED_REFS) return "";
  const parts: string[] = [];
  for (const [key, seat] of resolved.mentions) parts.push(`m\u0001${key}\u0001${seat.seatId}\u0001${seat.displayName}\u0001${seat.modelFamily}\u0001${seat.consumed}`);
  for (const [key, seat] of resolved.agents) parts.push(`a\u0001${key}\u0001${seat.displayName}\u0001${seat.modelFamily}`);
  for (const [key, title] of resolved.artifacts) parts.push(`r\u0001${key}\u0001${title}`);
  return parts.join("\u0002");
}
