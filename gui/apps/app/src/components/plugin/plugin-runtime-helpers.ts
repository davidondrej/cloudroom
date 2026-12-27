/**
 * Shared runtime safety primitives for executing untrusted plugin UI callbacks,
 * extracting human-readable failure text, and computing generation-scoped React keys.
 */

export interface PluginRemountDescriptor {
  readonly pluginId: string;
  readonly id: string;
  readonly generation: number;
}

export interface SafePluginCallbackInvocation {
  readonly pluginId: string;
  readonly slotLabel: string;
  readonly itemId: string;
  readonly execute: () => unknown;
}

export function formatPluginError(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

export function createPluginRemountKey(
  slot: PluginRemountDescriptor,
  options?: {
    readonly prefix?: string;
    readonly suffix?: readonly string[];
  },
): string {
  const segments: string[] = [];
  if (options?.prefix) segments.push(options.prefix);
  segments.push(slot.pluginId, slot.id, String(slot.generation));
  if (options?.suffix) {
    for (const part of options.suffix) {
      segments.push(part);
    }
  }
  return segments.join("/");
}

export function invokePluginCallbackSafely({
  pluginId,
  slotLabel,
  itemId,
  execute,
}: SafePluginCallbackInvocation): void {
  const reportFailure = (failure: unknown): void => {
    console.warn(
      `[plugin:${pluginId}] ${slotLabel} "${itemId}" failed: ${formatPluginError(failure)}`,
    );
  };

  try {
    const outcome = execute();
    if (outcome instanceof Promise) {
      void outcome.catch(reportFailure);
    }
  } catch (failure) {
    reportFailure(failure);
  }
}
