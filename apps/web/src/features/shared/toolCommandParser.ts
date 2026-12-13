/**
 * CLI-agnostic parsing abstraction for chat tool calls (`Antigravity / agy`, `Claude Code`,
 * `Codex`, `Gemini CLI / ACP`, and MCP tools).
 *
 * Normalizes raw tool names, categories, and JSON inputs into semantic command intents
 * (`file_read`, `file_edit`, `shell`, `search`, `web_fetch`, `mcp`, `subagent`, or `unknown`
 * fallback) and unwraps string-encoded MCP JSON outputs so the chat timeline renders readable
 * structured cards instead of raw escaped JSON strings.
 */

export interface RawToolCommandInput {
  toolName: string;
  title?: string;
  category?: string;
  input: string;
  output?: string | null;
}

export type ParsedToolCommand =
  | {
      kind: "file_read";
      action: "read" | "list";
      path: string;
      startLine?: number;
      endLine?: number;
      offset?: number;
      limit?: number;
      rawInput: unknown;
    }
  | {
      kind: "file_edit";
      action: "edit" | "write" | "delete" | "move";
      path: string;
      oldPath?: string;
      paths?: readonly string[];
      oldText?: string;
      newText?: string;
      editCount?: number;
      append?: boolean;
      overwrite?: boolean;
      rawInput: unknown;
    }
  | {
      kind: "shell";
      command: string;
      cwd?: string;
      description?: string;
      actions?: readonly string[];
      background?: boolean;
      rawInput: unknown;
    }
  | {
      kind: "search";
      scope: "workspace" | "web" | "glob";
      query: string;
      path?: string;
      glob?: string;
      domain?: string;
      rawInput: unknown;
    }
  | {
      kind: "web_fetch";
      url: string;
      prompt?: string;
      rawInput: unknown;
    }
  | {
      kind: "mcp";
      server: string;
      tool: string;
      isWorld: boolean;
      args: Record<string, unknown>;
      rawInput: unknown;
    }
  | {
      kind: "subagent";
      action: "invoke" | "message" | "manage";
      role?: string;
      agentType?: string;
      prompt?: string;
      subAction?: string;
      recipient?: string;
      rawInput: unknown;
    }
  | {
      kind: "unknown";
      toolName: string;
      rawInput: unknown;
    };

export type ParsedToolOutput =
  | { kind: "empty" }
  | { kind: "json"; value: unknown; pretty: string; unwrappedFromString: boolean }
  | { kind: "text"; text: string };

interface ParserContext {
  toolName: string;
  lowerName: string;
  title: string;
  category: string;
  rawInput: unknown;
  obj: Record<string, unknown> | null;
}

export type ToolCommandParser = (ctx: ParserContext) => ParsedToolCommand | null;

const MAX_JSON_UNWRAP_DEPTH = 3;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function tryJsonParse(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false };
  const first = trimmed[0];
  if (first !== "{" && first !== "[" && first !== '"') return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

/**
 * Parses a raw string and unwraps nested string-encoded JSON values (e.g. MCP tool responses
 * encoded as JSON strings inside JSON or `{ content: [{ type: "text", text: "{...}" }] }`).
 */
const MCP_ENVELOPE_KEYS = new Set(["content", "structuredContent", "isError", "_meta", "result", "error"]);

function isMcpResultEnvelope(obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj);
  if (keys.length === 0) return false;
  if (!("content" in obj) && !("structuredContent" in obj)) return false;
  return keys.every((key) => MCP_ENVELOPE_KEYS.has(key));
}

