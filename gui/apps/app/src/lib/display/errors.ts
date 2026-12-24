import { extractErrorMessage } from "@cloudroom/core-ui";
import {
  lifecycleApiErrorSchema,
  type LifecycleApiError,
} from "@cloudroom/server-contract";
import { RoomHttpError } from "@cloudroom/sdk/browser";
import { appToast } from "@/components/ui/app-toast";
import { HttpError } from "@/lib/net/http";

const OPERATION_TITLES = {
  archive_thread: "Failed to archive thread",
  commit: "Commit failed",
  create_thread: "Failed to create thread",
  edit_message: "Failed to edit message",
  load_diff: "Failed to load diff",
  load_git_status: "Workspace status unavailable",
  load_thread_storage: "Failed to load thread storage",
  open_terminal: "Failed to open terminal",
  queue_message: "Failed to queue message",
  reorder_queued_message: "Failed to reorder queued message",
  resolve_interaction: "Failed to submit response",
  send_message: "Failed to send message",
  send_queued_message: "Failed to send queued message",
  stop_thread: "Failed to stop thread",
  update_merge_base: "Failed to update merge base",
  update_queued_message: "Failed to update queued message",
};

export type LifecycleErrorOperation = keyof typeof OPERATION_TITLES;

interface Description {
  title: string;
  body: string;
  severity: "error" | "warning" | "info";
}

type DetailsOf<Code extends LifecycleApiError["code"]> = Extract<
  LifecycleApiError,
  { code: Code }
>["details"];
type ReasonTexts<Reason extends string> = Record<Reason, Description>;

const text = (
  severity: Description["severity"],
  title: string,
  body: string,
): Description => ({ title, body, severity });

const WORKSPACE_STARTING = text(
  "info",
  "Workspace starting",
  "Workspace is still starting.",
);
const WORKSPACE_FAILED = text(
  "error",
  "Workspace setup failed",
  "Workspace setup failed.",
);
const THREAD_STARTING = text(
  "info",
  "Thread starting",
  "The thread is still starting.",
);

// The record types make a new status or reason a type error until it has a text.
const ENVIRONMENT_NOT_READY: ReasonTexts<
  DetailsOf<"environment_not_ready">["environmentStatus"]
> = {
  creating: WORKSPACE_STARTING,
  provisioning: WORKSPACE_STARTING,
  ready: text("warning", "Workspace unavailable", "Workspace is unavailable."),
  error: WORKSPACE_FAILED,
  destroyed: text(
    "warning",
    "Workspace unavailable",
    "Workspace no longer exists.",
  ),
};

const ENVIRONMENT_UNAVAILABLE: ReasonTexts<
  DetailsOf<"thread_environment_unavailable">["reason"]
> = {
  never_attached: text(
    "info",
    "Workspace unavailable",
    "Workspace is not available yet.",
  ),
  provisioning: WORKSPACE_STARTING,
  errored: WORKSPACE_FAILED,
  destroyed: text(
    "warning",
    "Workspace deleted",
    "This thread's workspace was deleted. Start a new thread to continue.",
  ),
};

const THREAD_NOT_WRITABLE: ReasonTexts<
  DetailsOf<"thread_not_writable">["reason"]
> = {
  archived: text("info", "Thread archived", "Unarchive the thread first."),
  stopping: text("warning", "Thread stopping", "The thread is stopping."),
  deleted: text("error", "Thread deleted", "This thread was deleted."),
  not_started: THREAD_STARTING,
  still_starting: THREAD_STARTING,
  not_active: text(
    "warning",
    "Thread not running",
    "The thread is not running.",
  ),
  already_active: text(
    "warning",
    "Thread already running",
    "The thread is already running.",
  ),
  errored: text(
    "error",
    "Thread failed",
    "This thread failed and cannot continue.",
  ),
};

const HOST_UNAVAILABLE: ReasonTexts<DetailsOf<"host_unavailable">["reason"]> = {
  suspended: text("warning", "Host paused", "Host is paused."),
  disconnected: text("warning", "Host offline", "Host is offline."),
  destroyed: text("error", "Host removed", "Host was removed."),
};

const PROJECT_UNAVAILABLE: ReasonTexts<
  DetailsOf<"project_unavailable">["reason"]
> = {
  pending_deletion: text(
    "info",
    "Project deletion in progress",
    "This project is being deleted.",
  ),
  deleted: text("error", "Project deleted", "This project was deleted."),
};

/** One text for both sides, or one for the parent and one for the sender. */
const PARENT_INVALID: Record<
  DetailsOf<"parent_thread_invalid">["reason"],
  string | { parent: string; sender: string }
> = {
  not_found: {
    parent: "That parent thread no longer exists.",
    sender: "The sender thread no longer exists.",
  },
  archived: {
    parent: "Unarchive the parent thread first or choose another parent.",
    sender: "The sender thread is archived.",
  },
  deleted: {
    parent: "That parent thread was deleted.",
    sender: "The sender thread was deleted.",
  },
  self: "A thread cannot be its own parent.",
  cycle: "Choose a thread that is not a child of this thread.",
  too_deep: "Thread nesting is limited to 6 levels.",
};

