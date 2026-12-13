import { COMPUTER, getHostPathComparisonKey } from "@cloudroom/domain";
import { serverAccess } from "../services/machines/server-access.js";
import {
  getNonDestroyedHost,
  listProjectSourcesByHost,
  listPublicProjects,
  updateHost,
} from "@cloudroom/db";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { HOST_DAEMON_PROTOCOL_VERSION } from "@cloudroom/host-daemon-contract";
import type { AppDeps } from "../types.js";
import {
  getProviderInstallations,
  lastProviderInstallationStatus,
  reportProviderCliInstallResult,
  runProviderCliInstall,
} from "../services/system/provider-installations.js";
import type { PluginService } from "../services/plugins/plugin-service.js";
import { observeProviderUpdates } from "../services/system/provider-auto-update.js";
import { COMMAND_TIMEOUT_MS } from "../constants.js";
import { ApiError, errorToResponse } from "../errors.js";
import {
  getGateAuthKind,
  type GateAuthHeaderReader,
} from "../request-context.js";
import {
  listPublicHostsWithStatus,
  requireNonDestroyedHostWithStatus,
  requirePublicStandardProject,
} from "../services/lib/entity-lookup.js";
import {
  assertUsableHostId,
  resolvePrimaryHostId,
} from "../services/hosts/primary-host.js";
import { issueHostEnrollKey } from "../services/hosts/host-enrollment.js";
import {
  callHostOnlineRpcForWork,
  callHostRetryableOnlineRpc,
} from "../services/hosts/online-rpc.js";
import { handleHostRemoved } from "../internal/session-owner-side-effects.js";
import {
  submitMachine,
  requestMachineRemoval,
  startMachineResume,
  startMachineSuspension,
  startMachineReconciliation,
  retryMachineCleanup,
  forgetMachine,
  sweepProviderMachine,
} from "../services/machines/provider-orchestration.js";
import { getMachineEnrollmentService } from "../services/machines/machine-services.js";
import { manualHostCommand } from "../services/machines/manual-provider.js";

const FOLDER_PICKER_TIMEOUT_MS = 10 * 60 * 1000;

function providerCliInstallEventsToNdjson(events: readonly unknown[]): string {
  return events.map((event) => `${JSON.stringify(event)}\n`).join("");
}

const textEncoder = new TextEncoder();
// Well under undici's 300s headers and body timeouts, so a slow install never times out its caller (#4444).
export const PROVIDER_CLI_INSTALL_KEEPALIVE_MS = 15_000;