export function unwrapEncodedJson(
  raw: string,
  options: { unwrapMcpEnvelope?: boolean } = {},
): { value: unknown; isJson: boolean; unwrappedFromString: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: "", isJson: false, unwrappedFromString: false };

  const unwrapMcpEnvelope = options.unwrapMcpEnvelope ?? true;
  let current: unknown = trimmed;
  let parsedAny = false;
  let unwrappedFromString = false;

  for (let depth = 0; depth < MAX_JSON_UNWRAP_DEPTH; depth += 1) {
    if (typeof current === "string") {
      const parsed = tryJsonParse(current);
      if (!parsed.ok) break;
      if (parsedAny) unwrappedFromString = true;
      parsedAny = true;
      current = parsed.value;
      continue;
    }
    if (unwrapMcpEnvelope && isPlainObject(current) && isMcpResultEnvelope(current)) {
      if ("structuredContent" in current && current.structuredContent != null) {
        current = current.structuredContent;
        unwrappedFromString = true;
        continue;
      }
      if (Array.isArray(current.content) && current.content.length > 0) {
        const textBlocks = current.content
          .filter(
            (item): item is Record<string, unknown> =>
              isPlainObject(item) && typeof item.text === "string" && (item.type === undefined || item.type === "text"),
          )
          .map((item) => String(item.text));
        if (textBlocks.length > 0 && textBlocks.length === current.content.length) {
          const joined = textBlocks.join("\n").trim();
          const parsed = tryJsonParse(joined);
          if (parsed.ok) {
            current = parsed.value;
            unwrappedFromString = true;
            continue;
          }
          return { value: joined, isJson: false, unwrappedFromString: true };
        }
      }
    }
    if (unwrapMcpEnvelope && Array.isArray(current) && current.length > 0) {
      const allTextBlocks = current.every(
        (item) =>
          isPlainObject(item) &&
          (item.type === "text" || item.type === "content") &&
          (typeof item.text === "string" || (isPlainObject(item.content) && typeof item.content.text === "string")),
      );
      if (allTextBlocks) {
        const joined = current
          .map((item) => {
            const rec = item as Record<string, unknown>;
            if (typeof rec.text === "string") return rec.text;
            return String((rec.content as Record<string, unknown>).text);
          })
          .join("\n")
          .trim();
        const parsed = tryJsonParse(joined);
        if (parsed.ok) {
          current = parsed.value;
          unwrappedFromString = true;
          continue;
        }
        return { value: joined, isJson: false, unwrappedFromString: true };
      }
    }
    break;
  }

  if (parsedAny && typeof current === "string") {
    return { value: current, isJson: false, unwrappedFromString: true };
  }
  return {
    value: current,
    isJson: parsedAny && typeof current !== "string",
    unwrappedFromString,
  };
}

export function parseToolOutput(raw: string | null | undefined): ParsedToolOutput {
  if (!raw || !raw.trim()) return { kind: "empty" };
  const unwrapped = unwrapEncodedJson(raw, { unwrapMcpEnvelope: true });
  if (unwrapped.isJson) {
    let pretty: string;
    try {
      pretty = JSON.stringify(unwrapped.value, null, 2);
    } catch {
      pretty = raw;
    }
    return { kind: "json", value: unwrapped.value, pretty, unwrappedFromString: unwrapped.unwrappedFromString };
  }
  const text = typeof unwrapped.value === "string" ? unwrapped.value : raw;
  return text.trim() ? { kind: "text", text } : { kind: "empty" };
}

function pickString(obj: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return undefined;
}

function pickNumber(obj: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v.trim());
  }
  return undefined;
}

function pickBool(obj: Record<string, unknown> | null, keys: readonly string[]): boolean | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "boolean") return v;
  }
  return undefined;
}

function pickStringArray(obj: Record<string, unknown> | null, keys: readonly string[]): string[] | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const v = obj[key];
    if (Array.isArray(v)) {
      const strs = v.filter((item): item is string => typeof item === "string" && item.trim() !== "");
      if (strs.length > 0) return strs;
    }
  }
  return undefined;
}

function stripTitlePrefix(raw: string, prefixes: readonly RegExp[]): string | undefined {
  for (const re of prefixes) {
    const m = re.exec(raw.trim());
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return undefined;
}

const KNOWN_FILE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "rs", "py", "go", "java", "kt", "cs", "cpp", "c", "h",
  "json", "toml", "yaml", "yml", "md", "txt", "css", "scss", "html", "xml", "svg", "png", "jpg",
  "jpeg", "webp", "gif", "pdf", "sh", "ps1", "bat", "cmd", "sql", "lock", "env", "ini", "cfg",
]);

function normalizeMcpArgs(raw: unknown): Record<string, unknown> {
  if (isPlainObject(raw)) return raw;
  if (typeof raw === "string") {
    const parsed = unwrapEncodedJson(raw);
    if (parsed.isJson && isPlainObject(parsed.value)) return parsed.value;
  }
  return {};
}

