import { useState, type CSSProperties, type ReactNode } from "react";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { ResourceIconFrame } from "@cloudroom/shared-ui/resource-list";
import type { PluginListItem } from "@/hooks/queries/plugin-settings-queries";
import { usePreferredTheme } from "@/hooks/useTheme";
import {
  PluginCompactIconMask,
  PluginIcon,
  pluginIconName,
} from "../PluginIcon";

export const UPDATE_ICON_STYLE = {
  color: "color-mix(in oklab, var(--success) 72%, var(--ink))",
} as const;

const COMPACT_NUMBER_FORMATTER = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 1,
  notation: "compact",
});

const CATEGORY_TOKEN_GROUPS: ReadonlyArray<
  readonly [cssToken: string, categoryIds: readonly string[]]
> = [
  [
    "--file-accent",
    ["themes-and-appearance", "thread-management", "thread-content"],
  ],
  [
    "--success",
    ["memory-and-context", "agents-and-providers", "tasks-and-workflows"],
  ],
  ["--warning", ["security", "token-usage-and-limits", "notifications"]],
  [
    "--attention",
    ["environments", "cloud-and-remote", "command-line", "utilities"],
  ],
  [
    "--pr-merged",
    ["code-and-reviews", "file-viewers-and-editors", "plugin-development"],
  ],
];

const CATEGORY_COLOR_MAP = new Map<string, string>(
  CATEGORY_TOKEN_GROUPS.flatMap(([token, ids]) =>
    ids.map((id) => [id, token] as const),
  ),
);

function oklchMix(left: string, pct: number, right: string): string {
  return `color-mix(in oklch, var(${left}) ${pct}%, var(${right}))`;
}

const ICON_CHIP_FRAME_STYLE: CSSProperties = {
  background: oklchMix("--ink", 5, "--canvas"),
  borderColor: oklchMix("--ink", 14, "--canvas"),
  color: oklchMix("--ink", 55, "--canvas"),
};

function useImageFallback(url: string | null) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return {
    canRenderImage: url !== null && url !== failedUrl,
    markFailed: () => setFailedUrl(url),
  };
}

export function isReadablePluginVersion(version: string): boolean {
  return /^v?\d+\.\d+/u.test(version);
}

export function displayPluginVersion(version: string): string {
  return /^[0-9a-f]{12,}$/iu.test(version) ? version.slice(0, 7) : version;
}

export function pluginInstallCountPresentation(
  installs: number | null,
): { display: string; accessibleLabel: string } | undefined {
  if (installs === null) return undefined;
  return {
    accessibleLabel: `${installs.toLocaleString()} ${installs === 1 ? "install" : "installs"}`,
    display: COMPACT_NUMBER_FORMATTER.format(installs),
  };
}