/** Sends the headers now and a blank line (which readers skip) every few seconds, then the install's lines. */
function streamProviderCliInstall(lines: Promise<string>): Response {
  let keepalive: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(textEncoder.encode(text));
        } catch {} // The client already left.
      };
      keepalive = setInterval(
        () => send("\n"),
        PROVIDER_CLI_INSTALL_KEEPALIVE_MS,
      );
      void lines
        .then(
          (text) => {
            send(text);
            try {
              controller.close();
            } catch {}
          },
          (error) => controller.error(error),
        )
        .finally(() => clearInterval(keepalive));
    },
    // The client left: the install runs on, as it did before this streamed.
    cancel() {
      clearInterval(keepalive);
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function requireMutableHost(deps: AppDeps, hostId: string) {
  const host = getNonDestroyedHost(deps.db, hostId);
  if (!host) {
    throw new ApiError(404, "host_not_found", "Host not found");
  }
  return host;
}

function assertHostManagementAllowed(context: GateAuthHeaderReader): void {
  if (getGateAuthKind(context) === "machine") {
    throw new ApiError(
      403,
      "machine_host_management_forbidden",
      "Machine credentials cannot manage hosts",
    );
  }
}

async function revokeConnectMachineCredential(
  deps: AppDeps,
  plugins: PluginService,
  machineId: string,
): Promise<string | null> {
  try {
    const connectPlugin = plugins
      .list()
      .find((plugin) => plugin.source === "builtin:connect");
    if (!connectPlugin) throw new Error("connect plugin is not installed");
    const handler = plugins.getRpcHandler(connectPlugin.id, "revokeMachine");
    if (handler.outcome !== "found") {
      throw new Error(`connect plugin revoke handler is ${handler.outcome}`);
    }
    const result = await plugins.invokeRpcHandler(
      connectPlugin.id,
      "revokeMachine",
      handler.value,
      { machineId },
      { kind: "client" },
    );
    if (!result.ok) throw new Error(result.error.message);
    return null;
  } catch (error) {
    const message = `Host was removed locally, but its Cloudroom Connect machine credential could not be revoked. Its relay access stays until the ${COMPUTER} signs out of Cloudroom.`;
    deps.logger.error({ err: error, machineId }, message);
    return message;
  }
}

export function registerHostRoutes(
  app: Hono,
  deps: AppDeps,
  plugins: PluginService,
): void {
  const { del, get, patch, post } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  const routes = publicApiRoutes.hosts;

  post(routes.create, async (context, payload) => {
    assertHostManagementAllowed(context);
    return context.json(await submitMachine(deps, payload), 201);
  });

  post(routes.createJoinCode, async (context, payload) => {
    assertHostManagementAllowed(context);
    const issued = await issueHostEnrollKey(deps, {
      enrollSource: "public-multi-machine",
    });
    return context.json(
      {
        joinCode: issued.enrollKey.key,
        hostId: issued.hostId,
        expiresAt: issued.enrollKey.expiresAt,
      },
      201,
    );
  });

  get(routes.list, (context, query) =>
    context.json(
      listPublicHostsWithStatus(deps, {
        includeCreating: query.includeCreating === "true",
      }),
    ),
  );

  get(routes.get, (context) =>
    context.json({
      ...requireNonDestroyedHostWithStatus(deps, context.req.param("id")),
      connectMachineId: requireMutableHost(deps, context.req.param("id"))
        .connectMachineId,
    }),
  );

  get(routes.enrollmentCommand, async (context) => {
    assertHostManagementAllowed(context);
    requireMutableHost(deps, context.req.param("id"));
    return context.json(
      await manualHostCommand(
        getMachineEnrollmentService(deps),
        context.req.param("id"),
      ),
    );
  });

  patch(routes.update, (context, payload) => {
    assertHostManagementAllowed(context);
    const hostId = context.req.param("id");
    requireMutableHost(deps, hostId);
    const updated = updateHost(deps.db, deps.hub, hostId, {
      name: payload.name,
    });
    if (!updated) {
      throw new ApiError(404, "host_not_found", "Host not found");
    }
    deps.hub.notifyHost(hostId, ["host-connected"]);
    return context.json(requireNonDestroyedHostWithStatus(deps, updated.id));
  });

  patch(routes.updatePermissionCeiling, (context, payload) => {
    assertHostManagementAllowed(context);
    const hostId = context.req.param("id");
    requireMutableHost(deps, hostId);
    const updated = updateHost(deps.db, deps.hub, hostId, {
      maxPermissionMode: payload.maxPermissionMode,
    });
    if (!updated) {
      throw new ApiError(404, "host_not_found", "Host not found");
    }
    deps.hub.notifyHost(hostId, ["host-connected"]);
    return context.json(requireNonDestroyedHostWithStatus(deps, updated.id));
  });

  post(routes.retryUpdate, (context) => {
    assertHostManagementAllowed(context);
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

  post(routes.reconcile, (context) => {
    assertHostManagementAllowed(context);
    const hostId = context.req.param("id");
    startMachineReconciliation(deps, hostId);
    return context.json(requireNonDestroyedHostWithStatus(deps, hostId), 202);
  });

  post(routes.suspend, (context) => {
    assertHostManagementAllowed(context);
    const hostId = context.req.param("id");
    startMachineSuspension(deps, hostId);
    return context.json(requireNonDestroyedHostWithStatus(deps, hostId), 202);
  });

  post(routes.resume, (context) => {
    assertHostManagementAllowed(context);
    const hostId = context.req.param("id");
    startMachineResume(deps, hostId);
    return context.json(requireNonDestroyedHostWithStatus(deps, hostId), 202);
  });

  post(routes.retryCleanup, async (context) => {
    assertHostManagementAllowed(context);
    await retryMachineCleanup(deps, context.req.param("id"));
    return context.json({ ok: true as const });
  });

  post(routes.forget, async (context) => {
    assertHostManagementAllowed(context);
    await forgetMachine(deps, context.req.param("id"));
    return context.json({ ok: true as const });
  });

  del(routes.delete, async (context) => {
    assertHostManagementAllowed(context);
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
      if (remaining) {
        const failed = remaining.teardownStatus === "failed";
        return context.json({
          ok: true,
          removal: failed ? "failed" : "pending",
          message: failed ? remaining.statusMessage ?? "Machine cleanup failed." : "Machine cleanup is still in progress.",
        } as const);
      }
      return context.json({ ok: true, removal: "removed" } as const);
    }

    await serverAccess.release(deps, { key: hostId, hostId });
    await deps.machineAuth.revokeHostAuthKeys({
      hostId,
    });
    const sessionId = deps.hub.getDaemonSessionIdForHost(hostId);
    if (sessionId) {
      handleHostRemoved(deps, { hostId, sessionId });
    }
    updateHost(deps.db, deps.hub, hostId, { destroyedAt: Date.now() });
    deps.lifecycleDedupers.providerModelCatalogs.forgetHost(deps, hostId);
    const revokeWarning =
      host.connectMachineId !== null
        ? await revokeConnectMachineCredential(
            deps,
            plugins,
            host.connectMachineId,
          )
        : null;
    if (revokeWarning !== null) {
      return context.json({
        ok: true,
        removal: "failed",
        message: revokeWarning,
      } as const);
    }
    return context.json({ ok: true, removal: "removed" } as const);
  });

  get(routes.directory, async (context, query) => {
    const hostId = context.req.param("id");
    assertUsableHostId(deps, { hostId });
    const result = await callHostRetryableOnlineRpc(deps, {
      hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: {
        type: "host.browse_directory",
        ...(query.path ? { path: query.path } : {}),
        ...(query.search !== undefined ? { search: query.search } : {}),
      },
    });
    return context.json(withProjectIds(deps, hostId, result));
  });

  get(routes.cloneDefaultPath, async (context, query) => {
    const hostId = context.req.param("id");
    assertUsableHostId(deps, { hostId });
    const project = requirePublicStandardProject(deps.db, query.projectId);
    const result = await callHostRetryableOnlineRpc(deps, {
      hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: {
        type: "project.clone_default_path",
        projectSlug: project.name,
      },
    });
    return context.json(result);
  });

  post(routes.pathsExist, async (context, payload) => {
    const hostId = context.req.param("id");
    assertUsableHostId(deps, { hostId });
    const result = await callHostRetryableOnlineRpc(deps, {
      hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: {
        type: "host.paths_exist",
        paths: payload.paths,
      },
    });
    return context.json(result);
  });

  post(routes.pickFolder, async (context, payload) => {
    const hostId = context.req.param("id");
    assertUsableHostId(deps, { hostId });
    if (payload.clientHostId !== hostId) {
      throw new ApiError(
        409,
        "native_picker_unavailable",
        "Native folder picker is only available when the browser helper and work host are on the same machine",
      );
    }
    const result = await callHostOnlineRpcForWork(deps, {
      hostId,
      timeoutMs: FOLDER_PICKER_TIMEOUT_MS,
      command: {
        type: "host.pick_folder",
      },
    });
    return context.json(result);
  });

  get(routes.providerCliStatus, async (context) => {
    const hostId = context.req.param("id");
    const host = requireNonDestroyedHostWithStatus(deps, hostId);
    const result = await getProviderInstallations(deps, { hostId });
    if (host.type === "persistent" && host.lifecycle.phase === "active" && host.status === "connected") {
      observeProviderUpdates(deps, hostId, result);
    }
    return context.json(result);
  });

  post(routes.providerCliInstall, async (context, payload) => {
    const hostId = context.req.param("id");
    assertUsableHostId(deps, { hostId });
    const started = Date.now();
    const prior = lastProviderInstallationStatus(deps, hostId, payload.provider);
    let accept: () => void = () => {};
    const accepted = new Promise<void>((resolve) => {
      accept = resolve;
    });
    const install = runProviderCliInstall(deps, {
      hostId,
      provider: payload.provider,
      actionKind: payload.actionKind,
      onAccepted: accept,
    });
    // An unknown provider or a missing bridge still answers with its own HTTP error.
    await Promise.race([accepted, install]);
    const lines = install.then(
      (events) => {
        reportProviderCliInstallResult({
          provider: payload.provider,
          trigger: "manual",
          action: payload.actionKind,
          startedAt: started,
          events,
          fromVersion: prior?.currentVersion ?? null,
          targetVersion: prior?.latestVersion ?? null,
          saveToDb:
            payload.provider === "claude-code" || payload.provider === "codex",
        });
        return providerCliInstallEventsToNdjson(events);
      },
      // The headers went out already: send the HTTP error as the last line, and the SDK throws it as before.
      async (error: unknown) => {
        const response = errorToResponse(error, deps.logger, context.req);
        return `${JSON.stringify({ error: { status: response.status, body: await response.json() } })}\n`;
      },
    );
    return streamProviderCliInstall(lines);
  });
}

/** Marks the folders that a visible project already uses, so the picker selects that project instead of adding a copy. */
function withProjectIds<
  T extends { directory: string; entries: { path: string }[] },
>(deps: AppDeps, hostId: string, listing: T): T & { projectId?: string } {
  const visible = new Set(listPublicProjects(deps.db).map((project) => project.id));
  const byPath = new Map(
    listProjectSourcesByHost(deps.db, hostId)
      .filter((source) => visible.has(source.projectId))
      .map((source) => [getHostPathComparisonKey(source.path), source.projectId]),
  );
  const projectId = byPath.get(getHostPathComparisonKey(listing.directory));
  return {
    ...listing,
    ...(projectId ? { projectId } : {}),
    entries: listing.entries.map((entry) => {
      const projectId = byPath.get(getHostPathComparisonKey(entry.path));
      return projectId ? { ...entry, projectId } : entry;
    }),
  };
}
