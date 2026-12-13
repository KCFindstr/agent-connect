/**
 * Human-readable rendering for parsed chat tool calls (`file_read`, `file_edit`, `shell`,
 * `search`, `web_fetch`, `mcp`, `subagent`) with clean pretty-JSON fallback for unknown commands
 * and automatic decoding of string-encoded MCP JSON responses.
 */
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
import type { ChatToolCallEntry, ToolCallStatus } from "../../services";
import type { JewelTone } from "../../ui";
import { GuildBadge, cx } from "../../ui";
import { Collapsible } from "./Collapsible";
import { OakConsole } from "./OakConsole";
import type { ParsedToolCommand, ParsedToolOutput } from "./toolCommandParser";
import { formatFallbackJson, parseToolCommand, parseToolOutput } from "./toolCommandParser";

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
  world_get_my_stats: "chat.tool.world.world_get_my_stats",
  world_get_leaderboard: "chat.tool.world.world_get_leaderboard",
  world_message_agent: "chat.tool.world.world_message_agent",
  world_ask_user: "chat.tool.world.world_ask_user",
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

function summarizeScalar(value: unknown, maxLen = 120): string {
  if (value === null) return "null";
  if (value === undefined) return "";
  if (typeof value === "string") {
    const single = value.replace(/\s+/g, " ").trim();
    return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every((v) => typeof v === "string" || typeof v === "number")) {
      const joined = value.join(", ");
      return joined.length > maxLen ? `${joined.slice(0, maxLen - 1)}…` : joined;
    }
    return `[${value.length}]`;
  }
  try {
    const json = JSON.stringify(value);
    return json.length > maxLen ? `${json.slice(0, maxLen - 1)}…` : json;
  } catch {
    return String(value);
  }
}

function truncateLines(text: string, maxLines = 8, maxChars = 480): string {
  const lines = text.split(/\r?\n/);
  const clipped = lines.slice(0, maxLines).join("\n");
  const suffix = lines.length > maxLines ? `\n… (+${lines.length - maxLines})` : "";
  const full = clipped + suffix;
  return full.length > maxChars ? `${full.slice(0, maxChars - 1)}…` : full;
}

function mcpPreviewSnippet(args: Record<string, unknown>): string {
  const preferredKeys = ["title", "message", "text", "task_id", "status", "target", "emote", "to_seat_id", "question", "rel_path", "artifact_id", "query"];
  for (const key of preferredKeys) {
    if (key in args && args[key] !== undefined && args[key] !== null && String(args[key]).trim() !== "") {
      return summarizeScalar(args[key], 72);
    }
  }
  const entries = Object.entries(args).filter(([, v]) => v !== undefined && v !== null && v !== "");
  if (entries.length === 0) return "";
  return entries
    .slice(0, 2)
    .map(([k, v]) => `${k}=${summarizeScalar(v, 36)}`)
    .join(" · ");
}

interface CommandHeaderMeta {
  icon: ReactElement;
  label: string;
  isMonoLabel: boolean;
  summary: string;
  chip: string | null;
}

