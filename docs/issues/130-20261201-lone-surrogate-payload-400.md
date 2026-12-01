**Status:** ✅ Solved

# Lone Surrogate in Request Payload — HTTP 400 "lone leading surrogate in hex escape"

**Topic:** transports / request / streaming / autocomplete / tool-calling
**Updated:** 2026-12-01
**Tags:** #json #utf16 #surrogate #gateway-400 #transports #autocomplete #tool-name #payload
**Supersedes:** -
**Related:** `docs/architecture/02-20260809-provider-adapter-architecture.md` · `docs/issues/114-20261021-muse-tool-schema-depth-limit.md`

---

## Overview

Requests to the OpenCode Go gateway started failing with HTTP 400:

```text
Upstream request failed: [invalid_request_error] lone leading surrogate in hex
escape at line 1 column 139988 (request_id: gw-695765efe053-791a35)
payloadBytes=1399744 model=deepseek-v4.1-flash
```

The reported model was `deepseek-v4.1-flash` on the chat-completions transport,
and the failure repeated on every attempt. The message is JavaScript's own
error wording (`JSON.parse` of the wire body), which means the body the gateway
received was not valid JSON — not that the model or the payload size was wrong.

## Root Cause

`JSON.stringify` serializes a lone (unpaired) UTF-16 surrogate code unit as the
escape `\udXXX`. Those escapes are syntactically valid JSON but decode to an
unpaired surrogate, and strict upstream validators reject them.

Verified on Node 24:

```text
JSON.stringify({ s: "a" + "\uD83D" + "b" })   → {"s":"a\ud83db"}
JSON.stringify({ s: "a" + "\uD83D\uDE00" + "b" }) → {"s":"a😀b"}
```

Three independent ways such a string can enter the payload:

1. **Truncation inside the extension.** A UTF-16 length bound cut between the
   halves of a surrogate pair. Two sites did this: `truncateToolName` in
   `src/request/openai.ts` (`name.slice(0, available)`) and the inline-completion
   suffix window in `src/autocomplete/context.ts` (`afterCursor.slice(0, suffixChars)`).
2. **Truncation upstream of the extension.** A tool result arrives already
   invalid (for example a file-read tool that cut a file by byte offset, or an
   MCP server that sliced a string), and the extension echoed it back verbatim
   inside the next request.
3. **Self-poisoning history.** Once one request carried such a string and the
   upstream response was stored in the transcript, every following turn
   re-serialized the same invalid string — which explains the repeatable failure
   at roughly the same byte offset.

The extension had no Unicode layer at all: zero uses of `isWellFormed`,
`toWellFormed`, `codePointAt`, or any replacement of unpaired surrogates before
`JSON.stringify`. The trimmer in `src/provider/historyTrim.ts` was investigated
and cleared — it drops whole messages and never cuts a string's middle, so it
was not the source.

## Fix

Three layers, each closing a different entry point.

### 1. Wire-level guard (covers every transport)

`src/utils.ts` gains three pure helpers:

- `sliceCodePointSafe(value, maxLength)` — truncates without splitting a pair by
  rolling the cut back one code unit when the last kept unit is a high surrogate.
- `replaceLoneSurrogates(value)` — replaces unpaired surrogates with U+FFFD and
  reports how many were replaced. Well-formed pairs are untouched, and clean
  input returns the original string with `replaced: 0`.
- `stringifyJsonPayload(body)` — `JSON.stringify` with a string-value replacer
  that applies `replaceLoneSurrogates`. Byte-identical to plain `JSON.stringify`
  for well-formed input.

`src/transports/engine.ts` now serializes through `stringifyJsonPayload` at both
serialization points: the initial body and the body rebuilt by the HTTP 400
patch loop. When anything was normalized, one line is logged:

```text
[warn] normalized N lone surrogate code unit(s) in the request payload …
```

Cost measured on a 1.2 MB body: ~5 ms plain vs ~8 ms with the replacer, and the
fast path (`test` before `replace`) keeps clean strings allocation-free.

### 2. Fix the two local generators

- `truncateToolName` uses `sliceCodePointSafe`. The truncated name is echoed back
  by the model on later turns, so an invalid name would poison the transcript.
- `buildCompletionWindow` uses `sliceCodePointSafe` for the suffix window.

### 3. Autocomplete POST

`src/autocomplete/engine.ts` sends its own `fetch` outside the engine, so it now
serializes through `stringifyJsonPayload` too.

## Why not sanitize inside `fetchWithBody`

`fetchWithBody` is the single choke point every send passes through, but the wire
body is already a string there: scanning it would re-scan the whole payload
including JSON syntax, and it could not attribute replacements to a value. Doing
it in the replacer keeps the change to one call per serialization, covers the
400-patch path, and lets the log say how many units were fixed.

## Verification

| Check                     | Result            |
| ------------------------- | ----------------- |
| `npm run compile`         | pass              |
| `npm test`                | 656 pass / 0 fail |
| `npm run lint` (7 checks) | pass              |

New tests:

- `src/test/utils.test.ts` — `sliceCodePointSafe`, `replaceLoneSurrogates`,
  `stringifyJsonPayload` (including byte-identical output for clean bodies).
- `src/test/engine.test.ts` — captures the actual `init.body` handed to `fetch`
  and asserts no `\udXXX` escape survives, that clean payloads are unchanged,
  and that the 400-patch body is sanitized as well.
- `src/test/openai-request.test.ts` — `truncateToolName` with an emoji on the
  cut boundary stays well-formed, ≤64 chars, deterministic and unique.
- `src/test/autocomplete.test.ts` — the suffix window never ends on half a pair.

Before this change no test inspected the string actually sent to the gateway, so
this class of bug could not regress-detect. That gap is now closed for the main
transport.

## Open Gaps

- `src/provider/providerDialogs.ts` (the Test Connection POST) sends a fixed
  ASCII body and was left alone deliberately.
- The sanitized replacement is lossy: a truncated emoji becomes U+FFFD in the
  request. That is preferable to a failed turn, but it means the model sees a
  replacement character instead of the original grapheme.
- Live confirmation on the reporter's model (`deepseek-v4.1-flash`) requires a
  rebuild plus window reload; the unit-level evidence is complete, an
  end-to-end run against the gateway is not.
