import type {
  ProviderCliInstallActionKind,
  ProviderCliInstallEvent,
  ProviderCliStatus,
  ProviderCliStatusResponse,
} from "@cloudroom/host-daemon-contract";
import type { ProviderInfo } from "@cloudroom/domain";
import { getAppSettings, getNonDestroyedHost } from "@cloudroom/db";
import { ZodError } from "zod";
import type { WorkSessionDeps } from "../../types.js";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import {
  callHostOnlineRpcForWork,
  callHostRetryableOnlineRpc,
  isHostUnavailableApiError,
} from "../hosts/online-rpc.js";
import {
  reportCliInstall,
  type CliInstallTrigger,
} from "../cloudroom/setup-telemetry.js";
import { listSystemProviderInfos } from "./execution-options.js";
import { resolveBridgeLaunchForProviderId } from "./provider-bridge-launch.js";
import { mapProviderMaintenanceRequests } from "./provider-maintenance-concurrency.js";

export const PROVIDER_INSTALLATION_STATUS_TIMEOUT_MS = 70_000;

type InstallationProvider = Pick<ProviderInfo, "displayName" | "id">;
type ProviderInstallationStatus = Omit<ProviderCliStatus, "displayName">;
type PreparedProviderInstallationRequest = (
  timeoutMs: number,
) => Promise<ProviderInstallationStatus | null>;

interface ProviderInstallationAggregationOptions {
  deadlineMs: number;
  now: () => number;
  onDeadlineExceeded: (provider: InstallationProvider) => void;
  prepare: (
    provider: InstallationProvider,
  ) => PreparedProviderInstallationRequest | null;
}

function canOmitProviderInstallationStatusError(error: unknown): boolean {
  if (error instanceof ZodError) return true;
  return (
    error instanceof ApiError &&
    !isHostUnavailableApiError(error) &&
    (error.status === 502 || error.status === 504)
  );
}

export async function aggregateProviderInstallations(
  providers: readonly InstallationProvider[],
  options: ProviderInstallationAggregationOptions,
): Promise<ProviderCliStatusResponse> {
  const entries = await mapProviderMaintenanceRequests(
    providers,
    async (provider): Promise<[string, ProviderCliStatus] | null> => {
      const request = options.prepare(provider);
      if (request === null) return null;
      const remainingMs = options.deadlineMs - options.now();
      if (remainingMs <= 0) {
        options.onDeadlineExceeded(provider);
        return null;
      }
      const status = await request(Math.min(COMMAND_TIMEOUT_MS, remainingMs));
      return status === null
        ? null
        : [provider.id, { displayName: provider.displayName, ...status }];
    },
  );
  return Object.fromEntries(
    entries.filter(
      (entry): entry is [string, ProviderCliStatus] => entry !== null,
    ),
  );
}

// The last answer per host and provider. A check that fails or times out
// reports it instead of dropping the provider, if it says installed and came
// in the last 5 minutes (#2670). The host answers from a cache of at most 5
// minutes, so a reported answer is at most 10 minutes old.
const LAST_INSTALLATION_MAX_AGE_MS = 5 * 60_000;
const lastInstallations = new WeakMap<
  object,
  Map<string, { at: number; status: ProviderInstallationStatus }>
>();
function lastInstallationsFor(deps: WorkSessionDeps) {
  let answers = lastInstallations.get(deps.db);
  if (!answers) {
    answers = new Map();
    lastInstallations.set(deps.db, answers);
  }
  const oldest = Date.now() - LAST_INSTALLATION_MAX_AGE_MS;
  for (const [key, answer] of answers) {
    if (answer.at < oldest) answers.delete(key);
  }
  return answers;
}

export function lastProviderInstallationStatus(
  deps: WorkSessionDeps,
  hostId: string,
  provider: string,
): ProviderInstallationStatus | null {
  return lastInstallationsFor(deps).get(`${hostId}\0${provider}`)?.status ?? null;
}

export interface ProviderCliInstallSummary {
  ok: boolean;
  repair: boolean;
  code: string | null;
  exitCode: number | null;
  signal: string | null;
  message: string | null;
  fromVersion: string | null;
  targetVersion: string | null;
  actualVersion: string | null;
  installed: boolean | null;
}

/** Drops terminal codes and keeps each line's newest frame: Hermes redraws its status line after a `\r`. */
function withoutRedraws(output: string): string {
  return output
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]/gu, "")
    .split("\n")
    .map((line) => line.split("\r").filter((frame) => frame.trim()).at(-1) ?? "")
    .join("\n");
}

