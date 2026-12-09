import { extractErrorMessage, toRecord } from "@cloudroom/core-ui";
import { RoomHttpError } from "@cloudroom/sdk/browser";
import { appToast } from "@/components/ui/app-toast";
import { HttpError } from "./api";
import {
  describeLifecycleError,
  formatLifecycleErrorDescription,
  type LifecycleErrorOperation,
} from "./lifecycle-errors";

const HTTP_STATUS_PREFIX_PATTERN = /^HTTP \d{3}:\s*/u;
const NETWORK_TRANSPORT_ERROR_MESSAGE =
  "Could not reach the server. Check that it is running and try again.";
const UPLOAD_INTERRUPTED_MESSAGE = "Upload interrupted. Try again.";
const GENERIC_REQUEST_FAILED_MESSAGE = "Request failed";
const TRAILING_PERIOD_PATTERN = /\.$/u;

interface MutationErrorMessageOptions {
  error: unknown;
  fallbackMessage: string;
  lifecycleOperation?: LifecycleErrorOperation | undefined;
}

interface MutationErrorMeta {
  errorMessage?: string;
  lifecycleOperation?: LifecycleErrorOperation;
  showErrorToast?: boolean;
}

type MutationErrorMetaInput = Readonly<Record<string, unknown>> | undefined;

function normalizeMessage(message: string): string {
  return message.replace(/\s+/g, " ").trim();
}

function stripHttpStatusPrefix(message: string): string {
  return message.replace(HTTP_STATUS_PREFIX_PATTERN, "");
}

export function isAbortLikeError(error: unknown): boolean {
  return toRecord(error)?.name === "AbortError";
}

// Refusals that come before anything is saved. 408, 409 and 429 can follow a save
// (409 `cloudroom_command_failed`), so they are not here.
const PRE_SAVE_REJECTION_STATUSES = new Set([400, 401, 403, 404, 413, 415, 422]);

/** The server answered and refused before saving, so the request did not land. */
export function isDefiniteRejection(error: unknown): boolean {
  return (
    (error instanceof HttpError || error instanceof RoomHttpError) &&
    PRE_SAVE_REJECTION_STATUSES.has(error.status)
  );
}

export function isNetworkTransportError(error: unknown): boolean {
  if (
    error instanceof HttpError ||
    error instanceof RoomHttpError ||
    isAbortLikeError(error)
  ) {
    return false;
  }

  const record = toRecord(error);
  if (!record || typeof record.message !== "string") {
    return false;
  }

  const normalizedMessage = normalizeMessage(record.message).toLowerCase();
  return (
    normalizedMessage.includes("failed to fetch") ||
    normalizedMessage.includes("load failed") ||
    normalizedMessage.includes("networkerror")
  );
}

function toLifecycleErrorOperation(
  value: unknown,
): LifecycleErrorOperation | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  switch (value) {
    case "archive_thread":
    case "commit":
    case "create_thread":
    case "edit_message":
    case "load_diff":
    case "load_git_status":
    case "load_thread_storage":
    case "open_terminal":
    case "queue_message":
    case "reorder_queued_message":
    case "resolve_interaction":
    case "send_message":
    case "send_queued_message":
    case "stop_thread":
    case "update_queued_message":
    case "update_merge_base":
      return value;
    default:
      return undefined;
  }
}

function getHttpErrorMessage(error: HttpError | RoomHttpError): string | null {
  const bodyMessage = extractErrorMessage(error.body);
  if (bodyMessage) {
    return normalizeMessage(bodyMessage);
  }

  const strippedMessage = stripHttpStatusPrefix(
    normalizeMessage(error.message),
  );
  return strippedMessage.length > 0 ? strippedMessage : null;
}

export function getMutationErrorMeta(
  value: MutationErrorMetaInput,
): MutationErrorMeta {
  if (!value) {
    return {};
  }

  const errorMessage =
    typeof value.errorMessage === "string"
      ? normalizeMessage(value.errorMessage)
      : undefined;
  const showErrorToast =
    typeof value.showErrorToast === "boolean"
      ? value.showErrorToast
      : undefined;
  const lifecycleOperation = toLifecycleErrorOperation(
    value.lifecycleOperation,
  );

  return {
    ...(errorMessage ? { errorMessage } : {}),
    ...(lifecycleOperation ? { lifecycleOperation } : {}),
    ...(showErrorToast === undefined ? {} : { showErrorToast }),
  };
}

export function getMutationErrorMessage({
  error,
  fallbackMessage,
  lifecycleOperation,
}: MutationErrorMessageOptions): string {
  const lifecycleErrorDescription = describeLifecycleError({
    error,
    operation: lifecycleOperation,
  });
  if (lifecycleErrorDescription) {
    return formatLifecycleErrorDescription(lifecycleErrorDescription);
  }

  if (error instanceof HttpError || error instanceof RoomHttpError) {
    return getHttpErrorMessage(error) ?? fallbackMessage;
  }

  if (isNetworkTransportError(error)) {
    return NETWORK_TRANSPORT_ERROR_MESSAGE;
  }

  const extractedMessage = extractErrorMessage(error);
  if (!extractedMessage) {
    return fallbackMessage;
  }

  const normalizedMessage = stripHttpStatusPrefix(
    normalizeMessage(extractedMessage),
  );
  return normalizedMessage.length > 0 ? normalizedMessage : fallbackMessage;
}

/** An upload's own connection can drop while the server stays up, so it names the upload, not the server (#4015). */
export function getUploadErrorMessage(
  error: unknown,
  fallbackMessage: string,
): string {
  return isNetworkTransportError(error)
    ? UPLOAD_INTERRUPTED_MESSAGE
    : getMutationErrorMessage({ error, fallbackMessage });
}

export function shouldShowMutationErrorToast(error: unknown): boolean {
  return !isAbortLikeError(error);
}

export function showMutationErrorToast({
  error,
  fallbackMessage,
  lifecycleOperation,
}: MutationErrorMessageOptions): void {
  if (!shouldShowMutationErrorToast(error)) {
    return;
  }

  const lifecycleDescription = describeLifecycleError({
    error,
    operation: lifecycleOperation,
  });
  if (lifecycleDescription) {
    appToast.error(lifecycleDescription.title, {
      description: lifecycleDescription.body,
    });
    return;
  }

  const message = getMutationErrorMessage({
    error,
    fallbackMessage,
    lifecycleOperation,
  }).replace(TRAILING_PERIOD_PATTERN, "");
  if (message === GENERIC_REQUEST_FAILED_MESSAGE) {
    appToast.error("Request failed", {
      description: "Please try again",
    });
    return;
  }

  const title = normalizeMessage(fallbackMessage).replace(
    TRAILING_PERIOD_PATTERN,
    "",
  );
  appToast.error(
    title,
    message === title ? undefined : { description: message },
  );
}
