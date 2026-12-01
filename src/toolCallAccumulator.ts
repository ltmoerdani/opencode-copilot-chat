/**
 * Pure tool-call accumulation for OpenAI-style streaming responses.
 *
 * This module is intentionally free of any `vscode` import so it can be
 * unit-tested in plain Node (see AGENTS.md and the `src/thinking.ts`
 * convention). `OpenAiResponseExtractor` in `streaming.ts` delegates its
 * tool-call collection and flush decisions here and maps the results onto
 * VS Code `LanguageModelToolCallPart`s.
 */

export interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface FlushedToolCall {
  id: string;
  name: string;
  input: object;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Parse a streamed tool-call arguments string into an object. */
export function parseToolInput(value: string): object {
  if (!value.trim()) {
    return {};
  }

  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Accumulates tool-call deltas streamed in OpenAI chat-completions format
 * (`choices[0].delta.tool_calls`) across many SSE chunks, keyed by `index`.
 *
 * Tool calls arrive fragmented: the first chunk carries `id`/`name` and an
 * empty `arguments` string, subsequent chunks append `arguments` fragments,
 * and the final chunk reports `finish_reason: "tool_calls"`. Flushing must
 * therefore happen only when the batch is complete — either on the
 * `"tool_calls"` finish reason, or once at end-of-stream for gateways that
 * omit it (see issue #93 / #98).
 */
export class ToolCallAccumulator {
  private readonly pending = new Map<number, PendingToolCall>();

  /** Number of tool calls currently accumulated (not yet flushed). */
  get size(): number {
    return this.pending.size;
  }

  /** Accumulate a batch of tool-call deltas from one stream chunk. */
  collect(toolCalls: unknown): void {
    if (!Array.isArray(toolCalls)) {
      return;
    }

    for (const toolCall of toolCalls) {
      if (!isRecord(toolCall)) {
        continue;
      }

      const index = typeof toolCall.index === "number" ? toolCall.index : this.pending.size;
      const pending = this.pending.get(index) ?? {
        id: "",
        name: "",
        arguments: "",
      };
      // IDENTITY RULE (0.7.7 regression, #244 follow-up): an id is captured
      // once (from the first fragment that carries one) and never overwritten
      // by a later fragment. Late fragments may carry `item_id`-shaped ids
      // (e.g. Responses `function_call_arguments.done` with only `fc_1`) that
      // are reused across turns — adopting them corrupts the call id that
      // history pairing and the gateway's function_call/_output matching
      // depend on.
      if (typeof toolCall.id === "string" && toolCall.id && !pending.id) {
        pending.id = toolCall.id;
      }

      const fn = toolCall.function;
      if (isRecord(fn)) {
        if (typeof fn.name === "string") {
          pending.name += fn.name;
        }
        if (typeof fn.arguments === "string") {
          // `argumentsDone` marks the authoritative final-arguments event
          // (response.function_call_arguments.done) — REPLACE, not append,
          // so repairs accumulated delta corruption (issue #244).
          if (toolCall.argumentsDone === true) {
            pending.arguments = fn.arguments;
          } else {
            pending.arguments += fn.arguments;
          }
        }
      }

      this.pending.set(index, pending);
    }
  }

  /**
   * Whether an event whose `finish_reason` is `finishReason` marks the end
   * of a complete tool-call batch that should be flushed now.
   *
   * Only the OpenAI `"tool_calls"` finish reason is a reliable signal.
   * Intermediate chunks always carry `finish_reason: null`, so they must NOT
   * trigger a flush — flushing there emits an incomplete tool call with empty
   * arguments (rendered by VS Code as `<invoke>` without `<parameter>`).
   * Gateways that omit `finish_reason` entirely are handled by
   * `flushRemainingToolCalls()` at end-of-stream.
   */
  static shouldFlushOnFinishReason(finishReason: unknown): boolean {
    return finishReason === "tool_calls";
  }

  /**
   * Flush accumulated tool calls, returning them as complete calls.
   * Deltas that never supplied a `name` (arguments-only fragments) are
   * dropped.
   */
  flush(): FlushedToolCall[] {
    const calls = Array.from(this.pending.values())
      .filter((call) => call.name)
      .map((call) => ({
        id: call.id,
        name: call.name,
        input: parseToolInput(call.arguments),
      }));
    this.pending.clear();
    return calls;
  }

  /**
   * Whether every named pending tool call carries usable, parseable
   * arguments. A stream cut mid-tool-call leaves a truncated JSON fragment
   * that `parseToolInput` would silently coerce to `{}` — executing the tool
   * with empty input is worse than failing the request, so callers can check
   * this before treating an unterminated stream as successful.
   *
   * Rules:
   * - No pending calls → `true` (nothing to invalidate).
   * - Nameless fragments are ignored (same as `flush()`).
   * - Empty arguments string → COMPLETE: gateways legitimately send no
   *   arguments delta for tools that take no parameters (Copilot's own loop
   *   normalizes `arguments === ''` to `'{}'` — see toolCallingLoop.ts).
   * - Non-empty but invalid JSON → incomplete (stream cut mid-args).
   */
  hasCompletePendingCalls(): boolean {
    for (const call of this.pending.values()) {
      if (!call.name) {
        continue;
      }
      if (!call.arguments.trim()) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(call.arguments);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return false;
        }
      } catch {
        return false;
      }
    }
    return true;
  }

  /**
   * Flush any remaining accumulated tool calls at end-of-stream. Used for
   * gateways that omit the final `finish_reason: "tool_calls"` event. Safe
   * no-op when nothing is pending.
   */
  flushRemainingToolCalls(): FlushedToolCall[] {
    if (this.pending.size === 0) {
      return [];
    }
    return this.flush();
  }
}
/**
 * Selector keys the VS Code `skill` tool declares. See
 * {@link normalizeSkillToolInput}.
 */
type ToolSelectorKey = "skill" | "server" | "uri";

/**
 * Normalize the VS Code `skill` tool's selector arguments before handing them
 * to the host.
 *
 * RULES:
 * - The tool declares three OPTIONAL string selectors: `skill` alone, or the
 *   `server` + `uri` pair. Its "exactly one form" contract lives only in
 *   prose descriptions (`minLength: 1` is written as text, not as a schema
 *   keyword), so a model that fills every field with `""` produces a payload
 *   that is schema-legal but semantically invalid.
 * - VS Code's validator treats the PRESENCE of a key as "selector provided",
 *   so `{ "skill": "x", "server": "", "uri": "" }` fails with
 *   `Provide either "skill" or both "server" and "uri", never both selectors`.
 *   Observed 2026-12-01 with OpenAI-family models via this BYOK bridge.
 * - Only EMPTY (`""`) selector values are dropped, and only for the `skill`
 *   tool. Non-empty selectors are never moved, merged or removed, so a
 *   genuinely mixed call still surfaces the host's real error.
 *
 * Returns the SAME object when nothing changed (no needless allocation).
 */
export function normalizeSkillToolInput(name: string, input: object): object {
  if (!/^skill$/i.test(name) || !isRecord(input)) {
    return input;
  }

  // RULES: only string selectors participate. A non-string value (e.g. `null`
  // from a strict-mode model) is left exactly as received so the host raises
  // its own, more precise error.
  const selectorKeys = ["skill", "server", "uri"] as const;
  const values = new Map<ToolSelectorKey, string>();
  for (const key of selectorKeys) {
    const value = input[key];
    if (typeof value === "string") {
      values.set(key, value);
    }
  }

  const hasNonEmpty = [...values.values()].some((value) => value.length > 0);
  if (!hasNonEmpty) {
    return input;
  }

  const emptyKeys = [...values.entries()].filter(([, value]) => value.length === 0).map(([key]) => key);
  if (emptyKeys.length === 0) {
    return input;
  }

  const next: Record<string, unknown> = { ...input };
  for (const key of emptyKeys) {
    Reflect.deleteProperty(next, key);
  }
  return next;
}
