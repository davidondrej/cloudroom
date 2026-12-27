import {
  Component,
  createContext,
  useContext,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { isPresentationTintColor } from "@cloudroom/domain";
import type { ExperimentalProviderIconProps } from "@cloudroom/plugin-sdk/app";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  getPluginSlotSnapshot,
  subscribePluginSlots,
  type PluginSlotSnapshot,
} from "@/lib/plugins/slots";

type ProviderIconSlot = PluginSlotSnapshot["providerIcons"][number];
import { createPluginRemountKey } from "./plugin-runtime-helpers";

/** Tracks active provider icon keys down the tree so custom icons cannot recurse infinitely. */
const ActiveProviderIconTrail = createContext<readonly string[]>([]);

class FallbackIconBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { broken: boolean }
> {
  override state = { broken: false };

  static getDerivedStateFromError(): { broken: boolean } {
    return { broken: true };
  }

  override render(): ReactNode {
    return this.state.broken ? this.props.fallback : this.props.children;
  }
}

function findMatchingProviderIconSlot(
  providerKind: ExperimentalProviderIconProps["providerKind"],
  providerId: string,
): ProviderIconSlot | undefined {
  const registered = getPluginSlotSnapshot().providerIcons;
  let wildcardMatch: ProviderIconSlot | undefined;
  for (const entry of registered) {
    if (entry.providerId !== providerId) continue;
    if (entry.providerKind === providerKind) return entry;
    if (entry.providerKind === "all" && wildcardMatch === undefined) {
      wildcardMatch = entry;
    }
  }
  return wildcardMatch;
}

function buildLogoMaskStyle(logoUrl: string): CSSProperties {
  const escaped = logoUrl.replace(/["\\]/gu, "\\$&");
  const maskUrl = `url("${escaped}")`;
  return {
    maskImage: maskUrl,
    WebkitMaskImage: maskUrl,
    maskRepeat: "no-repeat",
    WebkitMaskRepeat: "no-repeat",
    maskPosition: "center",
    WebkitMaskPosition: "center",
    maskSize: "contain",
    WebkitMaskSize: "contain",
  };
}

function resolveTintStyle(
  tint: { light: string; dark: string } | null | undefined,
): CSSProperties | undefined {
  if (!tint) return undefined;
  if (!isPresentationTintColor(tint.light)) return undefined;
  if (!isPresentationTintColor(tint.dark)) return undefined;
  return { color: `light-dark(${tint.light.trim()}, ${tint.dark.trim()})` };
}

export function ProviderIcon({
  providerKind,
  provider,
  fallback = "Code",
  className,
  "aria-hidden": ariaHidden,
  "aria-label": ariaLabel,
}: ExperimentalProviderIconProps) {
  "use no memo";

  const trail = useContext(ActiveProviderIconTrail);
  const trailKey = `${providerKind}:${provider.id}`;

  const matchedSlot = useSyncExternalStore(
    subscribePluginSlots,
    () => findMatchingProviderIconSlot(providerKind, provider.id),
    () => undefined,
  );

  const glyphName =
    typeof provider.icon === "string" ? provider.icon : provider.icon?.glyph;

  const builtInIcon =
    provider.logoUrl != null ? (
      <span
        data-provider-logo={provider.logoUrl}
        className="inline-block size-full shrink-0 bg-current"
        style={buildLogoMaskStyle(provider.logoUrl)}
      />
    ) : (
      <Icon
        name={glyphName ?? fallback}
        fallback={fallback}
        className="size-full"
        aria-hidden="true"
      />
    );

  const CustomIconComponent = matchedSlot?.icon;
  const allowCustomRender =
    matchedSlot !== undefined &&
    CustomIconComponent !== undefined &&
    !trail.includes(trailKey);

  return (
    <span
      className={cn(
        "inline-flex size-6 min-h-max min-w-max shrink-0 items-center justify-center",
        className,
      )}
      style={resolveTintStyle(provider.strings?.iconTint)}
      role={ariaLabel ? "img" : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaHidden ?? (ariaLabel ? undefined : true)}
    >
      {allowCustomRender ? (
        <ActiveProviderIconTrail.Provider value={[...trail, trailKey]}>
          <FallbackIconBoundary
            key={createPluginRemountKey({
              pluginId: matchedSlot.pluginId,
              id: trailKey,
              generation: matchedSlot.generation,
            })}
            fallback={builtInIcon}
          >
            <CustomIconComponent className="size-full" />
          </FallbackIconBoundary>
        </ActiveProviderIconTrail.Provider>
      ) : (
        builtInIcon
      )}
    </span>
  );
}
