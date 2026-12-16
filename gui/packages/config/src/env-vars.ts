import { delimiter } from "node:path";
import { defaultFeatureFlags } from "@cloudroom/domain";
import { DEFAULTS } from "./defaults.js";
import { defineEnvVar, type EnvVarParseArgs } from "./env.js";
import {
  APP_SURFACE_ENV_NAME,
  LEGACY_APP_SURFACE_ENV_NAME,
  APP_SURFACE_WEB,
  formatAppSurfaceValues,
  parseAppSurface,
  type AppSurface,
} from "./app-surface.js";
import { CALLER_AUTH_MODES, type CallerAuthMode } from "./caller-proof.js";
import {
  validateInferenceFallbackModel,
  validateInferenceModel,
  validateTranscriptionModel,
} from "./inference-model.js";
import { validateLogLevel } from "./log-level.js";
import { isLoopbackAddress } from "./loopback.js";
import { validateOptionalUrl, validateRequiredUrl } from "./public-url.js";
import { ROOM_LOOPBACK_HOST, parsePortValue } from "./runtime.js";
import { toOptionalString } from "./strings.js";

export type ServerBindHost = string;

function parseBooleanEnvValue(args: EnvVarParseArgs): boolean {
  const normalizedValue = args.value.trim().toLowerCase();
  if (
    normalizedValue === "true" ||
    normalizedValue === "1" ||
    normalizedValue === "yes" ||
    normalizedValue === "y"
  ) {
    return true;
  }
  if (
    normalizedValue === "false" ||
    normalizedValue === "0" ||
    normalizedValue === "no" ||
    normalizedValue === "n"
  ) {
    return false;
  }

  throw new Error(`${args.name} must be a boolean`);
}

// parseBooleanEnvValue does not accept the word forms "on" and "off", so handle
// those first and delegate everything else to keep one boolean vocabulary.
function parseOnOffBooleanEnvValue(args: EnvVarParseArgs): boolean {
  const normalizedValue = args.value.trim().toLowerCase();
  if (normalizedValue === "off") {
    return false;
  }
  if (normalizedValue === "on") {
    return true;
  }

  return parseBooleanEnvValue(args);
}

function parseAppSurfaceEnvValue(args: EnvVarParseArgs): AppSurface {
  const parsed = parseAppSurface(args.value);
  if (parsed !== undefined) {
    return parsed;
  }
  throw new Error(`${args.name} must be one of ${formatAppSurfaceValues()}`);
}

function parseOptionalPortEnvValue(args: EnvVarParseArgs): number | undefined {
  if (args.value === "0") {
    return undefined;
  }

  return parsePortValue({
    name: args.name,
    rawPort: args.value,
  });
}

function parseOptionalTrimmedStringEnvValue(
  args: EnvVarParseArgs,
): string | undefined {
  return toOptionalString(args.value);
}

function parseStringEnvValue(args: EnvVarParseArgs): string {
  return args.value;
}

