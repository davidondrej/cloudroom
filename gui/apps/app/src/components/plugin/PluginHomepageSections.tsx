import { useRouteState } from "@/hooks/useRouteState";
import { getPluginHomepageSectionAnchor } from "@/lib/plugin-homepage-section";
import {
  usePluginSlots,
  type PluginHomepageSectionSlot,
} from "@/lib/plugin-slots";
import { PluginSlotMount } from "./PluginSlotMount";
import { createPluginRemountKey } from "./plugin-runtime-helpers";

function MountedHomepageSections({
  entries,
}: {
  entries: readonly PluginHomepageSectionSlot[];
}) {
  const { projectId } = useRouteState();
  const activeProjectId = projectId ?? null;

  return (
    <div className="mt-6 space-y-6" data-testid="plugin-homepage-sections">
      {entries.map((entry) => {
        const SectionBody = entry.component;
        return (
          <section
            key={createPluginRemountKey(entry)}
            id={getPluginHomepageSectionAnchor(entry.pluginId, entry.id)}
            className="space-y-3"
          >
            <h2 className="text-sm font-semibold text-foreground">
              {entry.title}
            </h2>
            <PluginSlotMount
              pluginId={entry.pluginId}
              slotKind="homepageSection"
              slotId={entry.id}
            >
              <SectionBody projectId={activeProjectId} />
            </PluginSlotMount>
          </section>
        );
      })}
    </div>
  );
}

export function PluginHomepageSections() {
  const { homepageSections } = usePluginSlots();
  if (homepageSections.length === 0) return null;
  return <MountedHomepageSections entries={homepageSections} />;
}
