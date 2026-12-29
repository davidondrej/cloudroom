import { getNonDestroyedHost, updateHost } from "@cloudroom/db";
import { COMPUTER } from "@cloudroom/domain";
import { HOST_DAEMON_PROTOCOL_VERSION } from "@cloudroom/host-daemon-contract";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import { handleHostRemoved } from "../../internal/session-owner-side-effects.js";
import {
  getGateAuthKind,
  type GateAuthHeaderReader,
} from "../../request-context.js";
import { issueHostEnrollKey } from "../../services/hosts/host-enrollment.js";
import { resolvePrimaryHostId } from "../../services/hosts/primary-host.js";
import {
  listPublicHostsWithStatus,
  requireNonDestroyedHostWithStatus,
} from "../../services/lib/entity-lookup.js";
import { getMachineEnrollmentService } from "../../services/machines/machine-services.js";
import { manualHostCommand } from "../../services/machines/manual-provider.js";
import {
  forgetMachine,
  requestMachineRemoval,
  retryMachineCleanup,
  startMachineReconciliation,
  startMachineResume,
  startMachineSuspension,
  submitMachine,
  sweepProviderMachine,
} from "../../services/machines/provider-orchestration.js";
import { serverAccess } from "../../services/machines/server-access.js";
import type { PluginService } from "../../services/plugins/plugin-service.js";
import { endTerminals } from "../../services/terminals/terminals.js";
import type { AppDeps } from "../../types.js";

function requireMutableHost(deps: AppDeps, hostId: string) {
  const row = getNonDestroyedHost(deps.db, hostId);
  if (!row) {
    throw new ApiError(404, "host_not_found", "Host not found");
  }
  return row;
}

function rejectMachineCredentials(context: GateAuthHeaderReader): void {
  if (getGateAuthKind(context) === "machine") {
    throw new ApiError(
      403,
      "machine_host_management_forbidden",
      "Machine credentials cannot manage hosts",
    );
  }
}

async function tryRevokeConnectCredential(
  deps: AppDeps,
  plugins: PluginService,
  machineId: string,
): Promise<string | null> {
  try {
    const connect = plugins
      .list()
      .find((entry) => entry.source === "builtin:connect");
    if (!connect) {
      throw new Error("connect plugin is not installed");
    }
    const handler = plugins.getRpcHandler(connect.id, "revokeMachine");
    if (handler.outcome !== "found") {
      throw new Error(`connect plugin revoke handler is ${handler.outcome}`);
    }
    const result = await plugins.invokeRpcHandler(
      connect.id,
      "revokeMachine",
      handler.value,
      { machineId },
      { kind: "client" },
    );
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    return null;
  } catch (error) {
    const warning = `Host was removed locally, but its Cloudroom Connect machine credential could not be revoked. Its relay access stays until the ${COMPUTER} signs out of Cloudroom.`;
    deps.logger.error({ err: error, machineId }, warning);
    return warning;
  }
}

function applyHostFieldPatch(
  deps: AppDeps,
  hostId: string,
  patch: Parameters<typeof updateHost>[3],
) {
  requireMutableHost(deps, hostId);
  const updated = updateHost(deps.db, deps.hub, hostId, patch);
  if (!updated) {
    throw new ApiError(404, "host_not_found", "Host not found");
  }
  deps.hub.notifyHost(hostId, ["host-connected"]);
  return requireNonDestroyedHostWithStatus(deps, updated.id);
}

async function removeManualHost(
  deps: AppDeps,
  plugins: PluginService,
  hostId: string,
  connectMachineId: string | null,
) {
  await serverAccess.release(deps, { hostId, key: hostId });
  await deps.machineAuth.revokeHostAuthKeys({ hostId });

  endTerminals(deps, { hostId }, "daemon-disconnect");
  const sessionId = deps.hub.getDaemonSessionIdForHost(hostId);
  if (sessionId) {
    handleHostRemoved(deps, { hostId, sessionId });
  }
  updateHost(deps.db, deps.hub, hostId, { destroyedAt: Date.now() });
  deps.lifecycleDedupers.providerModelCatalogs.forgetHost(deps, hostId);

  if (connectMachineId !== null) {
    const warning = await tryRevokeConnectCredential(
      deps,
      plugins,
      connectMachineId,
    );
    if (warning !== null) {
      return { message: warning, ok: true, removal: "failed" } as const;
    }
  }
  return { ok: true, removal: "removed" } as const;
}

