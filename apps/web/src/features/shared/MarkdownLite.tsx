/**
 * Safe rich Markdown renderer for chat, Project Talk, and whiteboard text. `parseMarkdown` (strict
 * O(n) AST, bounded input) feeds React nodes only: there is no HTML injection anywhere. Rich nodes
 * become interactive where the workbench can open them: agent / file / artifact chips, verified
 * workspace paths in inline `code`, highlighted code fences with copy, sandboxed inline HTML embeds,
 * GFM tables, task lists, and embedded workspace files / artifacts (`FileEmbed`). Every text leaf renders through
 * `BidiSafeText`, so bidi controls show as visible markers instead of silently reordering text.
 *
 * `MarkdownLite` is memoized on its text and rich context, so typing in a composer never re-renders
 * the chat history above it; store subscriptions select primitives and fire only when a message's
 * own chips would change.
 */
import type { ProjectId, SeatId } from "@acr/shared-types";
import { Square, SquareCheckBig } from "lucide-react";
import type { CSSProperties, MouseEvent, ReactElement, ReactNode } from "react";
import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react";

import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import type { DaemonClient } from "../../services";
import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { cx } from "../../ui";
import { openRichTarget } from "../workbench/openRichTarget";
import { BidiSafeText } from "./bidiSafe";
import { FileEmbed } from "./FileEmbed";
import { CodeBlock } from "./HighlightedCode";
import { InlineHtmlArtifact } from "./InlineHtmlArtifact";
import type { MarkdownAstBlock, MarkdownInlineNode, ParsedMarkdownDocument, RichLinkTarget, StandaloneArtifactRef, TableAlignment } from "./markdownParser";
import {
  MAX_MARKDOWN_CHARS,
  directiveDisplay,
  extractFileCandidates,
  normalizeAbsoluteLocalPath,
  parseMarkdown,
  parseMarkdownInline,
  standaloneArtifactRefs,
} from "./markdownParser";
import type { MarkdownRefs, ResolvedMarkdownRefs } from "./markdownRefs";
import {
  EMPTY_RESOLVED_REFS,
  collectMarkdownRefs,
  markdownRefsSignature,
  mentionContinuation,
  mentionKey,
  refsNeedSeats,
  resolveMarkdownRefs,
} from "./markdownRefs";
import { AgentChip, ArtifactChip, CommandChip, ExternalRichLink, FileChip, FileCodeLink, StatusChip } from "./RichChips";
import type { RichMenuTarget } from "./richMenu";
import { pathBasename } from "./richMedia";
import { useCanOpenRichTargets } from "./useCanOpenRichTargets";
import { workspacePathCache } from "./workspacePathCache";

/** Where rich references in this text live (scopes mentions, artifacts, and file paths). */
export interface MarkdownRichContext {
  projectId?: ProjectId;
  /** Seat whose worktree file paths resolve against (project root otherwise). */
  seatId?: SeatId;
  /** Verified workspace-relative directory of the source Markdown file (e.g. `docs` for `docs/guide.md`). */
  baseDir?: string;
  /** Verified workspace-relative path of the source Markdown file (used to scope inline HTML `<base href>`). */
  sourceRelPath?: string;
  /** Keep inline HTML fences strictly offline even on trusted projects (standalone file previews). */
  strictOffline?: boolean;
  /** Do not resolve relative workspace links and embeds against the active project root (e.g. outside-workspace absolute Markdown files). */
  disableWorkspaceRelativeImages?: boolean;
}

/** Compact chat type scale, used when the caller does not supply its own. */
const DEFAULT_TYPE_SCALE = "text-[13px] leading-[1.45]";

const EMPTY_PATHS: ReadonlySet<string> = new Set<string>();

/** Projects whose whiteboard a message asked to load, with the time of the last request. */
const boardRequests = new Map<string, number>();
const BOARD_RETRY_MS = 30_000;
let lastPathCacheContentGen: number | null = null;
let lastPathCheckSession: number | null = null;

