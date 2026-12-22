import { typedRoutes, type PublicApiSchema } from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import type { AppDeps } from "../types.js";
import { registerProjectAttachmentRoutes } from "./projects/attachment-routes.js";
import { registerProjectCrudRoutes } from "./projects/crud-routes.js";
import { registerProjectSourceRoutes } from "./projects/source-routes.js";
import { registerProjectWorkspaceRoutes } from "./projects/workspace-routes.js";

export function registerProjectRoutes(app: Hono, deps: AppDeps): void {
  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });

  registerProjectCrudRoutes(router, deps);
  registerProjectSourceRoutes(router, deps);
  registerProjectWorkspaceRoutes(router, deps);
  registerProjectAttachmentRoutes(router, deps);
}
