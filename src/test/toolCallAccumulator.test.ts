import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  deriveToolSelectorSpecs,
  normalizeSkillToolInput,
  normalizeToolSelectorInput,
  parseToolInput,
  ToolCallAccumulator,
} from "../toolCallAccumulator.js";

/**
 * Unit tests for the pure tool-call accumulator (issues #93 / #98).
 *
 * CONTEXT / ROOT CAUSE:
 * OpenCode's OpenAI-compatible SSE streams deliver tool calls as deltas across
 * MANY chunks: the first chunk carries `id`/`name` with an empty `arguments`,
 * subsequent chunks append `arguments` fragments, and every intermediate chunk
 * reports `finish_reason: null` (only the final chunk says `"tool_calls"`).
 *
 * 0.4.4 (#93) added a flush condition `finish_reason == null && pending.size > 0`
 * that fired on the FIRST tool-call delta chunk, emitting an incomplete call
 * (empty input) — rendered by VS Code as `<invoke>` without `<parameter>`,
 * causing an unrecoverable tool-call loop (issue #98).
 *
 * The accumulator must therefore ONLY flush on `finish_reason === "tool_calls"`
 * (or via `flushRemainingToolCalls()` at end-of-stream for gateways that omit it), never
 * on intermediate `finish_reason: null` chunks.
 */

/** Build a delta chunk like `choices[0].delta` seen by collect(). */
function deltaChunk(toolCalls: unknown): unknown {
  return toolCalls;
}

const nameChunk = deltaChunk([
  {
    index: 0,
    id: "call_1",
    type: "function",
    function: { name: "grep_search", arguments: "" },
  },
]);

const argsChunk1 = deltaChunk([{ index: 0, function: { arguments: '{"query":' } }]);

const argsChunk2 = deltaChunk([{ index: 0, function: { arguments: '"search"}' } }]);

describe("ToolCallAccumulator — no premature flush on intermediate chunks (#98)", () => {
  it("does not flush while finish_reason is null, even with pending tool calls", () => {
    const acc = new ToolCallAccumulator();
    acc.collect(nameChunk);
    acc.collect(argsChunk1);
    acc.collect(argsChunk2);

    // All deltas accumulated, nothing flushed yet.
    assert.equal(acc.size, 1);
    // The chunk carrying the first tool-call delta has finish_reason: null —
    // it must NOT trigger a flush (this is the regression from #93).
    assert.equal(ToolCallAccumulator.shouldFlushOnFinishReason(null), false);
    assert.equal(ToolCallAccumulator.shouldFlushOnFinishReason(undefined), false);
  });

  it("flushes exactly ONE complete tool call when finish_reason is 'tool_calls'", () => {
    const acc = new ToolCallAccumulator();
    acc.collect(nameChunk);
    acc.collect(argsChunk1);
    acc.collect(argsChunk2);

    assert.equal(ToolCallAccumulator.shouldFlushOnFinishReason("tool_calls"), true);
    const flushed = acc.flush();

    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].id, "call_1");
    assert.equal(flushed[0].name, "grep_search");
    // Fragmented arguments fully assembled and parsed.
    assert.deepEqual(flushed[0].input, { query: "search" });
    // Accumulator is empty after flush.
    assert.equal(acc.size, 0);
    // A second flush yields nothing.
    assert.deepEqual(acc.flush(), []);
  });

  it("is a no-op when nothing was collected", () => {
    const acc = new ToolCallAccumulator();
    assert.deepEqual(acc.flush(), []);
    assert.deepEqual(acc.flushRemainingToolCalls(), []);
    assert.equal(acc.size, 0);
  });
});