/** Text a person typed: shown line by line, with what the message box had marked in it. */
export interface TypedText {
  /** The text starts with a `/command` that ran as one. */
  command?: boolean;
  /** Project files named as `@path`. */
  files?: readonly string[];
  /** An `@name` can mean an agent of another project, as in a chat. */
  everyProject?: boolean;
}

interface RenderEnv {
  t: TranslateFn;
  typed?: TypedText;
  projectId?: ProjectId;
  seatId?: SeatId;
  sourceRelPath?: string;
  strictOffline?: boolean;
  disableWorkspaceRelativeImages?: boolean;
  interactive: boolean;
  /** Rendering the text of a link, whose click belongs to that link. */
  nested?: boolean;
  canOpenLocalFiles: boolean;
  verifiedPaths: ReadonlySet<string>;
  resolved: ResolvedMarkdownRefs;
}

// ── Live references ─────────────────────────────────────────────────────────

/** Batch-verifies inline `code` path candidates; returns the verified set (cached results first). */
function useVerifiedPaths(
  blocks: readonly MarkdownAstBlock[],
  projectId: ProjectId | undefined,
  seatId: SeatId | undefined,
  interactive: boolean,
): ReadonlySet<string> {
  const canRead = useGuildStore((state) => state.capabilities.workspaceFileRead);
  const contentGen = useGuildStore((state) => state.contentGen);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const connected = useGuildStore((state) => state.confirmedEpoch !== null);
  const candidates = useMemo(() => extractFileCandidates(blocks).filter((path) => !normalizeAbsoluteLocalPath(path)), [blocks]);
  // A streaming message re-parses per chunk: key on content so unchanged candidates never re-query.
  const scope =
    interactive && canRead && projectId && candidates.length > 0
      ? `${contentGen}\u0001${projectId}\u0001${seatId ?? ""}\u0001${candidates.join("\u0000")}`
      : "";
  const candidatesRef = useRef(candidates);
  candidatesRef.current = candidates;
  const cached = useMemo(() => {
    if (!scope || !projectId) return EMPTY_PATHS;
    if (lastPathCacheContentGen !== null && lastPathCacheContentGen !== contentGen) {
      workspacePathCache.clear();
    }
    lastPathCacheContentGen = contentGen;
    const hits = new Set<string>();
    for (const path of candidatesRef.current) if (workspacePathCache.getCached(projectId, path, seatId) === true) hits.add(path);
    return hits.size > 0 ? hits : EMPTY_PATHS;
  }, [scope, projectId, seatId, contentGen]);
  const [verified, setVerified] = useState<{ scope: string; paths: ReadonlySet<string> }>({ scope: "", paths: EMPTY_PATHS });

  useEffect(() => {
    // A check that a dropped connection cut short runs again on the next one; known paths stay links meanwhile.
    if (!scope || !projectId || !connected) return undefined;
    if (lastPathCacheContentGen !== null && lastPathCacheContentGen !== contentGen) {
      workspacePathCache.clear();
    }
    lastPathCacheContentGen = contentGen;
    // Checks still open on the previous connection fail with it, so this one asks for itself.
    if (lastPathCheckSession !== sessionGen) workspacePathCache.retirePending();
    lastPathCheckSession = sessionGen;
    let alive = true;
    let client: DaemonClient;
    try {
      client = getClient();
    } catch {
      return undefined;
    }
    void workspacePathCache.verifyPaths(client, projectId, candidatesRef.current, seatId).then((paths) => {
      if (alive) setVerified({ scope, paths });
    });
    return () => {
      alive = false;
    };
  }, [scope, projectId, seatId, contentGen, sessionGen, connected]);

  return verified.scope === scope && scope ? verified.paths : cached;
}

