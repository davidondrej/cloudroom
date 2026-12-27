import { getEnvironment, getHost } from "@cloudroom/db";
import {
  clampPermissionModeToCeiling,
  type PermissionMode,
} from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";

const DEFAULT_CEILING: PermissionMode = "full";
const CONFLICT_ERROR_CODE = "host_permission_ceiling_conflict";

class PermissionCeilingViolation extends ApiError {
  readonly ceiling: PermissionMode;

  constructor(ceiling: PermissionMode, providerId?: string) {
    super(
      400,
      CONFLICT_ERROR_CODE,
      `This machine limits permission mode to ${ceiling}, and provider ${providerId} requires a higher mode.`,
    );
    this.ceiling = ceiling;
  }
}

export function isHostPermissionCeilingConflictError(
  error: unknown,
): error is PermissionCeilingViolation {
  return error instanceof PermissionCeilingViolation;
}

export function getHostPermissionCeiling(
  deps: Pick<AppDeps, "db">,
  hostId: string | null,
): PermissionMode {
  if (hostId === null) {
    return DEFAULT_CEILING;
  }
  const host = getHost(deps.db, hostId);
  return host === null ? DEFAULT_CEILING : host.maxPermissionMode;
}

export function resolveEnvironmentHostId(
  deps: Pick<AppDeps, "db">,
  environmentId: string | null,
): string | null {
  if (environmentId === null) {
    return null;
  }
  const environment = getEnvironment(deps.db, environmentId);
  return environment === null ? null : environment.hostId;
}

export function clampPermissionModeToHost(
  deps: Pick<AppDeps, "db" | "providerRegistry">,
  args: {
    hostId: string | null;
    permissionMode: PermissionMode;
    providerId?: string;
  },
): PermissionMode {
  const hostCeiling = getHostPermissionCeiling(deps, args.hostId);
  const providerModes =
    args.providerId === undefined
      ? undefined
      : deps.providerRegistry.getSupportedPermissionModes(args.providerId);

  const options =
    providerModes == null
      ? { ceiling: hostCeiling, permissionMode: args.permissionMode }
      : {
          ceiling: hostCeiling,
          permissionMode: args.permissionMode,
          permissionModes: providerModes,
        };

  const resolved = clampPermissionModeToCeiling(options);
  if (resolved !== null) {
    return resolved;
  }
  throw new PermissionCeilingViolation(hostCeiling, args.providerId);
}
