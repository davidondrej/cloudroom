import {
  createContext,
  useContext,
  type ComponentType,
  type ReactNode,
} from "react";
import type { ResolvedReplacement } from "@/lib/plugins/resolvers";
import { PluginSlotMount } from "./PluginSlotMount";
import {
  createPluginRemountKey,
  type PluginRemountDescriptor,
} from "./plugin-runtime-helpers";

const OriginalSlotNodeContext = createContext<ReactNode>(null);

export function RenderOriginalSlot() {
  return useContext(OriginalSlotNodeContext);
}

export function PluginReplacementSlot<
  TRegistration extends PluginRemountDescriptor,
>({
  children,
  instanceId,
  onCrash,
  original,
  replacement,
  retryKey,
  slotKind,
}: {
  children: (registration: TRegistration, Original: ComponentType) => ReactNode;
  instanceId?: string;
  onCrash?: (pluginId: string) => void;
  original: ReactNode;
  replacement: ResolvedReplacement<TRegistration>;
  retryKey?: string;
  slotKind: string;
}) {
  if (replacement.kind === "owner") {
    return original;
  }

  const slot = replacement.registration;
  return (
    <OriginalSlotNodeContext.Provider value={original}>
      <PluginSlotMount
        key={createPluginRemountKey(slot)}
        pluginId={slot.pluginId}
        slotKind={slotKind}
        slotId={slot.id}
        instanceId={instanceId}
        retryKey={retryKey}
        crashFallback={<RenderOriginalSlot />}
        onCrash={onCrash}
      >
        {children(slot, RenderOriginalSlot)}
      </PluginSlotMount>
    </OriginalSlotNodeContext.Provider>
  );
}
