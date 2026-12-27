import { useMemo } from "react";
import {
  applyAppKeybindingOverrides,
  pluginCommandId,
  type AppDefaultKeybindings,
  type AppKeybindingOverrides,
} from "@cloudroom/domain";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { usePluginSlots } from "@/lib/plugins/slots";
import {
  browserPlatform,
  resolvePluginCommandDefaults,
} from "@/lib/settings/shortcuts";
import { getRoomDesktopInfo } from "@/lib/room-desktop";

const EMPTY_DEFAULTS: AppDefaultKeybindings = [];
const EMPTY_OVERRIDES: AppKeybindingOverrides = [];

export function usePluginCommandBindings() {
  const { data } = useSystemConfig();
  const { commandPaletteActions, composerCommands } = usePluginSlots();
  const builtInDefaults = data?.defaultKeybindings ?? EMPTY_DEFAULTS;
  const overrides = data?.keybindingOverrides ?? EMPTY_OVERRIDES;
  const isDesktop = getRoomDesktopInfo() !== null;
  const platform = browserPlatform();
  return useMemo(() => {
    const commands = [...commandPaletteActions, ...composerCommands];
    const pluginDefaults: AppDefaultKeybindings = commands.map((command) => ({
      command: pluginCommandId(command.pluginId, command.id),
      desktopOnly: false,
      shortcut: command.defaultShortcut,
      when: {
        all: ["mainSurface"],
        none:
          command.target === "composer"
            ? ["modalOpen", "terminalFocus", "browserFocus"]
            : ["modalOpen"],
      },
    }));
    const resolved = resolvePluginCommandDefaults(
      [...builtInDefaults, ...pluginDefaults],
      overrides,
      isDesktop,
      platform,
    );
    const pluginIds = new Set(pluginDefaults.map((binding) => binding.command));
    return {
      ...resolved,
      commands,
      keybindings: [
        ...(data?.keybindings ?? []),
        ...applyAppKeybindingOverrides(
          resolved.defaults.filter((binding) => pluginIds.has(binding.command)),
          overrides,
        ),
      ],
    };
  }, [
    builtInDefaults,
    commandPaletteActions,
    composerCommands,
    data?.keybindings,
    isDesktop,
    overrides,
    platform,
  ]);
}
