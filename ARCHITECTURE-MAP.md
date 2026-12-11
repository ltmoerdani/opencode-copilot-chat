**Status:** 🟢 Active

# Architecture Map

**Topic:** architecture / provider / streaming / routing / usage / models / thinking
**Updated:** 2026-12-11
**Tags:** #architecture #provider #streaming #routing #usage #models #thinking #byok #autocomplete
**Supersedes:** -
**Related:** `docs/architecture/01-20260514-open-code-provider-architecture.md` · `docs/architecture/02-20260809-provider-adapter-architecture.md`

---

## Overview

This is the **navigation map** for the `opencode-copilot-chat` codebase. It answers, in one place:

- Which domain owns which folder / file (and how big each is).
- How modules depend on each other (so you never touch module A without checking module B).
- Which shared libraries to reuse before writing new logic.
- The data-driven model registry (the single table that routes model families to transports + thinking).
- The core execution flows (activation → model discovery → chat request → streaming).
- The auxiliary subsystems: vision proxy, context-window hook, usage accounting (server + CLI + tracked), inline autocomplete.
- The hot spots / remaining god files and the anti-regression contracts.
- The tests, tooling and CI surface.

This is a **living reference** — update it in the same session whenever a module, file, or dependency changes.

> **History context:** the codebase was a flat file tree with three god files (`extension.ts` 4,653 lines, `streaming.ts` 1,686, `goUsageTracker.ts` 1,510). The adapter refactor (executed 2026-08-14, see `02-20260809-provider-adapter-architecture.md`) split them into the domain folders below and added the data-driven registry. The map reflects the **current** structure.

---

## 1. Domain Ownership Map

Total `src/` ≈ **19,986 lines** across 114 files (excl. tests). Grouped by domain (folders) then root-level utilities.