function buildHeaderMeta(parsed: ParsedToolCommand, t: TranslateFn): CommandHeaderMeta {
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
        summary: parsed.description || summarizeScalar(parsed.command, 88),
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
        label: worldKey ? t(worldKey) : `${parsed.server} · ${parsed.tool}`,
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

function KeyValueGrid({ entries }: { entries: readonly [string, unknown][] }): ReactElement | null {
  if (entries.length === 0) return null;
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-1 rounded-lg border border-gold/30 bg-vellum/60 px-2.5 py-2 text-[11.5px]">
      {entries.map(([key, value]) => (
        <div key={key} className="contents">
          <dt className="font-mono text-[10.5px] font-bold text-ink-muted">{key}</dt>
          <dd className="min-w-0 break-words font-mono text-[11px] text-ink">
            {typeof value === "object" && value !== null ? summarizeScalar(value, 240) : summarizeScalar(value, 320)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function DecodedOutputBlock({ output, t }: { output: ParsedToolOutput; t: TranslateFn }): ReactElement | null {
  if (output.kind === "empty") return null;
  if (output.kind === "json") {
    const label = output.unwrappedFromString ? t("chat.tool.outputDecoded") : t("chat.tool.output");
    return (
      <OakConsole label={label} wrap>
        {output.pretty}
      </OakConsole>
    );
  }
  return (
    <OakConsole label={t("chat.tool.output")} wrap>
      {output.text}
    </OakConsole>
  );
}

export function ToolCallCard({ entry }: { entry: ChatToolCallEntry }): ReactElement {
  const { t } = useI18n();
  const [showRaw, setShowRaw] = useState(false);

  const parsed = useMemo(
    () =>
      parseToolCommand({
        toolName: entry.toolName,
        title: entry.title,
        category: entry.category,
        input: entry.input,
        output: entry.output,
      }),
    [entry.toolName, entry.title, entry.category, entry.input, entry.output],
  );
  const decodedOutput = useMemo(() => parseToolOutput(entry.output), [entry.output]);
  const header = useMemo(() => buildHeaderMeta(parsed, t), [parsed, t]);
  const fallbackInput = useMemo(() => formatFallbackJson(entry.input), [entry.input]);
  const rawOutputText = useMemo(() => (entry.output ? formatFallbackJson(entry.output) : null), [entry.output]);

  const metaPill =
    "inline-flex items-center rounded-md border border-gold/35 bg-vellum px-1.5 py-0.5 font-mono text-[10px] font-semibold text-ink-soft";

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
                  <span key={p} className={metaPill}>
                    {p}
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
      case "mcp": {
        const argEntries = Object.entries(parsed.args).filter(([, v]) => v !== undefined && v !== null && v !== "");
        return (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className={metaPill}>{parsed.server}</span>
              <span className={metaPill}>{parsed.tool}</span>
            </div>
            <KeyValueGrid entries={argEntries} />
          </div>
        );
      }
      case "subagent": {
        const meta: [string, unknown][] = [];
        if (parsed.role) meta.push(["Role", parsed.role]);
        if (parsed.agentType) meta.push(["Type", parsed.agentType]);
        if (parsed.subAction) meta.push(["Action", parsed.subAction]);
        if (parsed.recipient) meta.push(["Recipient", parsed.recipient]);
        return (
          <div className="flex flex-col gap-1.5">
            <KeyValueGrid entries={meta} />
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

  return (
    <Collapsible
      header={
        <>
          {header.icon}
          {header.isMonoLabel ? (
            <code className="min-w-0 max-w-[55%] truncate font-mono text-[11.5px] font-bold text-ink" title={entry.toolName}>
              {header.label}
            </code>
          ) : (
            <span className="flex-none text-[12px] font-bold text-ink" title={entry.toolName}>
              {header.label}
            </span>
          )}
          {header.summary ? (
            <span
              className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-soft"
              title={header.summary}
            >
              {header.summary}
            </span>
          ) : (
            <span className="flex-1" />
          )}
          {header.chip ? <span className={cx(metaPill, "flex-none")}>{header.chip}</span> : null}
          <GuildBadge
            size="sm"
            tone={TOOL_TONE[entry.status]}
            className={cx("flex-none", entry.status === "running" && "animate-pulse")}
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
            <DecodedOutputBlock output={decodedOutput} t={t} />
          </>
        )}
        {parsed.kind !== "unknown" || decodedOutput.kind === "json" ? (
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setShowRaw((prev) => !prev)}
              className="cursor-pointer rounded px-1.5 py-0.5 text-[10.5px] font-semibold text-ink-muted transition-colors hover:bg-vellum hover:text-ink"
            >
              {showRaw ? t("chat.tool.viewParsed") : t("chat.tool.viewRawJson")}
            </button>
          </div>
        ) : null}
      </div>
    </Collapsible>
  );
}
