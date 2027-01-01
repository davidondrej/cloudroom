import type { EnvironmentMachineSelection, JsonValue } from "@cloudroom/domain";
import type { CreateThreadRequest, SystemEnvironmentProvider } from "@cloudroom/server-contract";
import { parseEnvironmentValue } from "@/components/pickers/environment-picker-value";

export function resolveRootComposeThreadEnvironment(args: {
  environmentValue: string;
  projectId: string | undefined;
  environmentProviders?: readonly SystemEnvironmentProvider[];
  providerHostId?: string | null;
  providerMachine?: EnvironmentMachineSelection | null;
  providerInputs?: JsonValue | null;
}): CreateThreadRequest["environment"] | null {
  if (!args.projectId) return null;
  const parsed = parseEnvironmentValue(args.environmentValue);
  if (!parsed) return null;
  if (parsed.type === "reuse") return parsed.environmentId ? { type: "reuse", environmentId: parsed.environmentId } : null;

  const provider = args.environmentProviders?.find((p) => p.id === parsed.environmentProviderId);
  if (!provider) return null;

  const machine = args.providerMachine ?? (args.providerHostId != null ? { type: "existing" as const, hostId: args.providerHostId } : null);
  if (!machine && !provider.machineProviderId) return null;

  const inputs = provider.inputs === null ? null : (args.providerInputs ?? null);
  if (provider.inputs !== null && inputs === null) return null;

  return { type: "provider", environmentProviderId: provider.id, ...(machine ? { machine } : {}), inputs };
}
