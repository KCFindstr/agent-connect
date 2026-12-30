/**
 * Pure renderer for backend-parsed chat tool calls (`file_read`, `file_edit`, `shell`,
 * `search`, `web_fetch`, `mcp`, `subagent`, `unknown`).
 *
 * Normal mode shows structured human-readable inputs and decoded structured/text outputs
 * without dumping raw JSON blocks; clicking "View raw JSON" reveals verbatim JSON input/output.
 */
import type { ParsedToolCommand, ParsedToolOutput, ToolField } from "@acr/shared-types";
import {
  FilePenLine,
  FilePlus2,
  FileText,
  FolderOpen,
  GitBranch,
  Globe,
  Plug,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
} from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";

import type { TranslateFn, TranslationKey } from "../../i18n";
import { useI18n } from "../../i18n";
import { useUserName } from "../../stores";
import { useDevicePref } from "../../stores/devicePrefs";
import type { ChatToolCallEntry, ToolCallStatus } from "../../services";
import type { JewelTone } from "../../ui";
import { GuildBadge, cx } from "../../ui";
import { Collapsible } from "./Collapsible";
import type { MarkdownRichContext } from "./MarkdownLite";
import { OakConsole } from "./OakConsole";
import { PreviewButton } from "./PreviewButton";
import {
  formatFallbackJson,
  resolveDisplayToolCommand,
  resolveDisplayToolOutput,
} from "./toolCommandParser";
import { filePreviewTarget, toolPreviewTargets } from "./toolPreview";

const TOOL_TONE: Readonly<Record<ToolCallStatus, JewelTone>> = {
  running: "sky",
  succeeded: "mint",
  failed: "rose",
};

const WORLD_TOOL_LABELS: Readonly<Record<string, TranslationKey>> = {
  world_get_self: "chat.tool.world.world_get_self",
  world_speak: "chat.tool.world.world_speak",
  world_emote: "chat.tool.world.world_emote",
  world_move_to: "chat.tool.world.world_move_to",
  world_look: "chat.tool.world.world_look",
  world_list_agents: "chat.tool.world.world_list_agents",
  world_recent_events: "chat.tool.world.world_recent_events",
  world_message_agent: "chat.tool.world.world_message_agent",
  world_ask_user: "chat.tool.world.world_ask_user",
  world_read_mailbox: "chat.tool.world.world_read_mailbox",
  world_give_gift: "chat.tool.world.world_give_gift",
  board_read: "chat.tool.world.board_read",
  board_list_tasks: "chat.tool.world.board_list_tasks",
  board_post: "chat.tool.world.board_post",
  board_create_task: "chat.tool.world.board_create_task",
  board_claim_task: "chat.tool.world.board_claim_task",
  board_update_task: "chat.tool.world.board_update_task",
  board_pin_artifact: "chat.tool.world.board_pin_artifact",
  board_list_artifacts: "chat.tool.world.board_list_artifacts",
  board_read_artifact: "chat.tool.world.board_read_artifact",
};

function compactPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 3) return normalized;
  return `…/${parts.slice(-3).join("/")}`;
}

function formatLineRange(start?: number, end?: number, offset?: number, limit?: number): string | null {
  if (start !== undefined && end !== undefined) return `L${start}-L${end}`;
  if (start !== undefined) return `L${start}+`;
  if (offset !== undefined && limit !== undefined) return `L${offset + 1}-L${offset + limit}`;
  if (limit !== undefined) return `${limit}L`;
  return null;
}

function compactText(text: string, maxLen = 88): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single;
}

function truncateLines(text: string, maxLines = 8, maxChars = 480): string {
  const lines = text.split(/\r?\n/);
  const clipped = lines.slice(0, maxLines).join("\n");
  const suffix = lines.length > maxLines ? `\n… (+${lines.length - maxLines})` : "";
  const full = clipped + suffix;
  return full.length > maxChars ? `${full.slice(0, maxChars - 1)}…` : full;
}