function describe({ code, details, message }: LifecycleApiError): Description {
  switch (code) {
    case "environment_not_ready":
      return ENVIRONMENT_NOT_READY[details.environmentStatus];
    case "thread_environment_unavailable":
      return details.reason === "destroyed" && details.environmentStatus
        ? ENVIRONMENT_NOT_READY.destroyed
        : ENVIRONMENT_UNAVAILABLE[details.reason];
    case "thread_not_writable":
      return THREAD_NOT_WRITABLE[details.reason];
    case "host_unavailable":
      return HOST_UNAVAILABLE[details.reason];
    case "project_unavailable":
      return PROJECT_UNAVAILABLE[details.reason];
    case "parent_thread_invalid": {
      const { reason, subject } = details;
      const body = PARENT_INVALID[reason];
      return text(
        reason === "archived" ? "warning" : "error",
        `${subject === "sender" ? "Sender" : "Parent"} thread unavailable`,
        typeof body === "string" ? body : body[subject],
      );
    }
    case "dispatch_rejected":
      return text(
        "warning",
        "Blocked by a plugin",
        `Blocked by the "${details.pluginId}" plugin: ${message}`,
      );
    case "dispatch_hook_failed":
      return text(
        "error",
        "Plugin dispatch hook failed",
        `${withoutPeriod(message.trim())}. Disable that plugin to continue.`,
      );
  }
}

const withoutStatus = (message: string) =>
  message.replace(/^HTTP \d{3}:\s*/u, "");

const withoutPeriod = (value: string) => value.replace(/\.$/u, "");

const isHttpError = (error: unknown) =>
  error instanceof HttpError || error instanceof RoomHttpError;

export function parseLifecycleError(error: unknown): LifecycleApiError | null {
  if (!isHttpError(error)) return null;
  return lifecycleApiErrorSchema.safeParse(error.body).data ?? null;
}

export function describeLifecycleError(args: {
  error: unknown;
  operation?: LifecycleErrorOperation;
}): Description | null {
  const lifecycleError = parseLifecycleError(args.error);
  if (!lifecycleError) return null;
  const description = describe(lifecycleError);
  return args.operation
    ? { ...description, title: OPERATION_TITLES[args.operation] }
    : description;
}

export const formatLifecycleErrorDescription = ({
  title,
  body,
}: Description): string => `${title}. ${body}`;

export const isAbortLikeError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "name" in error &&
  error.name === "AbortError";

/**
 * Refused before anything was saved. 408, 409 and 429 can follow a save
 * (409 `cloudroom_command_failed`), so they don't count.
 */
export const isDefiniteRejection = (error: unknown): boolean =>
  isHttpError(error) &&
  [400, 401, 403, 404, 413, 415, 422].includes(error.status);

export function isNetworkTransportError(error: unknown): boolean {
  if (isHttpError(error) || isAbortLikeError(error)) return false;
  const { message } = Object(error);
  return (
    typeof message === "string" &&
    /failed to fetch|load failed|networkerror/iu.test(message)
  );
}

interface FailedAction {
  error: unknown;
  fallbackMessage: string;
  lifecycleOperation?: LifecycleErrorOperation;
}

export function getMutationErrorMessage({
  error,
  fallbackMessage,
  lifecycleOperation,
}: FailedAction): string {
  const lifecycle = describeLifecycleError({
    error,
    operation: lifecycleOperation,
  });
  if (lifecycle) return formatLifecycleErrorDescription(lifecycle);
  if (isNetworkTransportError(error)) {
    return "Could not reach the server. Check that it is running and try again.";
  }
  return (
    (isHttpError(error) && extractErrorMessage(error.body)) ||
    withoutStatus(extractErrorMessage(error) ?? "") ||
    fallbackMessage
  );
}

/** An upload's own connection can drop while the server stays up (#4015). */
export const getUploadErrorMessage = (
  error: unknown,
  fallbackMessage: string,
): string =>
  isNetworkTransportError(error)
    ? "Upload interrupted. Try again."
    : getMutationErrorMessage({ error, fallbackMessage });

export const pluginAdminErrorMessage = (error: unknown): string =>
  isHttpError(error)
    ? withoutStatus(error.message)
    : error instanceof Error
      ? error.message
      : String(error);

const isLifecycleOperation = (
  value: unknown,
): value is LifecycleErrorOperation =>
  typeof value === "string" && Object.hasOwn(OPERATION_TITLES, value);

/** Reads the error settings of a mutation's untyped `meta`. */
export function getMutationErrorMeta(
  value: Readonly<Record<string, unknown>> | undefined,
): Partial<{
  errorMessage: string;
  lifecycleOperation: LifecycleErrorOperation;
  showErrorToast: boolean;
}> {
  const { errorMessage, lifecycleOperation, showErrorToast } = value ?? {};
  const message = typeof errorMessage === "string" && errorMessage.trim();
  return {
    ...(message && { errorMessage: message }),
    ...(isLifecycleOperation(lifecycleOperation) && { lifecycleOperation }),
    ...(typeof showErrorToast === "boolean" && { showErrorToast }),
  };
}

export const shouldShowMutationErrorToast = (error: unknown): boolean =>
  !isAbortLikeError(error);

export function showMutationErrorToast(action: FailedAction): void {
  const { error, fallbackMessage, lifecycleOperation } = action;
  if (!shouldShowMutationErrorToast(error)) return;
  const lifecycle = describeLifecycleError({
    error,
    operation: lifecycleOperation,
  });
  if (lifecycle) {
    appToast.error(lifecycle.title, { description: lifecycle.body });
    return;
  }
  const title = withoutPeriod(fallbackMessage);
  const message = withoutPeriod(getMutationErrorMessage(action));
  if (message === "Request failed") {
    appToast.error(message, { description: "Please try again" });
    return;
  }
  const sameText = message === title;
  appToast.error(title, sameText ? undefined : { description: message });
}
