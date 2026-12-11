**Status:** ✅ Solved — extension-side routing fix, verified locally; live confirmation on the reporter's key pending.

**Topic:** models / routing / provider / responses-api
**Updated:** 2026-12-11
**Tags:** #subq #subq-savant #responses-api #routing #http-400 #validation-error #temperature

---

## Overview

Chatting with `subq-savant-1.4-free` (SubQ Savant 1.4 Free, Go gateway) failed as
soon as the transcript contained a tool result:

```text
OpenCode Go API request failed (HTTP 400) for subq-savant-1.4-free:
Upstream request failed: [validation_error] Validation failed:
input/4/output: must be string; input/4/output: must be array;
input/4/output: must match a schema in anyOf
```

The error path (`input[N].output`) is the **OpenAI Responses API** grammar, not
chat-completions. The extension was sending this model to
`/v1/chat/completions`, so the gateway transcoded `messages` into a Responses
`input` array and relayed SubQ's own validation error.

---

## Evidence

Both live catalogs expose only a Responses route for this family:

```jsonc
// GET https://opencode.ai/zen/go/v1/models (2026-12-11)
{
  "id": "subq-savant-1.4-free",
  "family": "subq-savant",
  "capabilities": { "temperature": false, "reasoning": { "effort": ["low", "high", "max"] } },
  "api": {
    "responses": {
      "base_url": "https://opencode.ai/inference/go/openai/v1",
      "sdk": { "aisdk": "@ai-sdk/openai" },
    },
  },
  "recommended_api": "responses",
}
```

- There is **no `chat-completions` entry** in `api` at all — only `responses`.
- models.dev (`opencode-go/models/subq-savant-1.4-free`) agrees:
  `reasoning: true`, `reasoning_options: [{ "type": "effort", "values": ["low", "high", "max"] }]`,
  `temperature: false`.

Before the fix, `src/core/registry.ts` had no `subq-` row, so the catch-all
matched it:

```ts
{ family: "default", patterns: [/.*/], endpointKind: "chat-completions", ... }
```

A tool result in history then serialized as a chat-completions `role: "tool"`
message; the gateway's Responses translation surfaced it as an `input[N]` item
whose `output` failed the `string | array` union check — exactly the reported
`anyOf` validation failure.

---

## Fix

1. **Routing** — `src/core/registry.ts:106` adds a dedicated row before the
   catch-all:

   ```ts
   {
     family: "subq",
     patterns: [/^subq-/i],
     endpointKind: "responses",
     sdkPackage: "@ai-sdk/openai",
     thinkingFamily: null,
   }
   ```

   The existing Responses builder (`src/request/openai.ts:buildResponsesRequestBody`)
   already guarantees `function_call_output.output` is a string
   (`src/responsesRequest.ts` → `responsesToolOutput`), so the failing item can
   no longer be produced.

2. **Temperature** — `src/models/modelTables.ts` adds
   `subq-savant-1.4` / `subq-savant-1.4-free` to `MODELS_WITHOUT_TEMPERATURE`, so
   a non-default `temperature` is omitted even when the live metadata fetch is
   unavailable (the catalog declares `temperature: false`; sending it would be a
   second 400 on the same model).

Reasoning effort deliberately stays on `thinkingFamily: null`, matching the
existing `grok-*` responses models: `FallbackThinking` only renders its generic
picker for chat-completions, and a responses picker needs a dedicated family
(wiring in `thinking/types.ts`, `provider/settings.ts`, `config.ts`,
`commands/thinkingPicker.ts`). The model always reasons at its own default
effort, so nothing silently no-ops.

---

## Verification

- `npm run compile` — clean.
- `npm test` — **708/708** pass (on the tree after syncing `origin/main`, issue #293 included).
- `npm run lint` — 7/7 (Editorconfig, ESLint, Markdown, Prettier, Shell,
  TypeScript, Tests).
- `src/test/registry.test.ts` — new case asserts `subq-savant-1.4[-free]` routes
  to the Responses endpoint on both vendors and that `thinkingFamily` is `null`.

---

## Open gaps

- **Live confirmation** requires the reporter's key + a rebuilt VSIX: the fix
  changes the endpoint, the stream parser path, and the tool-output shape
  together, so a real tool-calling session should be re-run once.
- **Reasoning picker** for `low/high/max` is not exposed yet (see above).
- **`tool_choice: "required"`** — the gateway catalog lists only `["auto","none"]`
  for this model's tools. VS Code requests `required` when the client demands a
  tool call; that is an upstream capability gap, not changed here. `grok-*` has
  the same shape today.