/** Resolves mentions / agent links / artifact refs, re-rendering only when a resolution changes. */
function useResolvedRefs(refs: MarkdownRefs, projectId: ProjectId | undefined, everyProject: boolean): ResolvedMarkdownRefs {
  const needsSeats = refsNeedSeats(refs);
  const needsBoards = refs.hasArtifacts;
  const signature = useGuildStore((state) =>
    needsSeats || needsBoards
      ? markdownRefsSignature(resolveMarkdownRefs(refs, needsSeats ? state.snapshot : null, needsBoards ? state.whiteboardsByProject : {}, projectId, everyProject))
      : "",
  );
  const boardLoaded = useGuildStore((state) => (projectId && needsBoards ? state.whiteboardsByProject[projectId] !== undefined : true));

  useEffect(() => {
    if (boardLoaded || !projectId) return;
    const last = boardRequests.get(projectId) ?? 0;
    if (Date.now() - last < BOARD_RETRY_MS) return;
    boardRequests.set(projectId, Date.now());
    void useGuildStore.getState().refreshWhiteboard(projectId);
  }, [boardLoaded, projectId]);

  return useMemo(() => {
    if (!signature) return EMPTY_RESOLVED_REFS;
    const state = useGuildStore.getState();
    return resolveMarkdownRefs(refs, state.snapshot, state.whiteboardsByProject, projectId, everyProject);
  }, [signature, refs, projectId, everyProject]);
}

// ── Inline nodes ────────────────────────────────────────────────────────────

/** Plain text of inline nodes (tooltips and accessible names). */
function inlineText(nodes: readonly MarkdownInlineNode[]): string {
  let out = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
      case "code_span":
        out += node.text;
        break;
      case "strong":
      case "em":
      case "del":
      case "link":
        out += inlineText(node.children);
        break;
      case "image":
        out += node.alt;
        break;
      case "agent_mention":
      case "artifact_ref":
        out += node.raw;
        break;
      case "directive": {
        const label = directiveDisplay(node.name) ? (node.attrs.title ?? node.attrs.label ?? "").trim() : "";
        out += label || node.raw;
        break;
      }
    }
  }
  return out;
}

function withShiftHint(env: RenderEnv, text: string): string {
  return `${text}\n${env.t("richOutput.link.shiftClickBeside")}`;
}

function openTarget(env: RenderEnv, target: RichLinkTarget, title?: string): (event: MouseEvent<HTMLElement>) => void {
  return (event) => {
    void openRichTarget(target, {
      openBeside: event.shiftKey,
      ...(env.projectId ? { projectId: env.projectId } : {}),
      ...(env.seatId ? { seatId: env.seatId } : {}),
      ...(title ? { title } : {}),
    });
  };
}

