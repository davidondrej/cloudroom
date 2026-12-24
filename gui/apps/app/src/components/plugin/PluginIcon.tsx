import type { CSSProperties } from "react";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { usePluginCompactBranding } from "@/lib/plugins/branding";

const FALLBACK_GLYPH: IconName = "Zap";

const MASK_BASE_STYLE: Readonly<CSSProperties> = {
  backgroundColor: "currentColor",
  maskPosition: "center",
  maskRepeat: "no-repeat",
  maskSize: "contain",
  WebkitMaskPosition: "center",
  WebkitMaskRepeat: "no-repeat",
  WebkitMaskSize: "contain",
};

export function pluginIconName(icon: string | null): IconName {
  return icon ?? FALLBACK_GLYPH;
}

export function PluginCompactIconMask({
  url,
  className,
  style,
}: {
  url: string;
  className?: string;
  style?: CSSProperties;
}) {
  const imageExpr = `url("${url}")`;
  return (
    <span
      data-icon-root=""
      data-plugin-icon-asset={url}
      aria-hidden="true"
      className={cn("inline-block size-4 shrink-0", className)}
      style={{
        ...style,
        ...MASK_BASE_STYLE,
        maskImage: imageExpr,
        WebkitMaskImage: imageExpr,
      }}
    />
  );
}

function GlyphIcon({
  name,
  className,
}: {
  name: IconName;
  className?: string;
}) {
  return (
    <Icon
      name={name}
      aria-hidden="true"
      className={cn("size-4 shrink-0", className)}
    />
  );
}

export function PluginIcon({
  pluginId,
  icon,
  compactIconUrl,
  fallbackIcon = FALLBACK_GLYPH,
  className,
}: {
  pluginId: string;
  icon: string | null;
  compactIconUrl?: string | null;
  fallbackIcon?: IconName | null;
  className?: string;
}) {
  const branding = usePluginCompactBranding(pluginId);
  const maskUrl =
    compactIconUrl === undefined
      ? (branding?.compactIconUrl ?? null)
      : compactIconUrl;

  if (maskUrl !== null) {
    return <PluginCompactIconMask url={maskUrl} className={className} />;
  }

  const glyph = branding?.icon ?? icon ?? fallbackIcon;
  return glyph === null ? null : (
    <GlyphIcon name={glyph} className={className} />
  );
}

export function PluginActionIcon({
  pluginId,
  icon,
  className,
}: {
  pluginId: string | null;
  icon: string | null;
  className?: string;
}) {
  return pluginId === null ? (
    <GlyphIcon name={pluginIconName(icon)} className={className} />
  ) : (
    <PluginIcon pluginId={pluginId} icon={icon} className={className} />
  );
}