const parseMcpCommand: ToolCommandParser = (ctx) => {
  // 1. Antigravity `call_mcp_tool` / `MCP Tool <name>`
  if (ctx.obj && typeof ctx.obj.ServerName === "string" && typeof ctx.obj.ToolName === "string") {
    const server = ctx.obj.ServerName.trim();
    const tool = ctx.obj.ToolName.trim();
    const args = normalizeMcpArgs(ctx.obj.Arguments ?? ctx.obj.arguments);
    return { kind: "mcp", server, tool, isWorld: server === "acr_world", args, rawInput: ctx.rawInput };
  }
  const mcpToolTitle = /^(?:mcp\s+tool|call\s+mcp\s+tool)\s+([a-z0-9_.:/-]+)\??$/i.exec(ctx.toolName);
  if (mcpToolTitle?.[1]) {
    const rawTool = mcpToolTitle[1];
    const [server, tool] = rawTool.includes("/")
      ? [rawTool.split("/")[0]!, rawTool.split("/").slice(1).join("/")]
      : rawTool.includes(":")
        ? [rawTool.split(":")[0]!, rawTool.split(":").slice(1).join(":")]
        : ["mcp", rawTool];
    const args = ctx.obj
      ? normalizeMcpArgs(ctx.obj.Arguments ?? ctx.obj)
      : {};
    return {
      kind: "mcp",
      server,
      tool,
      isWorld: server === "acr_world" || /^(?:world_|board_)/.test(tool),
      args,
      rawInput: ctx.rawInput,
    };
  }
  // 2. Claude Code / ACP `mcp__<server>__<tool>`
  const doubleUnder = /^(?:run\s+)?mcp__([a-z0-9_-]+)__([a-z0-9_.-]+)\??$/i.exec(ctx.toolName);
  if (doubleUnder?.[1] && doubleUnder[2]) {
    const server = doubleUnder[1];
    const tool = doubleUnder[2];
    return {
      kind: "mcp",
      server,
      tool,
      isWorld: server === "acr_world",
      args: ctx.obj ?? {},
      rawInput: ctx.rawInput,
    };
  }
  // 3. Gemini CLI ACP `Run mcp_acr_world_<tool>` / `mcp_acr_world_<tool>`
  const geminiWorld = /^(?:run\s+)?mcp_acr_world_([a-z0-9_]+)\??$/i.exec(ctx.toolName);
  if (geminiWorld?.[1]) {
    return {
      kind: "mcp",
      server: "acr_world",
      tool: geminiWorld[1],
      isWorld: true,
      args: ctx.obj ?? {},
      rawInput: ctx.rawInput,
    };
  }
  // 4. Codex `mcpToolCall` (`<server>.<tool>`, e.g. `acr_world.board_read` or `unity.unity-cli-status`)
  const dotted = /^([a-z][a-z0-9_-]*)\.([a-z][a-z0-9_-]*)$/i.exec(ctx.toolName);
  if (dotted?.[1] && dotted[2] && !KNOWN_FILE_EXTS.has(dotted[2].toLowerCase())) {
    const server = dotted[1];
    const tool = dotted[2];
    return {
      kind: "mcp",
      server,
      tool,
      isWorld: server === "acr_world",
      args: ctx.obj ?? {},
      rawInput: ctx.rawInput,
    };
  }
  return null;
};

const EDIT_ONLY_KEYS = [
  "Target",
  "Replacement",
  "Edits",
  "edits",
  "Content",
  "content",
  "old_string",
  "new_string",
  "oldText",
  "newText",
  "ReplacementContent",
  "ReplacementChunks",
  "CodeContent",
  "Overwrite",
  "Append",
  "patch",
  "paths",
] as const;

function hasAnyKey(obj: Record<string, unknown> | null, keys: readonly string[]): boolean {
  if (!obj) return false;
  return keys.some((k) => k in obj && obj[k] !== undefined);
}

const FILE_EDIT_NAMES = new Set([
  "edit_file",
  "write_file",
  "edit",
  "write",
  "multiedit",
  "multi_edit",
  "notebookedit",
  "replace",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "filechange",
  "apply_patch",
  "delete_file",
  "move_file",
  "rename_file",
]);

const FILE_READ_NAMES = new Set([
  "read_file",
  "read",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "read_many_files",
  "list_dir",
  "ls",
  "list_directory",
]);

