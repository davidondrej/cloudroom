import type { PluginListItem } from "@/hooks/queries/plugin-settings-queries";

const LOCAL_USER_PUBLISHER_ID = "user";
const PUBLISHER_ID_PREFIX = "publisher:";

export function pluginPublisherFilterId(plugin: PluginListItem): string {
  const publisher = plugin.publisherLabel;
  return publisher === null
    ? LOCAL_USER_PUBLISHER_ID
    : `${PUBLISHER_ID_PREFIX}${publisher}`;
}

export function pluginPublisherFilterOptions(
  plugins: readonly PluginListItem[],
): { id: string; label: string }[] {
  const publisherLabels = new Set<string>();
  let includesUserManaged = false;

  for (const item of plugins) {
    if (item.publisherLabel === null) {
      includesUserManaged = true;
    } else {
      publisherLabels.add(item.publisherLabel);
    }
  }

  const sortedLabels = Array.from(publisherLabels).sort((a, b) =>
    a.localeCompare(b),
  );
  const result = sortedLabels.map((label) => ({
    id: `${PUBLISHER_ID_PREFIX}${label}`,
    label,
  }));

  if (includesUserManaged) {
    result.push({ id: LOCAL_USER_PUBLISHER_ID, label: "User" });
  }

  return result;
}
