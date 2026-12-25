import { createContext, useContext } from "react";

export interface PluginSlotOwnershipRegistry {
  register(owner: symbol, release: () => void): void;
  unregister(owner: symbol): void;
}

export const PluginContext = createContext<string | null>(null);

export const PluginSlotOwnershipContext =
  createContext<PluginSlotOwnershipRegistry | null>(null);

export function usePluginId(): string {
  const activePluginId = useContext(PluginContext);
  if (activePluginId !== null) return activePluginId;
  throw new Error(
    "plugin SDK hooks can only be used inside a plugin slot component",
  );
}
