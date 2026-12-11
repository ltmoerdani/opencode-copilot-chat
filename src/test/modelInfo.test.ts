import assert from "node:assert/strict";
import { describe, it, before } from "node:test";
import { createMockContext, installVscodeMock } from "./helpers/goUsageTestUtils.js";

installVscodeMock();

let provideModelChatInformation: typeof import("../provider/modelInfo.js").provideModelChatInformation;
let PROVIDERS: typeof import("../provider/definitions.js").PROVIDERS;
let ZEN_VENDOR: string;
let AGENT_ZEN_VENDOR: string;
let setExtensionContext: typeof import("../usage/dashboard/state.js").setExtensionContext;
let setUsageLogChannel: typeof import("../usage/dashboard/state.js").setUsageLogChannel;

before(async () => {
  ({ provideModelChatInformation } = await import("../provider/modelInfo.js"));
  ({ PROVIDERS } = await import("../provider/definitions.js"));
  ({ ZEN_VENDOR, AGENT_ZEN_VENDOR } = await import("../providerTypes.js"));
  ({ setExtensionContext, setUsageLogChannel } = await import("../usage/dashboard/state.js"));
});

function makeDeps(definition: unknown) {
  const apiKeysByModelId = new Map<string, string>();
  const context = {
    ...createMockContext(),
    secrets: { get: () => Promise.resolve("test-key"), store: () => Promise.resolve(undefined) },
  };
  return {
    deps: {
      context,
      baseVendor: (definition as { baseVendor?: string }).baseVendor ?? ZEN_VENDOR,
      definition,
      log: () => undefined,
      hasByokGroupConfigured: () => false,
      markByokGroupConfigured: () => Promise.resolve(undefined),
      fetchModels: () => Promise.resolve(["kimi-k3"]),
      getMetadataSnapshot: () => Promise.resolve({ fetchedAt: Date.now(), providers: { opencodego: undefined, opencodezen: {} } }),
      resolveModelMetadata: () => ({
        contextWindow: 1000,
        maxOutputTokens: 100,
        supportsVision: false,
        supportsAudio: false,
        supportsVideo: false,
        supportsPdf: false,
        reasoning: false,
        source: "fallback",
      }),
      apiKeysByModelId,
    },
    apiKeysByModelId,
  };
}

describe("provideModelChatInformation registered shape", () => {
  it("registers a general model under the bare id", async () => {
    const { deps, apiKeysByModelId } = makeDeps((PROVIDERS as unknown as Record<string, unknown>)[ZEN_VENDOR]);
    setExtensionContext(deps.context as never);
    setUsageLogChannel({ appendLine: () => undefined } as never);
    const models = await provideModelChatInformation(deps as never, { silent: true }, { isCancellationRequested: false } as never);
    assert.equal(models.length, 1);
    assert.equal(models[0].id, "kimi-k3");
    assert.equal(models[0].rawModelId, "kimi-k3");
    assert.equal(models[0].targetChatSessionType, undefined);
    assert.equal(apiKeysByModelId.get("kimi-k3"), "test-key");
  });

  it("registers an agent variant under id::agent-host with copilotcli target", async () => {
    const { deps, apiKeysByModelId } = makeDeps((PROVIDERS as unknown as Record<string, unknown>)[AGENT_ZEN_VENDOR]);
    setExtensionContext(deps.context as never);
    setUsageLogChannel({ appendLine: () => undefined } as never);
    const models = await provideModelChatInformation(deps as never, { silent: true }, { isCancellationRequested: false } as never);
    assert.equal(models.length, 1);
    assert.equal(models[0].id, "kimi-k3::agent-host");
    assert.equal(models[0].rawModelId, "kimi-k3");
    assert.equal(models[0].targetChatSessionType, "copilotcli");
    assert.equal(apiKeysByModelId.get("kimi-k3::agent-host"), "test-key");
  });
});
