import type { ExperimentalPluginBrowserPage } from "@cloudroom/plugin-sdk";
import { usePluginSlots } from "@/lib/plugins/slots";
import { PluginSlotMount } from "./PluginSlotMount";
import { createPluginRemountKey } from "./plugin-runtime-helpers";

const NOOP_UNSUBSCRIBE = (): void => {};

const UNSUPPORTED_BROWSER_BRIDGE: ExperimentalPluginBrowserPage = {
  evaluate: () =>
    Promise.reject(
      new Error(
        "experimental_page.evaluate is not supported in Cloudroom yet.",
      ),
    ),
  onMessage: () => NOOP_UNSUBSCRIBE,
};

export function PluginBrowserToolbarActions({
  threadId,
  tabId,
  url,
  isCompactViewport,
}: {
  threadId: string;
  tabId: string;
  url: string;
  isCompactViewport: boolean;
}) {
  const { browserToolbarActions } = usePluginSlots();
  if (browserToolbarActions.length === 0) return null;

  const instanceScope = `${threadId}/${tabId}`;

  return browserToolbarActions.map((actionSlot) => {
    const ToolbarWidget = actionSlot.component;
    return (
      <PluginSlotMount
        key={createPluginRemountKey(actionSlot, { suffix: [threadId, tabId] })}
        pluginId={actionSlot.pluginId}
        slotKind="browserToolbarAction"
        slotId={actionSlot.id}
        instanceId={instanceScope}
        crashFallback={null}
      >
        <span
          role="group"
          aria-label={actionSlot.title}
          className="flex shrink-0 items-center"
        >
          <ToolbarWidget
            threadId={threadId}
            tabId={tabId}
            url={url}
            isCompactViewport={isCompactViewport}
            experimental_page={UNSUPPORTED_BROWSER_BRIDGE}
          />
        </span>
      </PluginSlotMount>
    );
  });
}
