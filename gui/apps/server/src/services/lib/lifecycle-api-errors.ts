import type {
  Environment,
  Host,
  Thread,
  ThreadStatus,
} from "@cloudroom/domain";
import {
  hostUnavailableErrorDetailsSchema,
  type EnvironmentNotReadyErrorDetails,
  type HostUnavailableErrorDetails,
  type ParentThreadInvalidErrorDetails,
  type ParentThreadInvalidReason,
  type ParentThreadInvalidSubject,
  type ProjectUnavailableErrorDetails,
  type ThreadEnvironmentUnavailableErrorDetails,
  type ThreadNotWritableErrorDetails,
  type ThreadNotWritableReason,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import type { NotificationHub } from "../../ws/hub.js";

type EnvironmentReadinessInput = Pick<Environment, "path" | "status">;
type EnvironmentStatusInput = Pick<Environment, "status">;
type ThreadWritableInput = Pick<
  Thread,
  "archivedAt" | "deletedAt" | "id" | "status"
>;
type HostLifecycleInput = Pick<Host["lifecycle"], "phase" | "suspendedAt">;
type HostUnavailableHttpStatus = 404 | 502;

const SUSPENDED_HOST_PHASES: ReadonlySet<Host["lifecycle"]["phase"]> = new Set([
  "suspending",
  "suspended",
  "resuming",
]);

const THREAD_NOT_WRITABLE_BY_STATUS: Record<
  ThreadStatus,
  ThreadNotWritableReason
> = {
  // Pending threads have not dispatched yet, so they share starting's remedy.
  pending: "not_started",
  starting: "not_started",
  idle: "not_active",
  active: "already_active",
  stopping: "stopping",
  error: "errored",
};

// The CLI prints only the error message, so each reason is spelled out here (#510).
// Nesting limit matches MAX_THREAD_HIERARCHY_DEPTH in services/threads/thread-parent.ts.
const PARENT_INVALID_REASONS: Record<ParentThreadInvalidReason, string> = {
  not_found: "it was not found",
  archived: "it is archived",
  deleted: "it was deleted",
  self: "a thread cannot be its own parent",
  cycle: "it is a child of this thread",
  too_deep: "thread nesting is limited to 6 levels",
};

/** The create or start step a missing daemon session stopped, and whether
 *  the whole request may be rerun: true only when it sent and made nothing. */
export interface HostNotConnectedStep {
  rerun: boolean;
  step: string;
}

export function throwEnvironmentNotReady(
  environment: EnvironmentReadinessInput,
): never {
  const details: EnvironmentNotReadyErrorDetails = {
    environmentStatus: environment.status,
    hasPath: environment.path !== null && environment.path.length > 0,
  };
  throw new ApiError(409, "environment_not_ready", "Environment unavailable", {
    details,
  });
}

export function threadEnvironmentUnavailableDetails(
  reason: ThreadEnvironmentUnavailableErrorDetails["reason"],
  environmentStatus: ThreadEnvironmentUnavailableErrorDetails["environmentStatus"],
): ThreadEnvironmentUnavailableErrorDetails {
  return { reason, environmentStatus };
}

export function goneThreadEnvironmentDetails(
  environment: EnvironmentStatusInput,
): ThreadEnvironmentUnavailableErrorDetails | null {
  if (environment.status !== "destroyed") {
    return null;
  }
  return threadEnvironmentUnavailableDetails("destroyed", "destroyed");
}

export function throwThreadEnvironmentUnavailable(
  details: ThreadEnvironmentUnavailableErrorDetails,
): never {
  const message =
    details.reason === "destroyed" && details.environmentStatus === null
      ? "This thread's workspace was deleted. Start a new thread to continue."
      : "Thread environment is unavailable";
  throw new ApiError(409, "thread_environment_unavailable", message, {
    details,
  });
}

export function threadNotWritableReasonForStatus(
  status: ThreadStatus,
): ThreadNotWritableReason {
  return THREAD_NOT_WRITABLE_BY_STATUS[status];
}

export function throwThreadNotWritable(
  thread: ThreadWritableInput,
  reason: ThreadNotWritableReason,
  message: string,
): never {
  const details: ThreadNotWritableErrorDetails = {
    reason,
    archivedAt: thread.archivedAt,
    threadStatus: thread.status,
    threadId: thread.id,
  };
  throw new ApiError(409, "thread_not_writable", message, { details });
}

export function inactiveHostUnavailableDetails(
  hostStatus: Host["status"] = "disconnected",
  lifecycle?: HostLifecycleInput,
): HostUnavailableErrorDetails {
  const isSuspended =
    lifecycle !== undefined &&
    (lifecycle.suspendedAt !== null ||
      SUSPENDED_HOST_PHASES.has(lifecycle.phase));
  return {
    reason: isSuspended ? "suspended" : "disconnected",
    hostStatus,
    suspendedAt: isSuspended ? lifecycle.suspendedAt : null,
    destroyedAt: null,
  };
}

export function isSuspendedHostUnavailableError(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.body.code !== "host_unavailable") {
    return false;
  }
  const parsed = hostUnavailableErrorDetailsSchema.safeParse(
    error.body.details,
  );
  return parsed.success && parsed.data.reason === "suspended";
}

