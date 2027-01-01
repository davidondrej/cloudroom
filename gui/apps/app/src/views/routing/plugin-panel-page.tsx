import { EmptyStatePanel } from "@cloudroom/shared-ui/empty-state";
import { PluginSlotMount } from "@/components/plugin/PluginSlotMount";
import { PageShell } from "@/components/ui/page-shell.js";
import { usePluginFrontendsSettled } from "@/lib/plugins/boot-state";
import { usePluginSlots } from "@/lib/plugins/slots";

const CHROME_TOP_PAD =
  "room-zoom pt-[calc(var(--room-app-chrome-row-height)/var(--room-desktop-zoom,1)+1rem)] md:pt-[calc(var(--room-app-chrome-row-height)/var(--room-desktop-zoom,1)+1.25rem)]";
const BODY_CLASS = "-m-4 flex min-h-0 flex-1 flex-col overflow-hidden md:-m-5";

export function PluginPanelView({ pluginId, panelPath, subPath }: { pluginId: string; panelPath: string; subPath: string }) {
  const { navPanels, projectActions } = usePluginSlots();
  const settled = usePluginFrontendsSettled();

  const navPanel = navPanels.find((p) => p.pluginId === pluginId && p.path === panelPath);
  if (navPanel) {
    return (
      <div className={BODY_CLASS} data-testid="plugin-panel-body">
        <PluginSlotMount
          key={`${navPanel.pluginId}/${navPanel.id}/${navPanel.generation}`}
          pluginId={navPanel.pluginId}
          slotKind="navPanel"
          slotId={navPanel.id}
        >
          <navPanel.component subPath={subPath} />
        </PluginSlotMount>
      </div>
    );
  }

  // `experimental_projectAction` shares this route: id in panelPath, projectId in subPath.
  const action = subPath
    ? projectActions.find((a) => a.pluginId === pluginId && a.id === panelPath)
    : undefined;
  if (action) {
    return (
      <div className={BODY_CLASS} data-testid="plugin-project-action-body">
        <PluginSlotMount
          key={`${action.pluginId}/${action.id}/${action.generation}/${subPath}`}
          pluginId={action.pluginId}
          slotKind="projectAction"
          slotId={action.id}
          instanceId={subPath}
        >
          <action.component projectId={subPath.split("/")[0] ?? ""} />
        </PluginSlotMount>
      </div>
    );
  }

  return (
    <PageShell contentClassName={CHROME_TOP_PAD}>
      {settled ? (
        <EmptyStatePanel className="rounded-lg p-6 text-sm">
          This plugin panel is not available. The plugin may have been disabled or removed.
        </EmptyStatePanel>
      ) : null}
    </PageShell>
  );
}
