import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { useEffect } from "react";
import { Link } from "react-router";
import { getToolsOwnedCollectionRoutePath } from "@/components/tools/tools-navigation";
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar.js";
import { usePluginList } from "@/hooks/queries/plugin-settings-queries";
import {
  pluginAttentionLabel,
  pluginsNeedingAttention,
} from "@/hooks/usePluginAttention";
import { createJsonLocalStorage } from "@/lib/settings/storage";

const dismissedPluginAttentionAtom = atomWithStorage<string | null>(
  "room.sidebar.pluginAttentionAcknowledged",
  null,
  createJsonLocalStorage<string | null>(),
  { getOnInit: true },
);

function buildAttentionFingerprint(
  flagged: ReturnType<typeof pluginsNeedingAttention>,
): string | null {
  if (flagged.length === 0) {
    return null;
  }
  const canonical = flagged
    .map((entry) => [entry.id, entry.status, entry.statusDetail] as const)
    .sort((left, right) => left[0].localeCompare(right[0]));
  return JSON.stringify(canonical);
}

export function SidebarPluginAttentionGlyph(props: {
  className: string;
  onNavigate?: () => void;
}) {
  const { data } = usePluginList({ enabled: true });
  const flaggedPlugins = pluginsNeedingAttention(data?.plugins ?? []);
  const [dismissedFingerprint, setDismissedFingerprint] = useAtom(
    dismissedPluginAttentionAtom,
  );
  const fingerprint = buildAttentionFingerprint(flaggedPlugins);

  useEffect(() => {
    if (fingerprint === null && dismissedFingerprint !== null) {
      setDismissedFingerprint(null);
    }
  }, [dismissedFingerprint, fingerprint, setDismissedFingerprint]);

  if (fingerprint === null || fingerprint === dismissedFingerprint) {
    return null;
  }

  const summary = pluginAttentionLabel(flaggedPlugins);

  return (
    <SidebarMenuItem className="min-w-0">
      <SidebarMenuButton
        asChild
        aria-label={summary}
        tooltip={{ children: summary, hidden: false, side: "top" }}
        className={cn(
          props.className,
          "text-warning-text hover:text-warning-text",
        )}
      >
        <Link
          to={getToolsOwnedCollectionRoutePath("plugins")}
          data-testid="sidebar-plugin-attention-glyph"
          onClick={() => {
            setDismissedFingerprint(fingerprint);
            props.onNavigate?.();
          }}
        >
          <Icon name="AlertTriangle" />
          <span className="sr-only">{summary}</span>
        </Link>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
