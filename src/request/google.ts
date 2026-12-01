/**
 * Google (Gemini) request body builder.
 *
 * Builds the Google generateContent wire payload (Gemini models on the Zen and
 * Go gateways).
 *
 * CONTRACT: pure functions only — `vscode` is used as a TYPE and for the
 * `LanguageModelChatToolMode` enum value only; no extension-host side effects.
 */
import * as vscode from "vscode";
import { joinedTextContent } from "../responsesRequest";
import { thinkingProviderFor } from "../thinking";
import type { ResolvedModelMetadata } from "../models/metadata";
import { parseToolInput } from "../toolCallAccumulator";
import { sanitizeToolSchema } from "./schema";
import { messagesHaveImages } from "./shared";
import type { ModelLimits } from "../models/modelLimits";
import type { ApiMessage, ApiSettings } from "./types";

export function buildGoogleGenerateContentBody(
  modelId: string,
  messages: ApiMessage[],
  options: vscode.ProvideLanguageModelChatResponseOptions,
  settings: ApiSettings,
  metadata: ResolvedModelMetadata,
  limits: ModelLimits,
): Record<string, unknown> {
  const tools = mapGoogleTools(options.tools);
  // Google-native thinking: the Gemini strategy returns a `thinkingConfig`
  // fragment that belongs INSIDE `generationConfig` (unlike the flat
  // OpenAI/Anthropic shapes).
  const thinkingPayload = thinkingProviderFor(modelId, metadata).buildPayload(settings.thinking, {
    hasImageInput: messagesHaveImages(messages),
    endpoint: "google",
  });

  return {
    contents: googleContentsFromMessages(messages),
    generationConfig: {
      maxOutputTokens: limits.maxOutputTokens,
      // Only send temperature if the model supports it (not deprecated)
      ...(metadata.temperature !== false ? { temperature: settings.temperature } : {}),
      ...thinkingPayload,
    },
    ...(tools.length ? { tools: [{ functionDeclarations: tools }], toolConfig: googleToolConfig(options.toolMode) } : {}),
  };
}

function mapGoogleTools(tools: readonly vscode.LanguageModelChatTool[] | undefined): Record<string, unknown>[] {
  const sorted = [...(tools ?? [])].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return sorted.map((tool) => ({
    name: tool.name,
    description: tool.description,
    // Target "google": `parameters` is a typed `Schema` proto, so JSON-Schema
    // keywords it does not declare (additionalProperties, oneOf, allOf, const,
    // non-string enum) must not be forwarded — see the contract in ./schema.ts.
    parameters: sanitizeToolSchema(tool.inputSchema, "google"),
  }));
}

function googleToolConfig(mode: vscode.LanguageModelChatToolMode): Record<string, unknown> {
  return {
    functionCallingConfig: {
      mode: mode === vscode.LanguageModelChatToolMode.Required ? "ANY" : "AUTO",
    },
  };
}

function googleContentsFromMessages(messages: ApiMessage[]): Record<string, unknown>[] {
  const toolNamesById = new Map<string, string>();
  const contents: Record<string, unknown>[] = [];

  for (const message of messages) {
    if (message.role === "user") {
      const parts = googleUserParts(message.content);
      if (parts.length) {
        contents.push({ role: "user", parts });
      }
      continue;
    }

    if (message.role === "assistant") {
      const parts: Record<string, unknown>[] = [];
      if (typeof message.reasoning_content === "string" && message.reasoning_content.trim()) {
        parts.push({ text: message.reasoning_content, thought: true });
      }
      const text = joinedTextContent(message.content);
      if (text) {
        parts.push({ text });
      }
      for (const toolCall of message.tool_calls ?? []) {
        const args = parseToolInput(toolCall.function.arguments);
        parts.push({ functionCall: { name: toolCall.function.name, args } });
        toolNamesById.set(toolCall.id, toolCall.function.name);
      }
      // Gemini 3+ rejects a follow-up turn with MISSING_THOUGHT_SIGNATURE when
      // the opaque signature from the previous response is not replayed. The
      // gateway returns it on a trailing empty-text part; replay the same part
      // shape so the reasoning state stays valid across turns and tool loops.
      for (const signature of message.thought_signatures ?? []) {
        parts.push({ text: "", thoughtSignature: signature });
      }
      if (parts.length) {
        contents.push({ role: "model", parts });
      }
      continue;
    }

    // After the user/model continues above, role is narrowed to "tool".
    if (message.tool_call_id) {
      const name = toolNamesById.get(message.tool_call_id) ?? "tool";
      const response = googleFunctionResponseContent(message.content, name);
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: response,
          },
        ],
      });
    }
  }

  return contents;
}

function googleUserParts(content: ApiMessage["content"]): Record<string, unknown>[] {
  if (typeof content === "string") {
    return content ? [{ text: content }] : [];
  }

  if (!Array.isArray(content)) {
    return [];
  }

  return content.flatMap((part): Record<string, unknown>[] => {
    if (part.type === "text" && typeof part.text === "string") {
      return [{ text: part.text }];
    }

    if (part.type === "image_url" && part.image_url?.url) {
      const inlineData = dataUrlToInlineData(part.image_url.url);
      return inlineData ? [{ inlineData }] : [];
    }

    return [];
  });
}

function dataUrlToInlineData(url: string): { mimeType: string; data: string } | undefined {
  const match = /^data:(.+?);base64,(.+)$/i.exec(url);
  if (!match) {
    return undefined;
  }
  return {
    mimeType: match[1],
    data: match[2],
  };
}

// RULES (Gemini generateContent FunctionResponse): `name` and `response`
// are required; `response` is an arbitrary JSON object chosen by the caller.
// There is NO top-level `content` field — strict validators reject it (#283).
// Multimodal tool results put their text in `response` and their media in the
// optional top-level `parts` array (FunctionResponsePart), never inside
// `response`. This shape is what the official API reference documents.
function googleFunctionResponseContent(
  content: ApiMessage["content"],
  name: string,
): { name: string; response: Record<string, unknown>; parts?: Record<string, unknown>[] } {
  if (typeof content === "string") {
    return { name, response: { content } };
  }

  if (!Array.isArray(content)) {
    // ApiMessage content is `string | null | OpenAiContentPart[]`; after the
    // string and array checks above, this branch only sees null.
    return { name, response: { content: JSON.stringify("") } };
  }

  const text = joinedTextContent(content, "\n");
  const hasImage = content.some((part) => part.type === "image_url" && part.image_url?.url);
  if (!hasImage) {
    return { name, response: { content: text } };
  }

  const parts: Record<string, unknown>[] = [];
  if (text) {
    parts.push({ text });
  }
  for (const part of content) {
    if (part.type === "image_url" && part.image_url?.url) {
      const inlineData = dataUrlToInlineData(part.image_url.url);
      if (inlineData) {
        parts.push({ inlineData });
      }
    }
  }

  return { name, response: { content: text }, parts };
}