function parsePathListEnvValue(args: EnvVarParseArgs): string[] {
  return args.value
    .split(delimiter)
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function parseNonEmptyStringEnvValue(args: EnvVarParseArgs): string {
  if (args.value.length === 0) {
    throw new Error(`${args.name} must not be empty`);
  }

  return args.value;
}

function parsePortEnvValue(args: EnvVarParseArgs): number {
  return parsePortValue({
    name: args.name,
    rawPort: args.value,
  });
}

export function parseServerBindHost(value: string): ServerBindHost {
  const trimmedValue = value.trim();
  const normalizedValue = trimmedValue.replace(/^\[(.*)\]$/u, "$1");
  if (normalizedValue === "0.0.0.0" || isLoopbackAddress(normalizedValue)) {
    return normalizedValue;
  }

  throw new Error(
    'ROOM_SERVER_BIND_HOST must be "127.0.0.1" or "0.0.0.0", or a loopback address (127.0.0.0/8 or ::1)',
  );
}

function parseServerBindHostEnvValue(args: EnvVarParseArgs): ServerBindHost {
  return parseServerBindHost(args.value);
}

export function parseCallerAuthMode(value: string): CallerAuthMode {
  const normalizedValue = value.trim().toLowerCase();
  if ((CALLER_AUTH_MODES as readonly string[]).includes(normalizedValue)) {
    return normalizedValue as CallerAuthMode;
  }

  throw new Error(
    `ROOM_CALLER_AUTH must be one of ${CALLER_AUTH_MODES.join(", ")}`,
  );
}

function parseCallerAuthModeEnvValue(args: EnvVarParseArgs): CallerAuthMode {
  return parseCallerAuthMode(args.value);
}

function parsePositiveIntegerEnvValue(args: EnvVarParseArgs): number {
  const parsed = Number(args.value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${args.name} must be a positive integer`);
  }
  return parsed;
}

function parseRequiredUrlEnvValue(args: EnvVarParseArgs): string {
  return validateRequiredUrl(args.name, args.value);
}

function parseOptionalUrlEnvValue(args: EnvVarParseArgs): string {
  return validateOptionalUrl(args.name, args.value);
}

function parseLogLevelValue(args: EnvVarParseArgs): string {
  return validateLogLevel(args.value);
}

function parseInferenceModelValue(args: EnvVarParseArgs): string {
  return validateInferenceModel(args.value);
}

function parseInferenceFallbackModelValue(args: EnvVarParseArgs): string {
  return validateInferenceFallbackModel(args.value);
}

function parseTranscriptionModelValue(args: EnvVarParseArgs): string {
  return validateTranscriptionModel(args.value);
}

export const ROOM_LOG_LEVEL_ENV = defineEnvVar<string>({
  description: "Log level: trace, debug, info, warn, error, fatal",
  name: "ROOM_LOG_LEVEL",
  legacyName: "BB_LOG_LEVEL",
  parse: parseLogLevelValue,
});

export const ROOM_SERVER_PORT_ENV = defineEnvVar<number>({
  description: "HTTP port for the server",
  name: "ROOM_SERVER_PORT",
  legacyName: "BB_SERVER_PORT",
  parse: parsePortEnvValue,
});

export const ROOM_SERVER_BIND_HOST_ENV = defineEnvVar<ServerBindHost>({
  description: "HTTP bind host for the server",
  name: "ROOM_SERVER_BIND_HOST",
  legacyName: "BB_SERVER_BIND_HOST",
  parse: parseServerBindHostEnvValue,
});

export const ROOM_CALLER_AUTH_ENV = defineEnvVar<CallerAuthMode>({
  description:
    "Caller authentication mode: local trusts loopback connections, required demands caller proof",
  name: "ROOM_CALLER_AUTH",
  legacyName: "BB_CALLER_AUTH",
  parse: parseCallerAuthModeEnvValue,
});

export const ROOM_HOST_DAEMON_PORT_ENV = defineEnvVar<number>({
  description: "Port the host daemon listens on for local API requests",
  name: "ROOM_HOST_DAEMON_PORT",
  legacyName: "BB_HOST_DAEMON_PORT",
  parse: parsePortEnvValue,
});

export const ROOM_SERVER_URL_ENV = defineEnvVar<string>({
  description: "URL of the bb server",
  name: "ROOM_SERVER_URL",
  legacyName: "BB_SERVER_URL",
  parse: parseRequiredUrlEnvValue,
});

export const ROOM_APP_VERSION_ENV = defineEnvVar<string>({
  description:
    "Version of the running room-runtime package. The room-runtime launcher sets this from packages/room-runtime/package.json; defaults to a sentinel for dev/source runs.",
  name: "ROOM_APP_VERSION",
  legacyName: "BB_APP_VERSION",
  parse: parseNonEmptyStringEnvValue,
});

export const ROOM_SERVER_LAUNCH_ID_ENV = defineEnvVar<string>({
  description:
    "Internal per-spawn identity the room-runtime launcher hands its server child. The server echoes it on /health so the launcher can tell its own child apart from another Cloudroom server that already owns the port.",
  name: "ROOM_SERVER_LAUNCH_ID",
  legacyName: "BB_SERVER_LAUNCH_ID",
  parse: parseNonEmptyStringEnvValue,
});

export const ROOM_APP_SURFACE_ENV = defineEnvVar<AppSurface>({
  description:
    "Internal launcher marker for telemetry attribution. Set by room-runtime and desktop launchers.",
  name: APP_SURFACE_ENV_NAME,
  legacyName: LEGACY_APP_SURFACE_ENV_NAME,
  parse: parseAppSurfaceEnvValue,
});

export const ROOM_APP_URL_ENV = defineEnvVar<string>({
  description:
    "Human-facing app/server base URL used for generated links and allowed browser origins. Does not control which host or port the server binds to.",
  name: "ROOM_APP_URL",
  legacyName: "BB_APP_URL",
  parse: parseOptionalUrlEnvValue,
});

export const ROOM_EXTERNAL_URL_ENV = defineEnvVar<string>({
  description:
    "Internet-facing HTTPS base URL used for generated public links. Does not control which host or port the server binds to.",
  name: "ROOM_EXTERNAL_URL",
  legacyName: "BB_EXTERNAL_URL",
  parse: parseOptionalUrlEnvValue,
});

export const ROOM_MARKETPLACE_URL_ENV = defineEnvVar<string>({
  description:
    "Manifest URL of the reserved bb-community plugin marketplace, which lists as BB Community. Point it at a local file server to test catalog refreshes.",
  name: "ROOM_MARKETPLACE_URL",
  legacyName: "BB_MARKETPLACE_URL",
  parse: parseOptionalUrlEnvValue,
});

export const ROOM_INFERENCE_ENV = defineEnvVar<string>({
  description: "Inference model used for server-side completions",
  name: "ROOM_INFERENCE",
  legacyName: "BB_INFERENCE",
  parse: parseInferenceModelValue,
});

export const ROOM_INFERENCE_FALLBACK_ENV = defineEnvVar<string>({
  description:
    "Fallback inference model used after a transient server-side completion failure",
  name: "ROOM_INFERENCE_FALLBACK",
  legacyName: "BB_INFERENCE_FALLBACK",
  parse: parseInferenceFallbackModelValue,
});

export const ROOM_TRANSCRIPTION_ENV = defineEnvVar<string>({
  description: "Speech-to-text model used for voice transcription",
  name: "ROOM_TRANSCRIPTION",
  legacyName: "BB_TRANSCRIPTION",
  parse: parseTranscriptionModelValue,
});

export const OPENAI_API_KEY_ENV = defineEnvVar<string>({
  description:
    "OpenAI API key used when an explicit OpenAI provider route is configured",
  name: "OPENAI_API_KEY",
  parse: parseStringEnvValue,
});

function parseDoNotTrackEnvValue(args: EnvVarParseArgs): boolean {
  const normalizedValue = args.value.trim().toLowerCase();
  if (
    normalizedValue === "" ||
    normalizedValue === "false" ||
    normalizedValue === "0" ||
    normalizedValue === "no" ||
    normalizedValue === "n"
  ) {
    return false;
  }

  return true;
}

export const ROOM_TELEMETRY_ENV = defineEnvVar<boolean>({
  description:
    "Usage telemetry and setup diagnostics (app starts, thread and message counts, Local token totals, active minutes, plugin installs, and scrubbed errors). Set to false to opt out (or use CLOUDROOM_TELEMETRY=false or DO_NOT_TRACK=1).",
  name: "ROOM_TELEMETRY",
  legacyName: "BB_TELEMETRY",
  parse: parseBooleanEnvValue,
});

export const CLOUDROOM_TELEMETRY_ENV = defineEnvVar<boolean>({
  description:
    "Alias for ROOM_TELEMETRY. Set to false to opt out of usage telemetry and setup diagnostics.",
  name: "CLOUDROOM_TELEMETRY",
  parse: parseBooleanEnvValue,
});

export const DO_NOT_TRACK_ENV = defineEnvVar<boolean>({
  description:
    "Standard Do Not Track flag (https://consoledonottrack.com). Set to 1 or true to opt out of usage telemetry and setup diagnostics.",
  name: "DO_NOT_TRACK",
  parse: parseDoNotTrackEnvValue,
});

export const ROOM_PROVIDER_CATALOG_PREWARM_ENV = defineEnvVar<boolean>({
  description:
    "Warm provider model catalogs at startup. Set to off to skip the startup prewarm pass; catalogs still refresh on demand.",
  name: "BB_PROVIDER_CATALOG_PREWARM",
  parse: parseOnOffBooleanEnvValue,
});

export const ROOM_FF_PLACEHOLDER_ENV = defineEnvVar<boolean>({
  description:
    "Permanent placeholder feature flag. Non-functional keep-alive so the flag system has at least one entry; do not gate behavior on it.",
  name: "ROOM_FF_PLACEHOLDER",
  legacyName: "BB_FF_PLACEHOLDER",
  parse: parseBooleanEnvValue,
});

export const ROOM_FF_TIMELINE_WINDOW_EVENT_BUDGET_ENV = defineEnvVar<number>({
  description:
    "Max events one thread-timeline window may span. Raise far above the default to restore unbounded windows.",
  name: "ROOM_FF_TIMELINE_WINDOW_EVENT_BUDGET",
  legacyName: "BB_FF_TIMELINE_WINDOW_EVENT_BUDGET",
  parse: parsePositiveIntegerEnvValue,
});

export const ROOM_DEV_APP_HOST_ENV = defineEnvVar<string>({
  description:
    "Development-only Vite bind host override for apps/app. Defaults to 127.0.0.1 when unset.",
  name: "ROOM_DEV_APP_HOST",
  legacyName: "BB_DEV_APP_HOST",
  parse: parseStringEnvValue,
});

export const ROOM_DEV_APP_PORT_ENV = defineEnvVar<number | undefined>({
  description: "Development-only Vite port for apps/app.",
  name: "ROOM_DEV_APP_PORT",
  legacyName: "BB_DEV_APP_PORT",
  parse: parseOptionalPortEnvValue,
});

export const ROOM_CLI_DIR_ENV = defineEnvVar<string | undefined>({
  description:
    "Directory containing the bb CLI executable to inject into runtime shells",
  name: "ROOM_CLI_DIR",
  legacyName: "BB_CLI_DIR",
  parse: parseOptionalTrimmedStringEnvValue,
});

export const ROOM_INHERITED_SKILLS_ROOTS_ENV = defineEnvVar<string[]>({
  description:
    "Development-only path list of lower-priority inherited bb skill roots",
  name: "ROOM_INHERITED_SKILLS_ROOTS",
  legacyName: "BB_INHERITED_SKILLS_ROOTS",
  parse: parsePathListEnvValue,
});

export const ROOM_BRIDGE_DIR_ENV = defineEnvVar<string | undefined>({
  description:
    "Directory containing provider bridge bundles for the host daemon runtime",
  name: "ROOM_BRIDGE_DIR",
  legacyName: "BB_BRIDGE_DIR",
  parse: parseOptionalTrimmedStringEnvValue,
});

export const ROOM_HOST_ENROLL_KEY_ENV = defineEnvVar<string | undefined>({
  description:
    "One-time enrollment token used to bootstrap a host daemon with the bb server",
  name: "ROOM_HOST_ENROLL_KEY",
  legacyName: "BB_HOST_ENROLL_KEY",
  parse: parseOptionalTrimmedStringEnvValue,
});

export const ROOM_HOST_DAEMON_AUTO_UPDATE_ENV = defineEnvVar<boolean>({
  description:
    "Allow a remote host daemon to install the exact room-runtime package served by its server on a newer protocol mismatch",
  name: "ROOM_HOST_DAEMON_AUTO_UPDATE",
  legacyName: "BB_HOST_DAEMON_AUTO_UPDATE",
  parse: parseBooleanEnvValue,
});

export const ROOM_HOST_ID_ENV = defineEnvVar<string | undefined>({
  description:
    "Preferred host ID to persist for the daemon instead of generating one locally",
  name: "ROOM_HOST_ID",
  legacyName: "BB_HOST_ID",
  parse: parseOptionalTrimmedStringEnvValue,
});

export const ROOM_HOST_NAME_ENV = defineEnvVar<string | undefined>({
  description:
    "Preferred host name to report instead of detecting the local hostname",
  name: "ROOM_HOST_NAME",
  legacyName: "BB_HOST_NAME",
  parse: parseOptionalTrimmedStringEnvValue,
});

export const DEFAULT_ROOM_APP_VERSION = DEFAULTS.appVersion;
export const DEFAULT_ROOM_APP_SURFACE = APP_SURFACE_WEB;
export const DEFAULT_ROOM_APP_URL = "";
export const DEFAULT_ROOM_SERVER_BIND_HOST: ServerBindHost = ROOM_LOOPBACK_HOST;
export const DEFAULT_ROOM_EXTERNAL_URL = "";
export const DEFAULT_OPENAI_API_KEY = "";
export const DEFAULT_ROOM_TELEMETRY = true;
export const DEFAULT_ROOM_PROVIDER_CATALOG_PREWARM = true;
export const DEFAULT_ROOM_DEV_APP_HOST = "";
export const DEFAULT_ROOM_MARKETPLACE_URL =
  "https://www.cloudroom.dev/marketplace/v2/marketplace.json";
export const DEFAULT_ROOM_INFERENCE = DEFAULTS.inferenceModel;
export const DEFAULT_ROOM_INFERENCE_FALLBACK = DEFAULTS.inferenceFallbackModel;
export const DEFAULT_ROOM_TRANSCRIPTION = DEFAULTS.transcriptionModel;
export const DEFAULT_ROOM_FF_PLACEHOLDER = defaultFeatureFlags.placeholder;
export const DEFAULT_ROOM_FF_TIMELINE_WINDOW_EVENT_BUDGET =
  defaultFeatureFlags.timelineWindowEventBudget;
