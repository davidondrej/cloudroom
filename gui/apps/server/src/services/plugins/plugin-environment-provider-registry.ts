import type {
  NormalizedPluginEnvironmentComposition,
  NormalizedPluginEnvironmentProvider,
} from "@cloudroom/plugin-sdk/internal/host-policy";
import {
  DEFAULT_PLUGIN_HOOK_TIMEOUT_MS,
  invokeBridgedProvider,
  type PluginHookInvocation,
} from "./plugin-hook-registry.js";

export interface PluginEnvironmentProviderRecord {
  pluginId: string;
  provider: NormalizedPluginEnvironmentProvider;
  icon?: { bytes: Uint8Array; contentType: string; hash: string };
}

export interface PluginEnvironmentCompositionRecord {
  pluginId: string;
  composition: NormalizedPluginEnvironmentComposition;
  icon?: { bytes: Uint8Array; contentType: string; hash: string };
}

export interface PluginEnvironmentProviderBridge {
  listEnvironmentCompositions?(): PluginEnvironmentCompositionRecord[];
  listEnvironmentProviders(): PluginEnvironmentProviderRecord[];
  getEnvironmentProvider(
    id: string,
  ): PluginEnvironmentProviderRecord | undefined;
  invokeProvider<T>(
    pluginId: string,
    label: string,
    run: () => Promise<T>,
  ): Promise<PluginHookInvocation<T>>;
  readonly decisionTimeoutMs: number;
}

let activeBridge: PluginEnvironmentProviderBridge | undefined;
let providerRecheckCallback: ((pluginId: string) => void) | undefined;
let provisioningRecheckCallback: ((threadId: string) => void) | undefined;

export function setPluginEnvironmentProviderBridge(
  next: PluginEnvironmentProviderBridge | undefined,
): void {
  activeBridge = next;
}

export function listEnvironmentCompositions(): PluginEnvironmentCompositionRecord[] {
  return activeBridge?.listEnvironmentCompositions?.() ?? [];
}

export function listEnvironmentProviders(): PluginEnvironmentProviderRecord[] {
  return activeBridge ? activeBridge.listEnvironmentProviders() : [];
}

export function getEnvironmentProvider(
  id: string,
): PluginEnvironmentProviderRecord | undefined {
  return activeBridge?.getEnvironmentProvider(id);
}

export function invokeEnvironmentProvider<T>(
  record: PluginEnvironmentProviderRecord,
  label: string,
  run: () => Promise<T>,
): Promise<PluginHookInvocation<T>> {
  return invokeBridgedProvider(activeBridge, record.pluginId, label, run);
}

export function environmentProviderDecisionTimeoutMs(): number {
  return activeBridge?.decisionTimeoutMs ?? DEFAULT_PLUGIN_HOOK_TIMEOUT_MS;
}

export function setEnvironmentProviderRecheckHandler(
  handler: ((pluginId: string) => void) | undefined,
): void {
  providerRecheckCallback = handler;
}

export function requestEnvironmentProviderRecheck(pluginId: string): void {
  providerRecheckCallback?.(pluginId);
}

export function setEnvironmentProvisioningRecheckHandler(
  handler: ((threadId: string) => void) | undefined,
): void {
  provisioningRecheckCallback = handler;
}

export function requestEnvironmentProvisioningRecheck(threadId: string): void {
  provisioningRecheckCallback?.(threadId);
}
