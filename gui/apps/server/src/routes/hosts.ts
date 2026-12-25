import { typedRoutes, type PublicApiSchema } from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import type { PluginService } from "../services/plugins/plugin-service.js";
import type { AppDeps } from "../types.js";
import { registerHostFilesystemRoutes } from "./hosts/filesystem-routes.js";
import { registerHostLifecycleRoutes } from "./hosts/lifecycle-routes.js";
import {
  PROVIDER_CLI_INSTALL_KEEPALIVE_MS,
  registerHostProviderRoutes,
} from "./hosts/provider-install-stream.js";

export { PROVIDER_CLI_INSTALL_KEEPALIVE_MS };

export function registerHostRoutes(
  app: Hono,
  deps: AppDeps,
  plugins: PluginService,
): void {
  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });

  registerHostLifecycleRoutes(router, deps, plugins);
  registerHostFilesystemRoutes(router, deps);
  registerHostProviderRoutes(router, deps);
}