describe("ToolCallAccumulator — end-of-stream flush for gateways omitting finish_reason (#93)", () => {
  it("flushRemainingToolCalls emits the complete call when the gateway never sends 'tool_calls'", () => {
    const acc = new ToolCallAccumulator();
    acc.collect(nameChunk);
    acc.collect(argsChunk1);
    acc.collect(argsChunk2);

    // No finish_reason anywhere in the stream — emulate gpt-5.6-luna on Go.
    assert.equal(ToolCallAccumulator.shouldFlushOnFinishReason(null), false);
    const flushed = acc.flushRemainingToolCalls();

    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].name, "grep_search");
    assert.deepEqual(flushed[0].input, { query: "search" });
    assert.equal(acc.size, 0);
  });

  it("flushRemainingToolCalls is a no-op after a normal finish_reason flush", () => {
    const acc = new ToolCallAccumulator();
    acc.collect(nameChunk);
    acc.collect(argsChunk1);
    acc.collect(argsChunk2);
    acc.flush();
    assert.deepEqual(acc.flushRemainingToolCalls(), []);
  });
});

describe("ToolCallAccumulator — delta handling edge cases", () => {
  it("ignores non-array and non-record deltas", () => {
    const acc = new ToolCallAccumulator();
    acc.collect(undefined);
    acc.collect("not an array");
    acc.collect([null, 42, "x"]);
    assert.equal(acc.size, 0);
  });

  it("filters out arguments-only deltas that never supplied a name", () => {
    const acc = new ToolCallAccumulator();
    acc.collect([{ index: 0, function: { arguments: '{"a":1}' } }]);
    assert.equal(acc.size, 1);
    const flushed = acc.flush();
    // The pending entry has an empty name → dropped.
    assert.deepEqual(flushed, []);
  });

  it("accumulates multiple tool calls independently by index", () => {
    const acc = new ToolCallAccumulator();
    acc.collect([
      { index: 0, id: "a", function: { name: "read_file", arguments: '{"path":' } },
      { index: 1, id: "b", function: { name: "grep_search", arguments: '{"query":' } },
    ]);
    acc.collect([
      { index: 0, function: { arguments: '"/x.ts"}' } },
      { index: 1, function: { arguments: '"foo"}' } },
    ]);

    const flushed = acc.flush();
    assert.equal(flushed.length, 2);
    assert.equal(flushed[0].name, "read_file");
    assert.deepEqual(flushed[0].input, { path: "/x.ts" });
    assert.equal(flushed[1].name, "grep_search");
    assert.deepEqual(flushed[1].input, { query: "foo" });
  });

  it("appends name fragments (name split across chunks)", () => {
    const acc = new ToolCallAccumulator();
    acc.collect([{ index: 0, function: { name: "read_" } }]);
    acc.collect([{ index: 0, function: { name: "file" } }]);
    const flushed = acc.flush();
    assert.equal(flushed[0]?.name, "read_file");
  });
});

describe("parseToolInput", () => {
  it("returns {} for empty or whitespace-only input", () => {
    assert.deepEqual(parseToolInput(""), {});
    assert.deepEqual(parseToolInput("   "), {});
  });

  it("returns {} for partial / invalid JSON", () => {
    assert.deepEqual(parseToolInput('{"a":'), {});
    assert.deepEqual(parseToolInput("not json"), {});
  });

  it("parses valid JSON objects", () => {
    assert.deepEqual(parseToolInput('{"a":1}'), { a: 1 });
    assert.deepEqual(parseToolInput("{}"), {});
  });

  it("returns {} for non-object JSON scalars (strings, numbers)", () => {
    assert.deepEqual(parseToolInput('"str"'), {});
    assert.deepEqual(parseToolInput("42"), {});
  });

  it("passes through JSON arrays (isRecord treats arrays as objects — original semantics)", () => {
    assert.deepEqual(parseToolInput("[1,2]"), [1, 2]);
  });
});

