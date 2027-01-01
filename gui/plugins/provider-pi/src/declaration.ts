import type { PluginProviderDeclaration } from "@cloudroom/plugin-sdk";
import { PI_NATIVE_ROOTS_DECLARATION } from "./native-roots.js";

export function piProviderDeclaration(): PluginProviderDeclaration {
  return {
    id: "pi",
    displayName: "Pi",
    icon: "./icons/pi.svg",
    strings: {
      signInHint: "Run `pi`, type /login, and pick a provider.",
      expiredHint: "Your Pi session expired. Run `pi`, then reload.",
      installUrl: "https://pi.dev",
      signInCommand: "pi",
      iconTint: { light: "#6D5DFB", dark: "#6D5DFB" },
    },
    experimental_modelDiscoveryRestart: true,
    // Pi 0.84 (the minimum) loads a folder's own settings and extensions only after the user trusts it in Pi.
    models: { experimental_asksFolderTrust: true },
    maintenance: { health: true, usage: false, installation: true },
    env: {
      passthrough: [
        "ROOM_PI_BRIDGE_COMMAND",
        "ROOM_PI_BRIDGE_ARGS",
        "ROOM_BUNDLED_PI_CLI",
        "BB_PI_BRIDGE_COMMAND",
        "BB_PI_BRIDGE_ARGS",
      ],
    },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: "checkpoint",
      supportsManualCompaction: true,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["full"],
      reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max"],
    },
    reasoningLevels: [
      { id: "none", label: "None" },
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra High" },
      { id: "max", label: "Max" },
    ],
    ...PI_NATIVE_ROOTS_DECLARATION,
    composerActions: [],
  };
}