/** Right-click menu target for a file link; verified folders are marked so they offer folder actions. */
function fileMenuTarget(env: RenderEnv, relPath: string, startLine?: number, endLine?: number): RichMenuTarget {
  const directory = env.projectId !== undefined && workspacePathCache.getCachedKind(env.projectId, relPath, env.seatId) === "directory";
  return {
    kind: "file",
    path: relPath,
    ...(env.projectId ? { projectId: env.projectId } : {}),
    ...(env.seatId ? { seatId: env.seatId } : {}),
    ...(directory ? { directory } : {}),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

function artifactMenuTarget(env: RenderEnv, artifactId: string, title?: string): RichMenuTarget {
  return { kind: "artifact", artifactId, ...(env.projectId ? { projectId: env.projectId } : {}), ...(title ? { title } : {}) };
}

function fileLabelSuffix(startLine?: number, endLine?: number): string {
  if (startLine === undefined) return "";
  return endLine !== undefined && endLine !== startLine ? `:${startLine}-${endLine}` : `:${startLine}`;
}

function renderLink(node: Extract<MarkdownInlineNode, { kind: "link" }>, env: RenderEnv, key: string): ReactNode {
  const label = renderInlines(node.children, { ...env, interactive: false, nested: true }, key);
  const text = inlineText(node.children);
  const target = node.target;
  switch (target.kind) {
    case "agent": {
      const seat = env.resolved.agents.get(target.seatId) ?? null;
      const name = seat?.displayName ?? (text || target.seatId);
      return (
        <AgentChip
          key={key}
          label={seat ? seat.displayName : label.length > 0 ? label : name}
          modelFamily={seat?.modelFamily ?? null}
          interactive={env.interactive}
          onOpen={openTarget(env, target, seat?.displayName)}
          title={withShiftHint(env, env.t("richOutput.link.openAgent", { name }))}
        />
      );
    }
    case "file": {
      // A plain relative link may just as well be a page of some website: only a file that is there becomes a chip.
      if (target.inferred && (env.disableWorkspaceRelativeImages || !env.interactive || !env.verifiedPaths.has(target.relPath))) {
        return <Fragment key={key}>{label}</Fragment>;
      }
      const path = `${target.relPath}${fileLabelSuffix(target.startLine, target.endLine)}`;
      if (normalizeAbsoluteLocalPath(target.relPath) && !env.canOpenLocalFiles) {
        return <BidiSafeText key={key} text={text || path} />;
      }
      return (
        <FileChip
          key={key}
          label={label.length > 0 ? label : pathBasename(target.relPath)}
          interactive={env.interactive}
          onOpen={openTarget(env, target)}
          title={withShiftHint(env, env.t("richOutput.link.openFile", { path }))}
          menuTarget={fileMenuTarget(env, target.relPath, target.startLine, target.endLine)}
        />
      );
    }
    case "artifact": {
      const title = env.resolved.artifacts.get(target.artifactId) ?? (text || target.artifactId);
      return (
        <ArtifactChip
          key={key}
          label={label.length > 0 ? label : title}
          interactive={env.interactive}
          onOpen={openTarget(env, target, env.resolved.artifacts.get(target.artifactId))}
          title={withShiftHint(env, env.t("richOutput.link.openArtifact", { title }))}
          menuTarget={artifactMenuTarget(env, target.artifactId, env.resolved.artifacts.get(target.artifactId))}
        />
      );
    }
    case "external":
      return (
        <ExternalRichLink key={key} url={target.url}>
          {label.length > 0 ? label : <BidiSafeText text={target.url} />}
        </ExternalRichLink>
      );
  }
}

function renderInlines(nodes: readonly MarkdownInlineNode[], env: RenderEnv, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  // Text that a resolved `@Name·Pod` mention already shows inside its chip.
  let consumedPrefix = "";
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (!node) continue;
    const key = `${keyPrefix}.${index}`;
    const strip = consumedPrefix;
    consumedPrefix = "";
    switch (node.kind) {
      case "text": {
        const text = strip && node.text.startsWith(strip) ? node.text.slice(strip.length) : node.text;
        if (text) out.push(<BidiSafeText key={key} text={text} />);
        break;
      }
      case "strong":
        out.push(
          <strong key={key} className="font-extrabold text-ink">
            {renderInlines(node.children, env, key)}
          </strong>,
        );
        break;
      case "em":
        out.push(<em key={key}>{renderInlines(node.children, env, key)}</em>);
        break;
      case "del":
        out.push(
          <del key={key} className="opacity-75">
            {renderInlines(node.children, env, key)}
          </del>,
        );
        break;
      case "code_span": {
        const candidate = node.fileCandidate;
        if (candidate && env.interactive && (normalizeAbsoluteLocalPath(candidate.relPath)
          ? env.canOpenLocalFiles
          : env.verifiedPaths.has(candidate.relPath))) {
          const target: RichLinkTarget = {
            kind: "file",
            relPath: candidate.relPath,
            ...(candidate.startLine !== undefined ? { startLine: candidate.startLine } : {}),
            ...(candidate.endLine !== undefined ? { endLine: candidate.endLine } : {}),
          };
          out.push(
            <FileCodeLink
              key={key}
              onOpen={openTarget(env, target)}
              title={withShiftHint(env, env.t("richOutput.link.openFile", { path: node.text }))}
              menuTarget={fileMenuTarget(env, candidate.relPath, candidate.startLine, candidate.endLine)}
            >
              <BidiSafeText text={node.text} />
            </FileCodeLink>,
          );
        } else {
          out.push(
            <code key={key} className="rounded-md bg-vellum px-1 py-px font-mono text-[0.9em] text-ink">
              <BidiSafeText text={node.text} />
            </code>,
          );
        }
        break;
      }
      case "link":
        out.push(renderLink(node, env, key));
        break;
      case "image":
        out.push(renderEmbed(node, env, key));
        break;
      case "agent_mention": {
        const continuation = node.seatId === undefined ? mentionContinuation(nodes[index + 1]) : "";
        const seat = env.resolved.mentions.get(mentionKey(node, continuation));
        if (!seat) {
          out.push(<BidiSafeText key={key} text={node.raw} />);
          break;
        }
        consumedPrefix = seat.consumed;
        out.push(
          <AgentChip
            key={key}
            label={<BidiSafeText text={seat.displayName} />}
            modelFamily={seat.modelFamily}
            interactive={env.interactive}
            onOpen={openTarget(env, { kind: "agent", seatId: seat.seatId }, seat.displayName)}
            title={withShiftHint(env, env.t("richOutput.link.openAgent", { name: seat.displayName }))}
          />,
        );
        break;
      }
      case "artifact_ref": {
        const title = env.resolved.artifacts.get(node.artifactId);
        if (title === undefined) {
          out.push(<BidiSafeText key={key} text={node.raw} />);
          break;
        }
        out.push(
          <ArtifactChip
            key={key}
            label={<BidiSafeText text={title} />}
            interactive={env.interactive}
            onOpen={openTarget(env, { kind: "artifact", artifactId: node.artifactId }, title)}
            title={withShiftHint(env, env.t("richOutput.link.openArtifact", { title }))}
            menuTarget={artifactMenuTarget(env, node.artifactId, title)}
          />,
        );
        break;
      }
      case "directive": {
        // Known browser / computer use markers become a status pill; anything else stays its source text.
        const display = directiveDisplay(node.name);
        if (!display) {
          out.push(<BidiSafeText key={key} text={node.raw} />);
          break;
        }
        const kind = env.t(display.family === "browser" ? "richOutput.directive.browser" : "richOutput.directive.computer");
        const label = (node.attrs.title ?? node.attrs.label ?? "").trim();
        const status = env.t(`richOutput.directive.status.${display.status}`);
        out.push(
          <StatusChip
            key={key}
            family={display.family}
            status={display.status}
            label={<BidiSafeText text={label || kind} />}
            title={label ? env.t("richOutput.directive.title", { kind, status, label }) : env.t("richOutput.directive.titleBare", { kind, status })}
          />,
        );
        break;
      }
    }
  }
  return out;
}

/** `![label](file)`: media in place, any other file as a card; text where this host cannot reach the file. */
function renderEmbed({ alt, source }: Pick<Extract<MarkdownInlineNode, { kind: "image" }>, "alt" | "source">, env: RenderEnv, key: string): ReactNode {
  if (source.kind === "workspace") {
    const reachable = normalizeAbsoluteLocalPath(source.relPath) ? env.canOpenLocalFiles : !env.disableWorkspaceRelativeImages;
    if (!reachable) return <BidiSafeText key={key} text={alt || pathBasename(source.relPath)} />;
  }
  return (
    <FileEmbed
      key={key}
      label={alt}
      source={source}
      interactive={env.interactive}
      {...(env.nested ? { nested: true } : {})}
      {...(env.projectId ? { projectId: env.projectId } : {})}
      {...(env.seatId ? { seatId: env.seatId } : {})}
    />
  );
}

// ── Blocks ──────────────────────────────────────────────────────────────────

const FIRST_BLOCK = "b0";

type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

const HEADING_TAG: Readonly<Record<HeadingLevel, "h1" | "h2" | "h3" | "h4" | "h5" | "h6">> = { 1: "h1", 2: "h2", 3: "h3", 4: "h4", 5: "h5", 6: "h6" };

const HEADING_CLASS: Readonly<Record<HeadingLevel, string>> = {
  1: "text-[1.2em] leading-snug",
  2: "text-[1.12em] leading-snug",
  3: "text-[1.05em] leading-snug",
  4: "text-[1em]",
  5: "text-[0.95em]",
  6: "text-[0.92em] text-ink-soft",
};

function alignStyle(alignment: TableAlignment | undefined): CSSProperties | undefined {
  if (alignment === "center") return { textAlign: "center" };
  if (alignment === "right") return { textAlign: "end" };
  if (alignment === "left") return { textAlign: "start" };
  return undefined;
}

/** Artifacts mentioned on their own: the file card or media an embed of each one shows. */
function renderArtifactEmbeds(refs: readonly StandaloneArtifactRef[], env: RenderEnv): ReactNode[] {
  return refs.map((ref, index) => renderEmbed({ alt: ref.label, source: { kind: "artifact", artifactId: ref.artifactId } }, env, `${ref.artifactId}.${index}`));
}

function renderBlocks(blocks: readonly MarkdownAstBlock[], env: RenderEnv, keyPrefix: string): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}${index}`;
    switch (block.kind) {
      case "heading": {
        const Tag = HEADING_TAG[block.level];
        return (
          <Tag key={key} className={cx("pcr-display text-ink", HEADING_CLASS[block.level])}>
            {renderInlines(block.children, env, key)}
          </Tag>
        );
      }
      case "paragraph": {
        const [lead, ...rest] = block.children;
        const command = env.typed?.command && key === FIRST_BLOCK && lead?.kind === "text" ? /^\S+/.exec(lead.text)?.[0] : undefined;
        return (
          <p key={key} className="whitespace-pre-wrap">
            {command !== undefined && lead?.kind === "text" ? (
              <>
                <CommandChip label={<BidiSafeText text={command} />} />
                {renderInlines([{ kind: "text", text: lead.text.slice(command.length) }, ...rest], env, key)}
              </>
            ) : (
              renderInlines(block.children, env, key)
            )}
          </p>
        );
      }
      case "code":
        return block.isHtmlArtifact && !block.unclosed ? (
          <InlineHtmlArtifact
            key={key}
            code={block.code}
            lang={block.lang}
            autoExpand={block.autoExpandHtml}
            interactive={env.interactive}
            {...(env.projectId ? { projectId: env.projectId } : {})}
            {...(env.seatId ? { seatId: env.seatId } : {})}
            {...(env.strictOffline ? { strictOffline: true } : {})}
            {...(env.sourceRelPath ? { sourceRelPath: env.sourceRelPath } : {})}
          />
        ) : (
          <CodeBlock key={key} code={block.code} lang={block.lang} />
        );
      case "blockquote":
        return (
          <blockquote key={key} className="flex flex-col gap-1.5 rounded-e-lg border-s-[3px] border-gold/70 bg-vellum/35 py-1 ps-2.5 pe-2 text-ink-soft">
            {renderBlocks(block.children, env, `${key}q`)}
          </blockquote>
        );
      case "list": {
        // A list of nothing but artifacts is a set of files: cards side by side, without bullets.
        const files = block.items.map((item) => (item.checked === null && !item.blocks?.length ? standaloneArtifactRefs(item.children) : null));
        if (files.every((refs) => refs !== null)) {
          return (
            <ul key={key} className="flex min-w-0 flex-wrap gap-1.5">
              {files.map((refs, itemIndex) => (
                <li key={itemIndex} className="min-w-0">
                  {renderArtifactEmbeds(refs, env)}
                </li>
              ))}
            </ul>
          );
        }
        const List = block.ordered ? "ol" : "ul";
        return (
          <List
            key={key}
            {...(block.ordered && block.start !== undefined && block.start !== 1 ? { start: block.start } : {})}
            className={cx("flex flex-col gap-0.5 ps-5", block.ordered ? "list-decimal" : "list-disc")}
          >
            {block.items.map((item, itemIndex) => {
              const itemKey = `${key}.${itemIndex}`;
              const task = item.checked !== null;
              return (
                <li key={itemKey} value={item.number} className={cx(task && "-ms-5 list-none", env.typed && "whitespace-pre-wrap")}>
                  <span className={cx(task && "flex items-start gap-1.5")}>
                    {task ? (
                      <span className={cx("mt-[0.2em] flex-none", item.checked ? "text-mint-deep" : "text-ink-muted")}>
                        <input type="checkbox" checked={item.checked === true} readOnly disabled className="sr-only" />
                        {item.checked ? <SquareCheckBig size={14} aria-hidden="true" /> : <Square size={14} aria-hidden="true" />}
                      </span>
                    ) : null}
                    <span className={cx(task && "min-w-0 flex-1 whitespace-pre-wrap", item.checked === true && "text-ink-muted line-through decoration-ink-muted/50")}>
                      {renderInlines(item.children, env, itemKey)}
                    </span>
                  </span>
                  {item.blocks && item.blocks.length > 0 ? <div className="mt-0.5 flex flex-col gap-1">{renderBlocks(item.blocks, env, `${itemKey}b`)}</div> : null}
                </li>
              );
            })}
          </List>
        );
      }
      case "table":
        return (
          <div key={key} className="pcr-scroll max-w-full overflow-x-auto rounded-lg border border-gold/50">
            <table className="w-full border-collapse text-[0.95em]">
              <thead className="bg-vellum/75">
                <tr>
                  {block.headers.map((cell, cellIndex) => (
                    <th
                      key={cellIndex}
                      scope="col"
                      style={alignStyle(block.alignments[cellIndex])}
                      className="border-b border-gold/50 px-2 py-1 text-start font-extrabold whitespace-nowrap text-ink [&:not(:last-child)]:border-e [&:not(:last-child)]:border-e-gold/30"
                    >
                      {renderInlines(cell, env, `${key}h${cellIndex}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={rowIndex} className="even:bg-vellum/30">
                    {row.map((cell, cellIndex) => (
                      <td
                        key={cellIndex}
                        style={alignStyle(block.alignments[cellIndex])}
                        className="border-t border-gold/25 px-2 py-1 align-top [&:not(:last-child)]:border-e [&:not(:last-child)]:border-e-gold/20"
                      >
                        {renderInlines(cell, env, `${key}r${rowIndex}c${cellIndex}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "hr":
        return <hr key={key} className="my-0.5 border-0 border-t border-gold/45" />;
      case "standalone_artifacts":
        return (
          <div key={key} className="flex min-w-0 flex-wrap items-start gap-1.5">
            {renderArtifactEmbeds(block.refs, env)}
          </div>
        );
    }
  });
}

// ── Components ──────────────────────────────────────────────────────────────

function useRenderEnv(blocks: readonly MarkdownAstBlock[], richContext: MarkdownRichContext | undefined, typed?: TypedText): RenderEnv {
  const { t } = useI18n();
  const projectId = richContext?.projectId;
  const seatId = richContext?.seatId;
  const sourceRelPath = richContext?.sourceRelPath;
  const strictOffline = richContext?.strictOffline;
  const disableWorkspaceRelativeImages = richContext?.disableWorkspaceRelativeImages;
  const interactive = useCanOpenRichTargets();
  const canOpenLocalFiles = useGuildStore((state) => state.capabilities.workspaceFileRead);
  const refs = useMemo(() => collectMarkdownRefs(blocks), [blocks]);
  const resolved = useResolvedRefs(refs, projectId, typed?.everyProject === true);
  const verifiedPaths = useVerifiedPaths(blocks, projectId, seatId, interactive);
  return useMemo(
    () => ({
      t,
      interactive,
      canOpenLocalFiles,
      verifiedPaths,
      resolved,
      ...(projectId ? { projectId } : {}),
      ...(seatId ? { seatId } : {}),
      ...(sourceRelPath ? { sourceRelPath } : {}),
      ...(strictOffline ? { strictOffline: true } : {}),
      ...(disableWorkspaceRelativeImages ? { disableWorkspaceRelativeImages: true } : {}),
      ...(typed ? { typed } : {}),
    }),
    [t, interactive, canOpenLocalFiles, verifiedPaths, resolved, projectId, seatId, sourceRelPath, strictOffline, disableWorkspaceRelativeImages, typed],
  );
}

export interface MarkdownInlineProps {
  text: string;
  className?: string;
  richContext?: MarkdownRichContext;
}

/** Inline-only Markdown (code, emphasis, links, mentions) without block parsing (fences / lists). */
export const MarkdownInline = memo(function MarkdownInline({ text, className, richContext }: MarkdownInlineProps): ReactElement {
  const baseDir = richContext?.baseDir;
  const blocks = useMemo<MarkdownAstBlock[]>(
    () => [{ kind: "paragraph", children: parseMarkdownInline(text.slice(0, MAX_MARKDOWN_CHARS), 0, baseDir ? { baseDir } : undefined) }],
    [text, baseDir],
  );
  const env = useRenderEnv(blocks, richContext);
  const first = blocks[0];
  return (
    <span dir="auto" className={cx("break-words", className)}>
      {first && first.kind === "paragraph" ? renderInlines(first.children, env, "i") : null}
    </span>
  );
}, sameMarkdownProps);

export interface MarkdownLiteProps {
  text: string;
  /** Type scale & colour; replaces `DEFAULT_TYPE_SCALE`, so include a `text-*` size and leading. */
  className?: string;
  /** Project / seat the text belongs to, for live chips and workspace path checks. */
  richContext?: MarkdownRichContext;
  /** Set for what a person typed. */
  typed?: TypedText;
}

export function sameRichContext(previous: MarkdownRichContext | undefined, next: MarkdownRichContext | undefined): boolean {
  return (
    previous?.projectId === next?.projectId &&
    previous?.seatId === next?.seatId &&
    previous?.baseDir === next?.baseDir &&
    previous?.sourceRelPath === next?.sourceRelPath &&
    previous?.strictOffline === next?.strictOffline &&
    previous?.disableWorkspaceRelativeImages === next?.disableWorkspaceRelativeImages
  );
}

function sameTyped(previous: TypedText | undefined, next: TypedText | undefined): boolean {
  if (previous === undefined || next === undefined) return previous === next;
  return previous.command === next.command && previous.everyProject === next.everyProject && previous.files?.join("\n") === next.files?.join("\n");
}

function sameMarkdownProps(previous: MarkdownLiteProps, next: MarkdownLiteProps): boolean {
  return (
    previous.text === next.text &&
    previous.className === next.className &&
    sameRichContext(previous.richContext, next.richContext) &&
    sameTyped(previous.typed, next.typed)
  );
}

function MarkdownDocument({ doc, className, richContext, typed }: { doc: ParsedMarkdownDocument; className?: string; richContext?: MarkdownRichContext; typed?: TypedText }): ReactElement {
  const { t } = useI18n();
  const env = useRenderEnv(doc.blocks, richContext, typed);
  return (
    <div dir="auto" className={cx("flex min-w-0 flex-col gap-1.5 break-words", className ?? DEFAULT_TYPE_SCALE)}>
      {renderBlocks(doc.blocks, env, "b")}
      {doc.truncated && doc.remainderText ? (
        <p className="whitespace-pre-wrap text-ink-soft">
          <BidiSafeText text={doc.remainderText} />
        </p>
      ) : null}
      {doc.truncated && !doc.remainderText ? (
        <p role="note" className="rounded-lg border-2 border-dashed border-gold/60 px-2 py-1 text-[12px] font-bold text-ink-muted">
          {t("markdown.truncated", { count: MAX_MARKDOWN_CHARS })}
        </p>
      ) : null}
    </div>
  );
}

export const MarkdownLite = memo(function MarkdownLite({ text, className, richContext, typed }: MarkdownLiteProps): ReactElement {
  const baseDir = richContext?.baseDir;
  const doc = useMemo(() => parseMarkdown(text, { ...(baseDir ? { baseDir } : {}), ...(typed ? { typed } : {}) }), [text, baseDir, typed]);
  return <MarkdownDocument doc={doc} className={className} richContext={richContext} typed={typed} />;
}, sameMarkdownProps);
