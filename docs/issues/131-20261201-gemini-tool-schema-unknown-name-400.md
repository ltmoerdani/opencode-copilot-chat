**Status:** ✅ Solved

# Gemini Tool-Schema "Unknown Name" 400 and the Skill Selector Failure

**Topic:** routing / streaming / models / provider / request
**Updated:** 2026-12-01
**Tags:** #gemini #google #tool-schema #function-declaration #retry #skill #vscode #byok
**Supersedes:** -
**Related:** `docs/issues/128-20261126-gemini-thought-signature-and-triage.md` · `docs/issues/122-20261125-issue283-gemini-function-response-regression.md` · `docs/issues/114-20261021-muse-tool-schema-depth-limit.md`

---

## Overview

Two reports arrived from the same Zen session on 2026-12-01:

1. `gemini-4-carbon` failed every request that carried tools with
   `HTTP 400 — Invalid JSON payload received. Unknown name "additionalProperties" at 'tools[0].function_declarations[4].parameters.properties[1].value'`.
2. OpenAI-family models could not call the VS Code `skill` tool; the host rejected the call with
   `Provide either "skill" or both "server" and "uri", never both selectors`.

Issue 1 was **our bug** and is fixed here. Issue 2 is **upstream model behaviour** amplified by an optional
host contract, but the bridge can make it survivable without touching any other tool, so a narrowly scoped
normalization was added as well. Doc `128` previously recorded issue 2 as "no extension change"; that verdict
is superseded (see §Verdict change below).

## Root cause — issue 1

Gemini's `generateContent` `parameters` field is a **typed proto message**, not free-form JSON Schema:

```text
message FunctionDeclaration {
  optional Schema parameters = 3;             // typed, strict field set
  optional google.protobuf.Value parameters_json_schema = 6;  // free-form JSON Schema
}
```

Google's proto JSON parser rejects any field the `Schema` message does not declare, and it fails the **whole
request** on the first unknown name. The declared field set (verified against
`google/ai/generativelanguage/v1beta/content.proto`) is:

| Proto field                                                                                            | JSON name | Emitted by our sanitizer before the fix? |
| ------------------------------------------------------------------------------------------------------ | --------- | ---------------------------------------- |
| `type`, `format`, `title`, `description`, `nullable`                                                   | same      | yes / unused                             |
| `enum` (`repeated string` only)                                                                        | `enum`    | yes — including numeric enums (invalid)  |
| `items`, `properties`, `required`, `min_items`, `max_items`, `min_properties`, `max_properties`        | same      | yes                                      |
| `minimum`, `maximum`, `min_length`, `max_length`, `pattern`, `example`, `property_ordering`, `default` | same      | `default` yes                            |
| `any_of`                                                                                               | `anyOf`   | only when the source used `anyOf`        |
| **`additionalProperties`**                                                                             | —         | **no field — this caused the 400**       |
| **`oneOf`**, **`allOf`**                                                                               | —         | **no field — second wave of the 400**    |
| **`const`**                                                                                            | —         | **no field — latent 400**                |

`src/request/schema.ts` is a **single shared sanitizer** used by all four builders
(`openai.ts:100`, `openai.ts:112`, `anthropic.ts:248`, `google.ts:54`). It deliberately preserved
`additionalProperties`, `oneOf`/`allOf` and `const` because those are legal for OpenAI/Anthropic and because
the depth counter has to walk them (`019bd45`). Nothing stripped them for the Google wire format, and
`src/transports/google.ts` forwards the body verbatim — so the keywords reached Google untouched.

The failure was **latent since the sanitizer was introduced** (`c91c1990`, 2026-05-18), not a regression from
the depth cap: `git show 019bd45^:src/request/schema.ts` already contains
`if (key === "items" || key === "additionalProperties")`. It surfaced only when a strict Gemini validator met
a tool whose parameter is a free-form object (MCP tools, `mcp_*` handlers) or a union type.

`src/retry.ts` could not self-heal it: its recoverable-400 table only matched Pydantic phrasing
(`extra inputs are not permitted.*field: 'X'`) plus context/temperature/thinking families. `Unknown name "X" at
'…'` matched nothing, so the request hard-failed with no retry.

## Fix — issue 1

### 1. Per-target sanitizer (`src/request/schema.ts`)

`sanitizeToolSchema(schema, target = "generic")` now takes a `ToolSchemaTarget` of `"generic" | "google"`.
The Google target applies the proto's restrictions:

| Input keyword                                      | `"generic"` (OpenAI / Responses / Anthropic) | `"google"`                                                      |
| -------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------- |
| `additionalProperties`                             | kept                                         | **dropped** (whole branch; object degrades to `type: "object"`) |
| `oneOf`                                            | kept                                         | **re-emitted as `anyOf`** (same "≥1 subschema" meaning)         |
| `allOf`                                            | kept                                         | **dropped** (no equivalent)                                     |
| `const`                                            | kept                                         | **dropped**                                                     |
| `enum` with non-string values                      | kept                                         | **dropped** (`Schema.enum` is `repeated string`)                |
| `default`, bounds, `pattern`, `format`, `required` | kept                                         | kept (all declared by the proto)                                |

