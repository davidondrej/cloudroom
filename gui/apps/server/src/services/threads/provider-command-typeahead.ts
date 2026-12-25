import {
  providerCommandSectionRank,
  type CommandListResponse,
  type ProviderCommand,
} from "@cloudroom/server-contract";
import type { HostProviderCommand } from "@cloudroom/host-daemon-contract";
import type { ProviderRegistration } from "../providers/provider-registry.js";
import type { ResolvedSkillCatalogEntry } from "../skills/injected-skills.js";

const BUILT_IN_PROVIDER_COMMANDS: ProviderCommand[] = [
  {
    name: "clear",
    source: "command",
    origin: "builtin",
    description: "Start fresh context in this thread",
    argumentHint: null,
  },
  {
    name: "compact",
    source: "command",
    origin: "builtin",
    description: "Compact context",
    argumentHint: null,
  },
  {
    name: "teleport",
    source: "command",
    origin: "builtin",
    description: "Move this thread between Local and Cloud",
    argumentHint: null,
  },
  {
    name: "context",
    source: "command",
    origin: "builtin",
    description: "Show how the context window is used",
    argumentHint: null,
  },
];

// A harness's own commands, one at a time (docs/scopes/skills.md). The text goes to the harness as typed.
const HARNESS_COMMANDS: Readonly<Record<string, readonly ProviderCommand[]>> = {
  // agy 1.5.5+ (Cloudroom's minimum) runs `/swarm <task>` over ACP. `/swarm board` is terminal-only, so no hint.
  "acp-antigravity": [
    {
      name: "swarm",
      source: "command",
      origin: "builtin",
      description: "Run a team of agents on one task (quota heavy)",
      argumentHint: "<task>",
      harness: "acp-antigravity",
    },
  ],
};

function providerComposerHasSkillsAction(
  composerActions: readonly { kind: string }[],
): boolean {
  return composerActions.some((action) => action.kind === "skills");
}

export function providerHasCommandSurface(
  registration: ProviderRegistration,
): boolean {
  return providerComposerHasSkillsAction(registration.info.composerActions);
}

function toProviderCommand(command: HostProviderCommand): ProviderCommand {
  return {
    name: command.name,
    source: command.source,
    origin: command.origin,
    description: command.description,
    argumentHint: command.argumentHint,
  };
}

function toSkillCommand(entry: ResolvedSkillCatalogEntry): ProviderCommand {
  const { provenance, runtimeSource } = entry;
  return {
    name: runtimeSource.name,
    source: "skill",
    origin: provenance.kind === "project" ? "project" : "user",
    description: runtimeSource.description,
    argumentHint: null,
    ...(provenance.kind === "plugin" ? { pluginId: provenance.pluginId } : {}),
  };
}

function dedupeBySourceAndName(commands: ProviderCommand[]): ProviderCommand[] {
  const byKey = new Map<string, ProviderCommand>();
  for (const command of commands) {
    const key = `${command.source} ${command.name}`;
    const existing = byKey.get(key);
    if (!existing || commandOriginRank(command) > commandOriginRank(existing)) {
      byKey.set(key, command);
    }
  }
  return [...byKey.values()];
}

function commandOriginRank(command: ProviderCommand): number {
  switch (command.origin) {
    case "builtin":
      return 2;
    case "project":
      return 1;
    case "user":
      return 0;
  }
}

function compareCommands(a: ProviderCommand, b: ProviderCommand): number {
  const bySection =
    providerCommandSectionRank(a) - providerCommandSectionRank(b);
  if (bySection !== 0) {
    return bySection;
  }
  return a.name.localeCompare(b.name);
}

interface BuildCommandListResponseArgs {
  commands: HostProviderCommand[];
  commandUsage?: ReadonlyMap<string, number>;
  includeBuiltinCompact: boolean;
  includeBuiltinTeleport?: boolean;
  includeBuiltinContext?: boolean;
  skillCatalog: readonly ResolvedSkillCatalogEntry[];
  /** A Cloud thread's sandbox skills: they replace every same-named skill, the agent runs those (#2629). */
  sandboxCommands?: readonly HostProviderCommand[];
  /** Adds this harness's own commands. */
  providerId?: string;
  /** Cloudroom's own commands whose plugin is on. They win a name over the harness's own. */
  cloudroomCommands?: readonly ProviderCommand[];
}

export function buildCommandListResponse(
  args: BuildCommandListResponseArgs,
): CommandListResponse {
  const sandbox = args.sandboxCommands ?? [];
  const inSandbox = new Set(sandbox.map((command) => command.name));
  const listed = dedupeBySourceAndName([
    ...BUILT_IN_PROVIDER_COMMANDS.filter(
      (command) =>
        (command.name !== "compact" || args.includeBuiltinCompact) &&
        (command.name !== "teleport" || args.includeBuiltinTeleport === true) &&
        (command.name !== "context" || args.includeBuiltinContext === true),
    ),
    ...sandbox.map(toProviderCommand),
    ...args.skillCatalog
      .map(toSkillCommand)
      .filter((command) => !inSandbox.has(command.name)),
    ...args.commands
      .filter(
        (command) => command.source !== "skill" || !inSandbox.has(command.name),
      )
      .map(toProviderCommand),
  ]);
  // Every skill, command and built-in keeps its name: a harness command never replaces one.
  const taken = new Set(listed.map((command) => command.name));
  const harness = [
    ...(args.cloudroomCommands ?? []),
    ...(HARNESS_COMMANDS[args.providerId ?? ""] ?? []),
  ].filter((command) => !taken.has(command.name) && taken.add(command.name));
  return {
    commands: [...listed, ...harness].sort(compareCommands).map((command) => {
      const usage = args.commandUsage?.get(command.name);
      return usage ? { ...command, usage } : command;
    }),
  };
}
