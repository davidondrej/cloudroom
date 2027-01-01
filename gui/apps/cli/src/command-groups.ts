import type { Command } from "commander";
import type { ContextSnapshot } from "./context-env.js";

export interface CommandGroupDeps {
  getUrl(): string;
  getContext(): ContextSnapshot;
}

export type CommandGroupRegistrar = (program: Command, deps: CommandGroupDeps) => void;

export interface CommandGroup {
  readonly name: string;
  readonly load: () => Promise<CommandGroupRegistrar>;
}

function lazyGroup<TMod>(
  name: string,
  importer: () => Promise<TMod>,
  bind: (mod: TMod, program: Command, deps: CommandGroupDeps) => void,
): CommandGroup {
  return {
    name,
    load: async () => {
      const mod = await importer();
      return (program, deps) => bind(mod, program, deps);
    },
  };
}

export const CORE_COMMAND_GROUPS: readonly CommandGroup[] = [
  lazyGroup("cloud", () => import("./commands/cloudroom.js"), (m, p, d) => m.registerCloudCommands(p, d.getUrl)),
  lazyGroup("vm", () => import("./commands/cloudroom.js"), (m, p, d) => m.registerVmCommands(p, d.getUrl)),
  lazyGroup("import", () => import("./commands/cloudroom.js"), (m, p, d) => m.registerImportCommands(p, d.getUrl)),
  lazyGroup("feedback", () => import("./commands/cloudroom.js"), (m, p, d) => m.registerFeedbackCommand(p, d.getUrl, "feedback")),
  lazyGroup("usage", () => import("./commands/cloudroom.js"), (m, p, d) => m.registerUsageCommand(p, d.getUrl)),
  lazyGroup("report", () => import("./commands/cloudroom.js"), (m, p, d) => m.registerFeedbackCommand(p, d.getUrl, "report")),
  lazyGroup("browser", () => import("./commands/browser.js"), (m, p, d) => m.registerBrowserCommands(p, d.getUrl)),
  lazyGroup("status", () => import("./commands/status.js"), (m, p, d) => m.registerStatusCommand(p, d.getUrl, d.getContext)),
  lazyGroup("settings", () => import("./commands/settings.js"), (m, p, d) => m.registerSettingsCommands(p, d.getUrl)),
  lazyGroup("project", () => import("./commands/project.js"), (m, p, d) => m.registerProjectCommands(p, d.getUrl)),
  lazyGroup("provider", () => import("./commands/provider.js"), (m, p, d) => m.registerProviderCommands(p, d.getUrl)),
  lazyGroup("manager", () => import("./commands/manager.js"), (m, p) => m.registerManagerCommands(p)),
  lazyGroup("machine", () => import("./commands/machine.js"), (m, p, d) => m.registerMachineCommands(p, d.getUrl)),
  lazyGroup("updates", () => import("./commands/updates.js"), (m, p, d) => m.registerUpdatesCommands(p, d.getUrl)),
  lazyGroup("terminal", () => import("./commands/terminal.js"), (m, p, d) => m.registerTerminalCommands(p, d.getUrl)),
  lazyGroup("thread", () => import("./commands/thread/index.js"), (m, p, d) => m.registerThreadCommands(p, d.getUrl)),
  lazyGroup("environment", () => import("./commands/environment.js"), (m, p, d) => m.registerEnvironmentCommands(p, d.getUrl)),
  lazyGroup("file", () => import("./commands/file.js"), (m, p, d) => m.registerFileCommands(p, d.getUrl)),
  lazyGroup("files", () => import("./commands/file.js"), (m, p) => m.registerFilesCommand(p)),
  lazyGroup("theme", () => import("./commands/theme.js"), (m, p, d) => m.registerThemeCommands(p, d.getUrl)),
  lazyGroup("plugin", () => import("./commands/plugin.js"), (m, p, d) => m.registerPluginCommands(p, d.getUrl)),
  lazyGroup("marketplace", () => import("./commands/marketplace.js"), (m, p, d) => m.registerMarketplaceCommands(p, d.getUrl)),
  lazyGroup("skill", () => import("./commands/skill.js"), (m, p, d) => m.registerSkillCommands(p, d.getUrl, d.getContext)),
  lazyGroup("guide", () => import("./commands/guide.js"), (m, p) => m.registerGuideCommand(p)),
  lazyGroup("voice", () => import("./commands/voice.js"), (m, p, d) => m.registerVoiceCommands(p, d.getUrl)),
  lazyGroup("setup", () => import("./commands/setup.js"), (m, p, d) => m.registerSetupCommands(p, d.getUrl)),
  lazyGroup("decide", () => import("./commands/decide.js"), (m, p, d) => m.registerDecideCommand(p, d.getUrl)),
  lazyGroup("connectors", () => import("./commands/connectors.js"), (m, p, d) => m.registerConnectorsCommands(p, d.getUrl)),
  lazyGroup("app", () => import("./commands/hosting.js"), (m, p, d) => m.registerAppCommands(p, d.getUrl)),
  lazyGroup("deploy", () => import("./commands/hosting.js"), (m, p, d) => m.registerDeployCommands(p, d.getUrl)),
  lazyGroup("storage", () => import("./commands/hosting.js"), (m, p, d) => m.registerStorageCommands(p, d.getUrl)),
];

export function selectCommandGroups(cmd: string | undefined): readonly CommandGroup[] {
  if (cmd === "--version" || cmd === "-V") return [];
  const exact = CORE_COMMAND_GROUPS.find((g) => g.name === cmd);
  return exact ? [exact] : CORE_COMMAND_GROUPS;
}

export function isTopLevelHelp(argv: readonly string[]): boolean {
  return argv.length === 0 || (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help"));
}

export function isCommandHelp(argv: readonly string[]): boolean {
  return argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h");
}

export function pluginProxyCandidate(cmd: string | undefined, coreNames: ReadonlySet<string>): string | null {
  if (!cmd || cmd.startsWith("-") || coreNames.has(cmd)) return null;
  return cmd;
}
