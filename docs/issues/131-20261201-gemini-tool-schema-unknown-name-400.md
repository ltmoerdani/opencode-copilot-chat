**Status:** ✅ Solved (fixes shipped) — two follow-ups stay open: the `parameters_json_schema` probe (blocked on an expired key) and stringifying numeric `enum` values.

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

## Follow-up pass — value-shape normalization (2026-12-01, same branch)

A deeper audit found that the keyword pruner was complete (no further keywords needed removal), but four
VALUE shapes could still be rejected by the typed `Schema` proto. All were verified against the official SDK,
which performs the identical transforms before sending:

| Value shape                          | Why it fails                                                                          | Normalization now applied                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `type: ["string", "null"]`           | `Schema.type` is a SINGULAR enum; an array cannot parse                               | `"null"` → `nullable: true`, remaining type → `type`                       |
| `type: ["string", "number", "null"]` | Same                                                                                  | `nullable: true` + `anyOf: [{type:"string"},{type:"number"}]`              |
| `type: ["null"]`                     | Proto has no representable null-only schema                                           | `nullable: true`, no `type`                                                |
| `anyOf: [{type:"null"}, X]`          | Same                                                                                  | `{type:"null"}` branch collapses into `nullable: true` on the parent       |
| `items: [A, B]` (legacy tuple)       | `optional Schema items = 6` is SINGULAR                                               | first element kept only                                                    |
| node with structure but no `type`    | Proto marks `type` REQUIRED; `TYPE_UNSPECIFIED` is documented as "should not be used" | inferred from `properties`/`items`/string-`enum`; otherwise left type-less |

Evidence for each transform is the official client, not inference: `googleapis/js-genai`
`src/_transformers.ts` contains `flattenTypeArrayToAnyOf()` (type array → `nullable` + `type`/`anyOf` exactly
as implemented here), the anyOf-with-null collapse, and the `additionalProperties` skip; `python-genai` maps
`Optional[T]` to `nullable = true` and raises for non-string enum literals. ProtoJSON's rule — "the parser **should reject** unknown fields by default" — is what makes the keyword pruning mandatory in the first place.

Verification for this pass: `npm test` **685/685**, `npm run lint` **7/7**, and red→green proven by stashing
`src/request/schema.ts` — the six new cases fail **6/6** on the previous code and pass on the new one.

## Open follow-ups

- **`parameters_json_schema`** (field 6) — probe script is written and runnable
  (`tmp/e2e-google-parameters-json-schema.mjs`), but the **live probe is BLOCKED**: on 2026-12-01 every
  POST returned `401 api_key_expired` ("Create a new API key in OpenCode Console"). A fresh key must be created
  before the verdict exists. Until then the decision stays open and the pruning remains the shipped behaviour.
  Own side is ready (the engine forwards the body verbatim — `src/transports/engine.ts:198/222-229`, no field
  whitelist). Two failure modes would be worse than today, and only the probe can tell them apart:
  (a) the gateway silently DROPS the field → tools arrive schema-less and the model invents arguments;
  (b) the gateway 400s on it → the current unknown-name retry would strip the field WITHOUT restoring
  `parameters`, which is the same schema-less degradation. Three changes would be required before shipping it
  (`google.ts` emit, a mutex/fallback retry pattern, and tests that read the new field). Since `parameters` and
  `parameters_json_schema` are mutually exclusive in the proto, this stays a separate decision, not a patch.

**Probe results recorded 2026-12-01** (script: `tmp/e2e-google-parameters-json-schema.mjs` — `tmp/` is gitignored, so it is a local tool, not a committed test):

| Step                                                         | Result                                                                                                                                                                |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discovery `GET /models` on three bases                       | **200 with a full catalog on all three** (`/inference/go/v1`, `/zen/v1`, `/zen/go/v1`)                                                                                |
| Available Gemini ids                                         | `gemini-4-argon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-3.x-flash`, `gemini-nano-banana-2.1`, plus `gemini-decision-1`/`gemini-embedding-2` on the Go bases |
| `POST :streamGenerateContent` (control B: `parameters` only) | **401 `api_key_expired`**                                                                                                                                             |
| Field-6 probe (A) and mutex probe (C)                        | **not sent** — the script treats the control as preflight and stops on 401/403 so a dead key cannot masquerade as a field verdict                                     |

Trap found while probing: **`GET /models` answers 200 with a full catalog even when the key is expired**, so
catalog discovery is not proof of auth. Only a `POST` reveals it; the script therefore gates on the B control.

- **`'parameters is required'`-style mutex errors** are not in the recoverable-400 table. If the field-6 path is
  ever pursued, that pattern must be added with a _fallback rebuild_ of `parameters` rather than a strip.
- **Upstream skill schema** — no upstream issue exists yet for the selector contract (`gh search` across
  `microsoft/vscode` and the archived `vscode-copilot-chat` returns zero hits for the error text, `dependentRequired`,
  or a real `minLength`). The durable fix is for VS Code to encode the contract in the schema. A draft issue body
  is kept at the end of this document and is **not posted** (decision 2026-12-01).
- **`oneOf` strictness** — mapping `oneOf` to `anyOf` relaxes "exactly one" to "at least one". For Gemini
  arguments this is acceptable (the model is choosing a shape, not validating data), but it is a documented
  semantic relaxation, not a lossless transform.
- **`enum` on numeric types** — the proto allows `enum` on `INTEGER`/`NUMBER` as long as values are STRINGS
  (`{type:INTEGER, enum:["101","201"]}`). We currently drop numeric enums entirely; stringifying them would
  preserve the constraint. **Deliberately deferred (recorded, not scheduled):** the current behaviour is valid and
  causes no 400, it would touch a green path for a rare case, and it changes the VALUE the model sees
  (string `"1"` against an `integer` parameter), which needs live verification. If it is ever picked up, it needs
  its own probe, not an assumption from the proto.

