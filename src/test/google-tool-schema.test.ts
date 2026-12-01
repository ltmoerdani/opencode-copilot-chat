import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

/*
 * Regression for the 2026-12-01 Zen report on `gemini-4-carbon`:
 *
 *   Invalid JSON payload received. Unknown name "additionalProperties" at
 *   'tools[0].function_declarations[4].parameters.properties[1].value'
 *   ... at 'tools[0].function_declarations[32].parameters.properties[1].value.items.one_of[0]'
 *
 * Gemini's `parameters` field is a typed `Schema` proto, so its JSON parser
 * rejects any JSON-Schema keyword the proto does not declare. The shared
 * sanitizer used by the OpenAI/Anthropic builders emitted `additionalProperties`,
 * `oneOf`, `allOf`, `const` and non-string `enum` — all of which are legal for
 * those APIs but unknown to the Gemini proto.
 *
 * These tests lock BOTH directions:
 *   - target "google": unknown keywords are pruned from the wire payload.
 *   - target "generic": the previous behaviour is byte-identical (no regression
 *     for OpenAI / Responses / Anthropic).
 */

const vscodeMockPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "vscode-mock-google-schema-")), "index.js");
fs.writeFileSync(
  vscodeMockPath,
  `"use strict";
class LanguageModelChatToolMode { static Required = "required"; }
module.exports = { LanguageModelChatToolMode };
`,
  "utf-8",
);

type ResolveFilename = (request: string, parent: unknown, ...args: unknown[]) => string;
const moduleResolver = Module as unknown as { _resolveFilename: ResolveFilename };
const originalResolveFilename = moduleResolver._resolveFilename;
moduleResolver._resolveFilename = function (request: string, parent: unknown, ...args: unknown[]): string {
  if (request === "vscode") {
    return vscodeMockPath;
  }
  return originalResolveFilename.call(this, request, parent, ...args);
};

let buildGoogleGenerateContentBody: typeof import("../request/google.js").buildGoogleGenerateContentBody;
let sanitizeToolSchema: typeof import("../request/schema.js").sanitizeToolSchema;

const settings = {
  temperature: 0.2,
  thinking: {},
  maxOutputTokensOverride: 0,
  maxInputTokensOverride: 0,
  debugReasoning: false,
  requestTimeoutMs: 0,
  streamIdleTimeoutMs: 0,
  stripThinkTags: "auto",
} as unknown as import("../request/types.js").ApiSettings;
const metadata = {} as unknown as import("../models/metadata.js").ResolvedModelMetadata;
const limits = { maxOutputTokens: 4096 } as unknown as import("../models/modelLimits.js").ModelLimits;

before(async () => {
  ({ buildGoogleGenerateContentBody } = await import("../request/google.js"));
  ({ sanitizeToolSchema } = await import("../request/schema.js"));
});

interface Declaration {
  name: string;
  parameters: Record<string, unknown>;
}

/** Build the wire declarations for a single tool and return its `parameters`. */
function googleParameters(inputSchema: unknown): Record<string, unknown> {
  const options = {
    tools: [{ name: "probe", description: "probe tool", inputSchema }],
  } as unknown as import("vscode").ProvideLanguageModelChatResponseOptions;
  const body = buildGoogleGenerateContentBody("gemini-4-carbon", [], options, settings, metadata, limits);
  const tools = body.tools as Array<{ functionDeclarations: Declaration[] }>;
  const declaration = tools[0].functionDeclarations[0];
  assert.ok(declaration, "expected one function declaration");
  return declaration.parameters;
}

describe("google tool schema — unknown proto fields", () => {
  it("drops a nested additionalProperties object (reported path)", () => {
    const parameters = googleParameters({
      type: "object",
      properties: {
        name: { type: "string" },
        options: { type: "object", additionalProperties: { type: "string" } },
      },
      required: ["name"],
    });

    const nested = (parameters.properties as Record<string, Record<string, unknown>>).options;
    assert.equal("additionalProperties" in nested, false);
    assert.equal(nested.type, "object");
    assert.equal("additionalProperties" in parameters, false);
  });

  it("drops additionalProperties inside array items (reported path)", () => {
    const parameters = googleParameters({
      type: "object",
      properties: {
        name: { type: "string" },
        rows: { type: "array", items: { type: "object", additionalProperties: { type: "number" } } },
      },
    });

    const item = (parameters.properties as Record<string, Record<string, unknown>>).rows.items as Record<string, unknown>;
    assert.equal("additionalProperties" in item, false);
  });

  it("drops a boolean additionalProperties", () => {
    const parameters = googleParameters({
      type: "object",
      properties: { settings: { type: "object", additionalProperties: false } },
    });

    const nested = (parameters.properties as Record<string, Record<string, unknown>>).settings;
    assert.equal("additionalProperties" in nested, false);
  });

  it("maps oneOf onto anyOf and never emits one_Of", () => {
    const parameters = googleParameters({
      type: "object",
      properties: {
        target: {
          oneOf: [
            { type: "object", properties: { file: { type: "string" } } },
            { type: "object", properties: { url: { type: "string" } } },
          ],
        },
      },
    });

    const nested = (parameters.properties as Record<string, Record<string, unknown>>).target;
    assert.equal("oneOf" in nested, false);
    assert.ok(Array.isArray(nested.anyOf), "oneOf should be re-emitted as anyOf");
    assert.equal((nested.anyOf as unknown[]).length, 2);
  });

  it("drops allOf", () => {
    const parameters = googleParameters({
      type: "object",
      properties: { combo: { allOf: [{ type: "string" }, { maxLength: 10 }] } },
    });

    const nested = (parameters.properties as Record<string, Record<string, unknown>>).combo;
    assert.equal("allOf" in nested, false);
  });

  it("drops const and keeps string enums", () => {
    const parameters = googleParameters({
      type: "object",
      properties: {
        fixed: { type: "string", const: "always" },
        mode: { type: "string", enum: ["on", "off"] },
      },
    });

    const properties = parameters.properties as Record<string, Record<string, unknown>>;
    assert.equal("const" in properties.fixed, false);
    assert.deepEqual(properties.mode.enum, ["on", "off"]);
  });

  it("drops a non-string enum instead of failing the request", () => {
    const parameters = googleParameters({
      type: "object",
      properties: { level: { type: "integer", enum: [1, 2, 3] } },
    });

    const nested = (parameters.properties as Record<string, Record<string, unknown>>).level;
    assert.equal("enum" in nested, false);
    assert.equal(nested.type, "integer");
  });

  it("keeps keywords the Gemini proto does declare", () => {
    const parameters = googleParameters({
      type: "object",
      properties: {
        text: { type: "string", description: "free text", pattern: "^[a-z]+$", minLength: 1, maxLength: 20 },
        count: { type: "integer", minimum: 1, maximum: 9 },
        tags: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 5 },
      },
      required: ["text"],
    });

    assert.deepEqual(parameters.required, ["text"]);
    const properties = parameters.properties as Record<string, Record<string, unknown>>;
    assert.equal(properties.text.minLength, 1);
    assert.equal(properties.count.minimum, 1);
    assert.equal(properties.tags.minItems, 1);
  });
});

