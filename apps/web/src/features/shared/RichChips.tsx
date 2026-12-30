/**
 * Compact inline chips for interactive rich Markdown links: agents, workspace files, pinned
 * artifacts, and external URLs. Chips render as buttons when the workbench can open their target and
 * as static labels otherwise (for example on the Remote Companion), so a click never goes nowhere.
 * File, folder, artifact and link chips also carry the shared right-click menu.
 */
import { Bot, Check, ExternalLink, FileCode2, Folder, Globe, Layers, Monitor, User, X } from "lucide-react";
import type { KeyboardEvent, MouseEvent, ReactElement, ReactNode, Ref } from "react";

import { cx, familyAccentColor, resolvePortraitFamily } from "../../ui";
import { openRichTarget } from "../workbench/openRichTarget";
import { openRichContextMenu } from "./RichContextMenu";
import type { RichMenuTarget } from "./richMenu";

export type ChipOpenHandler = (event: MouseEvent<HTMLElement>) => void;

export type StatusChipFamily = "browser" | "computer";
export type StatusChipStatus = "done" | "failed" | "info";

const STATUS_CHIP_TONE: Readonly<Record<StatusChipStatus, string>> = {
  done: "border-mint/50 bg-mint/10 text-mint-deep",
  failed: "border-rose/50 bg-rose/10 text-rose-deep",
  info: "border-sky/50 bg-sky/10 text-sky-deep",
};

/**
 * A static status pill for an agent's browser or computer use step (Codex `::browser-complete{...}`
 * markers). `label` is plain text, never markup; `title` names the step's kind for hover and screen readers.
 */
export function StatusChip({ family, status, label, title }: {
  family: StatusChipFamily;
  status: StatusChipStatus;
  label: ReactNode;
  title: string;
}): ReactElement {
  const FamilyIcon = family === "browser" ? Globe : Monitor;
  return (
    <span title={title} className={cx("rc-chip align-middle", STATUS_CHIP_TONE[status])}>
      <FamilyIcon aria-hidden="true" />
      <span className="sr-only">{title}</span>
      <bdi aria-hidden="true" className="min-w-0 truncate">{label}</bdi>
      {status === "done" ? <Check aria-hidden="true" /> : status === "failed" ? <X aria-hidden="true" /> : null}
    </span>
  );
}

/** The `/command` a message started with, as the message box marks it. */
export function CommandChip({ label }: { label: ReactNode }): ReactElement {
  return <span className="rc-chip border-gold/70 bg-gold/25 text-ink">{label}</span>;
}

interface ChipShellProps {
  interactive: boolean;
  onOpen?: ChipOpenHandler;
  title?: string;
  ariaLabel?: string;
  ariaExpanded?: boolean;
  ariaHasPopup?: "dialog" | "listbox" | "menu";
  buttonRef?: Ref<HTMLButtonElement>;
  /** Right-click shows the shared menu for this target (static chips included). */
  menuTarget?: RichMenuTarget;
  className: string;
  children: ReactNode;
}

function ChipShell({
  interactive,
  onOpen,
  title,
  ariaLabel,
  ariaExpanded,
  ariaHasPopup,
  buttonRef,
  menuTarget,
  className,
  children,
}: ChipShellProps): ReactElement {
  const onContextMenu = menuTarget ? (event: MouseEvent<HTMLElement>) => openRichContextMenu(event, menuTarget) : undefined;
  const touchMenu = menuTarget ? "inline" : undefined;
  if (interactive && onOpen) {
    return (
      <button
        ref={buttonRef}
        type="button"
        title={title}
        aria-label={ariaLabel}
        aria-expanded={ariaExpanded}
        aria-haspopup={ariaHasPopup}
        onClick={onOpen}
        data-touch-menu={touchMenu}
        onContextMenu={onContextMenu}
        className={cx("rc-chip cursor-pointer", className)}
      >
        {children}
      </button>
    );
  }
  return (
    <span title={title} data-touch-menu={touchMenu} onContextMenu={onContextMenu} className={cx("rc-chip", className)}>
      {children}
    </span>
  );
}

export interface AgentChipProps {
  label: ReactNode;
  /** The seat's `canonicalModelFamily`, or `null` when the agent is not a known live seat. */
  modelFamily: string | null;
  interactive: boolean;
  onOpen?: ChipOpenHandler;
  title?: string;
  ariaLabel?: string;
  ariaExpanded?: boolean;
  ariaHasPopup?: "dialog" | "listbox" | "menu";
  buttonRef?: Ref<HTMLButtonElement>;
  trailing?: ReactNode;
  className?: string;
}