describe("ToolCallAccumulator — hasCompletePendingCalls (#184)", () => {
  it("returns true with no pending calls", () => {
    const acc = new ToolCallAccumulator();
    assert.equal(acc.hasCompletePendingCalls(), true);
  });

  it("returns true when all named calls have parseable object arguments", () => {
    const acc = new ToolCallAccumulator();
    acc.collect([{ index: 0, id: "a", function: { name: "fs", arguments: "" } }]);
    acc.collect([{ index: 0, function: { arguments: '{"path":"x"}' } }]);
    acc.collect([{ index: 1, id: "b", function: { name: "web", arguments: '{"q":1}' } }]);
    assert.equal(acc.hasCompletePendingCalls(), true);
  });

  it("returns false when arguments JSON is truncated mid-stream", () => {
    const acc = new ToolCallAccumulator();
    acc.collect([{ index: 0, id: "a", function: { name: "fs", arguments: '{"path":' } }]);
    assert.equal(acc.hasCompletePendingCalls(), false);
  });

  it("returns true when arguments never arrived (empty string = no-param tool)", () => {
    // Gateways legitimately send no arguments delta for tools that take no
    // parameters; Copilot's own loop normalizes `arguments === ''` to '{}'.
    const acc = new ToolCallAccumulator();
    acc.collect([{ index: 0, id: "a", function: { name: "fs" } }]);
    assert.equal(acc.hasCompletePendingCalls(), true);
  });

  it("ignores nameless fragments (same as flush)", () => {
    const acc = new ToolCallAccumulator();
    acc.collect([{ index: 0, function: { arguments: '{"x":1}' } }]);
    assert.equal(acc.hasCompletePendingCalls(), true);
  });
});

describe("ToolCallAccumulator — argumentsDone replaces accumulated arguments (#244)", () => {
  it("replaces pending arguments with the authoritative done value", () => {
    const accumulator = new ToolCallAccumulator();
    accumulator.collect([{ index: 0, id: "call_1", type: "function", function: { name: "search", arguments: '{"query":"what' } }]);
    accumulator.collect([{ index: 0, function: { arguments: " is 2 plus 2?" } }]);

    // Corrupted accumulation (deltas mis-joined by a gateway)
    accumulator.collect([
      {
        index: 0,
        type: "function",
        function: { arguments: '{"query":"what is 2 plus 2?"}' },
        argumentsDone: true,
      },
    ]);

    const flushed = accumulator.flush();
    assert.equal(flushed.length, 1);
    assert.deepEqual(flushed[0].input, { query: "what is 2 plus 2?" });
  });

  it("append-only path unaffected when argumentsDone is absent", () => {
    const accumulator = new ToolCallAccumulator();
    accumulator.collect([{ index: 0, id: "call_1", type: "function", function: { name: "search", arguments: '{"a":' } }]);
    accumulator.collect([{ index: 0, function: { arguments: "1}" } }]);
    const flushed = accumulator.flush();
    assert.deepEqual(flushed[0].input, { a: 1 });
  });
});

describe("normalizeSkillToolInput — empty selector pruning for the skill tool", () => {
  it("drops empty server/uri when skill is set (the reported failure)", () => {
    const input = normalizeSkillToolInput("skill", { skill: "html-preview", server: "", uri: "" });
    assert.deepEqual(input, { skill: "html-preview" });
  });

  it("drops an empty skill when server+uri are set", () => {
    const input = normalizeSkillToolInput("skill", { skill: "", server: "mcp-a", uri: "file:///SKILL.md" });
    assert.deepEqual(input, { server: "mcp-a", uri: "file:///SKILL.md" });
  });

  it("is case-insensitive on the tool name", () => {
    const input = normalizeSkillToolInput("Skill", { skill: "html-preview", server: "", uri: "" });
    assert.deepEqual(input, { skill: "html-preview" });
  });

  it("returns the same object when every selector is already valid", () => {
    const input = { skill: "html-preview" };
    assert.equal(normalizeSkillToolInput("skill", input), input);
  });

  it("returns the same object when all selectors are empty (nothing to disambiguate)", () => {
    const input = { skill: "", server: "", uri: "" };
    assert.equal(normalizeSkillToolInput("skill", input), input);
  });

  it("never touches non-selector tool input, even with empty strings", () => {
    const input = { oldString: "", newString: "x", content: "" };
    assert.equal(normalizeSkillToolInput("str_replace_editor", input), input);
    assert.equal(normalizeSkillToolInput("write_file", input), input);
  });

  it("preserves extra keys alongside the surviving selector", () => {
    const input = normalizeSkillToolInput("skill", { skill: "html-preview", server: "", uri: "", note: "keep" });
    assert.deepEqual(input, { skill: "html-preview", note: "keep" });
  });

  it("leaves a genuinely mixed call untouched so the host error survives", () => {
    const input = { skill: "html-preview", server: "mcp-a", uri: "file:///SKILL.md" };
    assert.equal(normalizeSkillToolInput("skill", input), input);
  });

  it("ignores non-object input", () => {
    assert.equal(normalizeSkillToolInput("skill", null as unknown as object), null);
  });
});

