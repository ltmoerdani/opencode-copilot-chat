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
 * Selector keys the VS Code `skill` tool declares today. Used only as the
 * fallback when no schema-derived spec is available. See
 * {@link normalizeToolSelectorInput}.
 */
const LEGACY_SKILL_SELECTOR_KEYS = ["skill", "server", "uri"] as const;

/**
 * Minimal tool shape needed to derive selector specs. Deliberately not
 * `vscode.LanguageModelChatTool` so this module stays dependency-free and
 * unit-testable in plain Node.
 */
export interface ToolSchemaSource {
  name: string;
  description?: string | undefined;
  inputSchema?: unknown;
}

/**
 * Options accepted by {@link deriveToolSelectorSpecs}. The legacy name check
 * exists because the pre-2026-12 upstream schema carried NO machine-readable
 * marker for the selector contract.
 */
export interface ToolSelectorSpecOptions {
  /** Emit a diagnostic line when a tool was recognized as a selector tool. */
  onDetected?: (toolName: string, selectorKeys: readonly string[], via: "name" | "marker") => void;
  /**
   * Emit a diagnostic line when a tool declares the addressing-form contract
   * but no usable non-empty evidence was found — that is upstream drift, and it
   * must be visible instead of silently disabling the guard.
   */
  onUnresolved?: (toolName: string, via: "name" | "marker") => void;
}

/**
 * Prose markers the HOST uses to describe the "exactly one addressing form"
 * contract. Both were copied from the upstream prompt snapshots in
 * `microsoft/vscode` (`Agent_Host_E2E___Copilot_prompts_*.prompt.md`).
 *
 * These make the detection rename-proof: whatever the tool or its selectors
 * are called, the contract sentence still identifies it.
 */
const ADDRESSING_FORM_MARKERS = [/exactly one addressing form/i, /never mix these forms/i];

/**
 * Property-description markers that mean "this value must be non-empty".
 * Upstream writes the JSON-Schema keyword as prose (`{minLength: 1}`), so
 * neither `minLength` nor `required` is usable programmatically today.
 */
const NON_EMPTY_PROPERTY_MARKERS = [/\{minLength:\s*1\}/i, /\bmust not be empty\b/i];

/** Whether a schema node states that its string value must be non-empty. */
function declaresNonEmpty(schema: unknown): boolean {
  if (isRecord(schema) && typeof schema.minLength === "number" && schema.minLength >= 1) {
    return true;
  }
  if (!isRecord(schema) || typeof schema.description !== "string") {
    return false;
  }
  return NON_EMPTY_PROPERTY_MARKERS.some((marker) => marker.test(schema.description as string));
}

/**
 * Derive, per tool, which argument keys form an exclusive selector group.
 *
 * RULES — a spec is produced only when the tool declares the addressing-form
 * contract, and only keys that carry non-empty evidence join the group:
 * - The tool qualifies when its description matches an
 *   {@link ADDRESSING_FORM_MARKERS} sentence, OR when its name is the legacy
 *   `skill` (the older schema had no marker at all).
 * - A key joins the group when it is a STRING property, is NOT listed in
 *   `required` (a required key must never be dropped — the host reports the
 *   omission precisely), and declares non-empty evidence (schema `minLength >
 *   0`, or a `{minLength: 1}` / "must not be empty" description).
 * - Fewer than two qualifying keys means there is nothing to disambiguate, so
 *   no spec is emitted.
 *
 * This is what makes the normalizer survive an upstream rename or an added
 * selector: the trigger is the contract text and the per-property evidence,
 * never a hardcoded key list.
 */