Only `src/request/google.ts:54` passes `"google"`; the default keeps OpenAI/Anthropic output **byte-identical**.
The depth ceiling applies the same restrictions through one shared `emitLeafKeyword()` helper, so a node
truncated at `MAX_TOOL_SCHEMA_DEPTH` cannot reintroduce a pruned keyword.

### 2. Unknown-name self-heal (`src/retry.ts`)

A new recoverable-400 pattern matches
`unknown name "<keyword>" at '…tools|function_declarations…'` and removes that keyword from every tool-schema
node, then retries inside the existing `MAX_400_PATCH_ATTEMPTS = 3` budget. Two deliberate rules:

- **Name maps are not touched.** `properties`, `$defs` and `definitions` hold arbitrary property NAMES, so a
  tool that legitimately declares a parameter called `additionalProperties` keeps its schema.
- **No-op patches are ignored.** If the keyword is not present, `analyzeHttp400ForRetry` returns `undefined`
  and the original error surfaces instead of being masked by a pointless retry.

This pipeline is defence in depth: the sanitizer handles the proto revision we verified, the retry handles a
gateway proto revision we did not.

## Fix — issue 2

The host's `skill` tool declares three **optional** string selectors and encodes "exactly one form" only in
prose; `minLength: 1` appears as literal text inside the description. A model that fills all three fields with
`""` produces a schema-legal payload that the host reads as "two selectors provided".

`normalizeSkillToolInput(name, input)` in `src/toolCallAccumulator.ts` is now applied at all four places that
construct `LanguageModelToolCallPart` (`extractors.ts` ×2, `extract.ts` ×2). Rules:

- Applies **only** to a tool named `skill` (case-insensitive).
- Drops **only empty** (`""`) selector values.
- Returns the same object when nothing changes, when all selectors are empty, or when a mixed non-empty call
  arrives — so the host's real error is never masked.
- Never touches other tools: `oldString`, `newString`, `content`, `query` etc. keep their empty strings.

## Verdict change

`docs/issues/128` recorded the skill-loader report as "Not our transport bug — empty `server`/`uri` strings are
arguments generated by the model, not our payload". That remains **true**: the extension does not create the
empty strings. What changed is the decision to leave the failure unmitigated. The mitigation is scoped to one
tool with an allowlist-free (exact-name) match and to empty values only, so it cannot corrupt other calls.

## Verification

- `npm run compile` — clean.
- `npm test` — **679/679** pass (was 656 before this change).
- `npm run lint` — **7/7** passed (editorconfig, eslint, markdown, prettier, shellcheck, typecheck, tests).
- New `src/test/google-tool-schema.test.ts` — 10 cases reading the real `body.tools[0].functionDeclarations[0].parameters`
  (no earlier test inspected `body.tools` at all, which is how the bug survived a green suite):
  nested `additionalProperties`, `additionalProperties` inside `items`, boolean `additionalProperties`,
  `oneOf` → `anyOf`, `allOf` drop, `const` drop, string enum kept, numeric enum dropped, proto-declared
  keywords kept, and the generic target staying byte-identical.
- **Red→green proof:** with `src/request/schema.ts` + `src/request/google.ts` stashed, the new suite fails
  **7/10**; restored, it passes **10/10**.
- `src/test/retry.test.ts` — 3 new cases: keyword stripped from every schema node, no-op body returns
  `undefined`, and a parameter literally named after the keyword survives while its sibling schema is pruned.
- `src/test/toolCallAccumulator.test.ts` — 9 new cases for `normalizeSkillToolInput`.
- Live confirmation on `gemini-4-carbon` with a real MCP tool set still needs the reporter's Zen key and a
  rebuilt VSIX; the unit layer proves the wire shape, not the gateway's acceptance.

## Open follow-ups

- **`parameters_json_schema`** (field 6) accepts full JSON Schema and Google's own proto comment uses
  `additionalProperties: false` there. Switching the Google builder to that field would remove the pruning
  entirely — but it must first be proven that the OpenCode gateway forwards it (the field is newer than
  `parameters`). Not attempted here; would be a follow-up with its own live probe.
- **`nullable`** — the proto declares it, our sanitizer drops it (it is not in `LEAF_SCHEMA_KEYWORDS`). Harmless
  today (VS Code schemas rarely use it), but it is a lost hint worth restoring if a tool needs it.
- **Upstream skill schema** — the real fix is for VS Code to express the selector contract as
  `dependentRequired` / a real `minLength` instead of prose. Worth a `microsoft/vscode` issue.
- **`oneOf` strictness** — mapping `oneOf` to `anyOf` relaxes "exactly one" to "at least one". For Gemini
  arguments this is acceptable (the model is choosing a shape, not validating data), but it is a documented
  semantic relaxation, not a lossless transform.

## Sources

- [`google/ai/generativelanguage/v1beta/content.proto` — `message Schema`](https://raw.githubusercontent.com/googleapis/googleapis/master/google/ai/generativelanguage/v1beta/content.proto)
- [`FunctionDeclaration.parameters_json_schema` (field 6)](https://raw.githubusercontent.com/googleapis/googleapis/master/google/ai/generativelanguage/v1beta/content.proto)
- [Gemini function calling — parameters as OpenAPI schema subset](https://ai.google.dev/gemini-api/docs/function-calling)
