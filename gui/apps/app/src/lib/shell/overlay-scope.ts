import { useContext } from "react";
import { PluginContext } from "@/components/plugin/plugin-context";
import { useOptionalPaneContext } from "@/views/thread-detail/PaneContext";

/** Marks content rendered outside its parent, so CSS still knows whose it is. */
export function usePortalScopeProps() {
  const pluginId = useContext(PluginContext);
  const isPaneHidden = useOptionalPaneContext()?.isHidden === true;
  return {
    "data-room-portaled-overlay": "" as const,
    ...(isPaneHidden && { "data-room-pane-hidden": "" as const }),
    ...(pluginId !== null && {
      "data-room-plugin-root": "" as const,
      "data-room-plugin": pluginId,
      // Third-party BB plugins scope their CSS to these old names.
      "data-bb-plugin-root": "" as const,
      "data-bb-plugin": pluginId,
    }),
  };
}