export function registerHostLifecycleRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
  plugins: PluginService,
): void {
  const endpoints = publicApiRoutes.hosts;

  router.post(endpoints.create, async (context, payload) => {
    rejectMachineCredentials(context);
    return context.json(await submitMachine(deps, payload), 201);
  });

  router.post(endpoints.createJoinCode, async (context) => {
    rejectMachineCredentials(context);
    const { enrollKey, hostId } = await issueHostEnrollKey(deps, {
      enrollSource: "public-multi-machine",
    });
    return context.json(
      { expiresAt: enrollKey.expiresAt, hostId, joinCode: enrollKey.key },
      201,
    );
  });

  router.get(endpoints.list, (context, query) =>
    context.json(
      listPublicHostsWithStatus(deps, {
        includeCreating: query.includeCreating === "true",
      }),
    ),
  );

  router.get(endpoints.get, (context) => {
    const hostId = context.req.param("id");
    const statusView = requireNonDestroyedHostWithStatus(deps, hostId);
    const mutable = requireMutableHost(deps, hostId);
    return context.json({
      ...statusView,
      connectMachineId: mutable.connectMachineId,
    });
  });

  router.get(endpoints.enrollmentCommand, async (context) => {
    rejectMachineCredentials(context);
    const hostId = context.req.param("id");
    requireMutableHost(deps, hostId);
    return context.json(
      await manualHostCommand(getMachineEnrollmentService(deps), hostId),
    );
  });

  router.patch(endpoints.update, (context, payload) => {
    rejectMachineCredentials(context);
    return context.json(
      applyHostFieldPatch(deps, context.req.param("id"), {
        name: payload.name,
      }),
    );
  });

  router.patch(endpoints.updatePermissionCeiling, (context, payload) => {
    rejectMachineCredentials(context);
    return context.json(
      applyHostFieldPatch(deps, context.req.param("id"), {
        maxPermissionMode: payload.maxPermissionMode,
      }),
    );
  });

  router.post(endpoints.retryUpdate, (context) => {
    rejectMachineCredentials(context);
    const hostId = context.req.param("id");
    const host = requireMutableHost(deps, hostId);
    if (host.lastRejectedProtocolVersion === null) {
      throw new ApiError(
        409,
        "host_update_not_needed",
        "The machine is not waiting for a protocol update",
      );
    }
    if (host.lastRejectedProtocolVersion >= HOST_DAEMON_PROTOCOL_VERSION) {
      throw new ApiError(
        409,
        "host_cannot_self_update",
        "The machine daemon is not older than this server",
      );
    }
    deps.hub.requestHostProtocolUpdateRetry(hostId);
    return context.json({ ok: true as const });
  });

  const asyncTransitions = [
    [endpoints.reconcile, startMachineReconciliation],
    [endpoints.suspend, startMachineSuspension],
    [endpoints.resume, startMachineResume],
  ] as const;
  for (const [endpoint, trigger] of asyncTransitions) {
    router.post(endpoint, (context) => {
      rejectMachineCredentials(context);
      const hostId = context.req.param("id");
      trigger(deps, hostId);
      return context.json(requireNonDestroyedHostWithStatus(deps, hostId), 202);
    });
  }

  router.post(endpoints.retryCleanup, async (context) => {
    rejectMachineCredentials(context);
    await retryMachineCleanup(deps, context.req.param("id"));
    return context.json({ ok: true as const });
  });

  router.post(endpoints.forget, async (context) => {
    rejectMachineCredentials(context);
    await forgetMachine(deps, context.req.param("id"));
    return context.json({ ok: true as const });
  });

  router.del(endpoints.delete, async (context) => {
    rejectMachineCredentials(context);
    const hostId = context.req.param("id");
    const host = requireMutableHost(deps, hostId);
    if (resolvePrimaryHostId(deps) === hostId) {
      throw new ApiError(
        400,
        "primary_host_removal_refused",
        "The primary host cannot be removed",
      );
    }

    if (host.machineProviderId !== null) {
      requestMachineRemoval(deps, hostId, true);
      await sweepProviderMachine(deps, hostId, true);
      const remaining = getNonDestroyedHost(deps.db, hostId);
      if (!remaining) {
        return context.json({ ok: true, removal: "removed" } as const);
      }
      const failed = remaining.teardownStatus === "failed";
      return context.json({
        message: failed
          ? (remaining.statusMessage ?? "Machine cleanup failed.")
          : "Machine cleanup is still in progress.",
        ok: true,
        removal: failed ? "failed" : "pending",
      } as const);
    }

    return context.json(
      await removeManualHost(deps, plugins, hostId, host.connectMachineId),
    );
  });
}
