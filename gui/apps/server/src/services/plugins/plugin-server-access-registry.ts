import type { ServerAccessProviderDeclaration } from "@cloudroom/plugin-sdk";

export interface ServerAccessProviderRecord {
  pluginId: string;
  provider: ServerAccessProviderDeclaration;
}

export interface ServerAccessBridge {
  list(): ServerAccessProviderRecord[];
  invoke<T>(pluginId: string, run: () => Promise<T>): Promise<T>;
}

let activeBridge: ServerAccessBridge | undefined;
let activeRecheckHandler: ((pluginId: string) => void) | undefined;

export function setServerAccessBridge(
  value: ServerAccessBridge | undefined,
): void {
  activeBridge = value;
}

export function listServerAccessProviders(): ServerAccessProviderRecord[] {
  return activeBridge ? activeBridge.list() : [];
}

export async function invokeServerAccessProvider<T>(
  record: ServerAccessProviderRecord,
  run: () => Promise<T>,
): Promise<T> {
  if (activeBridge === undefined) {
    throw new Error("Server access provider is unavailable");
  }
  return activeBridge.invoke(record.pluginId, run);
}

export function setServerAccessRecheckHandler(
  handler: ((pluginId: string) => void) | undefined,
): void {
  activeRecheckHandler = handler;
}

export function requestServerAccessRecheck(pluginId: string): void {
  activeRecheckHandler?.(pluginId);
}
