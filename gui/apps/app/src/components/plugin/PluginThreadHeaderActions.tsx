import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { usePluginSlots } from "@/lib/plugins/slots";
import { PluginSlotMount } from "./PluginSlotMount";
import { createPluginRemountKey } from "./plugin-runtime-helpers";

export function PluginThreadHeaderActions({
  threadId,
  projectId,
}: {
  threadId: string;
  projectId: string;
}) {
  const { threadHeaderActions } = usePluginSlots();
  const compact = useIsCompactViewport();

  if (threadHeaderActions.length === 0) return null;

  return (
    <>
      {threadHeaderActions.map((actionSlot) => {
        const HeaderWidget = actionSlot.component;
        return (
          <PluginSlotMount
            key={createPluginRemountKey(actionSlot, { suffix: [threadId] })}
            pluginId={actionSlot.pluginId}
            slotKind="threadHeaderAction"
            slotId={actionSlot.id}
            instanceId={threadId}
            crashFallback={null}
          >
            <span
              role="group"
              aria-label={actionSlot.title}
              className="flex max-h-7 max-w-64 shrink-0 items-center"
            >
              <HeaderWidget
                threadId={threadId}
                projectId={projectId}
                isCompactViewport={compact}
              />
            </span>
          </PluginSlotMount>
        );
      })}
    </>
  );
}