/** Upstream `skill` schema (verbatim from the microsoft/vscode prompt snapshots). */
const UPSTREAM_SKILL_SCHEMA = {
  type: "object",
  properties: {
    skill: {
      type: "string",
      description: "The unambiguous skill invocation name. Provide this alone, or provide server and uri together.\n\n{minLength: 1}",
    },
    server: {
      type: "string",
      description: "The host-assigned MCP server identity or name. Requires uri; do not provide skill.\n\n{minLength: 1}",
    },
    uri: {
      type: "string",
      description: "The exact MCP skill URI, ending in SKILL.md. Requires server; do not provide skill.\n\n{minLength: 1}",
    },
  },
  additionalProperties: false,
} as const;

const UPSTREAM_SKILL_MARKER = "Use exactly one addressing form: skill with an unambiguous invocation name, or server and uri together";

describe("deriveToolSelectorSpecs — schema-derived, rename-proof", () => {
  it("derives the trio from the upstream skill schema", () => {
    const specs = deriveToolSelectorSpecs([{ name: "skill", description: UPSTREAM_SKILL_MARKER, inputSchema: UPSTREAM_SKILL_SCHEMA }]);

    assert.deepEqual(specs.get("skill"), ["skill", "server", "uri"]);
  });

  it("survives a RENAME because the contract sentence and property evidence decide", () => {
    const specs = deriveToolSelectorSpecs([
      {
        name: "load_skill",
        description: "Load a skill.\n\n" + UPSTREAM_SKILL_MARKER + ". Never mix these forms.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Skill name.\n\n{minLength: 1}" },
            mcp_server: { type: "string", description: "MCP server.\n\n{minLength: 1}" },
            skill_uri: { type: "string", description: "Skill URI.\n\n{minLength: 1}" },
          },
        },
      },
    ]);

    assert.deepEqual(specs.get("load_skill"), ["name", "mcp_server", "skill_uri"]);
  });

  it("survives an ADDED selector with no code change", () => {
    const specs = deriveToolSelectorSpecs([
      {
        name: "skill",
        description: UPSTREAM_SKILL_MARKER,
        inputSchema: {
          type: "object",
          properties: {
            skill: { type: "string", description: "{minLength: 1}" },
            server: { type: "string", description: "{minLength: 1}" },
            uri: { type: "string", description: "{minLength: 1}" },
            plugin: { type: "string", description: "{minLength: 1}" },
          },
        },
      },
    ]);

    assert.deepEqual(specs.get("skill"), ["skill", "server", "uri", "plugin"]);
  });

  it("uses a real minLength when the host stops writing it as prose", () => {
    const specs = deriveToolSelectorSpecs([
      {
        name: "skill",
        description: UPSTREAM_SKILL_MARKER,
        inputSchema: {
          type: "object",
          properties: {
            skill: { type: "string", minLength: 1 },
            server: { type: "string", minLength: 1 },
            uri: { type: "string", minLength: 1 },
          },
        },
      },
    ]);

    assert.deepEqual(specs.get("skill"), ["skill", "server", "uri"]);
  });

  it("never includes a required key (dropping it would be data loss)", () => {
    const specs = deriveToolSelectorSpecs([
      {
        name: "skill",
        description: UPSTREAM_SKILL_MARKER,
        inputSchema: {
          type: "object",
          properties: {
            skill: { type: "string", description: "{minLength: 1}" },
            server: { type: "string", description: "{minLength: 1}" },
            uri: { type: "string", description: "{minLength: 1}" },
          },
          required: ["uri"],
        },
      },
    ]);

    assert.deepEqual(specs.get("skill"), ["skill", "server"]);
  });

  it("ignores non-string and non-non-empty properties", () => {
    const specs = deriveToolSelectorSpecs([
      {
        name: "skill",
        description: UPSTREAM_SKILL_MARKER,
        inputSchema: {
          type: "object",
          properties: {
            skill: { type: "string", description: "{minLength: 1}" },
            server: { type: "string", description: "{minLength: 1}" },
            uri: { type: "string" },
            verbose: { type: "boolean", description: "{minLength: 1}" },
          },
        },
      },
    ]);

    assert.deepEqual(specs.get("skill"), ["skill", "server"]);
  });

  it("does not treat an unrelated tool as a selector tool", () => {
    const specs = deriveToolSelectorSpecs([
      { name: "str_replace_editor", description: "Edit a file.", inputSchema: { type: "object", properties: {} } },
    ]);

    assert.equal(specs.size, 0);
  });

  it("falls back to the legacy trio when the schema is missing", () => {
    const specs = deriveToolSelectorSpecs([{ name: "skill" }]);

    assert.deepEqual(specs.get("skill"), ["skill", "server", "uri"]);
  });

  it("reports unresolved drift instead of silently disabling the guard", () => {
    const unresolved: string[] = [];
    const specs = deriveToolSelectorSpecs(
      [
        {
          name: "skill",
          description: UPSTREAM_SKILL_MARKER,
          inputSchema: {
            type: "object",
            properties: {
              skill: { type: "string" },
              server: { type: "string" },
              uri: { type: "string" },
            },
          },
        },
      ],
      { onUnresolved: (toolName) => unresolved.push(toolName) },
    );

    assert.equal(specs.size, 0);
    assert.deepEqual(unresolved, ["skill"]);
  });
});

