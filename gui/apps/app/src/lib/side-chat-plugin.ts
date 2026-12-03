import { DIRECTOR_PLUGIN_ID } from "@cloudroom/domain";
import type { SenderThreadMetadata } from "@/hooks/useSenderThreadMetadataById";

export const SIDE_CHAT_PLUGIN_ID = "side-chat";

export const SIDE_CHAT_PLUGIN_PANEL_ACTION_ID = "side-chat";

export function isPluginSideChatSenderThread(
  metadata: SenderThreadMetadata | null,
): boolean {
  return (
    metadata !== null &&
    metadata.originKind === "fork" &&
    metadata.originPluginId === SIDE_CHAT_PLUGIN_ID &&
    metadata.visibility === "hidden"
  );
}

/** The plugin whose own hidden thread sent a message (the Director), or null. Its messages get that plugin's look. */
export function senderPluginId(
  metadata: SenderThreadMetadata | null,
): string | null {
  return metadata !== null &&
    metadata.visibility === "hidden" &&
    metadata.originPluginId === DIRECTOR_PLUGIN_ID
    ? metadata.originPluginId
    : null;
}
