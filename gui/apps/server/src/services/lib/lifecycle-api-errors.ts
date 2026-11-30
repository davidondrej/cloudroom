import type { Environment, Host, Thread, ThreadStatus } from "@cloudroom/domain";
import type {
  EnvironmentNotReadyErrorDetails,
  HostUnavailableErrorDetails,
  ParentThreadInvalidErrorDetails,
  ParentThreadInvalidReason,
  ParentThreadInvalidSubject,
  ProjectUnavailableErrorDetails,
  ThreadEnvironmentUnavailableErrorDetails,
  ThreadNotWritableErrorDetails,
  ThreadNotWritableReason,
} from "@cloudroom/server-contract";
import { hostUnavailableErrorDetailsSchema } from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import type { NotificationHub } from "../../ws/hub.js";

type EnvironmentReadinessFields = Pick<Environment, "path" | "status">;

type ThreadEnvironmentStatusFields = Pick<Environment, "status">;

type ThreadWritableFields = Pick<
  Thread,
  "archivedAt" | "deletedAt" | "id" | "status"
>;

type HostUnavailableStatus = 404 | 502;

type HostLifecycleFields = Pick<Host["lifecycle"], "phase" | "suspendedAt">;

interface ParentThreadInvalidDetailsArgs {
  reason: ParentThreadInvalidReason;
  subject: ParentThreadInvalidSubject;
}

function environmentNotReadyDetails(
  environment: EnvironmentReadinessFields,
): EnvironmentNotReadyErrorDetails {
  return {
    environmentStatus: environment.status,
    hasPath: environment.path !== null && environment.path.length > 0,
  };
}

export function throwEnvironmentNotReady(
  environment: EnvironmentReadinessFields,
): never {
  throw new ApiError(409, "environment_not_ready", "Environment unavailable", {
    details: environmentNotReadyDetails(environment),
  });
}

export function threadEnvironmentUnavailableDetails(
  reason: ThreadEnvironmentUnavailableErrorDetails["reason"],
  environmentStatus: ThreadEnvironmentUnavailableErrorDetails["environmentStatus"],
): ThreadEnvironmentUnavailableErrorDetails {
  return { reason, environmentStatus };
}

export function destroyedThreadEnvironmentDetails(
  environment: ThreadEnvironmentStatusFields,
): ThreadEnvironmentUnavailableErrorDetails | null {
  if (environment.status !== "destroyed") {
    return null;
  }
  return threadEnvironmentUnavailableDetails("destroyed", environment.status);
}

export function goneThreadEnvironmentDetails(
  environment: ThreadEnvironmentStatusFields,
): ThreadEnvironmentUnavailableErrorDetails | null {
  if (environment.status !== "destroyed") {
    return null;
  }
  return threadEnvironmentUnavailableDetails(
    environment.status,
    environment.status,
  );
}

export function throwThreadEnvironmentUnavailable(
  details: ThreadEnvironmentUnavailableErrorDetails,
): never {
  throw new ApiError(
    409,
    "thread_environment_unavailable",
    details.reason === "destroyed" && details.environmentStatus === null
      ? "This thread's workspace was deleted. Start a new thread to continue."
      : "Thread environment is unavailable",
    { details },
  );
}

function threadNotWritableDetails(
  thread: ThreadWritableFields,
  reason: ThreadNotWritableReason,
): ThreadNotWritableErrorDetails {
  return {
    reason,
    archivedAt: thread.archivedAt,
    threadStatus: thread.status,
    threadId: thread.id,
  };
}

export function threadNotWritableReasonForStatus(
  status: ThreadStatus,
): ThreadNotWritableReason {
  switch (status) {
    // A pending thread has never dispatched, so "not started" is literally
    // what it is. It reuses `starting`'s reason rather than earning its own:
    // the caller's remedy is identical (wait for the first dispatch to clear),
    // and a distinct reason would only be worth its fan-out once a surface
    // renders pending differently.
    case "pending":
    case "starting":
      return "not_started";
    case "idle":
      return "not_active";
    case "active":
      return "already_active";
    case "stopping":
      return "stopping";
    case "error":
      return "errored";
  }
}

