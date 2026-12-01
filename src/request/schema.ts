/**
 * Shared JSON-schema sanitization for tool definitions.
 *
 * Tools contributed by VS Code may carry `$ref`/`$defs`/`$id`/`$schema` keys
 * and recursive references that some upstream OpenCode endpoints reject. This
 * flattens a tool schema into a minimal, safe `{ type, properties, required }`
 * shape shared by the OpenAI, Anthropic and Google request builders.
 *
 * CONTRACT: pure functions only — no `vscode` import, no side effects.
 *
 * Target keywords: `"generic"` (default) emits the JSON-Schema superset that
 * OpenAI chat-completions, Responses and Anthropic accept. `"google"` prunes
 * keywords the Gemini `Schema` proto does not declare, because the gateway
 * forwards `tools[].functionDeclarations[].parameters` verbatim and Google's
 * proto JSON parser rejects unknown fields with
 * `Unknown name "<field>" at 'tools[0].function_declarations[…].parameters…'`
 * (HTTP 400, observed 2026-12-01 on gemini-4-carbon).
 */
import { MAX_TOOL_SCHEMA_DEPTH } from "../config";
import { isRecord } from "../utils";

/**
 * Wire dialects the sanitizer can emit. `"google"` mirrors the field set of
 * `google.ai.generativelanguage.{v1,v1beta}.Schema`; anything absent from that
 * proto (and not nested under `properties`/`items`/`anyOf`) must be dropped.
 */
export type ToolSchemaTarget = "generic" | "google";

/**
 * Keywords copied verbatim into the sanitized schema. They carry no nested
 * subschemas, so they remain valid at the depth ceiling.
 */
const LEAF_SCHEMA_KEYWORDS = new Set([
  "type",
  "description",
  "enum",
  "const",
  "pattern",
  "format",
  "default",
  "required",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
]);

/**
 * Leaf keywords the Gemini `Schema` proto cannot always accept:
 *
 * - `const` — the proto declares no such field (only `enum`).
 * - `enum` — declared `repeated string`; a numeric/boolean enum breaks the
 *   proto parser, so it is dropped unless every entry is a string.
 *
 * `default` is deliberately KEPT: `v1beta.Schema.default` exists precisely
 * "so that developers who send schemas with a `default` field don't get
 * unknown-field errors".
 */
const GOOGLE_UNSUPPORTED_LEAF_KEYWORDS = new Set(["const"]);

/**
 * Leaf keywords accepted by the Gemini target that the shared set does not
 * carry, because they are OpenAPI-3 / Gemini specific rather than core JSON
 * Schema. `nullable` is declared by the proto (`bool nullable = 4`), so it is
 * safe to emit and is the ONLY way to express "may be null" once a union
 * `type` array has been flattened.
 */
const GOOGLE_EXTRA_LEAF_KEYWORDS = new Set(["nullable"]);

/**
 * Gemini `Schema.enum` is `repeated string`, so a numeric/boolean `enum`
 * cannot be represented. Returns the values only when every entry is a string;
 * otherwise the caller drops the keyword (keeping `type` + bounds) instead of
 * letting the proto parser reject the whole request.
 */
function googleSafeEnum(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) {
    return undefined;
  }
  if (!values.every((entry) => typeof entry === "string")) {
    return undefined;
  }
  // `values` is `any[]` after the `Array.isArray` guard; the every-check above
  // proves the runtime shape, so an explicit cast would be redundant.
  return values;
}

/** Whether a schema node declares only the null type (`null`/`NULL`). */
function isNullTypeNode(value: unknown): boolean {
  return isRecord(value) && typeof value.type === "string" && value.type.toLowerCase() === "null";
}

/**
 * Flatten a JSON-Schema union `type` array into the Gemini `Schema` shape.
 *
 * RULES (verified against `googleapis/js-genai` `flattenTypeArrayToAnyOf`,
 * which performs the identical transform before sending):
 * - `Schema.type` is a SINGULAR enum, so `type: ["string", "null"]` would fail
 *   proto parsing if forwarded as an array.
 * - `"null"` in the list becomes `nullable: true` (the proto's only way to
 *   express null-ability).
 * - One remaining type → `type`; several → `anyOf` variants.
 * - A union of nothing but `null` has no representation; the node is left
 *   type-less rather than sent as `type: "null"` (the official SDK throws for
 *   that case).
 */
function applyGoogleTypeUnion(result: Record<string, unknown>, types: unknown[]): void {
  const named = types.filter((entry): entry is string => typeof entry === "string");
  const nonNull = named.filter((entry) => entry.toLowerCase() !== "null");
  if (nonNull.length !== named.length) {
    result.nullable = true;
  }
  if (nonNull.length === 1) {
    result.type = nonNull[0];
    return;
  }
  if (nonNull.length > 1) {
    const variants = nonNull.map((entry) => ({ type: entry }));
    result.anyOf = [...(Array.isArray(result.anyOf) ? (result.anyOf as unknown[]) : []), ...variants];
  }
}