const parseFileEditCommand: ToolCommandParser = (ctx) => {
  const isNamedEdit =
    FILE_EDIT_NAMES.has(ctx.lowerName) ||
    /^(?:edit|write|create|update|modify|delete|remove|move|rename)\s+(?:file\s+)?\S/i.test(ctx.toolName);
  const isEditCategory =
    ctx.category === "edit" ||
    ctx.category === "write" ||
    ctx.category === "delete" ||
    ctx.category === "move" ||
    ctx.category === "rename";
  const isAmbiguousFileWithEditArgs =
    /^file\s+/i.test(ctx.toolName) && hasAnyKey(ctx.obj, EDIT_ONLY_KEYS);

  if (!isNamedEdit && !isEditCategory && !isAmbiguousFileWithEditArgs) return null;

  const paths = pickStringArray(ctx.obj, ["paths", "Paths", "files"]);
  const path =
    pickString(ctx.obj, [
      "Path",
      "path",
      "file_path",
      "filePath",
      "TargetFile",
      "target_file",
      "notebook_path",
      "DestinationPath",
      "destinationPath",
      "newPath",
      "to",
    ]) ??
    paths?.[0] ??
    stripTitlePrefix(ctx.toolName, [/^(?:file|edit|write|create|update|modify|delete|remove|move|rename)\s+(?:file\s+)?(.+)$/i]) ??
    "";

  const oldPath = pickString(ctx.obj, ["SourcePath", "sourcePath", "oldPath", "old_path", "from"]);

  let action: "edit" | "write" | "delete" | "move" = "edit";
  if (ctx.category === "delete" || ctx.lowerName === "delete_file" || /^delete\s+/i.test(ctx.toolName)) {
    action = "delete";
  } else if (
    ctx.category === "move" ||
    ctx.category === "rename" ||
    ctx.lowerName === "move_file" ||
    ctx.lowerName === "rename_file" ||
    oldPath !== undefined
  ) {
    action = "move";
  } else if (
    ctx.lowerName === "write_file" ||
    ctx.lowerName === "write" ||
    ctx.lowerName === "write_to_file" ||
    /^write\s+/i.test(ctx.toolName) ||
    (hasAnyKey(ctx.obj, ["Content", "content", "CodeContent"]) &&
      !hasAnyKey(ctx.obj, ["Target", "Replacement", "Edits", "edits", "old_string", "new_string", "ReplacementChunks"]))
  ) {
    action = "write";
  }

  let oldText = pickString(ctx.obj, ["Target", "old_string", "oldText", "TargetContent"]);
  let newText = pickString(ctx.obj, ["Replacement", "new_string", "newText", "ReplacementContent", "Content", "content", "CodeContent"]);
  let editCount: number | undefined;
  const editsArr = ctx.obj?.Edits ?? ctx.obj?.edits ?? ctx.obj?.ReplacementChunks;
  if (Array.isArray(editsArr) && editsArr.length > 0) {
    editCount = editsArr.length;
    const first = editsArr[0];
    if (isPlainObject(first)) {
      oldText ??= pickString(first, ["Target", "old_string", "oldText", "TargetContent"]);
      newText ??= pickString(first, ["Replacement", "new_string", "newText", "ReplacementContent"]);
    }
  }

  return {
    kind: "file_edit",
    action,
    path,
    ...(oldPath ? { oldPath } : {}),
    ...(paths && paths.length > 1 ? { paths } : {}),
    ...(oldText !== undefined ? { oldText } : {}),
    ...(newText !== undefined ? { newText } : {}),
    ...(editCount !== undefined ? { editCount } : {}),
    ...(pickBool(ctx.obj, ["Append", "append"]) !== undefined ? { append: pickBool(ctx.obj, ["Append", "append"]) } : {}),
    ...(pickBool(ctx.obj, ["Overwrite", "overwrite"]) !== undefined ? { overwrite: pickBool(ctx.obj, ["Overwrite", "overwrite"]) } : {}),
    rawInput: ctx.rawInput,
  };
};

