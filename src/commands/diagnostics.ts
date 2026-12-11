import * as vscode from "vscode";
import {
  AGENT_HOST_BYOK_ENABLED_SETTING,
  BYOK_UTILITY_MODEL_DEFAULT_SETTING,
  BYOK_UTILITY_MODEL_MAIN_AGENT,
  CHAT_CONFIG_SECTION,
  CONFIG_SECTION,
  SETTING_AGENTS_WINDOW,
} from "../config";
import { AGENT_GO_VENDOR, AGENT_ZEN_VENDOR, GO_VENDOR, ZEN_VENDOR } from "../providerTypes";

/**
 * Explain the two VS Code core settings that can keep billing a BYOK provider
 * after the user picks a GitHub Copilot model (issue #292).
 *
 * CONTRACT: read-only. Never mutates the settings it reports — the cleanup
 * path is `OpenCode: Clean Up Agents Window Core Settings`.
 */
function modelRoutingSection(): string[] {
  const agentHostCfg = vscode.workspace.getConfiguration("chat.agentHost");
  const byokBridge = agentHostCfg.get<boolean>(AGENT_HOST_BYOK_ENABLED_SETTING, false);
  const utilityDefault =
    vscode.workspace.getConfiguration(CHAT_CONFIG_SECTION).get<string>(BYOK_UTILITY_MODEL_DEFAULT_SETTING) ?? "(unset)";
  const agentsWindow = vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>(SETTING_AGENTS_WINDOW, true);
  const utilityFollowsSession = utilityDefault === BYOK_UTILITY_MODEL_MAIN_AGENT;
  return [
    "## model routing (issue #292)",
    "",
    `- \`chat.agentHost.byokModels.enabled\`: \`${String(byokBridge)}\``,
    `- \`chat.byokUtilityModelDefault\`: \`${utilityDefault}\``,
    `- \`${CONFIG_SECTION}.agentsWindow\`: \`${String(agentsWindow)}\``,
    "",
    byokBridge && utilityFollowsSession
      ? "> Warning: utility tasks (chat titles, summaries, intent detection) follow the session model, so an OpenCode model can keep consuming OpenCode quota while a GitHub Copilot model is selected in chat."
      : utilityFollowsSession
        ? "> Utility tasks follow the session model. They only reach OpenCode while an OpenCode model is the session model."
        : "> Utility tasks use the Copilot utility model, not the session model.",
    "",
  ];
}

/** Dump every visible model + configuration schema into a Markdown doc. */
export async function showModelPickerDiagnostics(): Promise<void> {
  const vendors: string[] = [GO_VENDOR, ZEN_VENDOR, "copilot"];
  if (vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>(SETTING_AGENTS_WINDOW, true)) {
    vendors.splice(2, 0, AGENT_GO_VENDOR, AGENT_ZEN_VENDOR);
  }
  const sections: string[] = modelRoutingSection();

  for (const vendor of vendors) {
    let models: readonly vscode.LanguageModelChat[];
    try {
      models = await vscode.lm.selectChatModels({ vendor });
    } catch (error) {
      // One failing vendor (e.g. no Copilot models installed) must not abort
      // the whole diagnostics report.
      sections.push(`## vendor: ${vendor}`, "", `selection error: ${error instanceof Error ? error.message : String(error)}`, "");
      continue;
    }
    sections.push(`## vendor: ${vendor}`, "", `models: ${String(models.length)}`, "");
    for (const model of models) {
      const internalModel = model as unknown as { configurationSchema?: unknown; detail?: unknown };
      const schema = internalModel.configurationSchema;
      sections.push(
        `### ${model.name}`,
        "",
        `- id: \`${model.id}\``,
        `- family: \`${model.family}\``,
        `- version: \`${model.version}\``,
        `- vendor: \`${model.vendor}\``,
        `- detail: \`${typeof internalModel.detail === "string" ? internalModel.detail : ""}\``,
        `- schema:`,
        "```json",
        JSON.stringify(schema ?? null, null, 2),
        "```",
        "",
      );
    }
  }

  const doc = await vscode.workspace.openTextDocument({
    content: ["# OpenCode Model Picker Diagnostics", "", ...sections].join("\n"),
    language: "markdown",
  });
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
}
