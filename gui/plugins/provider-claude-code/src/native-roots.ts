import path from "node:path";
import type { PluginProviderDeclaration } from "@cloudroom/plugin-sdk";
import {
  experimental_filterResolvedNativeRoots,
  experimental_resolveClaudePluginRoots,
  type ExperimentalClaudePluginRoots,
  type ExperimentalClaudePluginRootsArgs,
  type ExperimentalVendorPluginRoots,
} from "@cloudroom/plugin-sdk/host";

const PLUGIN_MANIFEST_SKIP = ".claude-plugin/plugin.json";

export const CLAUDE_NATIVE_ROOTS_DECLARATION: Pick<
  PluginProviderDeclaration,
  | "experimental_nativeSkillRoots"
  | "experimental_nativeCommandRoots"
  | "experimental_resolvesNativeRoots"
> = {
  experimental_nativeCommandRoots: {
    project: [".claude/commands"],
  },
  experimental_nativeSkillRoots: {
    project: [
      {
        ancestors: true,
        path: ".claude/skills",
        skipIfManifest: PLUGIN_MANIFEST_SKIP,
      },
    ],
    user: [{ path: ".claude/skills", skipIfManifest: PLUGIN_MANIFEST_SKIP }],
  },
  experimental_resolvesNativeRoots: true,
};

type NativeRootEntry = ExperimentalVendorPluginRoots["skills"][number];

function prependRoot(
  primary: NativeRootEntry,
  existing: readonly NativeRootEntry[],
): NativeRootEntry[] {
  return [primary, ...existing.filter((item) => item.path !== primary.path)];
}

export function filterClaudeNativeRoots(
  plugins: ExperimentalClaudePluginRoots,
  warn: (message: string) => void,
): ExperimentalVendorPluginRoots {
  const skills = prependRoot(
    {
      origin: "user",
      path: path.join(plugins.claudeDir, "skills"),
      shape: "skills",
      skipIfManifest: PLUGIN_MANIFEST_SKIP,
    },
    plugins.skills,
  );
  const commands = prependRoot(
    {
      origin: "user",
      path: path.join(plugins.claudeDir, "commands"),
      shape: "commands",
    },
    plugins.commands,
  );

  return experimental_filterResolvedNativeRoots({ commands, skills }, { warn })
    .answer;
}

export async function resolveClaudeNativeRoots(
  args: ExperimentalClaudePluginRootsArgs,
): Promise<ExperimentalVendorPluginRoots> {
  const resolved = await experimental_resolveClaudePluginRoots(args);
  return filterClaudeNativeRoots(resolved, console.warn);
}