## Follow-up pass — making the skill guard structural (2026-12-01, same branch)

The first version of the guard keyed off `/^skill$/i` plus a hardcoded `skill`/`server`/`uri` trio, so an upstream
rename or a fourth selector would have turned it into a **silent no-op**. The upstream contract sentence was the
missing lever: every `skill` tool snapshot in `microsoft/vscode` carries the same text —

> "Use exactly one addressing form: skill with an unambiguous invocation name, or server and uri together with the host-assigned MCP server identity and exact SKILL.md URI. **Never mix these forms.**"

That text, plus per-property non-empty evidence, replaces the hardcoded list:

| Concern                                                  | Before                               | Now                                                                                                                                                  |
| -------------------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool recognition                                         | exact name `skill`                   | description marker (`exactly one addressing form` / `never mix these forms`), name kept only as a legacy fallback                                    |
| Selector discovery                                       | hardcoded `["skill","server","uri"]` | any STRING property that is **not** `required` and declares non-empty evidence (`minLength ≥ 1` or the prose `{minLength: 1}` / "must not be empty") |
| Added fourth selector                                    | silently ignored                     | picked up automatically                                                                                                                              |
| Renamed tool / renamed keys                              | guard dead, no signal                | still works, and logs `[tool-selector] <tool>: detected <keys> via marker`                                                                           |
| Upstream drops the evidence                              | guard dies silently                  | `onUnresolved` logs `addressing-form contract found … guard is inactive`                                                                             |
| Required key                                             | n/a                                  | never dropped (the host reports the omission precisely)                                                                                              |
| Another tool with empty strings (`oldString`, `content`) | untouched                            | untouched                                                                                                                                            |

Placement is now schema-first end to end: `OpenCodeProvider` derives `toolSelectorSpecs` from
`requestOptions.tools` and passes it on the `StreamRequestOptions` of all four transports; the extractors
normalize tool-call parts with it, and the non-stream `extractFullParts` path receives the same normalizer as an
argument, so streaming and full-response paths cannot diverge.

Verification for this pass:

- `npm test` **700/700** (was 685), `npm run lint` **7/7**.
- 10 new cases in `toolCallAccumulator.test.ts`: rename survival, added-selector survival, real `minLength`,
  required-key exclusion, non-string and non-non-empty exclusion, unrelated tool, missing-schema fallback,
  unresolved-drift reporting, pruned payload for a renamed tool, and no legacy fallback once a spec map exists.
- 2 new cases in `extractors.test.ts` prove the pruning actually reaches the emitted `LanguageModelToolCallPart`.
- **Red proof (behavioural, against the previous implementation):** a renamed selector tool
  (`load_skill` + `name`/`mcp_server`/`skill_uri`) came back **untouched**, and a fourth empty selector
  (`plugin`) survived. Post-fix both produce `{"name":"html-preview"}` while `write_file`'s
  `oldString: ""` is preserved.
- Cross-check: compiling the new tests against the previous commit (`git worktree`, `ae62039`) fails with
  `TS2305: no exported member 'deriveToolSelectorSpecs'` — the tests genuinely depend on the new API.

## Draft upstream issue — not posted

**STATUS: deliberately NOT posted (2026-12-01).** The user decided to keep the mitigation internal for now; this
section stays as the ready-to-send text so it can be posted later without re-doing the research. Do not post it
without an explicit instruction.

**Title:** `skill` tool schema allows three optional selectors with a prose-only "choose one form" contract, so
conforming models emit `{skill, server:"", uri:""}` and the host rejects the call

1. `skill` declares three optional string selectors (`skill` alone, or `server` + `uri`), but the exclusivity rule
   lives only in the description text; no `oneOf` / `dependentRequired` / `minLength` is expressed in the schema.
2. Models that fill every declared property (observed with OpenAI-family models through a BYOK provider bridge)
   send `{"skill":"x","server":"","uri":""}`, which is schema-legal.
3. The host treats key presence as "selector provided" and fails the call with
   `Provide either "skill" or both "server" and "uri", never both selectors`.
4. Proposal: encode the contract in the schema (`dependentRequired` for `server` ↔ `uri`, `minLength: 1` on all
   three) or ignore empty-string selectors host-side, so a schema-conforming payload cannot be rejected.
5. Repro: any non-Copilot model that emits all optional properties on tool calls; the call is rejected before the
   skill loads and no retry guidance reaches the model.

## Sources

- [`google/ai/generativelanguage/v1beta/content.proto` — `message Schema`](https://raw.githubusercontent.com/googleapis/googleapis/master/google/ai/generativelanguage/v1beta/content.proto)
- [`googleapis/js-genai` `src/_transformers.ts` — `flattenTypeArrayToAnyOf`](https://raw.githubusercontent.com/googleapis/js-genai/main/src/_transformers.ts)
- [Upstream `skill` tool schema + contract prose (`microsoft/vscode` prompt snapshots)](https://raw.githubusercontent.com/microsoft/vscode/main/src/vs/platform/agentHost/test/node/e2e/providers/__snapshots__/Agent_Host_E2E___Copilot_prompts_gpt-5_6-sol.prompt.md)
- [ProtoJSON — unknown fields are rejected by default](https://protobuf.dev/programming-guides/json/)
- [`FunctionDeclaration.parameters_json_schema` (field 6)](https://raw.githubusercontent.com/googleapis/googleapis/master/google/ai/generativelanguage/v1beta/content.proto)
- [Gemini function calling — parameters as OpenAPI schema subset](https://ai.google.dev/gemini-api/docs/function-calling)
