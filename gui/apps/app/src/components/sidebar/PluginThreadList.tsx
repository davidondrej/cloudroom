import type { ComponentType, ReactNode } from "react";
import { PluginReplacementSlot } from "@/components/plugin/PluginReplacementSlot";
import { appToast } from "@/components/ui/app-toast";
import { useSidebar } from "@/components/ui/sidebar.js";
import { useRouteState } from "@/hooks/useRouteState";
import { deprecatedOriginalAlias } from "@/lib/plugin-sdk-deprecated-aliases";
import type { ResolvedReplacement } from "@/lib/plugin-slot-resolvers";
import type { PluginThreadListSlot } from "@/lib/plugin-slots";

export interface PluginThreadListProps {
  replacement: ResolvedReplacement<PluginThreadListSlot>;
  original: ReactNode;
  searchQuery: string;
  onNavigate: () => void;
}

export function PluginThreadList({
  replacement,
  original,
  searchQuery,
  onNavigate,
}: PluginThreadListProps) {
  const { projectId, threadId } = useRouteState();
  const { isCompactViewport } = useSidebar();

  const reportPluginCrash = (pluginId: string) => {
    const label =
      replacement.kind === "plugin" ? replacement.registration.title : "Plugin";
    appToast.error("Sidebar plugin crashed", {
      description: `${label} (${pluginId}) stopped working, so Cloudroom's own thread list is back.`,
    });
  };

  const renderReplacement = (
    slot: PluginThreadListSlot,
    OriginalList: ComponentType,
  ) => {
    const Component = slot.component;
    return (
      <Component
        activeThreadId={threadId ?? null}
        activeProjectId={projectId ?? null}
        isCompactViewport={isCompactViewport}
        onNavigate={onNavigate}
        searchQuery={searchQuery}
        Original={OriginalList}
        experimental_Original={deprecatedOriginalAlias(OriginalList)}
      />
    );
  };

  return (
    <PluginReplacementSlot
      replacement={replacement}
      original={original}
      slotKind="threadList"
      onCrash={reportPluginCrash}
    >
      {renderReplacement}
    </PluginReplacementSlot>
  );
}
