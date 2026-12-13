/**
 * Unit tests for the unified chat tool command parser (`toolCommandParser.ts`) across
 * Antigravity (`agy`), Claude Code, Codex, Gemini CLI, MCP double-encoded JSON outputs, and fallbacks.
 */
import { formatFallbackJson, parseToolCommand, parseToolOutput, unwrapEncodedJson } from "./toolCommandParser";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`toolCommandParser test failed: ${message}`);
}

export async function runToolCommandParserTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. Disambiguates Antigravity `File <path>` into read vs edit vs write.
  {
    const readCmd = parseToolCommand({
      toolName: "File apps/web/src/App.tsx",
      category: "read",
      input: JSON.stringify({ Path: "D:/Project/agent-connect/apps/web/src/App.tsx", StartLine: 10, EndLine: 80 }),
    });
    assert(readCmd.kind === "file_read" && readCmd.action === "read", "agy File + category=read -> file_read");
    assert(readCmd.path.endsWith("App.tsx") && readCmd.startLine === 10 && readCmd.endLine === 80, "preserves path and line range");

    // Even WITHOUT category, read-only keys distinguish read from edit!
    const readNoCat = parseToolCommand({
      toolName: "File src/index.ts",
      input: JSON.stringify({ Path: "src/index.ts", StartLine: 1 }),
    });
    assert(readNoCat.kind === "file_read", "agy File with read-only args infers file_read");

    const editCmd = parseToolCommand({
      toolName: "File apps/web/src/App.tsx",
      category: "edit",
      input: JSON.stringify({ Path: "apps/web/src/App.tsx", Target: "old()", Replacement: "new()" }),
    });
    assert(
      editCmd.kind === "file_edit" && editCmd.action === "edit" && editCmd.oldText === "old()" && editCmd.newText === "new()",
      "agy File + Target/Replacement -> file_edit(edit)",
    );

    const writeCmd = parseToolCommand({
      toolName: "File notes.md",
      input: JSON.stringify({ Path: "notes.md", Content: "# Hello", Overwrite: true }),
    });
    assert(writeCmd.kind === "file_edit" && writeCmd.action === "write" && writeCmd.overwrite === true, "Content-only -> file_edit(write)");
    passed += 1;
  }

  // 2. Parses Claude Code & Codex file, shell, and search tools cleanly.
  {
    const claudeEdit = parseToolCommand({
      toolName: "Edit",
      input: JSON.stringify({ file_path: "src/foo.ts", old_string: "a", new_string: "b" }),
    });
    assert(claudeEdit.kind === "file_edit" && claudeEdit.path === "src/foo.ts" && claudeEdit.oldText === "a", "Claude Edit parsed");

    const claudeBash = parseToolCommand({
      toolName: "Bash",
      input: JSON.stringify({ command: "pnpm test", description: "Run frontend tests" }),
    });
    assert(claudeBash.kind === "shell" && claudeBash.command === "pnpm test" && claudeBash.description === "Run frontend tests", "Claude Bash parsed");

    const codexExec = parseToolCommand({
      toolName: "commandExecution",
      input: JSON.stringify({ command: "rg TODO src", actions: ["search"] }),
    });
    assert(codexExec.kind === "shell" && codexExec.actions?.[0] === "search", "Codex commandExecution parsed");

    const codexPatch = parseToolCommand({
      toolName: "fileChange",
      input: JSON.stringify({ paths: ["a.rs", "b.rs"] }),
    });
    assert(codexPatch.kind === "file_edit" && codexPatch.paths?.length === 2, "Codex fileChange parsed");

    const webSearch = parseToolCommand({
      toolName: "webSearch",
      input: JSON.stringify({ query: "rust serde" }),
    });
    assert(webSearch.kind === "search" && webSearch.scope === "web" && webSearch.query === "rust serde", "Codex webSearch parsed");
    passed += 1;
  }

  // 3. Parses MCP calls across Antigravity, Claude, Gemini CLI, and Codex.
  {
    const agyMcp = parseToolCommand({
      toolName: "MCP Tool board_read",
      input: JSON.stringify({ ServerName: "acr_world", ToolName: "board_read", Arguments: { cursor: 5, limit: 20 } }),
    });
    assert(agyMcp.kind === "mcp" && agyMcp.server === "acr_world" && agyMcp.tool === "board_read" && agyMcp.isWorld, "agy MCP parsed");
    assert(agyMcp.args.limit === 20, "agy MCP args extracted");

    const claudeMcp = parseToolCommand({
      toolName: "mcp__acr_world__board_update_task",
      input: JSON.stringify({ task_id: "t-1", status: "review" }),
    });
    assert(claudeMcp.kind === "mcp" && claudeMcp.server === "acr_world" && claudeMcp.tool === "board_update_task", "Claude MCP parsed");

    const geminiMcp = parseToolCommand({
      toolName: "Run mcp_acr_world_world_speak?",
      input: JSON.stringify({ text: "hello" }),
    });
    assert(geminiMcp.kind === "mcp" && geminiMcp.isWorld && geminiMcp.tool === "world_speak", "Gemini ACP MCP parsed");

    const codexMcp = parseToolCommand({
      toolName: "acr_world.board_list_tasks",
      input: JSON.stringify({ status: "todo" }),
    });
    assert(codexMcp.kind === "mcp" && codexMcp.isWorld && codexMcp.tool === "board_list_tasks", "Codex MCP parsed");
    passed += 1;
  }

  // 4. Unwraps double-encoded MCP JSON outputs & content envelopes cleanly.
  {
    const doubleEncoded = JSON.stringify(JSON.stringify({ count: 2, tasks: [{ title: "Fix" }] }));
    const parsedOut = parseToolOutput(doubleEncoded);
    assert(parsedOut.kind === "json" && parsedOut.unwrappedFromString === true, "double-encoded JSON string unwrapped");
    assert(parsedOut.pretty.includes('"count": 2') && !parsedOut.pretty.includes('\\"count\\"'), "unwrapped JSON has zero escaped noise");

    const mcpEnvelope = JSON.stringify({
      content: [{ type: "text", text: '{"spoken":true,"seq":9}' }],
    });
    const envOut = parseToolOutput(mcpEnvelope);
    assert(envOut.kind === "json" && (envOut.value as Record<string, unknown>).spoken === true, "MCP text content envelope unwrapped to JSON");

    const plainQuoted = JSON.stringify("ACR_HELLO_WORLD_42");
    const quotedOut = parseToolOutput(plainQuoted);
    assert(quotedOut.kind === "text" && quotedOut.text === "ACR_HELLO_WORLD_42", "single JSON-quoted plain string unquoted cleanly");

    const rawUnwrapped = unwrapEncodedJson("plain stdout line 1\nline 2");
    assert(!rawUnwrapped.isJson && rawUnwrapped.value === "plain stdout line 1\nline 2", "plain text preserved untouched");
    passed += 1;
  }

  // 5. Unknown commands & non-envelope objects preserve all original fields in both parsed & raw views.
  {
    const unk = parseToolCommand({
      toolName: "custom_mystery_tool",
      input: '{"foo":"bar","nested":{"n":1}}',
    });
    assert(unk.kind === "unknown" && unk.toolName === "custom_mystery_tool", "unknown command falls back cleanly");
    const pretty = formatFallbackJson('{"foo":"bar"}');
    assert(pretty.includes('\n  "foo": "bar"'), "fallback pretty-prints minified JSON");

    // Non-envelope tool inputs containing `content: [{ type: 'text', text: ... }]` must NEVER lose sibling keys!
    const nonEnvelopePayload = JSON.stringify({
      path: "a.md",
      content: [{ type: "text", text: "hello" }],
      overwrite: true,
    });
    const parsedNonEnvelope = parseToolCommand({
      toolName: "custom_write_blocks",
      input: nonEnvelopePayload,
    });
    assert(
      parsedNonEnvelope.kind === "unknown" &&
        typeof parsedNonEnvelope.rawInput === "object" &&
        parsedNonEnvelope.rawInput !== null &&
        (parsedNonEnvelope.rawInput as Record<string, unknown>).path === "a.md" &&
        (parsedNonEnvelope.rawInput as Record<string, unknown>).overwrite === true,
      "non-envelope tool input preserves path and overwrite keys",
    );
    const rawView = formatFallbackJson(nonEnvelopePayload);
    assert(rawView.includes('"path": "a.md"') && rawView.includes('"overwrite": true'), "raw fallback preserves path and overwrite");
    const outNonEnvelope = parseToolOutput(nonEnvelopePayload);
    assert(
      outNonEnvelope.kind === "json" &&
        (outNonEnvelope.value as Record<string, unknown>).path === "a.md" &&
        (outNonEnvelope.value as Record<string, unknown>).overwrite === true,
      "parseToolOutput does not strip non-envelope objects with extra sibling keys",
    );
    passed += 1;
  }

  return { passed };
}
