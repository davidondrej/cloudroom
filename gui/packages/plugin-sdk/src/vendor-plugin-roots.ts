import type { ExperimentalNativeRootsResolveAnswer } from "./native-roots-contract.js";
import { resolveClaudeCodePluginRoots } from "./vendor-roots/claude-registry.js";
import { walkVendorPluginRoots } from "./vendor-roots/plugin-walk.js";

type ResolvedRoot = NonNullable<
  ExperimentalNativeRootsResolveAnswer["skills"]
>[number];

type ResolvedRootOrigin = "user" | "project";

export interface ExperimentalVendorPluginRoots {
  skills: ResolvedRoot[];
  commands: ResolvedRoot[];
}

export interface ExperimentalVendorPlugin {
  rootPath: string;
  name: string;
  origin: ResolvedRootOrigin;
  skills?: string | readonly string[];
  commands?: string | readonly string[];
}

export interface ExperimentalVendorPluginRootsArgs {
  plugins: readonly ExperimentalVendorPlugin[];
  layout: "claude" | "grok";
}

export interface ExperimentalClaudePluginRootsArgs {
  cwd: string | null;
  homeDir: string;
  env: Readonly<Record<string, string | undefined>>;
}

export interface ExperimentalClaudePluginRoots extends ExperimentalVendorPluginRoots {
  claudeDir: string;
}

export async function experimental_resolveVendorPluginRoots(
  args: ExperimentalVendorPluginRootsArgs,
): Promise<ExperimentalVendorPluginRoots> {
  return walkVendorPluginRoots(args);
}

export async function experimental_resolveClaudePluginRoots(
  args: ExperimentalClaudePluginRootsArgs,
): Promise<ExperimentalClaudePluginRoots> {
  return resolveClaudeCodePluginRoots(args);
}
