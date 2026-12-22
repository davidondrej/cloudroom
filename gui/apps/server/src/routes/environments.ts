import { typedRoutes, type PublicApiSchema } from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import type { AppDeps } from "../types.js";
import {
  registerEnvironmentDiffAndActionRoutes,
  toWorkspaceDiffTarget,
} from "./environments/diff-and-actions.js";
import { registerEnvironmentLifecycleAndStatusRoutes } from "./environments/lifecycle-and-status.js";

export { toWorkspaceDiffTarget };

export function registerEnvironmentRoutes(app: Hono, deps: AppDeps): void {
  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });

  registerEnvironmentLifecycleAndStatusRoutes(router, deps);
  registerEnvironmentDiffAndActionRoutes(router, deps);
}