function mcpPreviewSnippet(args?: readonly ToolField[]): string {
  if (!args || args.length === 0) return "";
  const preferredKeys = [
    "title",
    "message",
    "text",
    "task_id",
    "status",
    "target",
    "emote",
    "to_seat_id",
    "question",
    "rel_path",
    "artifact_id",
    "query",
  ];
  for (const key of preferredKeys) {
    const found = args.find((field) => field.key === key && field.value.trim() !== "");
    if (found) return compactText(found.value, 72);
  }
  return args
    .slice(0, 2)
    .map((field) => `${field.key}=${compactText(field.value, 36)}`)
    .join(" · ");
}

interface CommandHeaderMeta {
  icon: ReactElement;
  label: string;
  isMonoLabel: boolean;
  summary: string;
  chip: string | null;
}

function buildHeaderMeta(parsed: ParsedToolCommand, t: TranslateFn, userName: string): CommandHeaderMeta {
  const iconProps = { size: 13, "aria-hidden": true as const };
  switch (parsed.kind) {
    case "file_read": {
      const range = formatLineRange(parsed.startLine, parsed.endLine, parsed.offset, parsed.limit);
      return {
        icon:
          parsed.action === "list" ? (
            <FolderOpen {...iconProps} className="flex-none text-sky-deep" />
          ) : (
            <FileText {...iconProps} className="flex-none text-sky-deep" />
          ),
        label: t(parsed.action === "list" ? "chat.tool.action.listDir" : "chat.tool.action.readFile"),
        isMonoLabel: false,
        summary: parsed.path ? compactPath(parsed.path) : "",
        chip: range,
      };
    }
    case "file_edit": {
      const icon =
        parsed.action === "write" ? (
          <FilePlus2 {...iconProps} className="flex-none text-mint-deep" />
        ) : parsed.action === "delete" ? (
          <Trash2 {...iconProps} className="flex-none text-rose-deep" />
        ) : (
          <FilePenLine {...iconProps} className="flex-none text-gold-deep" />
        );
      const labelKey: TranslationKey =
        parsed.action === "write"
          ? "chat.tool.action.writeFile"
          : parsed.action === "delete"
            ? "chat.tool.action.deleteFile"
            : parsed.action === "move"
              ? "chat.tool.action.moveFile"
              : "chat.tool.action.editFile";
      const chip =
        parsed.editCount && parsed.editCount > 1
          ? t("chat.tool.meta.editCount", { count: parsed.editCount })
          : parsed.paths && parsed.paths.length > 1
            ? t("chat.tool.meta.fileCount", { count: parsed.paths.length })
            : null;
      return {
        icon,
        label: t(labelKey),
        isMonoLabel: false,
        summary: parsed.path ? compactPath(parsed.path) : "",
        chip,
      };
    }
    case "shell":
      return {
        icon: <Terminal {...iconProps} className="flex-none text-oak" />,
        label: t("chat.tool.action.runCommand"),
        isMonoLabel: false,
        summary: parsed.description || compactText(parsed.command, 88),
        chip: parsed.background ? t("chat.tool.meta.background") : null,
      };
    case "search":
      return {
        icon:
          parsed.scope === "web" ? (
            <Globe {...iconProps} className="flex-none text-sky-deep" />
          ) : (
            <Search {...iconProps} className="flex-none text-sky-deep" />
          ),
        label: t(
          parsed.scope === "web"
            ? "chat.tool.action.webSearch"
            : parsed.scope === "glob"
              ? "chat.tool.action.findFiles"
              : "chat.tool.action.searchCode",
        ),
        isMonoLabel: false,
        summary: parsed.query,
        chip: parsed.path ? compactPath(parsed.path) : null,
      };
    case "web_fetch":
      return {
        icon: <Globe {...iconProps} className="flex-none text-sky-deep" />,
        label: t("chat.tool.action.webFetch"),
        isMonoLabel: false,
        summary: parsed.url,
        chip: null,
      };
    case "mcp": {
      const worldKey = parsed.isWorld ? WORLD_TOOL_LABELS[parsed.tool] : undefined;
      return {
        icon: parsed.isWorld ? (
          <Sparkles {...iconProps} className="flex-none text-gold-deep" />
        ) : (
          <Plug {...iconProps} className="flex-none text-lavender-deep" />
        ),
        label: worldKey ? t(worldKey, { name: userName }) : `${parsed.server} · ${parsed.tool}`,
        isMonoLabel: !worldKey,
        summary: mcpPreviewSnippet(parsed.args),
        chip: worldKey ? null : "MCP",
      };
    }
    case "subagent": {
      const labelKey: TranslationKey =
        parsed.action === "invoke"
          ? "chat.tool.action.spawnSubagent"
          : parsed.action === "message"
            ? "chat.tool.action.messageSubagent"
            : "chat.tool.action.manageSubagents";
      return {
        icon: <GitBranch {...iconProps} className="flex-none text-lavender-deep" />,
        label: t(labelKey),
        isMonoLabel: false,
        summary: parsed.role || parsed.subAction || parsed.recipient || "",
        chip: parsed.agentType ?? null,
      };
    }
    case "unknown":
      return {
        icon: <Wrench {...iconProps} className="flex-none text-oak" />,
        label: parsed.toolName,
        isMonoLabel: true,
        summary: "",
        chip: null,
      };
  }
}

