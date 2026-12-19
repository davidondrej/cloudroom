import { Suspense, type ComponentType, type ReactNode } from "react";
import { PluginReplacementSlot } from "@/components/plugin/PluginReplacementSlot";
import { deprecatedOriginalAlias } from "@/lib/plugin-sdk-deprecated-aliases";
import type { ResolvedReplacement } from "@/lib/plugin-slot-resolvers";

interface ReplacementRegistrationBase {
  generation: number;
  id: string;
  pluginId: string;
}

export function CodeReplacementFrame<
  TRegistration extends ReplacementRegistrationBase,
>({
  builtIn,
  className,
  fallback,
  renderPlugin,
  replacement,
  slotKind,
}: {
  builtIn: ReactNode;
  className?: string;
  fallback: ReactNode;
  renderPlugin: (
    registration: TRegistration,
    delegates: {
      Original: ComponentType;
      experimental_Original: ComponentType;
    },
  ) => ReactNode;
  replacement: ResolvedReplacement<TRegistration>;
  slotKind: string;
}) {
  return (
    <PluginReplacementSlot
      original={<Suspense fallback={fallback}>{builtIn}</Suspense>}
      replacement={replacement}
      slotKind={slotKind}
    >
      {(slot, Original) => (
        <div className={className}>
          {renderPlugin(slot, {
            Original,
            experimental_Original: deprecatedOriginalAlias(Original),
          })}
        </div>
      )}
    </PluginReplacementSlot>
  );
}