const parseFileReadCommand: ToolCommandParser = (ctx) => {
  const isNamedRead =
    FILE_READ_NAMES.has(ctx.lowerName) ||
    /^(?:read|view|list)\s+(?:file\s+|dir\s+)?\S/i.test(ctx.toolName);
  const isReadCategory = ctx.category === "read";
  const isAmbiguousFileRead =
    /^file\s+/i.test(ctx.toolName) && !hasAnyKey(ctx.obj, EDIT_ONLY_KEYS);

  if (!isNamedRead && !isReadCategory && !isAmbiguousFileRead) return null;

  const isList =
    ctx.lowerName === "list_dir" ||
    ctx.lowerName === "ls" ||
    ctx.lowerName === "list_directory" ||
    /^list\s+/i.test(ctx.toolName) ||
    (ctx.obj !== null && "DirectoryPath" in ctx.obj);

  const path =
    pickString(ctx.obj, [
      "Path",
      "path",
      "file_path",
      "filePath",
      "AbsolutePath",
      "DirectoryPath",
      "directory",
      "TargetFile",
    ]) ??
    stripTitlePrefix(ctx.toolName, [/^(?:file|read|view|list)\s+(?:file\s+|dir\s+)?(.+)$/i]) ??
    (typeof ctx.rawInput === "string" && ctx.rawInput.trim() !== "" && !ctx.rawInput.includes("\n")
      ? ctx.rawInput.trim()
      : "");

  const startLine = pickNumber(ctx.obj, ["StartLine", "start_line", "startLine"]);
  const endLine = pickNumber(ctx.obj, ["EndLine", "end_line", "endLine"]);
  const offset = pickNumber(ctx.obj, ["offset", "Offset"]);
  const limit = pickNumber(ctx.obj, ["limit", "Limit"]);

  return {
    kind: "file_read",
    action: isList ? "list" : "read",
    path,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(limit !== undefined ? { limit } : {}),
    rawInput: ctx.rawInput,
  };
};

const SHELL_NAMES = new Set([
  "run_command",
  "bash",
  "commandexecution",
  "run_shell_command",
  "shell",
  "execute",
  "exec_command",
  "terminal",
]);

const parseShellCommand: ToolCommandParser = (ctx) => {
  const command = pickString(ctx.obj, ["CommandLine", "command", "cmd", "script"]);
  const isNamedShell =
    SHELL_NAMES.has(ctx.lowerName) ||
    ctx.category === "execute" ||
    /^(?:run|exec(?:ute)?)\s+/i.test(ctx.toolName);
  if (!isNamedShell && command === undefined) return null;
  if (command === undefined && !SHELL_NAMES.has(ctx.lowerName) && ctx.category !== "execute") return null;

  const effectiveCommand =
    command ??
    stripTitlePrefix(ctx.toolName, [/^(?:run|exec(?:ute)?)\s+(.+)$/i]) ??
    (typeof ctx.rawInput === "string" && ctx.rawInput.trim() !== "" ? ctx.rawInput.trim() : ctx.toolName);
  const cwd = pickString(ctx.obj, ["Cwd", "cwd", "workdir", "working_directory"]);
  const description = pickString(ctx.obj, ["toolSummary", "description", "Description"]);
  const actions = pickStringArray(ctx.obj, ["actions"]);
  const background = pickBool(ctx.obj, ["IsDaemon", "run_in_background", "isBackground", "background"]);

  return {
    kind: "shell",
    command: effectiveCommand,
    ...(cwd ? { cwd } : {}),
    ...(description ? { description } : {}),
    ...(actions ? { actions } : {}),
    ...(background !== undefined ? { background } : {}),
    rawInput: ctx.rawInput,
  };
};

const SEARCH_NAMES = new Set([
  "grep",
  "grep_search",
  "glob",
  "find_by_name",
  "search_web",
  "websearch",
  "web_search",
  "search",
  "ripgrep",
]);

const parseSearchCommand: ToolCommandParser = (ctx) => {
  const isNamed =
    SEARCH_NAMES.has(ctx.lowerName) ||
    ctx.category === "search" ||
    /^(?:search|grep|glob|find)\s+/i.test(ctx.toolName);
  if (!isNamed) return null;

  const scope: "workspace" | "web" | "glob" =
    ctx.lowerName === "search_web" || ctx.lowerName === "websearch" || ctx.lowerName === "web_search"
      ? "web"
      : ctx.lowerName === "glob" || ctx.lowerName === "find_by_name"
        ? "glob"
        : "workspace";

  const query =
    pickString(ctx.obj, ["query", "Query", "pattern", "Pattern", "regex", "search_term"]) ??
    stripTitlePrefix(ctx.toolName, [/^(?:search|grep|glob|find)\s+(.+)$/i]) ??
    "";
  const path = pickString(ctx.obj, ["path", "Path", "SearchPath", "SearchDirectory", "directory"]);
  const glob = pickString(ctx.obj, ["glob", "include", "Includes"]);
  const domain = pickString(ctx.obj, ["domain", "Domain"]);

  return {
    kind: "search",
    scope,
    query,
    ...(path ? { path } : {}),
    ...(glob ? { glob } : {}),
    ...(domain ? { domain } : {}),
    rawInput: ctx.rawInput,
  };
};

