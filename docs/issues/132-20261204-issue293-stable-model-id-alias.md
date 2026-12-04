**Status:** ✅ Solved — implemented + verified
**Topic:** models / provider / vscode
**Updated:** 2026-12-04
**Tags:** #models #provider #vscode #byok
**GitHub Issue:** [ltmoerdani/opencode-copilot-chat#293](https://github.com/ltmoerdani/opencode-copilot-chat/issues/293)
**Related:** docs [105 — metadata-cache-revision](105-20260923-issue231-metadata-cache-revision.md) · docs [02 — context-size-correction](02-20260516-context-size-correction.md) · docs [28 — pr42-pr43-duplicate-agent-host-model-fix](28-20260615-pr42-pr43-duplicate-agent-host-model-fix.md) · docs [06 — agents-window-model-visibility](../features/06-20260614-agents-window-model-visibility.md)

# Issue #293 — Stable Model ID Alias for Model Routers

## TL;DR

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
Request paths resolve via the carried `rawModelId` (`resolveRawModelId()` prefers it, and only parses the ID string for cached selections predating `rawModelId`).
Freshness invalidation stays on `version` (`1.2.0-${MODEL_METADATA_REVISION}-…`), never on the ID.
A prototyped three-entry alias (`vendor:model` + hidden revisioned + bare) was removed as dead code once the bare ID became the only registered shape.

## Files Changed

| File                                              | Change                                                                                 |
| ------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `src/models/metadata.ts`                          | Removed `toEffectiveModelId`, unused revision import, dead re-export                   |
| `src/provider/modelInfo.ts`                       | Bare general ID, `::agent-host` agent ID, single map write, `map` instead of `flatMap` |
| `src/provider/settings.ts`                        | `resolveRawModelId()` prefers `rawModelId`; removed `resolveVendorFromId()`            |
| `src/provider/chatPrep.ts`, `OpenCodeProvider.ts` | Use `resolveRawModelId(model)`                                                         |
| `src/provider/visionProxy.ts`                     | Uses `m.vendor` directly instead of parsing the ID                                     |
| `src/test/resolveRawModelId.test.ts`              | New: rawModelId preferred, legacy prefix/suffix stripped, bare passthrough             |

## Verification

- `npm run lint` (7-check gate) passes, including the 3 new `resolveRawModelId` cases.

## History — why the revisioned ID existed

This change reverses the ID direction of commit `42159e0` (2026-05-16, direct commit), but it is not a plain revert — the premise changed.

| When                   | Change                                                                                                                                                                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `42159e0` (2026-05-16) | `id: modelId` → `id: vendor:model::revision`, plus revision in `family`/`version`, to bust a stale picker showing "2M" for ~262K models (doc `02` §Symptom 5 / Fix 5; `family` was a dummy and `version` a fixed `"1.0.0"`, so VS Code saw re-registrations as the same model) |
| PR #39 (2026-06-14)    | Added `::agent-host` second registration for the Agents window (commit `d596820`, doc `06`)                                                                                                                                                                                    |
| PR #42 (2026-06-15)    | Gated the `::agent-host` duplicate behind `showInAgentsWindow` (doc `28`)                                                                                                                                                                                                      |
| PR #43 (2026-06-15)    | Moved agent variants to separate vendors (merge `f0e9e99`, doc `28`)                                                                                                                                                                                                           |

VS Code defines `id` as the unique identifier and `version` as the opaque value consumed by `LanguageModelChatSelector.version`.
Freshness therefore has a dedicated channel (`version`, still bumped per revision), and churning `id` for it is pure cost.
This task restores the pre-`42159e0` bare ID while keeping the `version`-based invalidation `42159e0` introduced.

## Unavoidable cost — old sessions cannot resume

Changing a registered ID permanently breaks resume of sessions that persisted the old ID.
This is host-side validation, not an extension bug: on resume, the host looks the persisted `vendor/label/old-id` string up in the current registry and fails construction before any request is sent (`Previously registered provider model '…' is no longer registered`).
The Copilot SDK E2E suite asserts this hard error for unregistered IDs, and `github/app#6318` shows the same terminal failure from stale routing.

Two forms exist, and only one is fixable by waiting:

- Transient race (`microsoft/vscode#351588`): resume within ~40s of a cold start fails because BYOK models are not wired yet; retrying after `Wired N BYOK model(s)` succeeds.
- Permanent rename (this task): the old `vendor:model::revision` ID is retired by design, so retrying never helps; re-select the model (bare ID) or update the pinned `model:` entry.

Concretely: old chats fail once until re-picked; `chatLanguageModels.json` keys written against the old ID are orphaned (one-time reset, same trade-off as issue #131); router pins must drop the `vendor:` prefix and `::revision` suffix.
Keeping every historical revision as a hidden alias would avoid the one-time breakage but accumulate one alias, map entry, and test per model per revision forever — the prototype proved that cost, so the trade-off is one explicit breakage for a permanently stable ID.