describe("normalizeToolSelectorInput — spec-driven, no name guessing", () => {
  const renamedSpecs = new Map<string, readonly string[]>([["load_skill", ["name", "mcp_server", "skill_uri"]]]);
  const skillSpecs = new Map<string, readonly string[]>([["skill", ["skill", "server", "uri"]]]);

  it("prunes the reported payload for a RENAMED selector tool", () => {
    const input = { name: "html-preview", mcp_server: "", skill_uri: "" };
    const output = normalizeToolSelectorInput("load_skill", input, renamedSpecs);

    assert.deepEqual(output, { name: "html-preview" });
  });

  it("does not fall back to the legacy name list when a spec map exists", () => {
    // A tool called `skill` that the map has no spec for stays untouched: the
    // request's schemas are the source of truth once they are known.
    const input = { skill: "html-preview", server: "", uri: "" };
    const output = normalizeToolSelectorInput("skill", input, new Map());

    assert.equal(output, input);
  });

  it("reports which keys were dropped", () => {
    const dropped: string[] = [];
    const output = normalizeToolSelectorInput("skill", { skill: "x", server: "", uri: "" }, skillSpecs, (_name, keys) => {
      dropped.push(...keys);
    });

    assert.deepEqual(output, { skill: "x" });
    assert.deepEqual(dropped, ["server", "uri"]);
  });

  it("leaves legitimate empty strings on non-selector tools alone", () => {
    const input = { oldString: "", newString: "y", content: "" };
    assert.equal(normalizeToolSelectorInput("write_file", input, skillSpecs), input);
  });
});
