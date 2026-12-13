import { getAppSettings } from "@cloudroom/db";
import type {
  ProviderCliStatus,
  ProviderCliStatusResponse,
} from "@cloudroom/host-daemon-contract";
import type { WorkSessionDeps } from "../../types.js";
import { reportCliInstall, scrub } from "../cloudroom/setup-telemetry.js";
import { listPublicHostsWithStatus } from "../lib/entity-lookup.js";
import {
  getProviderInstallations,
  reportProviderCliInstallResult,
  runProviderCliInstall,
  type ProviderCliInstallSummary,
} from "./provider-installations.js";

export const PROVIDER_AUTO_UPDATE_INTERVAL_MS = 2 * 60_000;
// A status read can make the host run npm lookups and `claude doctor` (#3070),
// so sweeps reuse a provider's last answer this long. App reads still check at
// once, and a failed update still retries on time.
export const PROVIDER_AUTO_UPDATE_RECHECK_MS = 30 * 60_000;
const REPEATED_FAILURE_RETRY_MS = 60 * 60_000;

interface Attempt {
  fromVersion: string | null;
  target: string | null;
  state: NonNullable<ProviderCliStatus["autoUpdateState"]> | "verified";
  failures: number;
  retryAt: number;
}

const workers = new WeakMap<
  WorkSessionDeps["db"],
  {
    attempts: Map<string, Attempt>;
    checking: Set<string>;
    /** When each host and provider last answered; pruned after RECHECK_MS. */
    checkedAt: Map<string, number>;
  }
>();

function workerFor(deps: WorkSessionDeps) {
  let worker = workers.get(deps.db);
  if (!worker) {
    worker = {
      attempts: new Map(),
      checking: new Set(),
      checkedAt: new Map(),
    };
    workers.set(deps.db, worker);
  }
  return worker;
}

function logAutoResult(
  deps: WorkSessionDeps,
  hostId: string,
  providerId: string,
  attempt: number,
  summary: ProviderCliInstallSummary,
) {
  deps.logger[summary.ok ? "info" : "warn"](
    {
      hostId,
      providerId,
      success: summary.ok,
      attempt,
      code: summary.code,
      exitCode: summary.exitCode,
      signal: summary.signal,
      fromVersion: summary.fromVersion,
      targetVersion: summary.targetVersion,
      actualVersion: summary.actualVersion,
      installed: summary.installed,
      message: scrub(summary.message),
    },
    "Provider auto-update finished",
  );
}

async function updateProvider(
  deps: WorkSessionDeps,
  hostId: string,
  provider: string,
  attempt: Attempt,
) {
  let success = false;
  const started = Date.now();
  const attemptNumber = attempt.failures + 1;
  try {
    const events = await runProviderCliInstall(deps, {
      hostId,
      provider,
      actionKind: "update",
      automatic: true,
    });
    if (events.length === 0) return;
    const summary = reportProviderCliInstallResult({
      provider,
      trigger: "auto_update",
      action: "update",
      startedAt: started,
      events,
      fromVersion: attempt.fromVersion,
      targetVersion: attempt.target,
      attempt: attemptNumber,
      saveToDb: false,
    });
    success = summary.ok;
    logAutoResult(deps, hostId, provider, attemptNumber, summary);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.logger.warn(
      { err, hostId, providerId: provider, attempt: attemptNumber, fromVersion: attempt.fromVersion, targetVersion: attempt.target },
      "Provider auto-update failed",
    );
    reportCliInstall(provider, "auto_update", "failed", Date.now() - started, message, {
      action: "update",
      code: "rpc_error",
      attempt: attemptNumber,
      fromVersion: attempt.fromVersion,
      targetVersion: attempt.target,
      saveToDb: false,
    });
  } finally {
    attempt.failures = success ? 0 : attempt.failures + 1;
    attempt.state = success
      ? "verified"
      : attempt.failures === 1
        ? "retrying"
        : "failed";
    // A late status response can still describe the version we just replaced.
    attempt.retryAt =
      Date.now() +
      (attempt.failures >= 2
        ? REPEATED_FAILURE_RETRY_MS
        : PROVIDER_AUTO_UPDATE_INTERVAL_MS);
    deps.hub.notifyHost(hostId, ["provider-cli-status-changed"]);
  }
}

