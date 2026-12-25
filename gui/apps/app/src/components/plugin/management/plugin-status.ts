import type { PluginRuntimeStatus } from "@cloudroom/server-contract";
import type { IconName } from "@cloudroom/shared-ui/icon";
import type { PluginListItem } from "@/hooks/queries/plugin-settings-queries";

export interface PluginRuntimeStatusPresentation {
  icon: IconName;
  label: string;
  tone: "error" | "warning" | "muted";
  condition: string;
  recovery: string;
}

export type PluginRowSignal =
  | { kind: "update"; version: string }
  | {
      kind: "status";
      icon: IconName;
      label: string;
      tone: PluginRuntimeStatusPresentation["tone"];
      detail: string | null;
    };

interface StatusDescriptor {
  icon: IconName;
  label: string;
  tone: "error" | "warning" | "muted";
  condition: string;
  resolveRecovery: (plugin: PluginListItem) => string;
}

const STATUS_DESCRIPTORS: Record<PluginRuntimeStatus, StatusDescriptor | null> =
  {
    running: null,
    disabled: null,
    starting: {
      icon: "Clock",
      label: "Starting",
      tone: "muted",
      condition: "The plugin is starting. This can take a moment.",
      resolveRecovery: () => "",
    },
    error: {
      icon: "CircleX",
      label: "Failed",
      tone: "error",
      condition: "The plugin couldn't start.",
      resolveRecovery: (plugin) => {
        if (plugin.source.startsWith("path:")) {
          return "Fix the plugin, then reload it.";
        }
        if (plugin.provenance === "builtin") {
          return "Reload the plugin. If it still fails, restart Cloudroom.";
        }
        return "Reload the plugin. If it still fails, remove it and install it again.";
      },
    },
    incompatible: {
      icon: "AlertCircle",
      label: "Incompatible",
      tone: "error",
      condition:
        "This plugin version isn't compatible with your version of Cloudroom.",
      resolveRecovery: (plugin) =>
        plugin.provenance === "builtin"
          ? "Update Cloudroom to load a compatible bundled plugin."
          : "Install a version compatible with this Cloudroom version.",
    },
    missing: {
      icon: "FileQuestion",
      label: "Missing",
      tone: "error",
      condition: "The plugin's files are missing.",
      resolveRecovery: (plugin) =>
        plugin.provenance === "builtin"
          ? "Restart Cloudroom. If the files are still missing, reinstall Cloudroom."
          : "Remove the plugin, then install it again from its source.",
    },
    "needs-configuration": {
      icon: "Settings",
      label: "Needs configuration",
      tone: "warning",
      condition: "Required settings are incomplete.",
      resolveRecovery: (plugin) =>
        plugin.hasSettings
          ? "Complete the Configuration section; Cloudroom reloads the plugin after you save."
          : "Add the required configuration, then reload the plugin.",
    },
    degraded: {
      icon: "AlertTriangle",
      label: "Degraded",
      tone: "warning",
      condition: "A background service is still stopping.",
      resolveRecovery: () => "Wait a moment, then reload the plugin.",
    },
  };

export function pluginRuntimeStatusPresentation(
  plugin: PluginListItem,
): PluginRuntimeStatusPresentation | null {
  const entry = STATUS_DESCRIPTORS[plugin.status];
  if (entry === null) return null;
  return {
    icon: entry.icon,
    label: entry.label,
    tone: entry.tone,
    condition: entry.condition,
    recovery: entry.resolveRecovery(plugin),
  };
}

export function pluginRowSignal(
  plugin: PluginListItem,
): PluginRowSignal | null {
  const update = plugin.updateState;

  if (update.lastFailure !== null) {
    const fallbackDetail = `Update to ${update.lastFailure.version} failed and was rolled back.`;
    return {
      kind: "status",
      icon: "RotateCcw",
      label: "Update failed",
      tone: "error",
      detail: update.lastFailure.detail || fallbackDetail,
    };
  }

  const runtime = pluginRuntimeStatusPresentation(plugin);
  if (runtime !== null) {
    return {
      kind: "status",
      icon: runtime.icon,
      label: runtime.label,
      tone: runtime.tone,
      detail: plugin.statusDetail,
    };
  }

  if (update.outcome === "unavailable") {
    return {
      kind: "status",
      icon: "AlertTriangle",
      label: "Needs attention",
      tone: "warning",
      detail: update.detail,
    };
  }

  if (update.availableVersion !== null) {
    return { kind: "update", version: update.availableVersion };
  }

  return null;
}
