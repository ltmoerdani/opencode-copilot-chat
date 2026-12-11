**Status:** 🟢 Active — mitigation shipped, host-side fallback still open upstream
**Topic:** provider / models / usage / vscode
**Updated:** 2026-12-11
**Tags:** #provider #models #usage #vscode #byok #agents-window
**Supersedes:** -
**GitHub Issue:** [ltmoerdani/opencode-copilot-chat#292](https://github.com/ltmoerdani/opencode-copilot-chat/issues/292)
**Related:** docs [132 — stable-model-id-alias](132-20261204-issue293-stable-model-id-alias.md) · docs [11 — vision-proxy](../features/11-20260715-vision-proxy.md)

# Issue #292 — OpenCode quota consumed while a GitHub Copilot model is selected

## Overview

- Report (v0.8.3, VS Code 1.149): after switching a chat from an OpenCode model to a GitHub Copilot model, OpenCode quota keeps being consumed while Copilot credits stay at 0%.
- Verdict: **NOVEL as a report, not a regression.** No commit between 0.8.2 (`3166952`) and 0.8.3 (`cf83ae2`) touches `src/usage/*`, model registration or provider resolution (`git log 3166952..HEAD -- src/usage` is empty). PR #294 (`84e6ec9`, bare model IDs) merged 2026-12-11, eight days _after_ the report.
- The extension never receives a request for a Copilot model: VS Code routes by `metadata.vendor` (`languageModels.ts` `sendChatRequest`), and the provider only sees its own `opencodego…` identifiers. The OpenCode usage therefore comes from requests the **host itself** decided to run on an OpenCode model.

## Evidence

### Reporter's screenshots (OCR)

- Chat header: `Claude Haiku 5.5 (OpenCode Go / opencodego:deepseek-v4.1-flash::session-2026-05-21-b)`.
- Response details: `Model OpenCode Go / opencodego:deepseek-v4.1-flash::session-2026-05-21-b`, `Input tokens 11.7M`, `Output tokens 25K`.
- Copilot account page: `Créditos 0% usado`, while the Go allowance bar reads `1% | 61% | 36%`.
- Picker screenshot lists `Claude Haiku 5.5` twice (plain Copilot row + a `Máximo-1M` row), i.e. two providers exposing the same family name.

### Host-side model resolution (VS Code 1.149.1, verified in the shipped bundle)

```js
// out/vs/workbench/workbench.desktop.main.js
_defaultModel(e){
  return this._declaredDefaultModel(e)
      ?? e.find(t => !U$(t.metadata))          // first NON-BYOK model
      ?? (this.isAwaitingRememberedModel() ? void 0 : e[0]);   // else first model
}
// initialize(): if (resolution.kind === "pending") applyModel(_defaultModel(pool), "firstAvailable")
// U$(m) = m.isBYOK === true || m.byokModelIdentifier !== undefined
```

Observations from this machine's VS Code logs (`~/Library/Application Support/Code/logs`):

```text
[ChatModelSelection] event=compatibility-check … currentModel="opencodego/OpenCode Go/…:iceman-contributor-free::session-2026-05-21-b"
                     sessionType="agent-host-claude" willReset=true
[AgentHost] Dropping foreign model identifier 'opencodego/OpenCode Go/…' for session type 'agent-host-claude';
            falling back to default model.

[ChatModelSelection] event=initialize … rememberedModel="agent-host-copilotcli:opencodego/…:deepseek-v4.1-flash::…"
                     availableModels="agent-host-copilotcli:auto" resultModel="agent-host-copilotcli:auto"
                     resultReason="firstAvailable"
```

`resultReason="firstAvailable"` is the documented fallback: when the remembered/selected model is not resolvable in the session type's pool, the host applies its default — the first non-BYOK model, or `pool[0]` when the pool only contains BYOK models. That is the exact model shown in the reporter's response details.

### Utility tasks also follow the session model

VS Code core sends requests with `requestInitiator = "core"` (`extensionHostProcess.js`: `requestInitiator: n ? De.toKey(n) : "core"`). With `chat.byokUtilityModelDefault = "mainAgent"` the agent host resolves utility work (chat titles, summaries, intent detection) to `selection.id` — the session model:

```js
// agentHostMain.js
_resolveModelSourceRoute(i){ … switch(this._byokUtilityModelDefault()){
  case "none": throw new ed("notConfigured");
  case "mainAgent": return { kind:"modelSource", agent:i.agent, modelId:i.selection.id, … };
  case "copilot": return } }
```

Local logs contain **3,254 `initiator=core` requests** served by this provider, mostly `reasoningEffort: "low"` — utility work, not user turns. Official docs agree: _"The model you select for a chat or agent session does not control these utility tasks."_

### What the extension contributes

- `src/commands/agentsWindow.ts` writes `chat.agentHost.byokModels.enabled = true` globally (default: `opencodego.agentsWindow` + `autoEnableAgentsWindow` on) so BYOK models enter agent-host session pools — the pool the `firstAvailable` fallback draws from.
- `src/provider/modelInfo.ts` registers agent variants with `targetChatSessionType: "copilotcli"`; that session type requires custom models, so a Copilot pick inside it is dropped by the host and replaced by a default from the pool.
- Neither path sends a Copilot model to the OpenCode gateway; both make OpenCode the model the host keeps using.

## Ruled out (with evidence)

| Suspect                            | Finding                                                                                                                                                                                         |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contextWindowHook` monkey-patch   | Touches only usage token counts; `initializeContextWindowHookBridge` is never called (`grep` → 2 hits, both definitions). No model/provider/billing code (`grep fetch\|modelId\|provider` → 0). |
| Vision proxy                       | Only runs when the user configured a proxy model, and filters `selectChatModels` by vendor.                                                                                                     |
| Usage tracker / status bar         | Only records summaries from this provider's own responses (`tracker.ts:152` gates on `"go"`).                                                                                                   |
| Bare-ID collision (PR #294)        | Merged after the report; 0.8.3 still registers `vendor:model::revision`.                                                                                                                        |
| "Provider classification" in 1.149 | Not in the 1.147–1.149 release notes; 1.149 shipped Model Routers.                                                                                                                              |

## Mitigation shipped in the extension

1. `Opencode: Model Picker Diagnostics` now starts with a **model routing** section reporting `chat.agentHost.byokModels.enabled`, `chat.byokUtilityModelDefault` and `opencodego.agentsWindow`, plus a warning when the combination can bill OpenCode while a Copilot model is selected (`src/commands/diagnostics.ts`).
2. The notification shown when the extension flips the agent-host BYOK bridge now explains the `"mainAgent"` consequence (`src/commands/agentsWindow.ts`).

Neither change alters routing; both make the state discoverable instead of silent.

## User-side remedies

1. `"chat.byokUtilityModelDefault": "copilot"` — utility tasks stop following the session model.
2. `"chat.agentHost.byokModels.enabled": false` (or run `OpenCode: Clean Up Agents Window Core Settings`) — OpenCode models leave the agent-host pool, so the `firstAvailable` fallback cannot pick them.
3. Do not use an OpenCode model as the model of an agent (`copilotcli`) session; a Copilot pick inside that session type is dropped by the host.

## Verification

- `npm run compile` clean; `node --test out/test/agentsWindowAdvisory.test.js` → 2/2 pass (mainAgent flagged, `copilot`/unset not).
- Diagnostics section is read-only and reuses the existing `opencodego.modelPickerDiagnostics` command.

## Open upstream work

The fallback itself is host-side and outside this extension: microsoft/vscode#349375 (agent host keeps running the previous model), #343117 (first turn routed to the wrong provider), #353101 (host checks the wrong model before history loads). A report referencing this document and the `firstAvailable` log line is still to be filed.
