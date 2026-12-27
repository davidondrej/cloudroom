import { typedRoutes, type PublicApiSchema } from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import {
  assertUsableHostId,
  requirePrimaryHostId,
} from "../services/hosts/primary-host.js";
import type { AppDeps } from "../types.js";
import { registerFilePreviewRoutes } from "./files/preview-routes.js";
import { registerHostFileOperationRoutes } from "./files/workspace-ops.js";

export function registerFileRoutes(app: Hono, deps: AppDeps): void {
  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  const resolveHostId = (requestedHostId: string | undefined): string => {
    const hostId = requestedHostId ?? requirePrimaryHostId(deps);
    assertUsableHostId(deps, { hostId });
    return hostId;
  };

  registerFilePreviewRoutes(router, deps, resolveHostId);
  registerHostFileOperationRoutes(app, router, deps, resolveHostId);
}
