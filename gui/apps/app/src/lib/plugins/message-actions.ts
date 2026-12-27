import type { ThreadChatMessageReference } from "@cloudroom/plugin-sdk";
import type { MarkdownMessageDirectiveOpenThreadPanel } from "@/components/ui/markdown-message-directives";
import type { PluginMessageActionSlot } from "./slots";

/** Runs a plugin's message action. Its errors are logged and never reach the timeline. */
export function runPluginMessageAction({
  slot,
  threadId,
  message,
  selectedText,
  openThreadPanel,
}: {
  slot: PluginMessageActionSlot;
  threadId: string;
  message: ThreadChatMessageReference;
  selectedText?: string | undefined;
  openThreadPanel: MarkdownMessageDirectiveOpenThreadPanel | undefined;
}): void {
  const label = `[plugin:${slot.pluginId}] messageAction "${slot.id}"`;
  const run = async () =>
    slot.run({
      threadId,
      message,
      ...(selectedText === undefined ? {} : { selectedText }),
      composer: null,
      openPanel(options) {
        if (openThreadPanel !== undefined) {
          return openThreadPanel({ ...options, pluginId: slot.pluginId });
        }
        console.warn(
          `${label} openPanel declined: this surface has no thread side panel`,
        );
        return false;
      },
    });
  run().catch((error: unknown) => {
    console.warn(
      `${label} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
}
