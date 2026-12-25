import { validatePluginMachineProviderDeclaration } from "@cloudroom/plugin-sdk/internal/host-policy";
import { invokePluginInline } from "../plugins/plugin-hook-registry.js";
import type {
  PluginMachineProviderBridge,
  PluginMachineProviderRecord,
} from "../plugins/plugin-machine-provider-registry.js";
import type { MachineEnrollments } from "./enrollments.js";
import type { MachineEnrollmentService } from "./machine-services.js";
import { manualEnrollmentCommand } from "./manual-enrollment-command.js";

const CORE_OWNER_ID = "core";
const CONNECTION_WINDOW_MS = 15 * 60_000;

function formatManualHostName(hostId: string): string {
  return `Manual machine ${hostId.replace(/[^a-z0-9]/giu, "").slice(-6)}`;
}

export function createManualMachineProviderRecord(
  enrollments: MachineEnrollments,
): PluginMachineProviderRecord {
  const provider = validatePluginMachineProviderDeclaration({
    id: "manual",
    displayName: "Manual machine setup",
    description:
      "Run one command on a machine you already have to connect it to this server.",
    icon: "Terminal",
    create: async ({ checkpoint, key, report, signal }) => {
      signal.throwIfAborted();
      const resource = { key };
      await checkpoint(resource);
      report.step("Preparing machine enrollment");

      try {
        const prepared = await enrollments.prepare({ key, signal });
        report.step("Run the enrollment command shown below");
        const connected = await enrollments.waitForConnection({
          enrollmentId: prepared.id,
          signal,
          timeoutMs: CONNECTION_WINDOW_MS,
        });
        report.step("Machine connected");
        return {
          status: "created",
          name: formatManualHostName(connected.hostId),
          resource,
        };
      } catch (err) {
        enrollments.clearPending(key);
        throw err;
      }
    },
    reconcileCleanup: async () => ({ status: "removed" }),
    remove: async ({ hostId, report }) => {
      report.step(
        `Uninstall the machine service with its original installer: install-machine.sh --uninstall --host-id ${hostId}`,
      );
      return { status: "removed" };
    },
  });

  return { pluginId: CORE_OWNER_ID, provider };
}

export function withManualMachineProvider(
  upstream: PluginMachineProviderBridge,
  enrollments: MachineEnrollmentService,
): PluginMachineProviderBridge {
  const builtin = createManualMachineProviderRecord(
    enrollments.forOwner(CORE_OWNER_ID),
  );
  const builtinId = builtin.provider.id;

  return {
    decisionTimeoutMs: upstream.decisionTimeoutMs,
    listMachineProviders: () => [
      builtin,
      ...upstream
        .listMachineProviders()
        .filter((rec) => rec.provider.id !== builtinId),
    ],
    getMachineProvider: (providerId) =>
      providerId === builtinId
        ? builtin
        : upstream.getMachineProvider(providerId),
    invokeProvider: (pluginId, label, fn) =>
      pluginId === CORE_OWNER_ID
        ? invokePluginInline(fn)
        : upstream.invokeProvider(pluginId, label, fn),
  };
}

export async function manualHostCommand(
  enrollments: MachineEnrollmentService,
  hostId: string,
): Promise<{ command: string; expiresAt: number } | null> {
  const bootstrap = await enrollments.pendingBootstrapForHost({
    hostId,
    owner: CORE_OWNER_ID,
  });
  if (!bootstrap) {
    return null;
  }
  return {
    command: manualEnrollmentCommand(bootstrap),
    expiresAt: bootstrap.expiresAt,
  };
}
