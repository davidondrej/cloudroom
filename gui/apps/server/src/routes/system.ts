import { typedRoutes, type PublicApiSchema } from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import type { PluginService } from "../services/plugins/plugin-service.js";
import type { ServerAppDeps } from "../types.js";
import { registerSystemProviderAndVoiceRoutes } from "./system/providers-and-voice.js";
import { registerSystemSettingsAndThemeRoutes } from "./system/settings-and-themes.js";

export function registerSystemRoutes(
  app: Hono,
  deps: ServerAppDeps,
  pluginService: PluginService,
): void {
  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });

  registerSystemSettingsAndThemeRoutes(router, deps, pluginService);
  registerSystemProviderAndVoiceRoutes(router, deps, pluginService);
}
