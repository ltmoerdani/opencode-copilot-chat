import assert from "node:assert/strict";
import { describe, it, before } from "node:test";
import { installVscodeMock } from "./helpers/goUsageTestUtils.js";

installVscodeMock();

let resolveRawModelId: typeof import("../provider/settings.js").resolveRawModelId;

before(async () => {
  ({ resolveRawModelId } = await import("../provider/settings.js"));
});

describe("resolveRawModelId", () => {
  it("prefers the carried rawModelId over the ID string", () => {
    assert.equal(resolveRawModelId({ rawModelId: "muse-spark-1.3", id: "stale-id" }), "muse-spark-1.3");
  });

  it("returns retired IDs as-is so the lookup fails and the user re-selects", () => {
    assert.equal(resolveRawModelId({ id: "opencodego:kimi-k3::session-2026-05-21-b" }), "opencodego:kimi-k3::session-2026-05-21-b");
  });

  it("passes bare IDs through unchanged", () => {
    assert.equal(resolveRawModelId({ id: "kimi-k3" }), "kimi-k3");
  });
});
