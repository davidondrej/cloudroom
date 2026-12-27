import {
  usePluginSlots,
  type PluginSettingsSectionSlot,
} from "@/lib/plugins/slots";
import { PluginSlotMount } from "./PluginSlotMount";
import { createPluginRemountKey } from "./plugin-runtime-helpers";

function SettingsSectionItems({
  items,
  showHeadings,
}: {
  items: readonly PluginSettingsSectionSlot[];
  showHeadings: boolean;
}) {
  return (
    <div className="space-y-6" data-testid="plugin-settings-sections">
      {items.map((item) => {
        const SectionBody = item.component;
        return (
          <div key={createPluginRemountKey(item)} className="space-y-3">
            {showHeadings && item.title !== undefined ? (
              <h3 className="text-xs font-medium text-foreground">
                {item.title}
              </h3>
            ) : null}
            {showHeadings && item.description !== undefined ? (
              <p className="text-xs leading-snug text-subtle-foreground/75">
                {item.description}
              </p>
            ) : null}
            <PluginSlotMount
              pluginId={item.pluginId}
              slotKind="settingsSection"
              slotId={item.id}
            >
              <SectionBody />
            </PluginSlotMount>
          </div>
        );
      })}
    </div>
  );
}

export function PluginSettingsSections({
  pluginId,
  sectionId,
  showHeadings = true,
}: {
  pluginId: string;
  sectionId?: string;
  showHeadings?: boolean;
}) {
  const { settingsSections } = usePluginSlots();
  const matching = settingsSections.filter(
    (entry) =>
      entry.pluginId === pluginId &&
      (sectionId === undefined || entry.id === sectionId),
  );

  if (matching.length === 0) return null;
  return <SettingsSectionItems items={matching} showHeadings={showHeadings} />;
}
