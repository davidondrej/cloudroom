import type { SystemExecutionOptionsModelLoadError } from "@cloudroom/server-contract";

interface FormatModelLoadErrorTextArgs {
  error: SystemExecutionOptionsModelLoadError;
  providerLabel: string;
}

export function formatModelLoadErrorText({
  error,
  providerLabel,
}: FormatModelLoadErrorTextArgs): string {
  if (error.updateHint !== undefined) {
    return error.updateHint;
  }

  if (error.code === "provider_unavailable") {
    return `${providerLabel} is unavailable because its provider plugin failed to load.`;
  }

  // An offline or suspended machine lists nothing; it isn't the CLI failing (#3519).
  if (error.hostUnavailable === "suspended") {
    return `Could not load models for ${providerLabel}: the machine is suspended. Resume it in Settings → Machines, then try again.`;
  }
  if (error.hostUnavailable === "disconnected") {
    return `Could not load models for ${providerLabel}: the machine is offline. Check that it is awake, online and running Cloudroom, then try again.`;
  }

  // The CLI's own error, e.g. a broken shim, so it isn't mistaken for a sign-out (#3519).
  const detail =
    error.detail === undefined ? "" : ` Its error: ${error.detail}`;
  if (error.code === "timeout") {
    return `Timed out loading models for ${providerLabel}.${detail}`;
  }

  if (error.code === "missing_executable") {
    return `Could not load models for ${providerLabel}. Please make sure the ${providerLabel} CLI is installed.`;
  }

  if (error.code === "auth_required") {
    return `Could not load models for ${providerLabel}. Authentication is required.`;
  }

  return `Could not load models for ${providerLabel}.${detail}`;
}