export function sanitizeToolSchema(schema: unknown, target: ToolSchemaTarget = "generic"): object {
  const root = isRecord(schema) ? schema : { type: "object", properties: {} };
  const sanitized = sanitizeJsonSchemaNode(root, root, new Set(), new WeakSet(), 1, target);
  if (!isRecord(sanitized)) {
    return { type: "object", properties: {} };
  }

  return {
    type: "object",
    properties: isRecord(sanitized.properties) ? sanitized.properties : {},
    ...(Array.isArray(sanitized.required) ? { required: sanitized.required } : {}),
    // A top-level enum (e.g. a tool input that is a fixed set of values) was
    // previously flattened away — keep it so the provider still validates it.
    // The nested pass already applied the target's restrictions, so whatever
    // survived here is safe to emit as-is (`emitLeafKeyword` handles it).
    ...(Array.isArray(sanitized.enum) ? { enum: sanitized.enum } : {}),
  };
}

function sanitizeJsonSchemaNode(
  value: unknown,
  root: Record<string, unknown>,
  seenRefs: Set<string>,
  visiting: WeakSet<object>,
  depth: number,
  target: ToolSchemaTarget,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonSchemaNode(item, root, seenRefs, visiting, depth, target));
  }

  if (!isRecord(value)) {
    return value;
  }

  // Cycle guard: a self/recursive (non-$ref) schema reference would recurse
  // forever and crash the extension host with a stack overflow. Break the
  // cycle by returning an empty schema for the back-edge. Mark-on-entry /
  // unmark-on-exit keeps shared (DAG) sub-schemas intact while still catching
  // true cycles.
  if (visiting.has(value)) {
    return {};
  }
  visiting.add(value);
  try {
    const ref = typeof value.$ref === "string" ? value.$ref : undefined;
    if (ref?.startsWith("#/") && !seenRefs.has(ref)) {
      const targetSchema = resolveJsonPointer(root, ref);
      if (targetSchema !== undefined) {
        const nextSeenRefs = new Set(seenRefs);
        nextSeenRefs.add(ref);
        const siblings = Object.fromEntries(Object.entries(value).filter(([key]) => key !== "$ref"));
        const resolved = sanitizeJsonSchemaNode(targetSchema, root, nextSeenRefs, visiting, depth, target);
        return isRecord(resolved)
          ? sanitizeJsonSchemaNode({ ...resolved, ...siblings }, root, nextSeenRefs, visiting, depth, target)
          : sanitizeJsonSchemaNode(siblings, root, nextSeenRefs, visiting, depth, target);
      }
    }

    // The gateway rejects the whole request when any nested subschema sits
    // deeper than MAX_TOOL_SCHEMA_DEPTH (HTTP 400: "JSON schema exceeds the
    // maximum nesting depth of 10 levels", observed on the Responses API with
    // Muse Spark and deeply nested MCP tools). Emit a childless node at the
    // ceiling — returning `{}` for the children alone would not help because
    // the empty child still counts as a level.
    if (depth >= MAX_TOOL_SCHEMA_DEPTH) {
      return shallowJsonSchema(value, target);
    }

    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (key === "$schema" || key === "$id" || key === "$ref" || key === "$defs" || key === "definitions") {
        continue;
      }

      if (key === "properties" && isRecord(child)) {
        result.properties = Object.fromEntries(
          Object.entries(child).map(([propertyName, propertySchema]) => [
            propertyName,
            sanitizeJsonSchemaNode(propertySchema, root, seenRefs, visiting, depth + 1, target),
          ]),
        );
        continue;
      }

      if (key === "items" || key === "additionalProperties") {
        // RULES (Gemini `Schema` proto): it declares no `additionalProperties`
        // field, so forwarding it produces "Unknown name" 400s. The branch is
        // dropped wholesale — an object with free-form values degrades to
        // `type: "object"`, the same lossy-but-valid truncation the depth
        // ceiling already applies.
        if (target === "google" && key === "additionalProperties") {
          continue;
        }
        // RULES (proto `optional Schema items = 6` is SINGULAR): a legacy
        // tuple form (`items: [A, B]`) cannot be expressed, so only the first
        // element is kept. Same for `additionalProperties: true` (a boolean is
        // not a Schema) — `sanitizeJsonSchemaNode` returns the boolean here,
        // which the google target never reaches because the key is dropped.
        if (target === "google" && key === "items" && Array.isArray(child)) {
          const first: unknown = child[0];
          result.items = first === undefined ? {} : sanitizeJsonSchemaNode(first, root, seenRefs, visiting, depth + 1, target);
          continue;
        }
        result[key] = sanitizeJsonSchemaNode(child, root, seenRefs, visiting, depth + 1, target);
        continue;
      }

      if ((key === "anyOf" || key === "oneOf" || key === "allOf") && Array.isArray(child)) {
        const sanitizedVariants = child
          // A `{type: "null"}` branch becomes `nullable: true` on the parent
          // instead of an anyOf branch — the proto has no usable NULL schema
          // branch, and the official SDK performs the same collapse.
          .filter((item) => {
            if (target === "generic" || !isNullTypeNode(item)) {
              return true;
            }
            result.nullable = true;
            return false;
          })
          .map((item) => sanitizeJsonSchemaNode(item, root, seenRefs, visiting, depth + 1, target));
        if (target === "google") {
          // RULES (Gemini `Schema` proto): only `any_of` exists. `oneOf` maps
          // onto it (both mean "validate against ≥1 subschema"); `allOf` has no
          // equivalent and is dropped, but its sub-properties are already
          // merged by VS Code in practice, so nothing observable is lost.
          if (key === "allOf") {
            continue;
          }
          if (sanitizedVariants.length) {
            result.anyOf = [...(Array.isArray(result.anyOf) ? (result.anyOf as unknown[]) : []), ...sanitizedVariants];
          }
          continue;
        }
        result[key] = sanitizedVariants;
        continue;
      }

      if (isEmittedKeyword(key, target)) {
        emitLeafKeyword(result, key, child, target);
      }
    }

    if (target === "google") {
      inferGoogleType(result);
    }

    return result;
  } finally {
    visiting.delete(value);
  }
}