/** Agent chip: model-family colour dot, agent icon, and the seat's display name. */
export function AgentChip({
  label,
  modelFamily,
  interactive,
  onOpen,
  title,
  ariaLabel,
  ariaExpanded,
  ariaHasPopup,
  buttonRef,
  trailing,
  className,
}: AgentChipProps): ReactElement {
  const family = modelFamily !== null ? resolvePortraitFamily(modelFamily) : null;
  return (
    <ChipShell
      interactive={interactive}
      onOpen={onOpen}
      title={title}
      ariaLabel={ariaLabel}
      ariaExpanded={ariaExpanded}
      ariaHasPopup={ariaHasPopup}
      buttonRef={buttonRef}
      className={cx("border-lavender/45 bg-lavender/12 text-lavender-deep hover:border-lavender/70 hover:bg-lavender/22", className)}
    >
      <span aria-hidden="true" className="size-[0.5em] flex-none rounded-full" style={{ background: familyAccentColor(family) }} />
      {modelFamily !== null ? <Bot aria-hidden="true" /> : <User aria-hidden="true" />}
      <bdi className="min-w-0 truncate">{label}</bdi>
      {trailing}
    </ChipShell>
  );
}

export interface TargetChipProps {
  label: ReactNode;
  interactive: boolean;
  onOpen?: ChipOpenHandler;
  title?: string;
  menuTarget?: RichMenuTarget;
}

/** Workspace file (or folder) chip. */
export function FileChip({ label, interactive, onOpen, title, menuTarget }: TargetChipProps): ReactElement {
  const folder = menuTarget?.kind === "file" && menuTarget.directory === true;
  return (
    <ChipShell
      interactive={interactive}
      onOpen={onOpen}
      title={title}
      menuTarget={menuTarget}
      className="border-sky/45 bg-sky/10 text-sky-deep hover:border-sky/70 hover:bg-sky/20"
    >
      {folder ? <Folder aria-hidden="true" /> : <FileCode2 aria-hidden="true" />}
      <bdi className="min-w-0 truncate">{label}</bdi>
    </ChipShell>
  );
}

/** Pinned artifact chip. */
export function ArtifactChip({ label, interactive, onOpen, title, menuTarget }: TargetChipProps): ReactElement {
  return (
    <ChipShell
      interactive={interactive}
      onOpen={onOpen}
      title={title}
      menuTarget={menuTarget}
      className="border-mint/50 bg-mint/10 text-mint-deep hover:border-mint/75 hover:bg-mint/20"
    >
      <Layers aria-hidden="true" />
      <bdi className="min-w-0 truncate">{label}</bdi>
    </ChipShell>
  );
}

/**
 * Inline `code` that resolved to a real workspace file or folder: still reads as code, but opens it.
 * A span, not a `<button>`: a button never breaks across lines, so a long path would make the message wider.
 */
export function FileCodeLink({
  children,
  onOpen,
  title,
  menuTarget,
}: {
  children: ReactNode;
  onOpen: ChipOpenHandler;
  title?: string;
  menuTarget?: RichMenuTarget;
}): ReactElement {
  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>): void => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    const { shiftKey, ctrlKey, altKey, metaKey } = event;
    event.currentTarget.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, shiftKey, ctrlKey, altKey, metaKey }));
  };
  return (
    <span
      role="button"
      tabIndex={0}
      title={title}
      onClick={onOpen}
      onKeyDown={onKeyDown}
      data-touch-menu={menuTarget ? "inline" : undefined}
      onContextMenu={menuTarget ? (event) => openRichContextMenu(event, menuTarget) : undefined}
      className={cx(
        "cursor-pointer rounded-md bg-vellum px-1 py-px font-mono text-[0.9em] text-sky-deep",
        "underline decoration-sky/55 decoration-dotted underline-offset-2 hover:bg-sky/15 hover:decoration-solid",
        "focus-visible:outline-2 focus-visible:outline-sky",
      )}
    >
      {children}
    </span>
  );
}

/** External URL: a real link for semantics, opened through the allowlisted external opener. */
export function ExternalRichLink({ url, children }: { url: string; children: ReactNode }): ReactElement {
  const open = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    void openRichTarget({ kind: "external", url });
  };
  const openMiddle = (event: MouseEvent<HTMLAnchorElement>): void => {
    if (event.button !== 1) return;
    event.preventDefault();
    void openRichTarget({ kind: "external", url });
  };
  return (
    <a
      href={url}
      title={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={open}
      onAuxClick={openMiddle}
      data-touch-menu="inline"
      onContextMenu={(event) => openRichContextMenu(event, { kind: "external", url })}
      className="font-semibold text-sky-deep underline decoration-sky/50 underline-offset-2 hover:decoration-sky-deep"
    >
      {children}
      <ExternalLink aria-hidden="true" className="ms-0.5 inline size-[0.8em] align-[-0.05em] opacity-70" />
    </a>
  );
}
