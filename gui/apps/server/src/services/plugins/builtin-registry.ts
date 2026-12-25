import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface BundledPluginDefinition {
  name: string;
  pluginId: string;
  autoInstall: boolean;
  defaultEnabled: boolean;
  alwaysEnabled?: boolean;
  official?: boolean;
  refuseMachineCli?: boolean;
  refuseMachineCliSubcommands?: readonly string[];
  refuseMachineRpcsExcept?: readonly string[];
  relayRefusedRpcs?: Readonly<Record<string, "machine" | "all">>;
  relayRefusedSettings?: Readonly<Record<string, "machine" | "all">>;
  /** Windows hid this plugin once and marked installed copies removed; on Windows, start restores them. */
  restoreOnWindows?: boolean;
}

export interface BundledPluginRegistration extends BundledPluginDefinition {
  rootDir: string;
}

interface ResolveBuiltinPluginRootPathArgs {
  moduleDir: string;
  name: string;
}

export const BUILTIN_PLUGINS_DIRECTORY_NAME = "builtin-plugins";

export const ALWAYS_ENABLED_PLUGIN_ERROR = "This built-in plugin is always on.";

/** The mode is on only while its plugin is: turning it on installs the plugin, and it goes off with the plugin
 *  (docs/scopes/streamer-mode.md). */
export const STREAMER_MODE_PLUGIN = "streamer-mode";

const REPO_PLUGINS_DIRECTORY_NAME = "plugins";

/**
 * Built-in plugins that changed id. On start, an install that still has the old
 * id is moved to the new one, with its on/off state and settings.
 */
export const RENAMED_BUILTIN_PLUGINS = [
  // No BB naming in the app (ADR 20261111-160828).
  {
    from: "bb-guide",
    to: "cloudroom-guide",
    settingKeys: { bbCli: "roomCli" },
  },
];

// Windows ships computer-use (browser control and desktop Cua); `restoreOnWindows` brings back copies it hid.
export const WINDOWS_HIDDEN_PLUGIN_NAMES: readonly string[] = [];

