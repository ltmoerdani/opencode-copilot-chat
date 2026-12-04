import Module from "node:module";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import assert from "node:assert/strict";
import { describe, it, before } from "node:test";

// Install vscode mock before any extension imports (same pattern as deprecatedFilter.test.ts).
const vscodeMockPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "vscode-mock-raw-id-")), "index.js");
fs.mkdirSync(path.dirname(vscodeMockPath), { recursive: true });
fs.writeFileSync(
  vscodeMockPath,
  `"use strict";\nmodule.exports = { workspace: { getConfiguration: () => ({ get: () => undefined }) } };`,
  "utf-8",
);
const originalResolveFilename = (Module as unknown as { _resolveFilename: (req: string, parent: unknown, ...args: unknown[]) => string })
  ._resolveFilename;
(Module as unknown as { _resolveFilename: (req: string, parent: unknown, ...args: unknown[]) => string })._resolveFilename = function (
  req: string,
  parent: unknown,
  ...args: unknown[]
): string {
  return req === "vscode" ? vscodeMockPath : originalResolveFilename.call(this, req, parent, ...args);
};

let resolveRawModelId: typeof import("../provider/settings.js").resolveRawModelId;
let GO_VENDOR: string;
let AGENT_GO_VENDOR: string;

before(async () => {
  ({ resolveRawModelId } = await import("../provider/settings.js"));
  ({ GO_VENDOR, AGENT_GO_VENDOR } = await import("../providerTypes.js"));
});

describe("resolveRawModelId", () => {
  it("prefers the carried rawModelId over the ID string", () => {
    assert.equal(resolveRawModelId({ rawModelId: "muse-spark-1.3", id: "stale-id" }), "muse-spark-1.3");
  });

  it("strips vendor prefix and revision suffix from legacy IDs", () => {
    assert.equal(resolveRawModelId({ id: `${GO_VENDOR}:kimi-k3::session-2026-05-21-b` }), "kimi-k3");
    assert.equal(resolveRawModelId({ id: `${AGENT_GO_VENDOR}:kimi-k3::agent-host` }), "kimi-k3");
  });

  it("passes bare IDs through unchanged", () => {
    assert.equal(resolveRawModelId({ id: "kimi-k3" }), "kimi-k3");
  });
});