export function throwThreadNotWritable(
  thread: ThreadWritableFields,
  reason: ThreadNotWritableReason,
  message: string,
): never {
  throw new ApiError(409, "thread_not_writable", message, {
    details: threadNotWritableDetails(thread, reason),
  });
}

export function inactiveHostUnavailableDetails(
  hostStatus: Host["status"] = "disconnected",
  lifecycle?: HostLifecycleFields,
): HostUnavailableErrorDetails {
  const suspended =
    lifecycle !== undefined &&
    (lifecycle.phase === "suspending" ||
      lifecycle.phase === "suspended" ||
      lifecycle.phase === "resuming" ||
      lifecycle.suspendedAt !== null);
  return {
    reason: suspended ? "suspended" : "disconnected",
    hostStatus,
    suspendedAt: suspended ? lifecycle.suspendedAt : null,
    destroyedAt: null,
  };
}

export function isSuspendedHostUnavailableError(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.body.code !== "host_unavailable") {
    return false;
  }
  const details = hostUnavailableErrorDetailsSchema.safeParse(
    error.body.details,
  );
  return details.success && details.data.reason === "suspended";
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

/** The create or start step a missing daemon session stopped, and whether
 *  the whole request may be rerun: true only when it sent and made nothing. */
export interface HostNotConnectedStep {
  rerun: boolean;
  step: string;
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
  const droppedAt = hub.getDaemonDisconnectedAt(host.id);
  const state = hub.hasDaemonForHost(host.id)
    ? "its daemon is reconnecting"
    : droppedAt === null
      ? "its daemon has not connected since Cloudroom started"
      : `its daemon disconnected ${Math.round((Date.now() - droppedAt) / 1000)} s ago`;
  return refusal.rerun
    ? new ApiError(
        502,
        "host_unavailable",
        `${host.name} is not connected (${state}). Nothing was sent to it (step: ${refusal.step}), so it is safe to retry once it reconnects.`,
        { details, retryable: true },
      )
    : new ApiError(
        502,
        "host_unavailable",
        `${host.name} is not connected (${state}). Step: ${refusal.step}.`,
        { details },
      );
}

export function throwHostUnavailable(
  status: HostUnavailableStatus,
  message: string,
  details: HostUnavailableErrorDetails,
): never {
  throw new ApiError(status, "host_unavailable", message, {
    details,
  });
}

export function throwProjectUnavailable(
  details: ProjectUnavailableErrorDetails,
): never {
  throw new ApiError(404, "project_unavailable", "Project is unavailable", {
    details,
  });
}

// The CLI prints only the message, so it carries the reason (feedback #510).
const PARENT_THREAD_INVALID_REASON_TEXT: Record<
  ParentThreadInvalidReason,
  string
> = {
  not_found: "it was not found",
  archived: "it is archived",
  deleted: "it was deleted",
  self: "a thread cannot be its own parent",
  cycle: "it is a child of this thread",
  too_deep: "thread nesting is limited to 6 levels",
};

export function throwParentThreadInvalid(
  reason: ParentThreadInvalidReason,
): never {
  throw new ApiError(
    400,
    "parent_thread_invalid",
    `Parent thread is invalid: ${PARENT_THREAD_INVALID_REASON_TEXT[reason]}`,
    { details: parentThreadInvalidDetails({ reason, subject: "parent" }) },
  );
}

export function throwSenderThreadInvalid(
  reason: Extract<ParentThreadInvalidReason, "deleted" | "not_found">,
): never {
  throw new ApiError(400, "parent_thread_invalid", "Sender thread is invalid", {
    details: parentThreadInvalidDetails({ reason, subject: "sender" }),
  });
}

function parentThreadInvalidDetails({
  reason,
  subject,
}: ParentThreadInvalidDetailsArgs): ParentThreadInvalidErrorDetails {
  return { reason, subject };
}
