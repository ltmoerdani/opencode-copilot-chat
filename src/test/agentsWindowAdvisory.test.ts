import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

let mod: typeof import("../commands/agentsWindow.js");

type AdvisoryGlobals = { __opencodeUtilityDefault?: string };
const advisoryGlobals = globalThis as unknown as AdvisoryGlobals;

const vscodeMockPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "vscode-mock-agentswindow-")), "index.js");
fs.writeFileSync(
  vscodeMockPath,
  `"use strict";
const noop = async () => undefined;
module.exports = {
  version: "1.149.1",
  ConfigurationTarget: { Global: 1 },
  workspace: {
    getConfiguration() {
      return {
        get: (key, fallback) =>
          key === "byokUtilityModelDefault" ? globalThis.__opencodeUtilityDefault ?? fallback : fallback,
      };
    },
  },
  window: { showInformationMessage: noop, showWarningMessage: noop },
  commands: { executeCommand: noop },
};`,
  "utf-8",
);

type ResolveFilename = (request: string, parent: unknown, ...args: unknown[]) => string;
const moduleResolver = Module as unknown as { _resolveFilename: ResolveFilename };
const originalResolveFilename = moduleResolver._resolveFilename;
moduleResolver._resolveFilename = function (request: string, parent: unknown, ...args: unknown[]): string {
  if (request === "vscode") return vscodeMockPath;
  return originalResolveFilename.call(this, request, parent, ...args);
};

before(async () => {
  mod = await import("../commands/agentsWindow.js");
});

beforeEach(() => {
  advisoryGlobals.__opencodeUtilityDefault = undefined;
});

describe("utilityTasksFollowSessionModel", () => {
  it("flags the mainAgent setting, which makes utility tasks follow the session model", () => {
    advisoryGlobals.__opencodeUtilityDefault = "mainAgent";
    assert.equal(mod.utilityTasksFollowSessionModel(), true);
  });

  it("stays quiet for the copilot route and for an unset setting", () => {
    advisoryGlobals.__opencodeUtilityDefault = "copilot";
    assert.equal(mod.utilityTasksFollowSessionModel(), false);
    advisoryGlobals.__opencodeUtilityDefault = undefined;
    assert.equal(mod.utilityTasksFollowSessionModel(), false);
  });
});