export function destroyedHostUnavailableDetails(
  destroyedAt: number,
): HostUnavailableErrorDetails {
  return {
    reason: "destroyed",
    hostStatus: null,
    suspendedAt: null,
    destroyedAt,
  };
}

/**
 * Names the machine, the step and the daemon state this server recorded. A
 * rerunnable refusal is marked retryable, so the app and room-cli rerun the
 * whole request and every retry repeats main's checks (#2733).
 */
export function hostNotConnectedError(
  hub: Pick<NotificationHub, "getDaemonDisconnectedAt" | "hasDaemonForHost">,
  host: Pick<Host, "id" | "name">,
  details: HostUnavailableErrorDetails,
  refusal: HostNotConnectedStep,
): ApiError {
  const disconnectedAt = hub.getDaemonDisconnectedAt(host.id);
  const daemonState = hub.hasDaemonForHost(host.id)
    ? "its daemon is reconnecting"
    : disconnectedAt === null
      ? "its daemon has not connected since Cloudroom started"
      : `its daemon disconnected ${Math.round((Date.now() - disconnectedAt) / 1000)} s ago`;

  if (refusal.rerun) {
    return new ApiError(
      502,
      "host_unavailable",
      `${host.name} is not connected (${daemonState}). Nothing was sent to it (step: ${refusal.step}), so it is safe to retry once it reconnects.`,
      { details, retryable: true },
    );
  }
  return new ApiError(
    502,
    "host_unavailable",
    `${host.name} is not connected (${daemonState}). Step: ${refusal.step}.`,
    { details },
  );
}

export function throwHostUnavailable(
  status: HostUnavailableHttpStatus,
  message: string,
  details: HostUnavailableErrorDetails,
): never {
  throw new ApiError(status, "host_unavailable", message, { details });
}

export function throwProjectUnavailable(
  details: ProjectUnavailableErrorDetails,
): never {
  throw new ApiError(404, "project_unavailable", "Project is unavailable", {
    details,
  });
}

function buildParentThreadInvalidDetails(
  reason: ParentThreadInvalidReason,
  subject: ParentThreadInvalidSubject,
): ParentThreadInvalidErrorDetails {
  return { reason, subject };
}

export function throwParentThreadInvalid(
  reason: ParentThreadInvalidReason,
): never {
  throw new ApiError(
    400,
    "parent_thread_invalid",
    `Parent thread is invalid: ${PARENT_INVALID_REASONS[reason]}`,
    { details: buildParentThreadInvalidDetails(reason, "parent") },
  );
}

export function throwSenderThreadInvalid(
  reason: Extract<ParentThreadInvalidReason, "deleted" | "not_found">,
): never {
  throw new ApiError(400, "parent_thread_invalid", "Sender thread is invalid", {
    details: buildParentThreadInvalidDetails(reason, "sender"),
  });
}