/** Summarizes a CLI install/update stream for both local logs and `cli_install` telemetry. */
export function summarizeProviderCliInstall(
  events: readonly ProviderCliInstallEvent[],
  context: { fromVersion?: string | null; targetVersion?: string | null } = {},
): ProviderCliInstallSummary {
  const ok = events.some((event) => event.type === "completed" && event.success);
  const repair = events.filter((event) => event.type === "started").length > 1;
  const done = events.filter((event) => event.type === "completed").at(-1);
  const error = events.filter((event) => event.type === "error").at(-1);
  const exitCode = done?.type === "completed" ? done.exitCode : null;
  const signal = done?.type === "completed" ? done.signal : null;
  const fromVersion = context.fromVersion ?? null;
  const targetVersion =
    (error?.type === "error" ? error.targetVersion : undefined) ??
    context.targetVersion ??
    null;
  const actualVersion =
    (error?.type === "error" ? error.actualVersion : undefined) ?? null;
  const installed =
    (error?.type === "error" ? error.installed : undefined) ?? null;
  if (ok) {
    return { ok: true, repair, code: null, exitCode, signal, message: null, fromVersion, targetVersion, actualVersion, installed };
  }
  const lastStart = events.map((event) => event.type).lastIndexOf("started");
  // A Hermes timeout keeps the output too, so we see which step it stopped in.
  const hermesTimeout =
    error?.type === "error" &&
    error.provider === "acp-hermes-agent" &&
    error.message === "Provider installation timed out.";
  const output = events
    .slice(lastStart + 1)
    .map((event) => (event.type === "output" ? event.text : ""))
    .join("");
  const tail = (hermesTimeout ? withoutRedraws(output) : output)
    .replace(/\x1b\[[0-9;?]*[A-Za-z]|[⠀-⣿]/gu, "")
    .split("\n")
    .map((line) => line.trim())
    // PowerShell ends an error with where it happened (`+ ~~~`, `+ CategoryInfo`), which would push out the error itself.
    .filter((line) => line && !/^(?:\+|At line:\d)/.test(line))
    .slice(-3)
    .join(" ")
    .slice(-300);
  const exit =
    done?.type !== "completed"
      ? "it stopped early"
      : exitCode !== null
        ? `exit code ${exitCode}`
        : `signal ${signal ?? "unknown"}`;
  const code =
    (error?.type === "error" ? error.code : undefined) ??
    (done?.type === "completed" ? "non_zero_exit" : error?.type === "error" ? "spawn_error" : "no_completed_event");
  const message =
    error?.type === "error"
      ? (error.code === "verification_failed" || hermesTimeout) && tail
        ? `${tail} — ${error.message}`
        : error.message
      : tail
        ? `${tail} (${exit})`
        : `The installer failed (${exit})`;
  return { ok: false, repair, code, exitCode, signal, message, fromVersion, targetVersion, actualVersion, installed };
}

export function reportProviderCliInstallResult(args: {
  provider: string;
  trigger: CliInstallTrigger;
  action: ProviderCliInstallActionKind;
  startedAt: number;
  events: readonly ProviderCliInstallEvent[];
  fromVersion?: string | null;
  targetVersion?: string | null;
  attempt?: number | null;
  saveToDb?: boolean;
}): ProviderCliInstallSummary {
  const summary = summarizeProviderCliInstall(args.events, {
    fromVersion: args.fromVersion ?? null,
    targetVersion: args.targetVersion ?? null,
  });
  reportCliInstall(args.provider, args.trigger, summary.ok ? "ok" : "failed", Date.now() - args.startedAt, summary.message, {
    action: args.action,
    repair: summary.repair,
    code: summary.code,
    exitCode: summary.exitCode,
    attempt: args.attempt ?? null,
    fromVersion: summary.fromVersion,
    targetVersion: summary.targetVersion,
    actualVersion: summary.actualVersion,
    installed: summary.installed,
    saveToDb: args.saveToDb ?? true,
  });
  return summary;
}

export async function getProviderInstallations(
  deps: WorkSessionDeps,
  args: { hostId: string; providerIds?: readonly string[] },
): Promise<ProviderCliStatusResponse> {
  const deadline = Date.now() + PROVIDER_INSTALLATION_STATUS_TIMEOUT_MS;
  // A targeted check needs only these installation probes, not discovery of every CLI.
  await deps.providerRegistry.whenRegistrationsSettled();
  const providers = args.providerIds
    ? deps.providerRegistry
        .list()
        .map((entry) => entry.info)
        .filter(
          (info) =>
            info.maintenance.installation &&
            args.providerIds?.includes(info.id),
        )
    : await listSystemProviderInfos(deps, {
        hostId: args.hostId,
        capability: "installation",
      });
  return aggregateProviderInstallations(providers, {
    deadlineMs: deadline,
    now: Date.now,
    onDeadlineExceeded: (provider) => {
      deps.logger.warn(
        {
          failure: "aggregate_deadline_exceeded",
          hostId: args.hostId,
          providerId: provider.id,
        },
        "Failed to load provider installation status; omitting provider",
      );
    },
    prepare: (provider) => {
      const bridgeLaunch = resolveBridgeLaunchForProviderId(deps, provider.id);
      if (bridgeLaunch === null) {
        deps.logger.warn(
          {
            failure: "bridge_unavailable",
            hostId: args.hostId,
            providerId: provider.id,
          },
          "Failed to load provider installation status; omitting provider",
        );
        return null;
      }
      const key = `${args.hostId}\0${provider.id}`;
      return async (timeoutMs) => {
        try {
          const status = await callHostRetryableOnlineRpc(deps, {
            hostId: args.hostId,
            timeoutMs,
            command: {
              type: "provider.installation.status",
              providerId: provider.id,
              bridgeLaunch,
            },
          });
          lastInstallationsFor(deps).set(key, { at: Date.now(), status });
          deps.lifecycleDedupers.providerModelCatalogs.noteCli(
            deps,
            args.hostId,
            provider.id,
            status,
          );
          return status;
        } catch (error) {
          if (!canOmitProviderInstallationStatusError(error)) {
            throw error;
          }
          const saved = lastInstallationsFor(deps).get(key)?.status;
          const last =
            saved?.installed && !saved.versionUnsupported ? saved : null;
          deps.logger.warn(
            {
              failure: "status_request_failed",
              hostId: args.hostId,
              providerId: provider.id,
            },
            last === null
              ? "Failed to load provider installation status; omitting provider"
              : "Failed to load provider installation status; reporting the last answer",
          );
          return last;
        }
      };
    },
  });
}

const installationTails = new WeakMap<object, Map<string, Promise<void>>>();
export async function serializeProviderInstallation<T>(
  deps: WorkSessionDeps,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  let queues = installationTails.get(deps.db);
  if (!queues) {
    queues = new Map();
    installationTails.set(deps.db, queues);
  }
  const previous = queues.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  queues.set(key, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (queues.get(key) === tail) queues.delete(key);
  }
}

const PROVIDER_CLI_INSTALL_TIMEOUT_MS = 15 * 60 * 1000;
/** Above the host's own 30 minutes for Hermes, so its error arrives instead of a bare timeout. */
const HERMES_CLI_INSTALL_TIMEOUT_MS = 35 * 60 * 1000;

export async function runProviderCliInstall(
  deps: WorkSessionDeps,
  args: {
    hostId: string;
    provider: string;
    actionKind: ProviderCliInstallActionKind;
    automatic?: boolean;
    /** Asked once an automatic update's turn comes. True skips it. */
    isBusy?: () => boolean;
    /** Runs once the provider and its bridge check out, before the install waits in the host's queue. */
    onAccepted?: () => void;
  },
) {
  await deps.providerRegistry.whenProviderRegistered(args.provider);
  const registration = deps.providerRegistry.get(args.provider);
  if (registration === null || !registration.info.maintenance.installation) {
    throw new ApiError(
      404,
      "provider_installation_unavailable",
      `Provider installation is unavailable for ${args.provider}`,
    );
  }
  const bridgeLaunch = resolveBridgeLaunchForProviderId(deps, args.provider);
  if (bridgeLaunch === null) {
    throw new ApiError(
      409,
      "provider_bridge_unavailable",
      `Provider bridge is unavailable for ${args.provider}`,
    );
  }
  args.onAccepted?.();
  const result = await serializeProviderInstallation(
    deps,
    `${args.hostId}\0${args.provider}`,
    async () => {
      // Recheck the machine and update preference after waiting in the queue.
      if (
        args.automatic &&
        (args.actionKind !== "update" ||
          args.isBusy?.() ||
          getNonDestroyedHost(deps.db, args.hostId)?.phase !== "active" ||
          !getAppSettings(deps.db).providerAutoUpdate.includes(args.provider))
      ) {
        return { events: [] };
      }
      return callHostOnlineRpcForWork(deps, {
        hostId: args.hostId,
        timeoutMs:
          args.provider === "acp-hermes-agent"
            ? HERMES_CLI_INSTALL_TIMEOUT_MS
            : PROVIDER_CLI_INSTALL_TIMEOUT_MS,
        command: {
          type: "provider.installation.run",
          providerId: args.provider,
          action: args.actionKind,
          bridgeLaunch,
        },
      });
    },
  );
  if (
    result.events.some((event) => event.type === "completed" && event.success)
  ) {
    deps.providerRegistry.forgetInstalledKey({
      hostId: args.hostId,
      providerId: args.provider,
    });
    lastInstallationsFor(deps).delete(`${args.hostId}\0${args.provider}`);
    deps.lifecycleDedupers.providerModelCatalogs.markProviderStale(
      args.hostId,
      args.provider,
    );
  }
  if (!args.automatic)
    deps.hub.notifyHost(args.hostId, ["provider-cli-status-changed"]);
  return result.events;
}
