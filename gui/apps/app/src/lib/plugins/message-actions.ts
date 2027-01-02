import type { ThreadChatMessageReference } from "@cloudroom/plugin-sdk";
import { getListedPluginComposers, type PluginComposerHost } from "@/components/plugin/plugin-composer-host";
import type { MarkdownMessageDirectiveOpenThreadPanel } from "@/components/ui/markdown-message-directives";
import { listedComposerHandle } from "./composer";
import type { PluginMessageActionSlot } from "./slots";

/** Runs a plugin's message action. Its errors are logged and never reach the timeline. */
export function runPluginMessageAction({
  slot,
  host,
  threadId,
  message,
  selectedText,
  openThreadPanel,
}: {
  slot: PluginMessageActionSlot;
  host: PluginComposerHost | null | undefined;
  threadId: string;
  message: ThreadChatMessageReference;
  selectedText?: string | undefined;
  openThreadPanel: MarkdownMessageDirectiveOpenThreadPanel | undefined;
}): void {
  const label = `[plugin:${slot.pluginId}] messageAction "${slot.id}"`;
  const composer = host?.scope.kind === "thread" && host.scope.threadId === message.threadId
    ? getListedPluginComposers().find((entry) => entry.host === host)
    : undefined;
  const run = async () =>
    slot.run({
      threadId,
      message,
      ...(selectedText === undefined ? {} : { selectedText }),
      composer: composer ? listedComposerHandle(composer, slot.pluginId) : null,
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
