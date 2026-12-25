import {
  CALLER_PROOF_REQUIRED_MESSAGE,
  CALLER_PROOF_STATUS_HEADER,
} from "@cloudroom/config/caller-proof";
import type { DbConnection } from "@cloudroom/db";
import { timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import {
  browserRequestProblem,
  type BrowserRequestProblem,
} from "../../browser-request-guard.js";
import {
  callerProofStatus,
  isLocalTrustedCaller,
  isTrustedCaller,
} from "../../caller-access.js";
import type {
  PluginService,
  PluginWireLookup,
} from "../../services/plugins/plugin-service.js";
import type { ServerRuntimeConfig } from "../../types.js";

export interface PluginRouteDeps {
  config: Pick<
    ServerRuntimeConfig,
    "serverPort" | "appUrl" | "devAppPort" | "callerAuthMode"
  > & {
    dataDir?: string;
  };
  db: DbConnection;
}

export type PluginAuthProblem =
  | BrowserRequestProblem
  | { status: 401; error: string };

export type PluginWireAuthMode = "local" | "token" | "none";

export interface PluginWireRouteDenial {
  ok: false;
  status: 401 | 403 | 404 | 415 | 503;
  code: string;
  error: string;
  headers?: Record<string, string>;
}

export type PluginWireDispatchOutcome<TValue> =
  | { ok: true; value: TValue }
  | PluginWireRouteDenial;

function constantTimeEquals(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  return (
    leftBuf.length === rightBuf.length && timingSafeEqual(leftBuf, rightBuf)
  );
}

export function extractPluginHttpSubPath(
  context: Context,
  pluginId: string,
): string {
  const mountPrefix = `/api/v1/plugins/${pluginId}/http`;
  const pathname = context.req.path;
  if (!pathname.startsWith(mountPrefix)) {
    return "/";
  }
  return pathname.slice(mountPrefix.length) || "/";
}

export function formatPluginNotRunningError(
  pluginId: string,
  lookup: Extract<PluginWireLookup<unknown>, { outcome: "not-running" }>,
): string {
  const suffix = lookup.detail ? ` — ${lookup.detail}` : "";
  return `plugin "${pluginId}" is not running (status: ${lookup.status}${suffix})`;
}

export function checkLocalPluginAccess(
  context: Context,
  deps: PluginRouteDeps,
): PluginAuthProblem | null {
  const browserProblem = browserRequestProblem(context, deps, {
    requireJsonForMutation: true,
  });
  if (browserProblem !== null) {
    return browserProblem;
  }
  if (
    !isLocalTrustedCaller(context, deps.config.callerAuthMode) &&
    !isTrustedCaller(context)
  ) {
    return { status: 401, error: CALLER_PROOF_REQUIRED_MESSAGE };
  }
  return null;
}

async function checkPluginTokenAccess(
  context: Context,
  plugins: PluginService,
  pluginId: string,
): Promise<PluginAuthProblem | null> {
  const presented =
    context.req.header("x-room-plugin-token") ??
    context.req.header("x-bb-plugin-token") ??
    context.req.query("token");
  const expected = await plugins.httpToken(pluginId);
  if (
    expected === undefined ||
    presented === undefined ||
    !constantTimeEquals(presented, expected)
  ) {
    return {
      status: 401,
      error:
        'missing or invalid plugin token — send it as the "x-room-plugin-token" header ' +
        `or ?token=; print it with \`room-cli plugin token ${pluginId}\``,
    };
  }
  return null;
}

async function evaluatePluginAuthMode(
  mode: PluginWireAuthMode,
  context: Context,
  deps: PluginRouteDeps,
  plugins: PluginService,
  pluginId: string,
): Promise<PluginAuthProblem | null> {
  if (mode === "none") {
    return null;
  }
  if (mode === "local") {
    return checkLocalPluginAccess(context, deps);
  }
  return checkPluginTokenAccess(context, plugins, pluginId);
}

/**
 * Single shared route-resolution, authorization, and dispatch pipeline for both
 * HTTP and WebSocket plugin routes. Re-checks route identity and auth mode
 * immediately before invoking `onAuthorized` in the same synchronous turn so
 * any plugin reload or auth-mode change mid-authentication returns `503`.
 */
export async function authorizeAndDispatchPluginRoute<
  TRoute extends { auth: PluginWireAuthMode },
  TResult,
>(args: {
  authFailureCode: string;
  context: Context;
  deps: PluginRouteDeps;
  lookup: () => PluginWireLookup<TRoute>;
  missingRouteCode: string;
  missingRouteMessage: string;
  onAuthorized: (route: TRoute) => TResult | Promise<TResult>;
  pluginId: string;
  plugins: PluginService;
}): Promise<PluginWireDispatchOutcome<TResult>> {
  const initial = args.lookup();
  if (initial.outcome === "unknown-plugin") {
    return {
      ok: false,
      status: 404,
      code: "unknown_plugin",
      error: `unknown plugin "${args.pluginId}"`,
    };
  }
  if (initial.outcome === "not-running") {
    return {
      ok: false,
      status: 503,
      code: "plugin_not_running",
      error: formatPluginNotRunningError(args.pluginId, initial),
    };
  }
  if (initial.outcome === "not-found") {
    return {
      ok: false,
      status: 404,
      code: args.missingRouteCode,
      error: args.missingRouteMessage,
    };
  }

  const initialRoute = initial.value;
  const requiredAuth = initialRoute.auth;
  const authProblem = await evaluatePluginAuthMode(
    requiredAuth,
    args.context,
    args.deps,
    args.plugins,
    args.pluginId,
  );
  if (authProblem !== null) {
    const headers =
      authProblem.status === 401 && requiredAuth === "local"
        ? { [CALLER_PROOF_STATUS_HEADER]: callerProofStatus(args.context) }
        : undefined;
    return {
      ok: false,
      status: authProblem.status,
      code: args.authFailureCode,
      error: authProblem.error,
      ...(headers ? { headers } : {}),
    };
  }

  // Re-verify route identity and auth mode synchronously before dispatching.
  const confirmed = args.lookup();
  if (
    confirmed.outcome !== "found" ||
    confirmed.value !== initialRoute ||
    confirmed.value.auth !== requiredAuth
  ) {
    return {
      ok: false,
      status: 503,
      code: "plugin_reloaded",
      error: `plugin "${args.pluginId}" reloaded during the request — retry`,
    };
  }

  // Begin dispatch synchronously in this turn before any further microtask hop.
  const dispatched = args.onAuthorized(confirmed.value);
  return { ok: true, value: await dispatched };
}
