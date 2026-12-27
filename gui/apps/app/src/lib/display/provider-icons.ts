import { createElement, type ComponentType, type CSSProperties } from "react";
import { isPresentationTintColor, type ProviderInfo } from "@cloudroom/domain";
import type { PluginProviderIconRegistration } from "@cloudroom/plugin-sdk/app";
import { ProviderIcon } from "@/components/plugin/ProviderIcon";

type ProviderKind = PluginProviderIconRegistration["providerKind"];

interface ProviderIconSource {
  displayName?: string;
  family?: string;
  icon?: { glyph: string };
  logoUrl: string | null;
  pluginId?: string;
}

type IconComponent = ComponentType<{ className?: string }>;

/** Inlined, so a cached provider list paints before the logo endpoint answers. */
const BUNDLED_LOGOS = import.meta.glob<string>(
  "../../../../../plugins/provider-*/icons/*.svg",
  { eager: true, import: "default", query: "?inline" },
);

function bundledLogo(
  id: string,
  source: ProviderIconSource,
): string | undefined {
  // ACP agents are called `acp-<name>` and share one plugin.
  const name = id.replace(/^acp-/u, "");
  const ownPlugin = `provider-${id === name ? id : "acp"}`;
  // With the computer off, the catalog has no logo and names the provider as its plugin.
  const isOfflineEntry =
    !source.logoUrl && !source.icon && source.pluginId === id;
  const hasOwnEndpoint = source.logoUrl?.startsWith(
    `/api/v1/system/providers/${id}/logo`,
  );
  const plugin = isOfflineEntry ? ownPlugin : hasOwnEndpoint && source.pluginId;
  return BUNDLED_LOGOS[`../../../../../plugins/${plugin}/icons/${name}.svg`];
}

// The same input must give the same component, or React remounts the icon.
const iconCache = new Map<string, IconComponent>();

function getIcon(
  providerKind: ProviderKind,
  id: string,
  source: ProviderIconSource | null | undefined,
): IconComponent {
  // Runs on every render: the key has the short fields, never the inlined logo.
  const { pluginId, logoUrl = null, icon } = source ?? {};
  const key = JSON.stringify([
    providerKind,
    id,
    pluginId,
    logoUrl,
    icon?.glyph,
  ]);
  const cached = iconCache.get(key);
  if (cached) return cached;
  const logo = source && bundledLogo(id, source);
  const provider = { id, logoUrl: logo ?? logoUrl, icon };
  const created: IconComponent = ({ className }) =>
    createElement(ProviderIcon, { providerKind, provider, className });
  iconCache.set(key, created);
  return created;
}

export function getProviderIconInfo(
  providerKind: ProviderKind,
  providerId: string,
  source?: ProviderIconSource | null,
): { ariaLabel: string; icon: IconComponent } {
  return {
    ariaLabel:
      source?.displayName ??
      (source?.family === "acp" ? "ACP provider" : providerId),
    icon: getIcon(providerKind, providerId, source),
  };
}

export function getProviderIconTintStyle(
  provider: Pick<ProviderInfo, "strings"> | undefined,
): CSSProperties | undefined {
  const { light = "", dark = "" } = provider?.strings?.iconTint ?? {};
  return isPresentationTintColor(light) && isPresentationTintColor(dark)
    ? { color: `light-dark(${light.trim()}, ${dark.trim()})` }
    : undefined;
}
