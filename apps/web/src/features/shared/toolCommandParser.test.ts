/**
 * Unit tests for the pure frontend display helpers (`toolCommandParser.ts`) and wire-level
 * compatibility with backend-parsed tool commands and outputs (`bd19d164`).
 */
import type { ParsedToolCommand, ParsedToolOutput } from "@acr/shared-types";

import { isChatEntry } from "../../services/wireGuards";
import {
  formatFallbackJson,
  resolveDisplayToolCommand,
  resolveDisplayToolOutput,
} from "./toolCommandParser";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`toolCommandParser test failed: ${message}`);
}

export async function runToolCommandParserTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. Returns backend-parsed command directly and falls back cleanly for legacy/unknown entries.
  {
    const parsedCmd: ParsedToolCommand = {
      kind: "file_edit",
      action: "edit",
      path: "apps/web/src/App.tsx",
      oldText: "old()",
      newText: "new()",
    };
    assert(resolveDisplayToolCommand("File apps/web/src/App.tsx", parsedCmd) === parsedCmd, "uses backend parsedCommand directly");

    const fallback = resolveDisplayToolCommand("legacy_mystery_tool");
    assert(fallback.kind === "unknown" && fallback.toolName === "legacy_mystery_tool", "unknown fallback when parsedCommand absent");
    passed += 1;
  }

  // 2. Returns backend-parsed structured output without raw JSON dump; falls back cleanly for legacy rows.
  {
    const backendOut: ParsedToolOutput = {
      kind: "structured",
      summary: "posted",
      fields: [
        { key: "seq", value: "34" },
        { key: "ok", value: "true" },
      ],
      unwrappedFromString: true,
    };
    assert(resolveDisplayToolOutput(backendOut, '{"seq":34}') === backendOut, "uses backend parsedOutput directly");

    const legacyJson = resolveDisplayToolOutput(undefined, JSON.stringify(JSON.stringify({ ok: true, count: 2 })));
    assert(
      legacyJson.kind === "structured" &&
        legacyJson.unwrappedFromString === true &&
        (legacyJson.fields ?? []).some((f) => f.key === "count" && f.value === "2"),
      "legacy double-encoded JSON summarizes into structured fields without raw JSON dump",
    );

    const legacyPlain = resolveDisplayToolOutput(undefined, "plain stdout line 1\nline 2");
    assert(legacyPlain.kind === "text" && legacyPlain.text === "plain stdout line 1\nline 2", "plain text preserved");
    passed += 1;
  }

  // 3. Raw fallback JSON pretty-printer preserves all sibling keys verbatim.
  {
    const payload = JSON.stringify({
      path: "a.md",
      content: [{ type: "text", text: "hello" }],
      overwrite: true,
    });
    const pretty = formatFallbackJson(payload);
    assert(
      pretty.includes('"path": "a.md"') &&
        pretty.includes('"overwrite": true') &&
        pretty.includes('"text": "hello"'),
      "formatFallbackJson preserves every key verbatim",
    );
    passed += 1;
  }

  // 4. Wire guard accepts ChatWireEntry tool_call with parsedCommand & parsedOutput.
  {
    const validWire = {
      id: "tool-1",
      seq: 5,
      seatId: "seat-claude-lead",
      projectId: "proj-starter-guild",
      threadKey: "seat-claude-lead",
      turnId: "turn-1",
      createdAt: "2026-12-13T12:00:00Z",
      updatedAt: "2026-12-13T12:00:01Z",
      turnStatus: "completed",
      truncated: false,
      kind: "tool_call",
      toolName: "mcp__acr_world__board_post",
      input: '{"text":"hello"}',
      output: '{"seq":34}',
      succeeded: true,
      parsedCommand: {
        kind: "mcp",
        server: "acr_world",
        tool: "board_post",
        isWorld: true,
        args: [{ key: "text", value: "hello" }],
      },
      parsedOutput: {
        kind: "structured",
        fields: [{ key: "seq", value: "34" }],
        unwrappedFromString: true,
      },
    };
    assert(isChatEntry(validWire), "wire guard accepts parsedCommand and parsedOutput");
    passed += 1;
  }

  return { passed };
}
