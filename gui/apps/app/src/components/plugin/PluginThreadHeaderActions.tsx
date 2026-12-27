import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { usePluginSlots } from "@/lib/plugins/slots";
import { PluginSlotMount } from "./PluginSlotMount";
import { createPluginRemountKey } from "./plugin-runtime-helpers";

export function PluginThreadHeaderActions({
  threadId,
  projectId,
  placement,
}: {
  threadId: string;
  projectId: string;
  /** Unset for the header's action row. */
  placement?: "share";
}) {
  const { threadHeaderActions } = usePluginSlots();
  const compact = useIsCompactViewport();

  if (threadHeaderActions.length === 0) return null;

  return (
    <>
      {threadHeaderActions.map((actionSlot) => {
        if (actionSlot.placement !== placement) return null;
        const HeaderWidget = actionSlot.component;
        const widget = (
          <HeaderWidget
            threadId={threadId}
            projectId={projectId}
            isCompactViewport={compact}
          />
        );
        return (
          <PluginSlotMount
            key={createPluginRemountKey(actionSlot, { suffix: [threadId] })}
            pluginId={actionSlot.pluginId}
            slotKind="threadHeaderAction"
            slotId={actionSlot.id}
            instanceId={threadId}
            crashFallback={null}
          >
            {placement === "share" ? (
              widget
            ) : (
              <span
                role="group"
                aria-label={actionSlot.title}
                className="flex max-h-7 max-w-64 shrink-0 items-center"
              >
                {widget}
              </span>
            )}
          </PluginSlotMount>
        );
      })}
    </>
  );
}
