// Frontend-only plugin: scheduling runs through composer.submit({ sendAt }).
// Plugin manifests still require a server entry (pluginRoomManifestSchema).
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";

export default function scheduledSendPlugin(_room: RoomPluginApi): void {}
