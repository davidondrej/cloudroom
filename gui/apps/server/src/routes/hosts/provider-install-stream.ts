import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import { errorToResponse } from "../../errors.js";
import { assertUsableHostId } from "../../services/hosts/primary-host.js";
import { requireNonDestroyedHostWithStatus } from "../../services/lib/entity-lookup.js";
import { observeProviderUpdates } from "../../services/system/provider-auto-update.js";
import {
  getProviderInstallations,
  lastProviderInstallationStatus,
  reportProviderCliInstallResult,
  runProviderCliInstall,
} from "../../services/system/provider-installations.js";
import type { AppDeps } from "../../types.js";

// Keeps NDJSON responses alive well under undici's 300s headers/body timeouts (#4444).
export const PROVIDER_CLI_INSTALL_KEEPALIVE_MS = 15_000;

const NDJSON_ENCODER = new TextEncoder();
const TELEMETRY_TRACKED_PROVIDERS = new Set(["claude-code", "codex"]);

function buildHeartbeatNdjsonResponse(
  produceLines: () => Promise<string>,
): Response {
  let keepalive: ReturnType<typeof setInterval> | null = null;
  const clearKeepalive = () => {
    if (keepalive !== null) {
      clearInterval(keepalive);
      keepalive = null;
    }
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const writeChunk = (text: string) => {
        try {
          controller.enqueue(NDJSON_ENCODER.encode(text));
        } catch {
          // Stream already closed by disconnecting client.
        }
      };

      keepalive = setInterval(
        () => writeChunk("\n"),
        PROVIDER_CLI_INSTALL_KEEPALIVE_MS,
      );

      void produceLines()
        .then(
          (lines) => {
            writeChunk(lines);
            try {
              controller.close();
            } catch {
              // Ignore close on already-cancelled stream.
            }
          },
          (error) => {
            controller.error(error);
          },
        )
        .finally(clearKeepalive);
    },
    cancel() {
      clearKeepalive();
    },
  });

  return new Response(body, {
    headers: {
      "cache-control": "no-store",
      "content-type": "application/x-ndjson; charset=utf-8",
    },
  });
}

export function registerHostProviderRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.hosts;

  router.get(endpoints.providerCliStatus, async (context) => {
    const hostId = context.req.param("id");
    const host = requireNonDestroyedHostWithStatus(deps, hostId);
    const statuses = await getProviderInstallations(deps, { hostId });
    const canAutoUpdate =
      host.type === "persistent" &&
      host.lifecycle.phase === "active" &&
      host.status === "connected";
    if (canAutoUpdate) {
      observeProviderUpdates(deps, hostId, statuses);
    }
    return context.json(statuses);
  });

  router.post(endpoints.providerCliInstall, async (context, payload) => {
    const hostId = context.req.param("id");
    assertUsableHostId(deps, { hostId });

    const startedAt = Date.now();
    const prior = lastProviderInstallationStatus(
      deps,
      hostId,
      payload.provider,
    );
    let signalAccepted: (() => void) | undefined;
    const accepted = new Promise<void>((resolve) => {
      signalAccepted = resolve;
    });

    const installTask = runProviderCliInstall(deps, {
      actionKind: payload.actionKind,
      hostId,
      onAccepted: () => signalAccepted?.(),
      provider: payload.provider,
    });

    // Fail fast before opening the stream when provider/bridge validation fails.
    await Promise.race([accepted, installTask]);

    return buildHeartbeatNdjsonResponse(async () => {
      try {
        const events = await installTask;
        reportProviderCliInstallResult({
          action: payload.actionKind,
          events,
          fromVersion: prior?.currentVersion ?? null,
          provider: payload.provider,
          saveToDb: TELEMETRY_TRACKED_PROVIDERS.has(payload.provider),
          startedAt,
          targetVersion: prior?.latestVersion ?? null,
          trigger: "manual",
        });
        return events.map((event) => `${JSON.stringify(event)}\n`).join("");
      } catch (error: unknown) {
        const failure = errorToResponse(error, deps.logger, context.req);
        const body: unknown = await failure.json();
        return `${JSON.stringify({ error: { body, status: failure.status } })}\n`;
      }
    });
  });
}
