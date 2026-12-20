import type { PluginListItem } from "@/hooks/queries/plugin-settings-queries";

const LOCAL_USER_PUBLISHER_ID = "user";
const PREINSTALLED_PUBLISHER_ID = "preinstalled";
const PUBLISHER_ID_PREFIX = "publisher:";

export function pluginPublisherFilterId(plugin: PluginListItem): string {
  const publisher = plugin.publisherLabel;
  if (publisher !== null) {
    return `${PUBLISHER_ID_PREFIX}${publisher}`;
  }
  return plugin.provenance === "builtin"
    ? PREINSTALLED_PUBLISHER_ID
    : LOCAL_USER_PUBLISHER_ID;
}

export function pluginPublisherFilterOptions(
  plugins: readonly PluginListItem[],
): { id: string; label: string }[] {
  const publisherLabels = new Set<string>();
  let includesPreinstalled = false;
  let includesUserManaged = false;

  for (const item of plugins) {
    if (item.publisherLabel !== null) {
      publisherLabels.add(item.publisherLabel);
    } else if (item.provenance === "builtin") {
      includesPreinstalled = true;
    } else {
      includesUserManaged = true;
    }
  }

  const sortedLabels = Array.from(publisherLabels).sort((a, b) =>
    a.localeCompare(b),
  );
  const result = sortedLabels.map((label) => ({
    id: `${PUBLISHER_ID_PREFIX}${label}`,
    label,
  }));

  if (includesPreinstalled) {
    result.push({ id: PREINSTALLED_PUBLISHER_ID, label: "Preinstalled" });
  }

  if (includesUserManaged) {
    result.push({ id: LOCAL_USER_PUBLISHER_ID, label: "User" });
  }

  return result;
}