describe("generic target — unchanged wire shape", () => {
  it("still emits additionalProperties, oneOf and const for OpenAI/Anthropic", () => {
    const result = sanitizeToolSchema({
      type: "object",
      properties: {
        options: { type: "object", additionalProperties: { type: "string" } },
        target: { oneOf: [{ type: "string" }] },
        fixed: { type: "string", const: "always" },
      },
    }) as { properties: Record<string, Record<string, unknown>> };

    assert.deepEqual(result.properties.options.additionalProperties, { type: "string" });
    assert.deepEqual(result.properties.target.oneOf, [{ type: "string" }]);
    assert.equal(result.properties.fixed.const, "always");
  });

  it("keeps a non-string enum for the generic target", () => {
    const result = sanitizeToolSchema({
      type: "object",
      properties: { level: { type: "integer", enum: [1, 2, 3] } },
    }) as { properties: Record<string, Record<string, unknown>> };

    assert.deepEqual(result.properties.level.enum, [1, 2, 3]);
  });
});

describe("google tool schema — type union, casing, items and nullable", () => {
  it("flattens a single-type union into type + nullable (proto type is singular)", () => {
    const parameters = googleParameters({
      type: "object",
      properties: { note: { type: ["string", "null"] } },
    });

    const nested = (parameters.properties as Record<string, Record<string, unknown>>).note;
    assert.equal(nested.type, "string");
    assert.equal(nested.nullable, true);
    assert.equal(Array.isArray(nested.type), false, "type must not be an array");
  });

  it("turns a multi-type union into anyOf plus nullable", () => {
    const parameters = googleParameters({
      type: "object",
      properties: { value: { type: ["string", "number", "null"] } },
    });

    const nested = (parameters.properties as Record<string, Record<string, unknown>>).value;
    assert.equal(nested.nullable, true);
    assert.deepEqual(nested.anyOf, [{ type: "string" }, { type: "number" }]);
    assert.equal("type" in nested, false);
  });

  it("never emits a null-only type", () => {
    const parameters = googleParameters({
      type: "object",
      properties: { nothing: { type: ["null"] } },
    });

    const nested = (parameters.properties as Record<string, Record<string, unknown>>).nothing;
    assert.equal("type" in nested, false);
    assert.equal(nested.nullable, true);
  });

  it("collapses a {type: null} anyOf branch into nullable on the parent", () => {
    const parameters = googleParameters({
      type: "object",
      properties: { maybe: { anyOf: [{ type: "null" }, { type: "string" }] } },
    });

    const nested = (parameters.properties as Record<string, Record<string, unknown>>).maybe;
    assert.equal(nested.nullable, true);
    assert.deepEqual(nested.anyOf, [{ type: "string" }]);
  });

  it("keeps only the first schema of a legacy tuple items array", () => {
    const parameters = googleParameters({
      type: "object",
      properties: { pair: { type: "array", items: [{ type: "string" }, { type: "number" }] } } as Record<string, unknown>,
    });

    const items = (parameters.properties as Record<string, Record<string, unknown>>).pair.items as Record<string, unknown>;
    assert.equal(Array.isArray(items), false);
    assert.equal(items.type, "string");
  });

  it("infers a type for a node that only declares properties or items", () => {
    const parameters = googleParameters({
      type: "object",
      properties: {
        noTypeObject: { properties: { inner: { type: "string" } } },
        noTypeArray: { items: { type: "string" } },
        noTypeEnum: { enum: ["a", "b"] },
      },
    });

    const properties = parameters.properties as Record<string, Record<string, unknown>>;
    assert.equal(properties.noTypeObject.type, "object");
    assert.equal(properties.noTypeArray.type, "array");
    assert.equal(properties.noTypeEnum.type, "string");
  });
});