export function formatAbsoluteDate(epochMs: number): string {
  return new Date(epochMs).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export function formatUrlLabel(url: string): string {
  return url.replace(/^https?:\/\//u, "").replace(/\/+$/u, "");
}

export function pluginCatalogCategoryPillStyle(
  categoryId: string | undefined,
): CSSProperties {
  const token =
    categoryId === undefined ? undefined : CATEGORY_COLOR_MAP.get(categoryId);
  if (token === undefined) {
    return {
      background: oklchMix("--ink", 8, "--canvas"),
      borderColor: oklchMix("--ink", 16, "--canvas"),
      color: oklchMix("--ink", 55, "--canvas"),
    };
  }
  return {
    background: oklchMix(token, 16, "--canvas"),
    borderColor: oklchMix(token, 24, "--canvas"),
    color: oklchMix(token, 52, "--ink"),
  };
}

export function pluginCatalogCategoryMutedAccentStyle(
  categoryId: string | undefined,
): CSSProperties {
  const token =
    categoryId === undefined ? undefined : CATEGORY_COLOR_MAP.get(categoryId);
  return {
    background:
      token === undefined
        ? oklchMix("--ink", 36, "--canvas")
        : oklchMix(token, 55, "--canvas"),
  };
}

function FramedIconChip({
  className,
  renderIcon,
}: {
  className?: string;
  renderIcon: () => ReactNode;
}) {
  return (
    <ResourceIconFrame
      className={cn("size-10 rounded-md border", className)}
      style={ICON_CHIP_FRAME_STYLE}
    >
      {renderIcon}
    </ResourceIconFrame>
  );
}

export function PluginLogo({
  plugin,
  className,
}: {
  plugin: PluginListItem;
  className: string;
}) {
  const theme = usePreferredTheme();
  const logoUrl =
    theme === "dark" && plugin.logoDarkUrl !== null
      ? plugin.logoDarkUrl
      : plugin.logoUrl;
  const { canRenderImage, markFailed } = useImageFallback(logoUrl);

  if (canRenderImage && logoUrl !== null) {
    return (
      <img
        alt=""
        aria-hidden="true"
        className={cn("rounded-sm object-contain", className)}
        data-testid={`plugin-settings-logo-${plugin.id}`}
        onError={markFailed}
        src={logoUrl}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid shrink-0 place-items-center text-muted-foreground",
        className,
      )}
    >
      <PluginIcon
        className="size-full"
        compactIconUrl={plugin.compactIconUrl}
        icon={plugin.icon}
        pluginId={plugin.id}
      />
    </span>
  );
}

interface CatalogIconSpec {
  displayName: string;
  icon: string | null;
  iconUrl: string | null;
  iconTinted: boolean;
}

export function CatalogEntryIcon({
  entry,
  className,
}: {
  entry: CatalogIconSpec;
  className: string;
}) {
  const { canRenderImage, markFailed } = useImageFallback(entry.iconUrl);

  let visual: ReactNode;
  if (entry.iconUrl !== null && entry.iconTinted) {
    visual = (
      <PluginCompactIconMask className="size-full" url={entry.iconUrl} />
    );
  } else if (canRenderImage && entry.iconUrl !== null) {
    visual = (
      <img
        alt=""
        className="size-full rounded-sm object-contain"
        onError={markFailed}
        src={entry.iconUrl}
      />
    );
  } else {
    visual = <Icon className="size-full" name={pluginIconName(entry.icon)} />;
  }

  return (
    <span
      aria-hidden="true"
      className={cn("grid shrink-0 place-items-center", className)}
      data-catalog-entry-icon-glyph=""
    >
      {visual}
    </span>
  );
}

export function CatalogEntryIconChip({
  entry,
  className,
  iconClassName = "size-6",
}: {
  entry: CatalogIconSpec;
  className?: string;
  iconClassName?: string;
}) {
  return (
    <FramedIconChip
      className={className}
      renderIcon={() => (
        <CatalogEntryIcon className={iconClassName} entry={entry} />
      )}
    />
  );
}

export function PluginLogoChip({
  plugin,
  className,
  iconClassName,
}: {
  plugin: PluginListItem;
  className?: string;
  iconClassName: string;
}) {
  return (
    <FramedIconChip
      className={className}
      renderIcon={() => (
        <PluginLogo className={iconClassName} plugin={plugin} />
      )}
    />
  );
}

export function PluginCategoryLabel({
  categoryId,
  label,
}: {
  categoryId: string | undefined;
  label: string;
}) {
  return (
    <span
      className="shrink-0 truncate rounded border px-2 py-1 text-2xs leading-none"
      style={pluginCatalogCategoryPillStyle(categoryId)}
    >
      {label}
    </span>
  );
}

export function DetailsDisclosure({
  summary,
  children,
  defaultExpanded = false,
  className,
}: {
  summary: string;
  children: ReactNode;
  defaultExpanded?: boolean;
  className?: string;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  return (
    <div
      className={cn(
        "overflow-hidden rounded-lg border border-border-seam text-xs",
        className,
      )}
    >
      <button
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-2 bg-muted/40 px-3 py-2 text-left text-muted-foreground hover:text-foreground"
        onClick={() => setExpanded((open) => !open)}
        type="button"
      >
        <span className="min-w-0 truncate">{summary}</span>
        <Icon
          className={cn("size-3.5 shrink-0", expanded && "rotate-180")}
          name="ChevronDown"
        />
      </button>
      {expanded ? (
        <div className="border-t border-border-seam px-3 py-2.5">
          {children}
        </div>
      ) : null}
    </div>
  );
}
