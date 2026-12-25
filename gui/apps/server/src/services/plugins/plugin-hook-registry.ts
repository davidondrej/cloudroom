import type { PluginHookHandler, PluginHookName } from "@cloudroom/plugin-sdk";
import { errorMessage } from "../lib/error-log-fields.js";

export interface PluginHookRegistration<K extends PluginHookName> {
  pluginId: string;
  handler: PluginHookHandler<K>;
}

export type PluginHookInvocation<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export const DEFAULT_PLUGIN_HOOK_TIMEOUT_MS = 10_000;

export async function invokePluginInline<T>(
  run: () => Promise<T>,
): Promise<PluginHookInvocation<T>> {
  try {
    const value = await run();
    return { ok: true, value };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export async function invokeBridgedProvider<T>(
  bridge:
    | {
        invokeProvider<U>(
          pluginId: string,
          label: string,
          run: () => Promise<U>,
        ): Promise<PluginHookInvocation<U>>;
      }
    | undefined,
  pluginId: string,
  label: string,
  run: () => Promise<T>,
): Promise<PluginHookInvocation<T>> {
  if (!bridge) {
    return { ok: false, error: "plugin runtime is not available" };
  }
  return bridge.invokeProvider(pluginId, label, run);
}

export interface PluginHookProvider {
  listHooks<K extends PluginHookName>(hook: K): PluginHookRegistration<K>[];
  invokeHook<T>(
    pluginId: string,
    label: string,
    run: () => Promise<T>,
  ): Promise<PluginHookInvocation<T>>;
  readonly decisionTimeoutMs: number;
}

let activeHookProvider: PluginHookProvider | undefined;

export function setPluginHookProvider(
  next: PluginHookProvider | undefined,
): void {
  activeHookProvider = next;
}

export function pluginHookProvider(): PluginHookProvider | undefined {
  return activeHookProvider;
}
