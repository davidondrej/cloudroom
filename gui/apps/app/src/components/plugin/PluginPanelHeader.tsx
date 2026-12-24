import { Component, type ReactNode } from "react";
import type { PluginNavPanelChrome } from "@/lib/plugins/nav-panels";
import type { PluginNavPanelSlot } from "@/lib/plugins/slots";
import { usePluginCss } from "@/lib/plugins/styles";
import { useOptionalPaneContext } from "@/views/thread-detail/PaneContext";
import { PluginIcon } from "./PluginIcon";
import { PluginContext } from "./plugin-context";
import { getPluginPagePanelStateId } from "./plugin-page-panel-state";
import { createPluginRemountKey } from "./plugin-runtime-helpers";

class NavHeaderErrorGuard extends Component<
  { children: ReactNode; pluginId: string },
  { crashed: boolean }
> {
  override state = { crashed: false };

  static getDerivedStateFromError() {
    return { crashed: true };
  }

  override componentDidCatch(err: Error): void {
    console.warn(
      `[plugin:${this.props.pluginId}] navPanel headerContent crashed and is hidden: ${err.message}`,
    );
  }

  override render(): ReactNode {
    return this.state.crashed ? null : this.props.children;
  }
}

export function PluginPanelHeaderCenter({
  chrome,
}: {
  chrome: Pick<PluginNavPanelChrome, "pluginId" | "icon" | "title">;
}) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <PluginIcon
        className="text-muted-foreground"
        icon={chrome.icon}
        pluginId={chrome.pluginId}
      />
      <p className="truncate text-sm font-semibold">{chrome.title}</p>
    </div>
  );
}

export function PluginPanelHeaderActions({
  panel,
  paneId,
  subPath,
}: {
  panel: PluginNavPanelSlot;
  paneId?: string;
  subPath: string;
}) {
  const pane = useOptionalPaneContext();
  const HeaderSlot = panel.headerContent;
  usePluginCss(HeaderSlot ? panel.pluginId : null);

  const portalId = getPluginPagePanelStateId({
    paneId: paneId ?? pane?.paneId,
    panelPath: panel.path,
    pluginId: panel.pluginId,
  });

  const customSlotNode = HeaderSlot ? (
    <NavHeaderErrorGuard
      key={createPluginRemountKey(panel)}
      pluginId={panel.pluginId}
    >
      <PluginContext.Provider value={panel.pluginId}>
        <div
          className="flex shrink-0 items-center gap-2"
          data-room-plugin-root=""
          data-room-plugin={panel.pluginId}
          // Compat: third-party BB plugins scope their CSS to [data-bb-plugin*].
          data-bb-plugin-root=""
          data-bb-plugin={panel.pluginId}
        >
          <HeaderSlot subPath={subPath} />
        </div>
      </PluginContext.Provider>
    </NavHeaderErrorGuard>
  ) : null;

  return (
    <div className="flex shrink-0 items-center gap-2">
      {customSlotNode}
      <div data-plugin-right-panel-toggle-portal={portalId} />
    </div>
  );
}