// The host inventory and the background sweep can discover the same update.
// Claim it before starting any async work so both see the same attempt.
export function observeProviderUpdates(
  deps: WorkSessionDeps,
  hostId: string,
  statuses: ProviderCliStatusResponse,
) {
  const { attempts, checkedAt } = workerFor(deps);
  for (const provider of getAppSettings(deps.db).providerAutoUpdate) {
    const status = statuses[provider];
    const key = `${hostId}:${provider}`;
    if (status) checkedAt.set(key, Date.now());
    if (!status?.installed) continue;
    const previous = attempts.get(key);
    if (status.installAction?.kind !== "update") {
      // A provider can finish its own update between Cloudroom's retries.
      if (
        previous &&
        previous.failures > 0 &&
        previous.state !== "updating" &&
        status.latestVersion &&
        status.currentVersion &&
        !status.needsUpdate &&
        !status.versionUnsupported
      ) {
        attempts.delete(key);
        deps.hub.notifyHost(hostId, ["provider-cli-status-changed"]);
      }
      continue;
    }
    const target =
      status.latestVersion ??
      status.minimumSupportedVersion ??
      status.currentVersion;
    if (
      previous &&
      (previous.state === "updating" ||
        (previous.target === target && Date.now() < previous.retryAt))
    ) {
      status.autoUpdateState =
        previous.state === "verified" ? "updating" : previous.state;
      continue;
    }
    const failures = previous?.target === target ? previous.failures : 0;
    const attempt: Attempt = {
      fromVersion: status.currentVersion,
      target,
      failures,
      state: "updating",
      retryAt: 0,
    };
    attempts.set(key, attempt);
    status.autoUpdateState = "updating";
    void updateProvider(deps, hostId, provider, attempt);
    deps.hub.notifyHost(hostId, ["provider-cli-status-changed"]);
  }
}

/** A provider just turned on for auto-update is checked at once (#3070). */
export function forgetProviderChecks(
  deps: WorkSessionDeps,
  providers: readonly string[],
) {
  const { checkedAt } = workerFor(deps);
  for (const key of checkedAt.keys()) {
    if (providers.some((provider) => key.endsWith(`:${provider}`)))
      checkedAt.delete(key);
  }
}

export async function runProviderAutoUpdates(
  deps: WorkSessionDeps,
  onlyHostId?: string,
): Promise<void> {
  const { attempts, checking, checkedAt } = workerFor(deps);
  for (const [key, at] of checkedAt) {
    if (Date.now() - at >= PROVIDER_AUTO_UPDATE_RECHECK_MS)
      checkedAt.delete(key);
  }
  const providers = getAppSettings(deps.db).providerAutoUpdate;
  if (!providers.length) return;
  for (const host of listPublicHostsWithStatus(deps)) {
    if (
      host.type !== "persistent" ||
      host.status !== "connected" ||
      host.lifecycle.phase !== "active" ||
      (onlyHostId && host.id !== onlyHostId) ||
      checking.has(host.id)
    )
      continue;
    const due = providers.filter((provider) => {
      const key = `${host.id}:${provider}`;
      const checked = checkedAt.get(key);
      const attempt = attempts.get(key);
      return (
        checked === undefined ||
        // A failed update retries at its own time, after one fresh read.
        (attempt !== undefined &&
          attempt.failures > 0 &&
          checked < attempt.retryAt &&
          Date.now() >= attempt.retryAt)
      );
    });
    if (!due.length) continue;
    checking.add(host.id);
    try {
      const statuses = await getProviderInstallations(deps, {
        hostId: host.id,
        providerIds: due,
      });
      observeProviderUpdates(deps, host.id, statuses);
    } catch (err) {
      deps.logger.warn(
        { err, hostId: host.id },
        "Provider auto-update check failed",
      );
    } finally {
      checking.delete(host.id);
    }
  }
}
