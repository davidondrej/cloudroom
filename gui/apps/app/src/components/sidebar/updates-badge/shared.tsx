import type { ProviderInfo } from "@cloudroom/domain";
import type { ProviderCliKey } from "@cloudroom/host-daemon-contract";
import { isLastInputKeyboard } from "@cloudroom/shared-ui/overlay-trigger";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { ProviderCliIssue } from "@/components/provider-cli/provider-cli-install";
import { ProviderIconMark } from "@/components/settings/ProviderIconMark";
import { getProviderIconInfo } from "@/lib/display/provider-icons";

export const UPDATE_BADGE_CHIP_CLASS = cn(
  "flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-sidebar-border px-2",
  "text-xs font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent",
);

export interface ProviderUpdateRowItem {
  hostId: string;
  hostName: string;
  issue: ProviderCliIssue;
}

export function formatReadableList(items: string[]): string {
  if (items.length <= 1) {
    return items[0] ?? "";
  }
  const head = items.slice(0, -1).join(", ");
  return `${head} and ${items[items.length - 1]}`;
}

export function formatShortVersion(rawVersion: string): string {
  const numericPrefix = /^v?\d+(?:\.\d+)*/.exec(rawVersion)?.[0] ?? rawVersion;
  return numericPrefix.replace(/^(\d+)\.0\.0$/u, "v$1");
}

// A binary on disk that fails to run (such as Codex missing its native binary) is broken rather than uninstalled (#3403).
export function isBrokenCliInstall(issue: ProviderCliIssue): boolean {
  return !issue.status.installed && issue.status.executablePath !== null;
}

// Like the shared dropdown: a mouse click must not leave a focus ring on the chip.
export function restoreFocusOnlyForKeyboard(event: Event): void {
  if (!isLastInputKeyboard()) {
    event.preventDefault();
  }
}

export function ProviderGlyph({
  providerId,
  providers,
  className,
}: {
  providerId: ProviderCliKey;
  providers: ProviderInfo[] | undefined;
  className: string;
}) {
  const provider = providers?.find((item) => item.id === providerId);
  const iconInfo = getProviderIconInfo("agent", providerId, provider ?? null);
  if (!iconInfo) {
    return null;
  }

  return (
    <span
      data-provider-icon={providerId}
      aria-hidden
      className={cn("flex shrink-0 items-center justify-center", className)}
    >
      {provider ? (
        <ProviderIconMark
          provider={provider}
          icon={iconInfo.icon}
          className={className}
        />
      ) : (
        <iconInfo.icon className={className} />
      )}
    </span>
  );
}
