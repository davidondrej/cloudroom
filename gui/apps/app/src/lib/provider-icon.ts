import type { PluginProviderIconRegistration } from "@cloudroom/plugin-sdk/app";
import type { CSSProperties, ComponentType } from "react";
import { createElement } from "react";
import { isPresentationTintColor, type ProviderInfo } from "@cloudroom/domain";
import { ProviderIcon } from "@/components/plugin/ProviderIcon";

interface ProviderIconInfo {
  icon: ComponentType<{ className?: string }>;
  ariaLabel: string;
}

interface ProviderIconSource {
  pluginId?: string;
  logoUrl: string | null;
  icon?: { glyph: string };
  family?: string;
  displayName?: string;
}

// A cached provider list should paint before the logo endpoint is reachable.
const bundledLogos = import.meta.glob<string>(
  "../../../../plugins/provider-*/icons/*.svg",
  { eager: true, import: "default", query: "?inline" },
);

function bundledAgentLogo(id: string, source: ProviderIconSource | null) {
  if (!source?.pluginId) return;
  const name = id.replace(/^acp-/, "");
  // The Mac-off catalog uses the harness id as its plugin id and has no logo URL.
  const fallback = source.pluginId === id && !source.logoUrl && !source.icon;
  if (!fallback && source.logoUrl?.split("?")[0] !== `/api/v1/system/providers/${id}/logo`) return;
  const plugin = fallback ? `provider-${id === name ? id : "acp"}` : source.pluginId;
  return bundledLogos[`../../../../plugins/${plugin}/icons/${name}.svg`];
}

const providerIcons = new Map<string, ComponentType<{ className?: string }>>();

export function getProviderIconInfo(
  providerKind: PluginProviderIconRegistration["providerKind"],
  providerId: string,
  source: ProviderIconSource | null = null,
): ProviderIconInfo {
  const cacheKey = JSON.stringify([
    providerKind,
    providerId,
    source?.pluginId,
    source?.logoUrl,
    source?.icon?.glyph,
  ]);
  let icon = providerIcons.get(cacheKey);
  if (icon === undefined) {
    const bundledLogo = providerKind === "agent" ? bundledAgentLogo(providerId, source) : undefined;
    const ResolvedProviderIcon: ComponentType<{ className?: string }> = ({
      className,
    }) =>
      createElement(ProviderIcon, {
        providerKind,
        provider: {
          id: providerId,
          logoUrl: bundledLogo ?? source?.logoUrl,
          icon: source?.icon,
        },
        className,
      });
    icon = ResolvedProviderIcon;
    providerIcons.set(cacheKey, icon);
  }
  return {
    icon,
    ariaLabel:
      source?.displayName ??
      (source?.family === "acp" ? "ACP provider" : providerId),
  };
}

export function getProviderIconTintStyle(
  provider: Pick<ProviderInfo, "strings"> | undefined,
): CSSProperties | undefined {
  const tint = provider?.strings?.iconTint;
  if (
    tint === undefined ||
    !isPresentationTintColor(tint.light) ||
    !isPresentationTintColor(tint.dark)
  ) {
    return undefined;
  }
  return { color: `light-dark(${tint.light.trim()}, ${tint.dark.trim()})` };
}