function KeyValueGrid({
  fields,
  title,
}: {
  fields: readonly ToolField[];
  title?: string;
}): ReactElement | null {
  if (fields.length === 0 && !title) return null;
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-gold/30 bg-vellum/60 px-2.5 py-2 text-[11.5px]">
      {title ? (
        <div className="text-[11px] font-semibold text-ink-soft">{title}</div>
      ) : null}
      {fields.length > 0 ? (
        <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-1">
          {fields.map((field) => (
            <div key={field.key} className="contents">
              <dt className="font-mono text-[10.5px] font-bold text-ink-muted">{field.key}</dt>
              <dd className="m-0 min-w-0 break-words font-mono text-[11px] text-ink">
                {field.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}

function RenderedOutputBlock({ output, t }: { output: ParsedToolOutput; t: TranslateFn }): ReactElement | null {
  if (output.kind === "empty") return null;
  if (output.kind === "structured") {
    const fields = output.fields ?? [];
    if (fields.length === 0 && !output.summary) return null;
    const summaryRedundant =
      output.summary !== undefined &&
      fields.some((f) => f.value === output.summary);
    return (
      <div className="flex flex-col gap-1">
        <div className="text-[10px] font-bold tracking-wide text-ink-muted uppercase">
          {t("chat.tool.output")}
        </div>
        <KeyValueGrid
          fields={fields}
          title={summaryRedundant ? undefined : output.summary}
        />
      </div>
    );
  }
  return (
    <OakConsole label={t("chat.tool.output")} wrap>
      {output.text}
    </OakConsole>
  );
}

/** `compact` is only for calls nested inside a work group; top-level calls use the standard pill. */
export function ToolCallCard({ entry, compact = false, richContext }: { entry: ChatToolCallEntry; compact?: boolean; richContext?: MarkdownRichContext }): ReactElement {
  const { t } = useI18n();
  const userName = useUserName();
  const expandTools = useDevicePref("chat.expandTools");
  const [showRaw, setShowRaw] = useState(false);

  const parsed = useMemo(
    () => resolveDisplayToolCommand(entry.toolName, entry.parsedCommand),
    [entry.toolName, entry.parsedCommand],
  );
  const displayOutput = useMemo(
    () => resolveDisplayToolOutput(entry.parsedOutput, entry.output),
    [entry.parsedOutput, entry.output],
  );
  const header = useMemo(() => buildHeaderMeta(parsed, t, userName), [parsed, t, userName]);
  // A failed call may name a file that is not there. A call about several files has a button for each in its body.
  const previews = useMemo(() => (entry.status === "failed" ? [] : toolPreviewTargets(parsed)), [entry.status, parsed]);
  const fallbackInput = useMemo(() => formatFallbackJson(entry.input), [entry.input]);
  const rawOutputText = useMemo(() => (entry.output ? formatFallbackJson(entry.output) : null), [entry.output]);

  const metaPill =
    "inline-flex items-center rounded-md border border-gold/35 bg-vellum px-1.5 py-0 font-mono text-[10px] leading-[1.35] font-semibold text-ink-soft";

  const renderStructuredInput = (): ReactElement => {
    switch (parsed.kind) {
      case "file_read": {
        const range = formatLineRange(parsed.startLine, parsed.endLine, parsed.offset, parsed.limit);
        return (
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-gold/30 bg-vellum/60 px-2.5 py-1.5 text-[11.5px]">
            <span className="font-mono break-all text-ink">{parsed.path || entry.toolName}</span>
            {range ? <span className={metaPill}>{range}</span> : null}
          </div>
        );
      }
      case "file_edit":
        return (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-gold/30 bg-vellum/60 px-2.5 py-1.5 text-[11.5px]">
              {parsed.oldPath ? (
                <span className="font-mono break-all text-ink">
                  {parsed.oldPath} → {parsed.path}
                </span>
              ) : (
                <span className="font-mono break-all text-ink">{parsed.path || entry.toolName}</span>
              )}
              {parsed.overwrite ? <span className={metaPill}>{t("chat.tool.meta.overwrite")}</span> : null}
              {parsed.append ? <span className={metaPill}>{t("chat.tool.meta.append")}</span> : null}
              {parsed.editCount && parsed.editCount > 1 ? (
                <span className={metaPill}>{t("chat.tool.meta.editCount", { count: parsed.editCount })}</span>
              ) : null}
            </div>
            {parsed.paths && parsed.paths.length > 1 ? (
              <div className="flex flex-wrap gap-1">
                {parsed.paths.map((p) => (
                  <span key={p} className={cx(metaPill, "max-w-full")}>
                    <span className="min-w-0 break-all">{p}</span>
                    {previews.length > 1 ? <PreviewButton target={filePreviewTarget(p)} richContext={richContext} /> : null}
                  </span>
                ))}
              </div>
            ) : null}
            {parsed.oldText !== undefined || parsed.newText !== undefined ? (
              <div className="overflow-hidden rounded-lg border border-gold/30 font-mono text-[11px] leading-relaxed">
                {parsed.oldText !== undefined ? (
                  <pre className="m-0 overflow-x-auto whitespace-pre-wrap break-words bg-rose/10 px-2.5 py-1.5 text-rose-deep">
                    {truncateLines(parsed.oldText)}
                  </pre>
                ) : null}
                {parsed.newText !== undefined ? (
                  <pre className="m-0 overflow-x-auto whitespace-pre-wrap break-words bg-mint/10 px-2.5 py-1.5 text-mint-deep">
                    {truncateLines(parsed.newText)}
                  </pre>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      case "shell":
        return (
          <div className="flex flex-col gap-1.5">
            {parsed.description || parsed.cwd ? (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-ink-soft">
                {parsed.description ? <span className="font-semibold text-ink">{parsed.description}</span> : null}
                {parsed.cwd ? <span className={metaPill}>{parsed.cwd}</span> : null}
              </div>
            ) : null}
            <OakConsole label={t("chat.tool.command")} wrap>
              {`$ ${parsed.command}`}
            </OakConsole>
          </div>
        );
      case "search":
        return (
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-gold/30 bg-vellum/60 px-2.5 py-1.5 text-[11.5px]">
            <code className="font-mono font-bold text-ink">{parsed.query}</code>
            {parsed.path ? <span className={metaPill}>{parsed.path}</span> : null}
            {parsed.glob ? <span className={metaPill}>{parsed.glob}</span> : null}
            {parsed.domain ? <span className={metaPill}>{parsed.domain}</span> : null}
          </div>
        );
      case "web_fetch":
        return (
          <div className="flex flex-col gap-1 rounded-lg border border-gold/30 bg-vellum/60 px-2.5 py-1.5 text-[11.5px]">
            <span className="font-mono break-all text-sky-deep">{parsed.url}</span>
            {parsed.prompt ? <span className="text-ink-soft">{parsed.prompt}</span> : null}
          </div>
        );
      case "mcp":
        return (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className={metaPill}>{parsed.server}</span>
              <span className={metaPill}>{parsed.tool}</span>
            </div>
            <KeyValueGrid fields={parsed.args ?? []} />
          </div>
        );
      case "subagent": {
        const meta: ToolField[] = [];
        if (parsed.role) meta.push({ key: "Role", value: parsed.role });
        if (parsed.agentType) meta.push({ key: "Type", value: parsed.agentType });
        if (parsed.subAction) meta.push({ key: "Action", value: parsed.subAction });
        if (parsed.recipient) meta.push({ key: "Recipient", value: parsed.recipient });
        return (
          <div className="flex flex-col gap-1.5">
            <KeyValueGrid fields={meta} />
            {parsed.prompt ? (
              <OakConsole label={t("chat.tool.input")} wrap>
                {parsed.prompt}
              </OakConsole>
            ) : null}
          </div>
        );
      }
      case "unknown":
        return (
          <OakConsole label={t("chat.tool.input")} wrap>
            {fallbackInput}
          </OakConsole>
        );
    }
  };

  const canToggleRaw =
    (entry.input.trim().length > 0 || Boolean(rawOutputText)) &&
    (parsed.kind !== "unknown" || displayOutput.kind === "structured");

  return (
    <Collapsible
      defaultOpen={expandTools}
      compact={compact}
      action={previews.length === 1 ? <PreviewButton target={previews[0]} richContext={richContext} /> : null}
      header={
        <>
          {header.icon}
          {header.isMonoLabel ? (
            <code className="min-w-0 max-w-[20rem] truncate font-mono text-[11.5px] font-bold text-ink" title={entry.toolName}>
              {header.label}
            </code>
          ) : (
            <span className="flex-none text-[12px] font-bold text-ink" title={entry.toolName}>
              {header.label}
            </span>
          )}
          {header.summary ? (
            <span
              className="min-w-0 max-w-[28rem] truncate font-mono text-[11.5px] text-ink-soft"
              title={header.summary}
            >
              {header.summary}
            </span>
          ) : null}
          {header.chip ? <span className={cx(metaPill, "flex-none")}>{header.chip}</span> : null}
          <GuildBadge
            size="sm"
            tone={TOOL_TONE[entry.status]}
            className={cx("min-h-0 flex-none px-1.5 py-0.5 text-[10px]", entry.status === "running" && "animate-pulse")}
          >
            {t(`chat.tool.${entry.status}`)}
          </GuildBadge>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        {showRaw ? (
          <>
            <OakConsole label={t("chat.tool.input")} wrap>
              {fallbackInput}
            </OakConsole>
            {rawOutputText ? (
              <OakConsole label={t("chat.tool.output")} wrap>
                {rawOutputText}
              </OakConsole>
            ) : null}
          </>
        ) : (
          <>
            {renderStructuredInput()}
            <RenderedOutputBlock output={displayOutput} t={t} />
          </>
        )}
        {canToggleRaw ? (
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setShowRaw((prev) => !prev)}
              className="cursor-pointer rounded-sm px-1.5 py-0.5 text-[10.5px] font-semibold text-ink-muted transition-colors hover:bg-vellum hover:text-ink"
            >
              {showRaw ? t("chat.tool.viewParsed") : t("chat.tool.viewRawJson")}
            </button>
          </div>
        ) : null}
      </div>
    </Collapsible>
  );
}
