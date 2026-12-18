import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pluginCliCall } from "@cloudroom/domain/plugin-cli";
import { PLUGIN_CLI_OUTPUT_MAX_BYTES } from "@cloudroom/plugin-sdk";
import type { PluginCliCommandInfo } from "./plugin-api.js";

export interface PluginCliContribution {
  pluginId: string;
  name: string;
  summary: string;
  commands: PluginCliCommandInfo[];
  rendersHelp: boolean;
}

const GENERATED_SKILL_DIR_NAME = "plugin-commands";

export function generatedSkillsRootPath(dataDir: string): string {
  return join(dataDir, "skills-generated");
}

export function pluginCommandsSkillDir(dataDir: string): string {
  return join(generatedSkillsRootPath(dataDir), GENERATED_SKILL_DIR_NAME);
}

function rewriteCommandUsage(
  usage: string,
  commandName: string,
  invocation: string,
): string {
  for (const prefix of [`room-cli ${commandName}`, `bb ${commandName}`]) {
    if (usage === prefix || usage.startsWith(`${prefix} `)) {
      return `${invocation}${usage.slice(prefix.length)}`;
    }
  }
  return usage;
}

function formatContributionSection(entry: PluginCliContribution): string {
  const invocation = pluginCliCall(entry.pluginId, entry.name);
  const block = [
    `## ${invocation} — ${entry.summary}`,
    "",
    `Contributed by plugin \`${entry.pluginId}\`. Run \`${invocation} --help\` for details.`,
    `\`room-cli plugin run ${entry.pluginId} <args...>\` is always available.`,
  ];

  if (entry.commands.length > 0) {
    block.push("");
    for (const sub of entry.commands) {
      const normalized = rewriteCommandUsage(sub.usage, entry.name, invocation);
      block.push(`- \`${normalized}\` — ${sub.summary}`);
    }
  }
  return block.join("\n");
}

function buildSkillDocument(
  contributions: readonly PluginCliContribution[],
): string {
  return [
    "---",
    `name: ${GENERATED_SKILL_DIR_NAME}`,
    "description: Discover CLI commands contributed by installed Cloudroom plugins and their invocation paths.",
    "disable-model-invocation: true",
    "---",
    "",
    "# Plugin Commands",
    "",
    "Installed Cloudroom plugins contribute commands; core-name collisions use the explicit plugin-id form while others use a top-level `room-cli` subcommand.",
    `Combined stdout and stderr is capped at ${PLUGIN_CLI_OUTPUT_MAX_BYTES} UTF-8 bytes. Above-limit`,
    "results fail atomically as `plugin_cli_output_too_large` and are never clipped;",
    "use pagination or file/streaming commands for large results.",
    "",
    ...contributions.map(formatContributionSection),
    "",
  ].join("\n");
}

export async function syncPluginCommandsSkill(
  dataDir: string,
  contributions: readonly PluginCliContribution[],
): Promise<void> {
  const targetDir = pluginCommandsSkillDir(dataDir);
  if (contributions.length === 0) {
    await rm(targetDir, { recursive: true, force: true });
    return;
  }
  await mkdir(targetDir, { recursive: true });
  await writeFile(
    join(targetDir, "SKILL.md"),
    buildSkillDocument(contributions),
    "utf8",
  );
}