export function deriveToolSelectorSpecs(
  tools: readonly ToolSchemaSource[] | undefined,
  options: ToolSelectorSpecOptions = {},
): Map<string, readonly string[]> {
  const specs = new Map<string, readonly string[]>();
  for (const tool of tools ?? []) {
    if (!tool.name) {
      continue;
    }
    const description = tool.description ?? "";
    const viaMarker = ADDRESSING_FORM_MARKERS.some((marker) => marker.test(description));
    const viaName = /^skill$/i.test(tool.name);
    if (!viaMarker && !viaName) {
      continue;
    }

    const root = tool.inputSchema;
    if (!isRecord(root) || !isRecord(root.properties)) {
      // No schema to read: fall back to the legacy trio so the original defect
      // stays fixed on hosts that omit `inputSchema`.
      specs.set(tool.name, LEGACY_SKILL_SELECTOR_KEYS);
      options.onDetected?.(tool.name, LEGACY_SKILL_SELECTOR_KEYS, "name");
      continue;
    }

    const declaredRequired = Array.isArray(root.required) ? root.required : [];
    const selectorKeys = Object.entries(root.properties)
      .filter(([key, schema]) => {
        if (isRecord(schema) && schema.type !== "string") {
          return false;
        }
        if (declaredRequired.includes(key)) {
          return false;
        }
        return declaresNonEmpty(schema);
      })
      .map(([key]) => key);

    if (selectorKeys.length < 2) {
      // Upstream drift: the contract sentence is still there but the selector
      // properties no longer carry non-empty evidence. Report it so the miss is
      // visible in the output channel instead of a silent no-op.
      options.onUnresolved?.(tool.name, viaMarker ? "marker" : "name");
      continue;
    }
    specs.set(tool.name, selectorKeys);
    options.onDetected?.(tool.name, selectorKeys, viaMarker ? "marker" : "name");
  }
  return specs;
}

/**
 * Normalize a tool call's arguments before handing them to the host.
 *
 * RULES:
 * - Only a tool with a derived selector spec is touched; every other tool's
 *   input is returned unchanged (so `oldString: ""` and similar legitimate
 *   empty strings keep working).
 * - Only EMPTY (`""`) selector values are dropped. Non-empty selectors are
 *   never moved, merged or removed, so a genuinely mixed call still surfaces
 *   the host's own error.
 * - When every selector is empty, nothing is dropped: there is no form to
 *   pick, and the host's error is the useful signal.
 * - Without a spec the legacy `skill` name check applies, because the
 *   pre-2026-12 schema carried no machine-readable marker.
 *
 * Returns the SAME object when nothing changed (no needless allocation).
 */
export function normalizeToolSelectorInput(
  name: string,
  input: object,
  specs?: ReadonlyMap<string, readonly string[]>,
  onNormalized?: (toolName: string, droppedKeys: readonly string[]) => void,
): object {
  if (!isRecord(input)) {
    return input;
  }

  const selectorKeys = resolveSelectorKeys(name, specs);
  if (!selectorKeys) {
    return input;
  }

  // RULES: only string selectors participate. A non-string value (e.g. `null`
  // from a strict-mode model) is left exactly as received so the host raises
  // its own, more precise error.
  const values = new Map<string, string>();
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
  onNormalized?.(name, emptyKeys);
  return next;
}

/** Pick the selector group for a tool: schema-derived first, legacy name last. */
function resolveSelectorKeys(name: string, specs?: ReadonlyMap<string, readonly string[]>): readonly string[] | undefined {
  const derived = specs?.get(name);
  if (derived) {
    return derived;
  }
  if (specs) {
    // A spec map exists, so the caller knows the request's tools. Do not fall
    // back to the legacy name list here: if the host renamed or restructured
    // the skill tool, its schema is the only source of truth, and guessing
    // could drop a parameter that another tool legitimately leaves empty.
    return undefined;
  }
  return /^skill$/i.test(name) ? LEGACY_SKILL_SELECTOR_KEYS : undefined;
}

/**
 * Legacy name-only entry point: keeps the original defect fixed for callers
 * that have no access to the request's tool schemas (unit tests and
 * non-stream paths constructed without them). Prefer
 * {@link normalizeToolSelectorInput} with a schema-derived spec.
 */
export function normalizeSkillToolInput(name: string, input: object): object {
  return normalizeToolSelectorInput(name, input);
}
