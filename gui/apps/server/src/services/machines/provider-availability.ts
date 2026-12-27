import {
  acceptsEmptyInputs,
  parseProviderAvailabilityInvocation,
} from "../lib/provider-availability.js";
import {
  invokeMachineProvider,
  machineProviderDecisionTimeoutMs,
  type PluginMachineProviderRecord,
} from "../plugins/plugin-machine-provider-registry.js";
import { decideWithinBox } from "../threads/dispatch-hooks.js";

function invokeForProvider<T>(
  record: PluginMachineProviderRecord,
  suffix: string,
  task: () => Promise<T>,
) {
  return invokeMachineProvider(
    record,
    `"${record.provider.id}" machine provider ${suffix}`,
    task,
  );
}

export function machineProviderAcceptsEmptyInputs(
  record: PluginMachineProviderRecord,
): Promise<boolean> {
  return acceptsEmptyInputs(record.provider, (run) =>
    invokeForProvider(record, "empty inputs", run),
  );
}

export async function machineProviderUnavailableReason(
  record: PluginMachineProviderRecord,
): Promise<string | null> {
  const check = record.provider.availability;
  if (!check) {
    return null;
  }

  const budgetMs = machineProviderDecisionTimeoutMs();
  const boxed = () => decideWithinBox(() => Promise.resolve(check()), budgetMs);
  const raw = await invokeForProvider(record, "availability", boxed);
  const resolved = parseProviderAvailabilityInvocation(record.pluginId, raw);

  if (resolved.ok) {
    return resolved.availability.status === "available"
      ? null
      : resolved.availability.message;
  }
  return resolved.message;
}
