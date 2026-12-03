import { useContext } from "react";
import { PluginContext } from "@/components/plugin/plugin-context";
import { useOptionalPaneContext } from "@/views/thread-detail/PaneContext";

export function usePortalScopeProps(): {
  "data-room-portaled-overlay": "";
  "data-room-pane-hidden"?: "";
  "data-room-plugin-root"?: "";
  "data-room-plugin"?: string;
  "data-bb-plugin-root"?: "";
  "data-bb-plugin"?: string;
} {
  const pluginId = useContext(PluginContext);
  const isPaneHidden = useOptionalPaneContext()?.isHidden ?? false;
  return {
    "data-room-portaled-overlay": "",
    ...(isPaneHidden ? { "data-room-pane-hidden": "" } : {}),
    ...(pluginId === null
      ? {}
      : {
          "data-room-plugin-root": "",
          "data-room-plugin": pluginId,
          // Compat: third-party BB plugins scope their CSS to [data-bb-plugin*].
          "data-bb-plugin-root": "",
          "data-bb-plugin": pluginId,
        }),
  };
}
