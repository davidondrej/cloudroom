import { memo } from "react";
import {
  usePluginSlots,
  type ExperimentalAppOverlaySlot,
} from "@/lib/plugins/slots";
import { PluginSlotMount } from "./PluginSlotMount";
import { createPluginRemountKey } from "./plugin-runtime-helpers";

const MountedOverlaySlot = memo(function MountedOverlaySlot({
  overlay,
}: {
  overlay: ExperimentalAppOverlaySlot;
}) {
  const OverlayBody = overlay.component;
  return (
    <PluginSlotMount
      pluginId={overlay.pluginId}
      slotKind="appOverlay"
      slotId={overlay.id}
      crashFallback={null}
    >
      <OverlayBody />
    </PluginSlotMount>
  );
});

export function PluginAppOverlays() {
  const { appOverlays } = usePluginSlots();
  if (appOverlays.length === 0) return null;

  return (
    <div data-room-plugin-app-overlays="" className="contents">
      {appOverlays.map((overlay) => (
        <MountedOverlaySlot
          key={createPluginRemountKey(overlay)}
          overlay={overlay}
        />
      ))}
    </div>
  );
}
