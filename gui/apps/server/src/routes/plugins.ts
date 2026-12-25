import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import type { createNodeWebSocket } from "../node-websocket.js";
import type { PluginService } from "../services/plugins/plugin-service.js";
import { registerPluginAssetRoutes } from "./plugins/assets.js";
import { registerPluginManagementRoutes } from "./plugins/management.js";
import { createPluginWebSocketBridge } from "./plugins/websocket-bridge.js";
import {
  authorizeAndDispatchPluginRoute,
  extractPluginHttpSubPath,
  type PluginRouteDeps,
} from "./plugins/wire-auth.js";

type UpgradeWebSocket = ReturnType<
  typeof createNodeWebSocket
>["upgradeWebSocket"];

export function registerPluginRoutes(
  app: Hono,
  deps: PluginRouteDeps,
  plugins: PluginService,
  upgradeWebSocket?: UpgradeWebSocket,
): void {
  registerPluginManagementRoutes(app, deps, plugins);
  registerPluginAssetRoutes(app, plugins);

  if (upgradeWebSocket !== undefined) {
    const upgradePluginSocket = upgradeWebSocket(async (context) => {
      const pluginId = context.req.param("id");
      if (pluginId === undefined) {
        throw new ApiError(404, "unknown_plugin", "missing plugin id");
      }
      const subPath = extractPluginHttpSubPath(context, pluginId);
      const dispatched = await authorizeAndDispatchPluginRoute({
        authFailureCode: "plugin_websocket_unauthorized",
        context,
        deps,
        lookup: () => plugins.getWebSocketRoute(pluginId, subPath),
        missingRouteCode: "unknown_plugin_websocket",
        missingRouteMessage: `plugin "${pluginId}" has no websocket route for "${subPath}"`,
        onAuthorized: async (route) => {
          const invocation = await plugins.invokeWebSocketRoute(
            pluginId,
            route,
            {
              headers: context.req.raw.headers,
              request: context.req.raw,
              url: new URL(context.req.url),
            },
          );
          if (!invocation.ok) {
            throw new ApiError(
              500,
              "plugin_websocket_failed",
              `plugin websocket failed: ${invocation.error}`,
            );
          }
          return createPluginWebSocketBridge({
            handlers: invocation.handlers,
            pluginId,
            plugins,
            route,
          });
        },
        pluginId,
        plugins,
      });
      if (!dispatched.ok) {
        throw new ApiError(
          dispatched.status,
          dispatched.code,
          dispatched.error,
        );
      }
      return dispatched.value;
    });

    app.get("/plugins/:id/http/*", (context, next) =>
      context.req.header("upgrade")?.toLowerCase() === "websocket"
        ? upgradePluginSocket(context, next)
        : next(),
    );
  }

  app.all("/plugins/:id/http/*", async (context) => {
    const pluginId = context.req.param("id");
    const method = context.req.method;
    const subPath = extractPluginHttpSubPath(context, pluginId);
    const dispatched = await authorizeAndDispatchPluginRoute({
      authFailureCode: "plugin_http_unauthorized",
      context,
      deps,
      lookup: () => plugins.getHttpRoute(pluginId, method, subPath),
      missingRouteCode: "unknown_plugin_http_route",
      missingRouteMessage: `plugin "${pluginId}" has no ${method} route for "${subPath}"`,
      onAuthorized: (route) =>
        plugins.invokeHttpRoute(pluginId, route, context),
      pluginId,
      plugins,
    });
    if (!dispatched.ok) {
      return context.json(
        { ok: false, error: dispatched.error },
        dispatched.status,
        dispatched.headers,
      );
    }
    return dispatched.value;
  });
}