const builtinDefinitions: Omit<BundledPluginDefinition, "autoInstall">[] = [
  {
    name: "cloudroom-guide",
    pluginId: "cloudroom-guide",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "accounts",
    pluginId: "accounts",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "backup-login",
    pluginId: "backup-login",
    defaultEnabled: false,
    official: false,
  },
  {
    name: "ask-user-question",
    pluginId: "ask-user-question",
    defaultEnabled: false,
  },
  {
    name: "automations",
    pluginId: "automations",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "connect",
    pluginId: "connect",
    defaultEnabled: true,
    alwaysEnabled: true,
    refuseMachineCliSubcommands: ["sign-out-phones"],
    relayRefusedRpcs: {
      relayCredential: "all",
      revokeMachine: "all",
      remoteAccess: "all",
      macs: "machine",
      listSessions: "machine",
      revokeSession: "machine",
      signOutPhones: "machine",
      runSetupJob: "machine",
      setupJobStatus: "machine",
    } as const,
    relayRefusedSettings: {
      enabled: "all",
    } as const,
  },
  {
    name: "environment-project-checkout",
    pluginId: "environment-project-checkout",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "environment-git-worktree",
    pluginId: "environment-git-worktree",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "environment-personal-workspace",
    pluginId: "environment-personal-workspace",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "custom-instructions",
    pluginId: "custom-instructions",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  // RepoSync (docs/scopes/repo-sync.md): off until the user turns it on.
  {
    name: "repo-sync",
    pluginId: "repo-sync",
    defaultEnabled: false,
  },
  {
    name: "inline-vis",
    pluginId: "inline-vis",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "monaco-editor",
    pluginId: "monaco-editor",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "pdf-preview",
    pluginId: "pdf-preview",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "provider-codex",
    pluginId: "provider-codex",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "provider-claude-code",
    pluginId: "provider-claude-code",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "provider-pi",
    pluginId: "provider-pi",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  // On by default (David, 2026-12-15, ADR 20261215-211500, docs/scopes/cloudroom-agent.md).
  {
    name: "provider-cloudroom-agent",
    pluginId: "provider-cloudroom-agent",
    defaultEnabled: true,
  },
  // On by default (David, 2026-12-05, docs/scopes/uncensored.md); gated by paid/$10+ credits and one-time confirmation.
  {
    name: "provider-uncensored",
    pluginId: "provider-uncensored",
    defaultEnabled: true,
  },
  {
    name: "provider-usage",
    pluginId: "provider-usage",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "organization",
    pluginId: "organization",
    defaultEnabled: false,
  },
  // "Sites & files": off until the user turns it on (David, 2026-12-19, docs/scopes/hosting-offering.md).
  {
    name: "sites",
    pluginId: "sites",
    defaultEnabled: false,
  },
  // `/swarm` on every harness: on for everyone, and people can turn it off (docs/scopes/swarm.md).
  {
    name: "swarm",
    pluginId: "swarm",
    defaultEnabled: true,
  },
  // Shared projects (docs/scopes/shared-projects.md): on for everyone, so "Share project" is in every project's menu.
  {
    name: "shared-projects",
    pluginId: "shared-projects",
    defaultEnabled: true,
  },
  {
    name: "time-in-cloudroom",
    pluginId: "time-in-cloudroom",
    defaultEnabled: true,
  },
  {
    name: "wallpaper",
    pluginId: "wallpaper",
    defaultEnabled: true,
  },
  {
    name: "provider-acp",
    pluginId: "provider-acp",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "provider-a0lite",
    pluginId: "provider-a0lite",
    defaultEnabled: true,
  },
  {
    name: "computer-use",
    pluginId: "computer-use",
    defaultEnabled: true,
    alwaysEnabled: true,
    // Windows once hid it and marked installed copies removed (fd20d972d, #1453); upgraded installs kept that.
    restoreOnWindows: true,
  },
  {
    name: "gpu",
    pluginId: "gpu",
    defaultEnabled: true,
    alwaysEnabled: true,
    refuseMachineCliSubcommands: ["push", "pull"],
  },
  {
    name: "keep-awake",
    pluginId: "keep-awake",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "machine-ssh",
    pluginId: "machine-ssh",
    defaultEnabled: true,
  },
  {
    name: "provider-retry",
    pluginId: "provider-retry",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "auto-compact",
    pluginId: "auto-compact",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "internet-watch",
    pluginId: "internet-watch",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "push-notifications",
    pluginId: "push-notifications",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "secrets",
    pluginId: "secrets",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "drafts",
    pluginId: "drafts",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "snippets",
    pluginId: "snippets",
    defaultEnabled: true,
    relayRefusedRpcs: { view: "machine", run: "machine" },
    refuseMachineCli: true,
  },
  {
    name: "scheduled-send",
    pluginId: "scheduled-send",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "side-chat",
    pluginId: "side-chat",
    defaultEnabled: true,
    alwaysEnabled: true,
  },
  {
    name: "workflows",
    pluginId: "workflows",
    defaultEnabled: false,
  },
  // Off by default. A trial switches it on for 30% of current users, from the website (docs/scopes/director.md#trial).
  {
    name: "director",
    pluginId: "director",
    defaultEnabled: false,
    // Another computer can't read or steer this one's Director; the phone can (a session, not a machine).
    // Fail closed so no Director RPC can slip past remote-host isolation (#4434).
    refuseMachineRpcsExcept: [],
    refuseMachineCli: true,
  },
];

export const BUILTIN_PLUGINS = builtinDefinitions
  .filter((plugin) => !WINDOWS_HIDDEN_PLUGIN_NAMES.includes(plugin.name))
  .map((plugin): BundledPluginDefinition => ({
    ...plugin,
    autoInstall: true,
  }));

export const OFFICIAL_PLUGINS = [
  {
    name: "editor-3d",
    pluginId: "editor-3d",
    defaultEnabled: true,
  },
  {
    name: "github",
    pluginId: "github",
    defaultEnabled: true,
  },
  {
    name: "skill-cleanup",
    pluginId: "skill-cleanup",
    defaultEnabled: true,
  },
  {
    name: STREAMER_MODE_PLUGIN,
    pluginId: STREAMER_MODE_PLUGIN,
    defaultEnabled: true,
  },
  {
    name: "tasks",
    pluginId: "tasks",
    defaultEnabled: true,
  },
  {
    name: "theme-preview",
    pluginId: "theme-preview",
    defaultEnabled: true,
  },
  {
    name: "video-review",
    pluginId: "video-review",
    defaultEnabled: true,
  },
].map((plugin): BundledPluginDefinition => ({
  ...plugin,
  autoInstall: false,
}));

export const BUNDLED_PLUGINS: readonly BundledPluginDefinition[] = [
  ...BUILTIN_PLUGINS,
  ...OFFICIAL_PLUGINS,
];

export const OFFICIAL_BUILTIN_PLUGINS: readonly BundledPluginDefinition[] =
  BUILTIN_PLUGINS.filter((plugin) => plugin.official !== false);

export const OFFICIAL_BUNDLED_PLUGINS: readonly BundledPluginDefinition[] =
  BUNDLED_PLUGINS.filter((plugin) => plugin.official !== false);

/**
 * Bundled plugins the app used to ship. On start, an installed copy is marked
 * removed, so nothing loads or lists it. Its settings and data stay on disk.
 * Add a name here whenever a bundled plugin is deleted. Windows also removes
 * the plugins it hides.
 */
export const RETIRED_BUNDLED_PLUGIN_NAMES: ReadonlySet<string> = new Set([
  ...WINDOWS_HIDDEN_PLUGIN_NAMES,
  "account-pool",
  "browser-automation",
  "concurrency-limit",
  "docs",
  "environment-modal-sandbox",
  "memory",
  "plugin-api-docs",
  "plugin-api-tester",
]);

const builtinPluginsModuleDir = path.dirname(fileURLToPath(import.meta.url));

export function builtinPluginSource(name: string): string {
  return `builtin:${name}`;
}

export function resolveBuiltinPluginRootPathForModuleDir(
  args: ResolveBuiltinPluginRootPathArgs,
): string {
  const preparedCandidate = path.resolve(
    args.moduleDir,
    "../../../packages/bundled-plugins/dist",
    args.name,
  );
  if (existsSync(preparedCandidate)) return preparedCandidate;

  const packagedCandidate = path.resolve(
    args.moduleDir,
    BUILTIN_PLUGINS_DIRECTORY_NAME,
    args.name,
  );
  if (existsSync(packagedCandidate)) return packagedCandidate;

  const builtCheckoutCandidate = path.resolve(
    args.moduleDir,
    "../../..",
    REPO_PLUGINS_DIRECTORY_NAME,
    args.name,
  );
  if (existsSync(builtCheckoutCandidate)) return builtCheckoutCandidate;

  return path.resolve(
    args.moduleDir,
    "../../../../..",
    REPO_PLUGINS_DIRECTORY_NAME,
    args.name,
  );
}

export function resolveBuiltinPluginRootPath(name: string): string {
  return resolveBuiltinPluginRootPathForModuleDir({
    moduleDir: builtinPluginsModuleDir,
    name,
  });
}

export function listBundledPluginRegistrations(): BundledPluginRegistration[] {
  return BUNDLED_PLUGINS.map((plugin) => ({
    ...plugin,
    rootDir: resolveBuiltinPluginRootPath(plugin.name),
  }));
}