const parseWebFetchCommand: ToolCommandParser = (ctx) => {
  const isFetch =
    ctx.lowerName === "webfetch" ||
    ctx.lowerName === "web_fetch" ||
    ctx.lowerName === "fetch_url" ||
    ctx.lowerName === "read_url_content" ||
    ctx.category === "fetch";
  if (!isFetch) return null;
  const url = pickString(ctx.obj, ["url", "Url", "URL"]);
  if (!url) return null;
  const prompt = pickString(ctx.obj, ["prompt", "Prompt"]);
  return {
    kind: "web_fetch",
    url,
    ...(prompt ? { prompt } : {}),
    rawInput: ctx.rawInput,
  };
};

const parseSubagentCommand: ToolCommandParser = (ctx) => {
  if (
    ctx.lowerName === "invoke_subagent" ||
    ctx.lowerName === "agent" ||
    ctx.lowerName === "task" ||
    ctx.lowerName === "spawn_agent" ||
    ctx.lowerName === "run invoke_subagent"
  ) {
    return {
      kind: "subagent",
      action: "invoke",
      role: pickString(ctx.obj, ["Role", "role", "description"]),
      agentType: pickString(ctx.obj, ["TypeName", "subagent_type", "agent_type"]),
      prompt: pickString(ctx.obj, ["Prompt", "prompt", "task"]),
      rawInput: ctx.rawInput,
    };
  }
  if (ctx.lowerName === "send_message" || ctx.lowerName === "run send_message") {
    return {
      kind: "subagent",
      action: "message",
      recipient: pickString(ctx.obj, ["Recipient", "recipient", "to"]),
      prompt: pickString(ctx.obj, ["Message", "message"]),
      rawInput: ctx.rawInput,
    };
  }
  if (ctx.lowerName === "manage_subagents" || ctx.lowerName === "run manage_subagents") {
    return {
      kind: "subagent",
      action: "manage",
      subAction: pickString(ctx.obj, ["Action", "action"]),
      rawInput: ctx.rawInput,
    };
  }
  return null;
};

/** Ordered registry of semantic command parsers (most specific first; falls back to `unknown`). */
const COMMAND_PARSERS: readonly ToolCommandParser[] = [
  parseMcpCommand,
  parseSubagentCommand,
  parseFileEditCommand,
  parseFileReadCommand,
  parseSearchCommand,
  parseWebFetchCommand,
  parseShellCommand,
];

export function parseToolCommand(raw: RawToolCommandInput): ParsedToolCommand {
  // Never strip tool input objects through MCP result-envelope unwrapping (e.g. `{path, content: [{type:'text',text}], overwrite}`).
  const unwrapped = unwrapEncodedJson(raw.input, { unwrapMcpEnvelope: false });
  const rawInput = unwrapped.value;
  const obj = isPlainObject(rawInput) ? rawInput : null;
  const toolName = raw.toolName.trim();
  const ctx: ParserContext = {
    toolName,
    lowerName: toolName.toLowerCase(),
    title: (raw.title ?? "").trim(),
    category: (raw.category ?? "").trim().toLowerCase(),
    rawInput,
    obj,
  };

  for (const parser of COMMAND_PARSERS) {
    const matched = parser(ctx);
    if (matched) return matched;
  }

  return {
    kind: "unknown",
    toolName,
    rawInput,
  };
}

/** Pretty-prints any unknown/raw JSON payload verbatim without stripping envelope or argument keys. */
export function formatFallbackJson(raw: string): string {
  const parsed = tryJsonParse(raw.trim());
  if (parsed.ok) {
    try {
      return JSON.stringify(parsed.value, null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}