/** Whether a schema keyword survives into the sanitized output for a target. */
function isEmittedKeyword(key: string, target: ToolSchemaTarget): boolean {
  if (LEAF_SCHEMA_KEYWORDS.has(key)) {
    return true;
  }
  return target === "google" && GOOGLE_EXTRA_LEAF_KEYWORDS.has(key);
}

/**
 * Fill in a `type` for a Google schema node that declares structure but no
 * type. The proto marks `type` as REQUIRED and its default
 * (`TYPE_UNSPECIFIED`) is documented as "should not be used", which is
 * fragile under constrained decoding.
 *
 * Only inferred from a structural hint (`properties` → object, `items` →
 * array, all-string `enum` → string); a hint-free node is left type-less rather
 * than guessed at.
 */
function inferGoogleType(result: Record<string, unknown>): void {
  if (typeof result.type === "string" || Array.isArray(result.anyOf)) {
    return;
  }
  if (isRecord(result.properties)) {
    result.type = "object";
    return;
  }
  if (result.items !== undefined) {
    result.type = "array";
    return;
  }
  if (googleSafeEnum(result.enum)) {
    result.type = "string";
  }
}

/**
 * Copy one leaf keyword into `result`, applying the target's restrictions.
 *
 * RULES (target `"google"`):
 * - `const` is dropped — the proto declares no such field.
 * - `enum` is kept only when every entry is a string (`Schema.enum` is
 *   `repeated string`).
 * - `type` union arrays are flattened to `type` + `nullable`/`anyOf`, because
 *   the proto's `type` is a singular enum.
 * - Everything else in {@link LEAF_SCHEMA_KEYWORDS} (and `nullable`) is
 *   declared by the proto and copied verbatim.
 */
function emitLeafKeyword(result: Record<string, unknown>, key: string, value: unknown, target: ToolSchemaTarget): void {
  if (target !== "generic" && GOOGLE_UNSUPPORTED_LEAF_KEYWORDS.has(key)) {
    return;
  }
  if (target !== "generic" && key === "enum") {
    const stringEnum = googleSafeEnum(value);
    if (!stringEnum) {
      return;
    }
    result.enum = stringEnum;
    return;
  }
  if (target !== "generic" && key === "type" && Array.isArray(value)) {
    applyGoogleTypeUnion(result, value);
    return;
  }
  result[key] = value;
}

/**
 * Copy only the leaf keywords of a schema. Used at the depth ceiling so the
 * node keeps `type`/`description`/`enum` hints without carrying any child
 * schema, which would cross the gateway limit.
 */
function shallowJsonSchema(value: Record<string, unknown>, target: ToolSchemaTarget): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (isEmittedKeyword(key, target)) {
      emitLeafKeyword(result, key, child, target);
    }
  }
  if (target === "google") {
    inferGoogleType(result);
  }
  return result;
}

function resolveJsonPointer(root: Record<string, unknown>, pointer: string): unknown {
  return pointer
    .slice(2)
    .split("/")
    .reduce<unknown>((current, segment) => {
      if (!isRecord(current)) {
        return undefined;
      }
      return current[segment.replace(/~1/g, "/").replace(/~0/g, "~")];
    }, root);
}
