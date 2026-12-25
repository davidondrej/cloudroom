import { typedRoutes, type PublicApiSchema } from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { registerThreadMutationRoutes } from "./mutation-routes.js";
import { registerThreadQueryRoutes } from "./query-routes.js";

export function registerThreadBaseRoutes(app: Hono, deps: AppDeps): void {
  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });

  registerThreadQueryRoutes(router, deps);
  registerThreadMutationRoutes(router, deps);
}
