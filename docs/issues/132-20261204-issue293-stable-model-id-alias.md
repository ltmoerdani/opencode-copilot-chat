**Status:** ✅ Solved — implemented + verified
**Topic:** models / provider / vscode
**Updated:** 2026-12-11
**Tags:** #models #provider #vscode #byok
**Supersedes:** -
**GitHub Issue:** [ltmoerdani/opencode-copilot-chat#293](https://github.com/ltmoerdani/opencode-copilot-chat/issues/293)
**Related:** docs [105 — metadata-cache-revision](105-20260923-issue231-metadata-cache-revision.md) · docs [02 — context-size-correction](02-20260516-context-size-correction.md) · docs [28 — pr42-pr43-duplicate-agent-host-model-fix](28-20260615-pr42-pr43-duplicate-agent-host-model-fix.md) · docs [06 — agents-window-model-visibility](../features/06-20260614-agents-window-model-visibility.md)

# Issue #293 — Stable Model ID Alias for Model Routers

## Overview

- Router configs pin a literal `model:` ID, so the registered ID must stay stable across metadata revisions.
- General models now register the bare `modelId`; freshness invalidation moved to the `version` field.
- This is a one-time breaking change: old sessions and pins referencing `vendor:model::revision` must be re-selected once.

## Problem

`toEffectiveModelId()` built the registered ID as `vendor:modelId::revision`.
Every `MODEL_METADATA_REVISION` bump therefore orphaned router `model:` pins and agent configs.
VS Code matches routers by literal ID, so the pinned entry silently lost its target after each bump.

## Fix

Each general model registers a single entry with `id: modelId` (e.g. `muse-spark-1.3-contributor`).
The agent-host variant registers `id: ${modelId}::agent-host` with `targetChatSessionType: "copilotcli"`.
Request paths resolve via the carried `rawModelId` (`resolveRawModelId()` prefers it and returns the ID string as-is otherwise; retired IDs fail lookup so the user re-selects once).
Freshness invalidation stays on `version` (`1.2.0-${MODEL_METADATA_REVISION}-…`), never on the ID.
A prototyped three-entry alias (`vendor:model` + hidden revisioned + bare) was removed as dead code once the bare ID became the only registered shape.

The vision proxy persists the vendor next to the bare ID and filters `selectChatModels` by it, so same-ID models on Go and Zen resolve to the picked provider.
Legacy `vendor:model::revision` proxy values are not migrated and fail lookup, so the user re-selects once.

## Files Changed

| File                                              | Change                                                                                 |
| ------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `src/models/metadata.ts`                          | Removed `toEffectiveModelId`, unused revision import, dead re-export                   |
| `src/provider/modelInfo.ts`                       | Bare general ID, `::agent-host` agent ID, single map write, `map` instead of `flatMap` |
| `src/provider/settings.ts`                        | `resolveRawModelId()` prefers `rawModelId`; removed `resolveVendorFromId()`            |
| `src/provider/chatPrep.ts`, `OpenCodeProvider.ts` | Use `resolveRawModelId(model)`                                                         |
| `src/provider/visionProxy.ts`                     | Persists vendor, filters lookup by vendor, no legacy migration                         |
| `src/config.ts`                                   | New `VISION_PROXY_MODEL_VENDOR_KEY`                                                    |
| `src/test/resolveRawModelId.test.ts`              | New: rawModelId preferred, retired IDs fail lookup                                     |
| `src/test/visionProxy.test.ts`                    | New: proxy selection read cases                                                        |
| `src/test/modelInfo.test.ts`                      | New: pins general `id === modelId` and agent `id === modelId::agent-host`              |
| `src/test/helpers/goUsageTestUtils.ts`            | Adds `workspace.getConfiguration` mock for new tests                                   |

## Verification

- `npm run lint` (7-check gate) passes; `npm test` 707/707 pass including `resolveRawModelId`, `readVisionProxySelection`, and `provideModelChatInformation` shape cases.

## History — why the revisioned ID existed

Reverses `42159e0` (2026-05-16) which changed `id: modelId` → `vendor:model::revision` to bust a stale picker (doc `02` §Symptom 5; `family` was a dummy, `version` was fixed `"1.0.0"`). Later PRs added `::agent-host` for the Agents window (`#39`), gated it (`#42`), and split agent vendors (`#43`).

VS Code defines `id` as the unique identifier and `version` as the opaque `LanguageModelChatSelector.version` lookup. Freshness has a dedicated channel (`version`, still bumped per revision), so churning `id` is pure cost. This task restores the bare ID while keeping the `version`-based invalidation `42159e0` introduced.

### Why version-alone suffices now

- `42159e0` made `version` dynamic (`1.2.0-${revision}-${ctx}-${out}`), so limit/revision changes invalidate even with a stable `id` (before, `version: "1.0.0"` left `id` churn as the only bust mechanism).
- `edfd071` (2026-08-14) already removed the revision from `family` with no regression, and doc `105` / `f14a93c` (2026-09-23) verified `version` alone refreshed the picker (262K → 1M/384K for `deepseek-v4.1-flash`).

## Unavoidable cost — old sessions cannot resume

Changing a registered ID breaks resume of sessions that persisted the old ID. This is host-side validation (`Previously registered provider model '…' is no longer registered`), not an extension bug.

- Transient race (`microsoft/vscode#351588`): retry after `Wired N BYOK model(s)` succeeds.
- Permanent rename (this task): retry never helps; re-select the bare ID or update the pinned `model:` entry.

Old chats fail once until re-picked; `chatLanguageModels.json` keys are orphaned (same trade-off as #131); router pins must drop `::revision` but keep `vendor/` (`opencodego/kimi-k3`, not bare `kimi-k3`) — the bare ID is now published twice, so a vendor-less pin is ambiguous. Keeping every historical revision as a hidden alias would avoid the breakage but accumulate one alias per model per revision forever, so the trade-off is one explicit breakage for a permanently stable ID.