| Domain                      | Folder / Files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | LoC    | Owns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Key contracts                                                                                                                                                                              |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Provider**                | `src/provider/` — `OpenCodeProvider.ts` (572), `chatPrep.ts` (441), `messages.ts` (488), `modelInfo.ts` (229), `historyTrim.ts` (315), `settings.ts` (300), `modelList.ts` (235), `visionProxy.ts` (369), `providerDialogs.ts` (117), `transportLog.ts` (109), `definitions.ts` (364), `tokens.ts` (106), `providerUtils.ts` (35)                                                                                                                                                                                                                                                                                | ~3,680 | The `OpenCodeProvider` class implementing `LanguageModelChatProvider` (thin — delegates to siblings via deps objects), request preparation (`chatPrep`: message conversion, vision proxy, history trimming, budgets, thinking payload), model-info assembly (`modelInfo`), model-list fetch/cache (`modelList`), Manage/Test-Connection flows (`providerDialogs`), rolling transport diagnostics (`transportLog`)                                                                                                                                                | `prepareChatRequest()` / `provideModelChatInformation()` / `convertMessage()` / `normalizeMessages()` / `trimOldMessagesToFitContext()` / `historyByteCapForBudget()` / `ModelListFetcher` |
| **Transports**              | `src/transports/` — `engine.ts` (709), `extractors.ts` (741), `extract.ts` (288), `thinkTags.ts` (145), `streamParts.ts` (123), `reasoningCoalescer.ts` (84), `sse.ts` (70), `chatCompletions.ts` (74), `responses.ts` (41), `anthropic.ts` (41), `google.ts` (71)                                                                                                                                                                                                                                                                                                                                               | ~2,387 | One adapter per wire format (OpenAI chat-completions, OpenAI Responses, Anthropic Messages, Google generateContent) + the shared streaming engine, SSE parser, response extractors                                                                                                                                                                                                                                                                                                                                                                               | `streamOpenCodeResponse()` (engine), `OpenAiResponseExtractor` / `AnthropicResponseExtractor`                                                                                              |
| **Core (registry/routing)** | `src/core/` — `routing.ts` (561), `registry.ts` (193), `transport.ts` (123)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | ~877   | Data-driven model registry (`MODEL_REGISTRY`), transport resolution (`resolveModelRouting`), Responses/Google SSE normalization, shared `StreamRequestOptions` contract                                                                                                                                                                                                                                                                                                                                                                                          | **Pure** — no `vscode` import, no side effects                                                                                                                                             |
| **Models (metadata)**       | `src/models/` — `metadata.ts` (514), `modelTables.ts` (182), `metadataFetcher.ts` (102), `modelLimits.ts` (52), `modelCapabilities.ts` (46), `modelNames.ts` (29), `pricing.ts` (88)                                                                                                                                                                                                                                                                                                                                                                                                                             | ~1,013 | models.dev live metadata + bundled fallback snapshot (static data tables in `modelTables.ts`), limit/capability resolution, pricing                                                                                                                                                                                                                                                                                                                                                                                                                              | Live fetch may fail → bundled snapshot MUST exist                                                                                                                                          |
| **Usage**                   | `src/usage/` — `tracker.ts` (602, thin class shell), `trackerTypes.ts` (103), `trackerWindows.ts` (140), `trackerSummary.ts` (238), `cacheMonitor.ts` (199), `dashboard.ts` (19 barrel) + `dashboard/` (`webview.ts` (82), `webviewData.ts` (100), `webviewHtml.ts` (600), `state.ts` (159), `statusBar.ts` (258), `targetEditor.ts` (102), `tooltip.ts` (121) ≈ 1,422), `history.ts` (488), `usage.ts` (146), `goUsageSync.ts` (135), `formatting.ts` (131), `usageProfile.ts` (74), `pricing.ts` (80)                                                                                                          | ~3,777 | Go usage tracker (types/windows/summary split out of the old god file), per-profile tracking, CLI SQLite history reader, server-usage sync, status bar + usage webview + quick-pick (webview split into state/status/webview modules)                                                                                                                                                                                                                                                                                                                            | Server percentages/resets authoritative for Session/Weekly/Monthly; response `opencode.allowance` is the dynamic local amount; device-local for Today/Yesterday                            |
| **Thinking**                | `src/thinking/` — `provider.ts` (87), `base.ts` (75), `resolve.ts` (119), `beam.ts` (58), `deepseek.ts` (53), `gemini.ts` (92), `glm.ts` (93), `kimi.ts` (81), `minimax.ts` (54), `muse.ts` (71), `mimo.ts` (78), `openai.ts` (57), `qwen.ts` (103), `fallback.ts` (94), `schema.ts` (124), `payload.ts` (26), `types.ts` (68)                                                                                                                                                                                                                                                                                   | ~1,333 | Per-family thinking strategy classes + config resolution (per-model config wins over workspace — but schema-default echoes are stripped first, `stripSchemaDefaultEcho` in `resolve.ts`, issue #226). Beam is always-reasoning and uses only `low`/`medium`/`high`/`xhigh`/`max`, normalizing stale `off` values to `low` (issue #118). `FallbackThinking` is the generic data-driven path: models.dev `reasoning` / `reasoning_options` decide whether an unknown model gets a picker and a plain `reasoning_effort`, with no per-model hardcoding (issue #252) | **Pure** — no `vscode` import; family from registry                                                                                                                                        |
| **Request builders**        | `src/request/` — `anthropic.ts` (254), `google.ts` (201), `types.ts` (119), `schema.ts` (372), `openai.ts` (185), `headers.ts` (249), `builders.ts` (17), `shared.ts` (83)                                                                                                                                                                                                                                                                                                                                                                                                                                       | ~1,480 | Per-endpoint request-body builders + shared header builders + depth-capped tool-schema sanitizer (`MAX_TOOL_SCHEMA_DEPTH`) with a per-target dialect (`"generic"` = OpenAI/Responses/Anthropic, `"google"` = prune keywords the Gemini `Schema` proto does not declare; issue #131) (`x-opencode-session` / `x-opencode-request`)                                                                                                                                                                                                                                | `builders.ts` is the public barrel                                                                                                                                                         |
| **Commands**                | `src/commands/` — `agentsWindow.ts` (194), `consoleSignIn.ts` (62), `diagnostics.ts` (86), `providers.ts` (72), `thinkingPicker.ts` (34)                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | ~448   | Command handlers: diagnostics, agents-window BYOK bridge, provider enable/disable (state-aware toggle, base-vendor resolved — issue #228), thinking picker                                                                                                                                                                                                                                                                                                                                                                                                       | Thin — delegates to provider/usage modules                                                                                                                                                 |
| **Autocomplete**            | `src/autocomplete/` — `index.ts` (159), `engine.ts` (149), `provider.ts` (132), `context.ts` (92), `usage.ts` (88), `throttle.ts` (79), `prompt.ts` (60), `types.ts` (32)                                                                                                                                                                                                                                                                                                                                                                                                                                        | ~791   | Inline code suggestions (opt-in) — FIM emulation over chat-completions, debounce/throttle, usage counters                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Separate subsystem; not wired into Go cost tracker yet                                                                                                                                     |
| **Extension entry**         | `src/extension.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 439    | Thin `activate()`/`deactivate()` — wiring only (command registration, provider registration, status bar init)                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Target <300 lines; keep wiring-only                                                                                                                                                        |
| **Root utilities**          | `src/config.ts` (511), `contextWindowHook.ts` (485), `contextWindowHookBridge.ts` (122), `errors.ts` (368), `retry.ts` (543), `utils.ts` (280), `responsesRequest.ts` (276), `toolCallAccumulator.ts` (405), `imageNormalizer.ts` (118), `visionProxyCache.ts` (79), `runtimeDiagnostics.ts` (57), `chatParts.ts` (90), `reasoningHistory.ts` (69), `tokenEstimate.ts` (60), `toolLoopGuard.ts` (104), `providerTypes.ts` (30), `openCodeAuth.ts` (20), `openCodeConsoleCredential.ts` (65), `providerEnablement.ts` (18), `apiKeyResolution.ts` (8), `agentProvider.ts` (20), `thinking.ts` (33, legacy barrel) | ~3,761 | Cross-cutting utilities (plus the two proposed-API `.d.ts` module augmentations ≈ 231 LoC — `chatProvider` v6 + `languageModelThinkingPart` v1). `toolLoopGuard.ts` is a pure circuit breaker: Beam tool-call turns and Muse repeated-answer turns. `openCodeConsoleCredential.ts` reads the CLI's Go key read-only for the opt-in sign-in command. `utils.ts` owns the outbound-JSON safety layer: `sliceCodePointSafe` / `replaceLoneSurrogates` / `stringifyJsonPayload` (lone surrogates become U+FFFD before the wire).                                     | `config.ts` must stay **dependency-free**                                                                                                                                                  |

---

## 2. Module Context Loading Protocol

> The provider domain and the transports/core domains are the two most-interconnected areas. Before a non-trivial task, load only the relevant context below.

### Step 1 — Identify Domain

Map the task to a domain from Section 1. Ask: does it touch a _wire-format_, _model metadata_, _routing_, _usage accounting_, _message conversion_, or _UI_?

### Step 2 — Load Module Context

1. Read the owning module's header block (`CONTRACT` / `RULES` / `INVARIANTS`) — present in the pure/sensitive modules.
2. For a new model family: read `src/core/registry.ts` (add ONE row) + optionally a thinking class in `src/thinking/`.
3. For a streaming change: read `src/transports/engine.ts` + the relevant adapter + `extractors.ts`.
4. For a usage change: read `src/usage/tracker.ts` (class shell) + the relevant split module (`trackerTypes` / `trackerWindows` / `trackerSummary` / `dashboard*`).

### Step 3 — Check Cross-Module Dependencies

See the dependency graph in Section 3. The heaviest fan-in is the provider domain — `OpenCodeProvider.ts` delegates to `chatPrep` / `modelInfo` / `modelList` / `providerDialogs` / `transportLog`; any change to a module in that fan-out must be checked against its deps-object contract.

### Step 4 — Shared Lib Lookup

Before writing new logic, check Section 6 — reuse `config.ts`, `utils.ts`, `errors.ts`, `retry.ts`, `chatParts.ts` instead of reinventing.

---

## 3. Module Dependency Graph

```mermaid
flowchart TD
    EXT[extension.ts<br/>thin wiring]

    subgraph Provider
        PRV[OpenCodeProvider.ts<br/>thin class]
        CPREP[chatPrep.ts<br/>request preparation]
        MINFO[modelInfo.ts<br/>model assembly]
        MLIST[modelList.ts<br/>fetch + cache]
        DLG[providerDialogs.ts<br/>manage/test flows]
        TLOG[transportLog.ts<br/>rolling diagnostics]
        DEF[definitions.ts<br/>PROVIDERS table]
        MSG[messages.ts<br/>convertMessage]
        HTRIM[historyTrim.ts<br/>byte-capped trim]
        SET[settings.ts<br/>limits/schema]
        VP[visionProxy.ts]
        TOK[tokens.ts]
    end

    subgraph Core
        REG[core/registry.ts<br/>MODEL_REGISTRY]
        ROU[core/routing.ts<br/>resolveModelRouting]
        TR[core/transport.ts<br/>StreamRequestOptions]
    end

    subgraph Transports
        ENG[transports/engine.ts]
        TC[chatCompletions.ts]
        RS[responses.ts]
        AN[anthropic.ts]
        GO[google.ts]
        XTR[extractors.ts]
    end

    subgraph Models
        MD[models/metadata.ts]
        MF[models/metadataFetcher.ts]
        ML[models/modelLimits.ts]
        PR[models/pricing.ts]
    end

    subgraph Thinking
        TH[thinking/provider.ts]
        TRS[thinking/resolve.ts]
        TF[thinking/*.ts per family]
    end

    subgraph Usage
        TRK[usage/tracker.ts<br/>class shell]
        TTYP[trackerTypes.ts]
        TWIN[trackerWindows.ts]
        TSUM[trackerSummary.ts]
        DSH[dashboard barrel +<br/>dashboard/* modules]
        GOS[usage/goUsageSync.ts]
        HST[usage/history.ts]
    end

    subgraph Request
        RB[request/builders.ts barrel]
        HDR[request/headers.ts]
        OAU[openCodeAuth.ts]
    end

    subgraph Commands
        CM[commands/*]
    end

    EXT --> PRV
    EXT --> DEF
    EXT --> DSH
    EXT --> CM
    EXT --> MF
    EXT --> VP

    PRV --> DEF
    PRV --> ROU
    PRV --> TH
    PRV --> TRS
    PRV --> MD
    PRV --> ML
    PRV --> MSG
    PRV --> SET
    PRV --> VP
    PRV --> RB
    PRV --> HDR
    PRV --> TC & RS & AN & GO
    PRV --> TRK
    PRV --> DSH
    PRV --> GOS
    PRV --> PR
    PRV --> TOK

    PRV --> CPREP
    PRV --> MINFO
    PRV --> MLIST
    PRV --> DLG
    PRV --> TLOG
    CPREP --> MSG
    CPREP --> HTRIM
    CPREP --> SET
    CPREP --> VP
    MINFO --> SET
    MLIST --> MF

    ROU --> REG
    TH --> REG
    TRS --> TH
    TH --> TF

    TC --> ENG
    RS --> ENG
    AN --> ENG
    GO --> ENG
    ENG --> TR
    ENG --> XTR
    TC --> XTR
    RS --> ROU
    GO --> ROU

    MF --> MD
    SET --> ML
    SET --> MD
    PRV --> MF
    TRK --> MD

    TRK --> GOS
    TRK --> HST
    DSH --> TRK
    DSH --> HST
    DSH --> MF

    RB --> HDR
    RB --> OAU
    ENG --> OAU
```

### Key edges & blast-radius notes

| Edge                                                          | Why it matters                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OpenCodeProvider` → `transports/*` + `core/routing`          | Changing a transport adapter or the registry can break the provider's request path. **Always `npm run compile` + test ≥1 model family of the touched transport.**                                                                                                                             |
| `thinking/provider` + `core/routing` → `core/registry`        | The registry is the **single source of truth** for both transport AND thinking family. Never hardcode a family decision elsewhere.                                                                                                                                                            |
| `transports/*` → `core/transport.ts`                          | `StreamRequestOptions` is the shared contract — changing it touches every adapter.                                                                                                                                                                                                            |
| `usage/dashboard` → `tracker` + `history` + `metadataFetcher` | The dashboard is the hub for all usage UI; it pulls from tracker (server+tracked), history (CLI SQLite), and metadata (cost).                                                                                                                                                                 |
| `OpenCodeProvider` → `usage/*`                                | Every Go request records usage via `onTransportSummary` → `tracker.record()`. Breaking this silently stops usage accounting.                                                                                                                                                                  |
| `core/routing` → `transports/google` → `request/google`       | Gemini 3+ thought signatures are captured by the normalizers, carried through the transcript as an internal `LanguageModelDataPart` (`chatParts.ts`), and replayed on the next turn. Never drop a signature-only event or merge adjacent assistant messages without concatenating signatures. |

---

## 4. Data-Driven Model Registry

`src/core/registry.ts` — the single table that decides **transport** + **thinking family** for a model id. Adding a model family = adding ONE row (optionally + a thinking class). Evaluated **in table order, first match wins** (specific patterns before generic ones).

| Family        | Pattern                                                   | endpointKind       | thinkingFamily | Vendor restriction                         |
| ------------- | --------------------------------------------------------- | ------------------ | -------------- | ------------------------------------------ |
| GPT           | `/^gpt-/i`                                                | `responses`        | `openai`       | any                                        |
| Claude        | `/^claude-/i`                                             | `messages`         | `null`         | any                                        |
| MiniMax m2.x  | `/^minimax-m2\./i`                                        | `messages`         | `minimax`      | `opencodego` only (Zen → chat-completions) |
| Qwen Messages | `/^qwen3\.(?:5\|6)-plus(?:-free)?$/` · `/^qwen3\.7-max$/` | `messages`         | `qwen`         | any                                        |
| Gemini        | `/^gemini-/i`                                             | `google`           | `gemini`       | any                                        |
| MiniMax       | `/^minimax-/i`                                            | `chat-completions` | `minimax`      | any                                        |
| DeepSeek      | `/^deepseek-/i`                                           | `chat-completions` | `deepseek`     | any                                        |
| GLM           | `/^glm-/i`                                                | `chat-completions` | `glm`          | any                                        |
| Beam          | `/^beam-/i`                                               | `chat-completions` | `beam`         | any                                        |
| Kimi          | `/^kimi-/i`                                               | `chat-completions` | `kimi`         | any                                        |
| MiMo          | `/^mimo-/i`                                               | `chat-completions` | `mimo`         | any                                        |
| Qwen          | `/^qwen3(?:\.\|-)/i`                                      | `chat-completions` | `qwen`         | any                                        |
| **default**   | `/.*/`                                                    | `chat-completions` | `null`         | any (catch-all)                            |

> **Scope note:** context limits / capabilities / cost are **NOT** in this table — they stay metadata-driven (live models.dev via `src/models/metadata.ts`). Do not duplicate them into a static table.

**Endpoint URL resolution** (`resolveModelRouting`): agent-host variants resolve to their base vendor first; `responses` → `provider.responsesUrl`, `messages` → `provider.messagesUrl`, `google` → `${provider.googleModelsUrl ?? provider.modelsUrl}/${modelId}`, default → `provider.chatCompletionsUrl`.

---

## 5. Core Execution Flows

### 5.1 Activation (`extension.ts`)

```mermaid
flowchart LR
    A[activate] --> B[create GoUsageTracker + output channel]
    A --> C[load profiles / active profile fingerprint]
    A --> D[ensure status bars]
    A --> E[sync server usage once (TTL-guarded)]
    A --> F[new OpenCodeProvider for GO + ZEN]
    A --> G[register languageModelChatProviders<br/>gated by opencodego.enabled / opencodezen.enabled]
    A --> H[register 19 commands]
    A --> I[optional agent-host providers + BYOK bridge]
    A --> J[config-change listener]
    A --> K[startUsageRefreshLoop]
    A --> L[warmModelPickerMetadata]
    A --> M[registerInlineCompletions]
```

### 5.2 Model Discovery (`provideLanguageModelChatInformation`)

1. **Key resolution**: BYOK `options.configuration.apiKey` → (if BYOK group observed, return `[]` to avoid duplicates, issue #106/#131) → `SecretStorage` fallback.
2. Persist key to SecretStorage (non-agent variants) so agent variants inherit it.
3. `fetchModels()` — live GET `modelsUrl` with retry/backoff/timeout (issue #78); a 401 logs a key-rejected hint pointing at Manage Provider and is never retried (issue #269) → `filterAvailableModels()` (drops `KNOWN_UNAVAILABLE_MODEL_IDS`, deprecated Zen models cross-checked against gateway response (issue #182), unconditional Zen free-tier gate since #266 — the `freeOnly` setting is deprecated and ignored).
4. Per model: `resolveModelMetadata()` → `resolveModelRouting()` → `modelLimits()` → `modelCapabilities()` → `modelConfigurationSchema()` (thinking submenu + context-size tier) → build `OpenCodeModel` with bare `id: modelId` for Chat view and `id: modelId::agent-host` with `targetChatSessionType: "copilotcli"` for Agents window (issue #293). Freshness uses `version: 1.2.0-MODEL_METADATA_REVISION-context-maxOutput`, never the ID. Request paths prefer carried `rawModelId` and parse the ID string only for cached selections predating `rawModelId`.

### 5.3 Chat Request (`provideLanguageModelChatResponse`)

```mermaid
flowchart TD
    A[resolve apiKey: BYOK config → per-model cache → SecretStorage cold-start] --> B[convertMessage per message<br/>tool calls / tool results / images / thinking echo<br/>tool-result images deferred per model: drop (mimo) · user-message defer (glm-5.3*, #233)]
    B --> C[flatten messages + source index]
    C --> D[resolve thinking config<br/>per-model config wins, schema-default echo stripped<br/>issue #226]
    D --> E[vision proxy: text-only model + images → relay to vision model]
    E --> F[normalizeMessages + trimOldImagesFromHistoryInPlace<br/>keep MAX_HISTORY_IMAGES_KEPT=2]
    F --> G[estimatePromptTokenCount → modelLimits]
    G --> H[thinkingProviderFor().buildPayload]
    H --> I[route by registry: chat-completions | responses | messages | google]
    I --> J[build request body + headers<br/>x-opencode-session / x-opencode-request]
    J --> K[streamOpenCodeResponse]
    K --> L[SSE parse → extractors → emit parts<br/>text / thinking / tool-call / usage DataPart]
    K --> M[onTransportSummary → tracker.record + status bar + server sync + copilotCredits]
```

### 5.4 Streaming Engine (`transports/engine.ts`)

Single engine, four adapters. Handles: HTTP 400 recoverable retry (`analyzeHttp400ForRetry`), transient 5xx backoff, request/idle timeouts, cancellation, usage summary + context-window report + usage DataParts. **No gzip** (OpenCode proxy returns 500 on `Content-Encoding: gzip`).

Extractors: `OpenAiResponseExtractor` (chat-completions + normalized Responses/Google) and `AnthropicResponseExtractor` (Messages SSE event types), sharing `BaseResponseExtractor` (reasoning accounting + think-tag filter + loop suppression).

### 5.5 Vision Proxy (`provider/visionProxy.ts`)

For a text-only model receiving images (`hasImageInput && !actuallySupportsVision`):

```mermaid
flowchart LR
    A[image detected on text-only model] --> B{visionProxyModelId set?}
    B -- no --> C[strip images + placeholder note]
    B -- yes --> D[resolve vision model via vscode.lm.selectChatModels<br/>exact id → vendor:id → name substring; non-agent only]
    D --> E{describeWholeConversation?}
    E -- yes --> F[ONE sendRequest over all messages → combined description<br/>stored under every image hash]
    E -- no --> G[per-message: cache-hit? → reuse<br/>miss → sendRequest for that message only]
    F --> H[replace image_url parts with text description]
    G --> H
    H --> I[cache per image via SHA-256 hash<br/>visionProxyCache.ts, FIFO cap 200]
```

**Image description cache** (`src/visionProxyCache.ts`): key = SHA-256 of the image's base64 bytes; a combined multi-image description is stored under every hash; FIFO eviction at 200 entries. Once described, later turns never re-call the vision model.

### 5.6 Context-Window Hook (`contextWindowHook.ts` + `bridge`)

Not a plain API hook — it **monkey-patches Copilot Chat internals** to inject per-request usage metadata (prompt/completion tokens + output buffer) into VS Code's own request tracking, so the context-window indicator is accurate:

- `initializeContextWindowHook()` (lazy-loaded via `contextWindowHookBridge.ts`):
  1. **Capture**: temporarily patches `Map.prototype.set` and creates a probe `ChatParticipant` to find Copilot's internal progress proxy object (`$handleProgressChunk`), then restores the Map.
  2. **Patch**: replaces `$handleProgressChunk` with a wrapper that injects `{ kind: "usage", promptTokens, completionTokens, outputBuffer }` chunks, and rewires `Set.prototype.add/delete` to track in-flight request IDs (`extRequest` entries) for request↔local-ID correlation.
  3. **Route**: maps VS Code request IDs ↔ the provider's local `x-opencode-request` IDs via `AsyncLocalStorage`; `reportUsageToContextWindowForRequest()` / `setContextWindowOutputBufferForRequest()` / `reportProgressWithContextWindowRequest()` are called from `transports/engine.ts` and the provider.
- `disposeContextWindowHook()` restores every patched method. If capture fails (Copilot internals changed), it **silently no-ops** — never crashes.

### 5.7 Usage Accounting — Three Sources, One Summary

`GoUsageTracker.getSummary()` merges three independent sources (see `src/usage/`):

| Source                        | Module                      | What it provides                                                                                                                                              | Authority                                      |
| ----------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| **Server meters**             | `goUsageSync.ts`            | Account-wide `rolling` / `weekly` / `monthly` percent + resetsAt from `GET /zen/go/v1/usage` (60s TTL); no nominal limit is inferred from a hardcoded tier    | Session/Weekly/Monthly meters                  |
| **CLI SQLite history**        | `history.ts`                | Reads `~/.local/share/opencode/opencode.db` (`node:sqlite` first, then `sqlite3` binary incl. Android SDK; 3s memoization); per-message cost/tokens/cwd/model | Today / Yesterday / Codebase rows              |
| **Extension-tracked entries** | `tracker.ts` + `pricing.ts` | `record()` per Go request → `UsageLogEntry` (upstream `opencode.allowance` first; `estimateCost` + resolved metadata fallback)                                | Fallback when CLI DB absent; per-session costs |

**Per-profile accounting** (`usageProfile.ts`): profiles keyed by fingerprint (first 8 + last 8 chars of the API key); each profile owns namespaced globalState storage; manual spent targets (with monthly billing anchor) become baselines. The singleton legacy tracker migrates into profiles once. Server meters always overlay the local summary and never report "no data" when a snapshot exists.

---

## 6. Shared Libraries & Utilities

Reuse these before writing new logic (all under `src/` root unless noted):

| Lib                            | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Import from          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `config.ts`                    | **All** tunables: URLs, timeouts, limits, storage keys, setting keys, defaults. Dependency-free.                                                                                                                                                                                                                                                                                                                                                                          | anywhere             |
| `utils.ts`                     | `isRecord`, `firstString`, `getErrorMessage`, `formatUsd`, `formatTokenCount`, `formatCount`, `formatRelativeTime`, `escapeHtml`, `sleep*`, `sliceCodePointSafe`, `replaceLoneSurrogates`, `stringifyJsonPayload`                                                                                                                                                                                                                                                         | anywhere             |
| `errors.ts`                    | `OpenCodeRequestError` taxonomy + `buildOpenCodeRequestError` (rate-limit / Router.Unavailable hints)                                                                                                                                                                                                                                                                                                                                                                     | all request paths    |
| `retry.ts`                     | `analyzeHttp400ForRetry`, `isTransientServerError`, transient-5xx constants                                                                                                                                                                                                                                                                                                                                                                                               | engine + fetch       |
| `chatParts.ts`                 | `createUsageDataParts`, reasoning marker parts                                                                                                                                                                                                                                                                                                                                                                                                                            | engine / extractors  |
| `tokenEstimate.ts`             | `estimateTokenCount`, `estimatePromptTokenCount`, `estimateMessageTokenCount` — base64 image data is stripped and charged a bounded per-image estimate (#287)                                                                                                                                                                                                                                                                                                             | provider             |
| `imageNormalizer.ts`           | normalize image data-URLs to provider-safe dims/encoding                                                                                                                                                                                                                                                                                                                                                                                                                  | messages + vision    |
| `openCodeAuth.ts`              | `buildOpenCodeGatewayAuthHeaders` (Bearer / x-api-key / x-goog-api-key)                                                                                                                                                                                                                                                                                                                                                                                                   | provider             |
| `apiKeyResolution.ts`          | `resolveResponseApiKey` cold-start fallback                                                                                                                                                                                                                                                                                                                                                                                                                               | provider             |
| `providerEnablement.ts`        | `providerEnabledSetting()` — reads root config (never section-scoped)                                                                                                                                                                                                                                                                                                                                                                                                     | extension + commands |
| `reasoningHistory.ts`          | `thinkingTextFromValue`, `shouldEchoThinkingHistory` (family-gated echo), `isMiniMaxModel` + `inlineThinkingForHistory` (MiniMax replays thinking inline as `<think>` in `content` — see `docs/features/19-20261020-minimax-interleaved-thinking-replay.md`)                                                                                                                                                                                                              | messages             |
| `toolCallAccumulator.ts`       | `ToolCallAccumulator` (flush only on `tool_calls` finish reason; `argumentsDone` delta REPLACES pending arguments — done-event repair, #244). Also owns the exclusive-selector guard: `deriveToolSelectorSpecs()` recognises a tool by its "exactly one addressing form" description (name only as legacy fallback) and collects non-`required` STRING properties that declare non-empty evidence; `normalizeToolSelectorInput()` drops empty (`""`) selector values only | extractors           |
| `contextWindowHook*.ts`        | context-window usage injection — **monkey-patches** Copilot's internal `$handleProgressChunk` + `Set.prototype`; bridge = lazy-load seam; silent no-op if capture fails                                                                                                                                                                                                                                                                                                   | engine/provider      |
| `toolLoopGuard.ts`             | pure loop breakers: `detectBeamToolLoop()` (Beam tool calls) + `detectMuseRepetitionLoop()` (Muse repeated answers, #284) — both feed the tool-free recovery turn                                                                                                                                                                                                                                                                                                         | provider             |
| `openCodeConsoleCredential.ts` | read-only CLI credential reader + `parseCredentialRows()` for the Console sign-in command (#286); never logs the key                                                                                                                                                                                                                                                                                                                                                      | commands             |
| `visionProxyCache.ts`          | SHA-256 image-hash → vision-proxy description cache (FIFO, cap 200)                                                                                                                                                                                                                                                                                                                                                                                                       | provider             |
| `runtimeDiagnostics.ts`        | `runtimeDiagnosticsLines()` — version/host/platform/integrity lines for the Diagnostics command                                                                                                                                                                                                                                                                                                                                                                           | provider             |
| `request/headers.ts`           | `buildOpenCodeRequestHeaders` (sticky session/request id)                                                                                                                                                                                                                                                                                                                                                                                                                 | provider             |
| `request/builders.ts`          | public barrel for body builders per endpoint                                                                                                                                                                                                                                                                                                                                                                                                                              | provider             |
| `request/shared.ts`            | `messagesHaveImages`, `withDeferredToolImageMessages` (#233), `stripImageData` / `countImageDataParts` shared by byte and token accounting (#287) — pure, no `vscode` import                                                                                                                                                                                                                                                                                              | provider             |

---

## 7. Cross-Cutting Concerns & Anti-Regression Contracts

### Security

- **API keys only** via BYOK `options.configuration.apiKey` → SecretStorage mirror (`opencodego.apiKey` / `opencodezen.apiKey`). Never logged, never hardcoded, never in error messages.
- Keys only ever sent as an auth header (`Authorization` / `x-api-key` / `x-goog-api-key`).
- Console sign-in reads the CLI credential store only after explicit user consent, stores the key in SecretStorage, and never logs its value (#286).
- `reasoningContentByToolCallId` capped at 500 (per-call reasoning echo).

### Resilience

- **Live metadata may fail** → `bundledModelMetadataSnapshot()` + `fallbackModels` + persisted model-list cache (TTL 1h). Extension must keep working offline.
- Model-list fetch: 3 retries, 15s timeout, transient-error classification, cached snapshot over bundled; 401 = stored key rejected → actionable hint, single attempt (issue #269).
- Chat request: 400 body-patch retry + transient 5xx backoff (2 retries), 10-min request timeout, 2-min stream idle timeout.
- Server usage sync: 60s TTL, fails back to SQLite→tracked estimates.

### Anti-regression checklist (new vendor/model)

1. Add ONE row to `core/registry.ts` (+ optional thinking class in `src/thinking/`).
2. Add metadata fallback in `models/metadata.ts` snapshot — **never remove the fallback**.
3. If a new wire format: add an adapter in `transports/` implementing the `StreamRequestOptions` contract; add a `request/builders.ts` entry.
4. Do **not** touch `extension.ts` for any of the above (wiring only).
5. Errors use `errors.ts` taxonomy (`OpenCodeRequestError`).
6. Verify: `npm run compile` pass + test ≥1 real model family of the touched transport.

### Known hot spots (next refactor candidates)

| File                                              | LoC | Note                                                                                                                                                                           |
| ------------------------------------------------- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ~~`src/usage/dashboard.ts`~~ (resolved)           | —   | Split into `dashboard.ts` barrel + `dashboard/` modules (`webview`, `webviewData`, `webviewHtml`, `state`, `statusBar`, `targetEditor`, `tooltip`)                             |
| ~~`src/provider/OpenCodeProvider.ts`~~ (resolved) | —   | Class now 532 lines: request prep → `chatPrep.ts`, model info → `modelInfo.ts`, list fetch → `modelList.ts`, dialogs → `providerDialogs.ts`, transport log → `transportLog.ts` |
| ~~`src/usage/tracker.ts`~~ (resolved)             | —   | Class shell 585 lines; types/windows/summary extracted to `trackerTypes.ts` / `trackerWindows.ts` / `trackerSummary.ts`                                                        |
| `src/models/metadata.ts`                          | 523 | Snapshot normalization + limits helpers (static tables extracted to `modelTables.ts`)                                                                                          |
| `src/transports/extractors.ts`                    | 556 | Two extractor classes in one file — candidate: 1 file per extractor                                                                                                            |
| `src/contextWindowHook.ts`                        | 485 | Monkey-patches Copilot internals (`$handleProgressChunk` + `Set.prototype`) — high-risk to change (silent no-op on failure)                                                    |
| `src/core/routing.ts`                             | 441 | Mixes routing + Responses/Google normalizers — candidate: move normalizers to `transports/`                                                                                    |

> The full `ModelTransport` port interface (one adapter file per transport implementing a common `stream()` contract) remains **future work** per `02-20260809-provider-adapter-architecture.md` — the current adapters are thin wrappers over the shared `engine.ts`.

---

## 8. Tests, Tooling & CI

### Unit tests (`src/test/` — 53 files, 710 cases)

Pure/domain modules get co-located tests. **Harness:** Node's built-in `node --test` runner via `scripts/run-unit-tests.ts`, which collects the compiled `out/test/*.test.js` files; tests import from compiled `out/` modules with explicit `.js` extensions (Node16/ESM-style) and use `node:test` + `node:assert/strict`. Tests never need a live model — they cover the deterministic parts (message conversion, chunk parsing, token estimation, routing). Per-file case counts (710 total, measured 2026-12-11 with `npm test`; each file re-run in isolation with `node --test`, sums to 710):

| Test file                              | Cases |
| -------------------------------------- | ----- |
| `agentProvider.test.ts`                | 1     |
| `agentsWindowAdvisory.test.ts`         | 2     |
| `apiKeyResolution.test.ts`             | 3     |
| `autocomplete.test.ts`                 | 23    |
| `autocompleteUsage.test.ts`            | 9     |
| `cacheMonitor.test.ts`                 | 20    |
| `chatParts.test.ts`                    | 3     |
| `cli2HistoryReader.test.ts`            | 4     |
| `config.test.ts`                       | 17    |
| `deferredToolImages.test.ts`           | 3     |
| `deprecatedFilter.test.ts`             | 8     |
| `engine.test.ts`                       | 6     |
| `errors.test.ts`                       | 10    |
| `extractors.test.ts`                   | 27    |
| `goUsageSync.test.ts`                  | 10    |
| `goUsageTracker.test.ts`               | 36    |
| `goUsageTrackerWindows.test.ts`        | 17    |
| `google-function-response.test.ts`     | 3     |
| `google-thought-signature.test.ts`     | 11    |
| `google-tool-schema.test.ts`           | 16    |
| `headers.test.ts`                      | 2     |
| `historyTrim-notice.test.ts`           | 4     |
| `imageNormalizer.test.ts`              | 5     |
| `issue216-217-regression.test.ts`      | 4     |
| `issue244-followup-regression.test.ts` | 6     |
| `messages.test.ts`                     | 20    |
| `metadata.test.ts`                     | 32    |
| `modelCapabilities.test.ts`            | 4     |
| `modelInfo.test.ts`                    | 2     |
| `modelLimits.test.ts`                  | 5     |
| `modelList401Hint.test.ts`             | 2     |
| `modelNames.test.ts`                   | 3     |
| `openCodeConsoleCredential.test.ts`    | 4     |
| `openai-request.test.ts`               | 21    |
| `providerEnablement.test.ts`           | 3     |
| `reasoningHistory.test.ts`             | 12    |
| `registry.test.ts`                     | 17    |
| `resolveRawModelId.test.ts`            | 3     |
| `responsesRequest.test.ts`             | 18    |
| `retry.test.ts`                        | 42    |
| `routing.test.ts`                      | 18    |
| `schema.test.ts`                       | 10    |
| `session-header.test.ts`               | 4     |
| `sse.test.ts`                          | 9     |
| `thinkTags.test.ts`                    | 13    |
| `thinking.test.ts`                     | 95    |
| `tokenEstimate.test.ts`                | 3     |
| `tokensPerSecond.test.ts`              | 8     |
| `toolCallAccumulator.test.ts`          | 43    |
| `toolLoopGuard.test.ts`                | 6     |
| `usageProfile.test.ts`                 | 9     |
| `utils.test.ts`                        | 35    |
| `visionProxy.test.ts`                  | 19    |

### Scripts (`scripts/`)

| Script                           | Purpose                                                                                                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lint.ts` / `format.ts`          | Unified runners — Markdown (markdownlint-cli2 with `.markdownlint-cli2.json`) + Prettier + shellcheck + `tsc -p tsconfig.check.json`; `lint` ends with a Tests step |
| `staged-lint.ts`                 | Pre-commit gate: lints staged files **plus their direct import dependents** (real import graph) so a module change can't leave type-aware errors in consumers       |
| `run-unit-tests.ts`              | Runs the unit-test suite                                                                                                                                            |
| `test-retry-e2e.ts`              | Mock-server E2E for the retry/backoff path                                                                                                                          |
| `validate-models.ts`             | Validates model metadata against the live registry                                                                                                                  |
| `verify-estimate-token-count.ts` | Verifies the token estimator against production logic                                                                                                               |
| `probe-completion-latency.ts`    | Measures inline-completion engine latency live                                                                                                                      |
| `gitignore.ts`                   | Generates/updates `.gitignore`                                                                                                                                      |

### CI (`.github/workflows/ci.yml`)

On push/PR to `main`/`develop`, Node 20: `npm ci` → `compile` → `lint` (with `shellcheck` installed via apt into the runner temp) → `format:check` → `test` → `package` (VSIX dry-run) → upload VSIX artifact (14-day retention).

### Assets (`media/`)

`opencodego.png` / `opencodego.svg` — the extension icon.

### Toolchain

- **TS config:** `tsconfig.json` (strict, `module: Node16`, `target: ES2022`, `lib: [ES2022, DOM]`, `esModuleInterop`, `skipLibCheck`, `types: [node]`, includes `src/` only), `tsconfig.check.json` (`noEmit`, extends the build config, covers `src/` **+ `scripts/`** for the type-aware lint step), and `scripts/tsconfig.json` (`noEmit`, extends root, `rootDir: ..`, types `node`) for the script files.
- **ESLint** (`eslint.config.ts`, ESLint 10 flat config): `typescript-eslint` `strict` + `strictTypeChecked` (type-aware bug-catchers) — the pure-`stylistic` layer is deliberately off (prettier owns formatting). Plus `eslint-plugin-yml` and `eslint-plugin-jsonc`. Zero tolerance (`--max-warnings 0`).
- **Pre-commit gate** (`.husky/pre-commit`): resolves `npx` from nvm if PATH is stripped, then runs `scripts/staged-lint.ts` + `lint-staged` — check-mode only, never rewrites at commit time.
- **Proposed-API `.d.ts`:** `src/vscode.proposed.chatProvider.d.ts` (v6) and `src/vscode.proposed.languageModelThinkingPart.d.ts` (v1) are module augmentations of `declare module "vscode"` — no `enabledApiProposals` entry needed (activated via the `onLanguageModelChatProvider:*` activation events).
- **Runtime dependency:** only `@silvia-odwyer/photon-node` (image resizing for `imageNormalizer.ts`); everything else is dev tooling.

---

## 9. Version & Contribution Surface

- **Version:** `0.8.4` · **Engine:** `vscode ^1.125.0` · **Entry:** `./out/extension.js`
- **Activation:** `onStartupFinished`, `onLanguageModelChatProvider:opencodego`, `onLanguageModelChatProvider:opencodezen`
- **Contribution points:** `commands` (19), `configuration` (46 keys), `languageModelChatProviders` (4 vendors: `opencodego`, `opencodezen`, `opencodego-agent`, `opencodezen-agent`)
- **4 providers:** Go (paid) + Zen (free default) + agent-host variants mirroring each base vendor
- **Endpoints:** `https://opencode.ai/zen/{go/,}v1/{models,chat/completions,messages,responses}` + `https://opencode.ai/inference/go/v1/models` (Go Gemini route, see `googleModelsUrl`) + `https://opencode.ai/zen/go/v1/usage` (server meters) + `https://models.dev/api.json` (metadata)

---

## 10. References

- `docs/architecture/01-20260514-open-code-provider-architecture.md` — provider/BYOK/usage history
- `docs/architecture/02-20260809-provider-adapter-architecture.md` — adapter architecture + migration plan
- `docs/features/16-20260813-usage-dashboard-realtime.md` — usage dashboard living reference
- `docs/features/17-20260814-data-driven-model-registry.md` — data-driven registry (user-maintained)
- `docs/issues/67-20260814-pr155-split-god-files-review-merge.md` — god-file split PR review (user-maintained)
- `docs/issues/` — issue-by-issue history (streaming, routing, thinking, usage, security)
- `CHANGELOG.md` — release notes (current release `[0.8.4]`; `[Unreleased]` holds the next batch)
