import {
  pluginApplyUpdateRequestSchema,
  pluginInstallRequestSchema,
  pluginRpcDiscoveryQuerySchema,
  pluginSafeModeRequestSchema,
  pluginSettingsUpdateRequestSchema,
  pluginTokenRequestSchema,
  pluginUpdateCheckRequestSchema,
} from "@cloudroom/server-contract";
import type { Context, Hono } from "hono";
import {
  assertMachineConnectRpcAllowed,
  MACHINE_ALLOWED_PLUGIN_CLI_SUBCOMMANDS,
  MACHINE_ALLOWED_PLUGIN_RPCS,
  scopeMachineConnectCliArgs,
} from "../../machine-access-guard.js";
import { loopGrantThread } from "../../caller-access.js";
import { getGateAuthKind } from "../../request-context.js";
import {
  ALWAYS_ENABLED_PLUGIN_ERROR,
  BUNDLED_PLUGINS,
} from "../../services/plugins/builtin-registry.js";
import type { PluginMentionTrigger } from "../../services/plugins/plugin-api.js";
import {
  LEGACY_PLUGIN_RPC_CALLER_HEADER,
  PLUGIN_RPC_CALLER_HEADER,
} from "../../services/plugins/plugin-rpc-caller.js";
import type { PluginService } from "../../services/plugins/plugin-service.js";
import { PluginSettingsValidationError } from "../../services/plugins/plugin-settings.js";
import {
  checkLocalPluginAccess,
  formatPluginNotRunningError,
  type PluginRouteDeps,
} from "./wire-auth.js";

const VALID_MENTION_TRIGGERS: ReadonlySet<string> = new Set([
  "@",
  "#",
  "$",
  "!",
  "~",
]);

const SETTINGS_NOT_RUNNING_BODY = {
  ok: false as const,
  error:
    "unknown plugin, or plugin is not running — settings exist once its factory has run",
};

const OWNER_ONLY_CLI_ERROR = "This plugin command requires the account owner.";

function parseMentionTriggerParam(
  raw: string | undefined,
): PluginMentionTrigger | null {
  if (raw === undefined) {
    return "@";
  }
  return VALID_MENTION_TRIGGERS.has(raw) ? (raw as PluginMentionTrigger) : null;
}

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

function findBundledPlugin(pluginId: string) {
  return BUNDLED_PLUGINS.find((entry) => entry.pluginId === pluginId);
}

function checkConnectRpcRefusal(
  pluginId: string,
  method: string,
  gate: ReturnType<typeof getGateAuthKind>,
): "all" | "machine" | null {
  if (gate === null) {
    return null;
  }
  const bundled = findBundledPlugin(pluginId);
  let refusal: "all" | "machine" | undefined;
  if (
    bundled?.relayRefusedRpcs !== undefined &&
    Object.hasOwn(bundled.relayRefusedRpcs, method)
  ) {
    refusal = bundled.relayRefusedRpcs[method];
  } else if (
    bundled?.refuseMachineRpcsExcept !== undefined &&
    !bundled.refuseMachineRpcsExcept.includes(method)
  ) {
    refusal = "machine";
  } else if (
    gate === "machine" &&
    !(
      Object.hasOwn(MACHINE_ALLOWED_PLUGIN_RPCS, pluginId) &&
      MACHINE_ALLOWED_PLUGIN_RPCS[pluginId]!.has(method)
    )
  ) {
    refusal = "machine";
  }

  if (refusal === "all" || (refusal === "machine" && gate === "machine")) {
    return refusal;
  }
  return null;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readOptionalJsonBody(
  context: Context,
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const text = await context.req.text();
  if (text.trim() === "") {
    return { ok: true, value: {} };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

export function registerPluginManagementRoutes(
  app: Hono,
  deps: PluginRouteDeps,
  plugins: PluginService,
): void {
  app.get("/plugins/rpc", (context) => {
    const parsed = pluginRpcDiscoveryQuerySchema.safeParse(context.req.query());
    if (!parsed.success) {
      return context.json({ error: "Invalid RPC discovery query" }, 400);
    }
    return context.json(plugins.discoverRpc(parsed.data));
  });

  app.get("/plugins", (context) => context.json({ plugins: plugins.list() }));

  app.get("/plugins/contributions", (context) =>
    context.json({
      cliCommands: plugins.listCliContributions(),
      mentionProviders: plugins.listMentionProviderContributions(),
    }),
  );

  app.get("/plugins/mentions/search", async (context) => {
    const denial = checkLocalPluginAccess(context, deps);
    if (denial) {
      return context.json({ ok: false, error: denial.error }, denial.status);
    }

    const queryText = (context.req.query("q") ?? "").trim();
    if (queryText.length === 0) {
      return context.json({ ok: true, groups: [] });
    }

    const rawTrigger = context.req.query("trigger");
    const trigger = parseMentionTriggerParam(rawTrigger);
    if (trigger === null) {
      return context.json(
        {
          ok: false,
          error: `invalid plugin mention trigger ${JSON.stringify(rawTrigger)}`,
        },
        400,
      );
    }

    const rawProjectId = context.req.query("projectId") ?? "";
    const rawThreadId = context.req.query("threadId") ?? "";
    const groups = await plugins.searchMentions({
      projectId: rawProjectId.length > 0 ? rawProjectId : null,
      query: queryText,
      threadId: rawThreadId.length > 0 ? rawThreadId : null,
      trigger,
    });
    return context.json({ ok: true, groups });
  });

  app.post("/plugins/:id/cli", async (context) => {
    const pluginId = context.req.param("id");
    const isMachineCaller = getGateAuthKind(context) === "machine";
    const bundled = findBundledPlugin(pluginId);

    if (
      isMachineCaller &&
      (!Object.hasOwn(MACHINE_ALLOWED_PLUGIN_CLI_SUBCOMMANDS, pluginId) ||
        bundled?.refuseMachineCli === true)
    ) {
      return context.json({ ok: false, error: OWNER_ONLY_CLI_ERROR }, 403);
    }

    const denial = checkLocalPluginAccess(context, deps);
    // The gate let a sandboxed loop run's own `loop report` in on its thread's grant (#5023).
    const granted =
      pluginId === "automations" ? loopGrantThread(context) : undefined;
    if (denial && !(denial.status === 401 && granted !== undefined)) {
      return context.json({ ok: false, error: denial.error }, denial.status);
    }

    const payload = (await context.req.json().catch(() => null)) as {
      argv?: unknown;
      cwd?: unknown;
      projectId?: unknown;
      threadId?: unknown;
    } | null;
    if (!isStringList(payload?.argv)) {
      return context.json(
        { ok: false, error: "expected { argv: string[] }" },
        400,
      );
    }
    if (
      denial &&
      (payload.argv[0] !== "report" || payload.threadId !== granted)
    ) {
      return context.json({ ok: false, error: denial.error }, denial.status);
    }

    const firstArg = payload.argv[0];
    if (
      isMachineCaller &&
      firstArg !== undefined &&
      (!MACHINE_ALLOWED_PLUGIN_CLI_SUBCOMMANDS[pluginId]?.has(firstArg) ||
        bundled?.refuseMachineCliSubcommands?.includes(firstArg) === true)
    ) {
      return context.json({ ok: false, error: OWNER_ONLY_CLI_ERROR }, 403);
    }

    const executionCtx: {
      cwd?: string;
      projectId?: string;
      signal?: AbortSignal;
      threadId?: string;
    } = { signal: context.req.raw.signal };
    if (typeof payload.cwd === "string") executionCtx.cwd = payload.cwd;
    if (typeof payload.threadId === "string") {
      executionCtx.threadId = payload.threadId;
    }
    if (typeof payload.projectId === "string") {
      executionCtx.projectId = payload.projectId;
    }

    const effectiveArgv =
      isMachineCaller && pluginId === "connect"
        ? scopeMachineConnectCliArgs(
            deps,
            context,
            payload.argv,
            executionCtx.threadId,
          )
        : payload.argv;

    return context.json(
      await plugins.runCliCommand(pluginId, effectiveArgv, executionCtx),
    );
  });

  app.get("/plugins/:id/logs", async (context) => {
    const requestedTail = Number(context.req.query("tail") ?? "100");
    const limit = Number.isFinite(requestedTail)
      ? Math.min(Math.max(Math.trunc(requestedTail), 1), 10_000)
      : 100;
    const lines = await plugins.readLogTail(context.req.param("id"), limit);
    if (lines === undefined) {
      return context.json({ ok: false, error: "unknown plugin" }, 404);
    }
    return context.json({ ok: true, lines });
  });

  app.post("/plugins/updates/check", async (context) => {
    const parsed = pluginUpdateCheckRequestSchema.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json({ error: 'expected { "id"?: string }' }, 400);
    }
    try {
      return context.json({
        results: await plugins.checkForUpdates(parsed.data.id),
      });
    } catch (error) {
      return context.json({ error: formatError(error) }, 422);
    }
  });

  app.get("/plugins/updates", (context) => {
    try {
      return context.json({ results: plugins.listUpdateResults() });
    } catch (error) {
      return context.json({ error: formatError(error) }, 422);
    }
  });

  app.post("/plugins/:id/update", async (context) => {
    const parsed = pluginApplyUpdateRequestSchema.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json({ error: "expected an empty JSON object" }, 400);
    }
    try {
      const outcome = await plugins.applyUpdate(context.req.param("id"));
      if (!outcome.ok) {
        return context.json({ error: outcome.error }, 422);
      }
      return context.json(outcome.result);
    } catch (error) {
      return context.json({ error: formatError(error) }, 422);
    }
  });

  app.post("/plugins/install", async (context) => {
    const denial = checkLocalPluginAccess(context, deps);
    if (denial) {
      return context.json({ ok: false, error: denial.error }, denial.status);
    }
    const parsed = pluginInstallRequestSchema.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        {
          ok: false,
          error:
            'expected { "source": string, "selection"?: { "kind": "root" } | { "kind": "subdirectory", "path": string } | { "kind": "entry", "name": string } }',
        },
        422,
      );
    }
    try {
      const plugin = await plugins.install(
        parsed.data.source,
        parsed.data.selection,
      );
      return context.json({ ok: true, plugin });
    } catch (error) {
      return context.json({ ok: false, error: formatError(error) }, 422);
    }
  });

  app.get("/plugins/:id/source", async (context) => {
    const source = await plugins.getSource(context.req.param("id"));
    if (source === undefined) {
      return context.json({ error: "unknown plugin" }, 404);
    }
    return context.json(source);
  });

  app.post("/plugins/reload", async (context) => {
    const targetId = context.req.query("id") ?? undefined;
    const outcome = await plugins.reload(targetId);
    return context.json(outcome, outcome.ok ? 200 : 422);
  });

  app.get("/plugins/safe-mode", (context) =>
    context.json({ enabled: plugins.getSafeMode() }),
  );

  app.put("/plugins/safe-mode", async (context) => {
    const parsed = pluginSafeModeRequestSchema.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { ok: false, error: "expected { enabled: boolean }" },
        400,
      );
    }
    return context.json(await plugins.setSafeMode(parsed.data.enabled));
  });

  app.post("/plugins/:id/enable", async (context) => {
    const plugin = await plugins.setEnabled(context.req.param("id"), true);
    if (!plugin) {
      return context.json({ ok: false, error: "unknown plugin" }, 404);
    }
    return context.json({ ok: true, plugin });
  });

  app.post("/plugins/:id/disable", async (context) => {
    const pluginId = context.req.param("id");
    if (findBundledPlugin(pluginId)?.alwaysEnabled === true) {
      return context.json(
        { ok: false, error: ALWAYS_ENABLED_PLUGIN_ERROR },
        409,
      );
    }
    const plugin = await plugins.setEnabled(pluginId, false);
    if (!plugin) {
      return context.json({ ok: false, error: "unknown plugin" }, 404);
    }
    return context.json({ ok: true, plugin });
  });

  app.get("/plugins/:id/settings", async (context) => {
    const view = await plugins.getSettings(context.req.param("id"));
    if (!view) {
      return context.json(SETTINGS_NOT_RUNNING_BODY, 404);
    }
    return context.json({ ok: true, ...view });
  });

  app.put("/plugins/:id/settings", async (context) => {
    const pluginId = context.req.param("id");
    const parsed = pluginSettingsUpdateRequestSchema.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { ok: false, error: "expected { values: Record<string, unknown> }" },
        400,
      );
    }

    const gate = getGateAuthKind(context);
    if (gate !== null) {
      const refusedSettings = findBundledPlugin(pluginId)?.relayRefusedSettings;
      for (const settingKey of Object.keys(parsed.data.values)) {
        const rule = refusedSettings?.[settingKey];
        if (rule === "all" || (rule === "machine" && gate === "machine")) {
          const suffix = rule === "machine" ? " by a remote host" : "";
          return context.json(
            {
              ok: false,
              error: `plugin "${pluginId}" setting "${settingKey}" can't be changed through Cloudroom Connect${suffix}`,
            },
            403,
          );
        }
      }
    }

    try {
      const view = await plugins.updateSettings(pluginId, parsed.data.values);
      if (!view) {
        return context.json(SETTINGS_NOT_RUNNING_BODY, 404);
      }
      return context.json({ ok: true, ...view });
    } catch (error) {
      if (error instanceof PluginSettingsValidationError) {
        return context.json({ ok: false, error: error.message }, 400);
      }
      throw error;
    }
  });

  app.delete("/plugins/:id", async (context) => {
    const pluginId = context.req.param("id");
    if (plugins.isBuiltin(pluginId)) {
      return context.json(
        {
          ok: false,
          error: "Built-in plugins can be disabled, but not deleted.",
        },
        409,
      );
    }
    const removed = await plugins.remove(pluginId);
    if (!removed) {
      return context.json({ ok: false, error: "unknown plugin" }, 404);
    }
    return context.json({ ok: true });
  });

  app.post("/plugins/:id/token", async (context) => {
    const jsonRead = await readOptionalJsonBody(context);
    const parsed = pluginTokenRequestSchema.safeParse(
      jsonRead.ok ? jsonRead.value : null,
    );
    if (!parsed.success) {
      return context.json(
        { ok: false, error: "expected { rotate?: boolean }" },
        400,
      );
    }
    const token = await plugins.httpToken(context.req.param("id"), {
      rotate: parsed.data.rotate,
    });
    if (token === undefined) {
      return context.json({ ok: false, error: "unknown plugin" }, 404);
    }
    return context.json({ ok: true, token });
  });

  app.post("/plugins/:id/rpc/:method", async (context) => {
    const pluginId = context.req.param("id");
    const method = context.req.param("method");
    context.header("Cache-Control", "no-store");

    const denial = checkLocalPluginAccess(context, deps);
    if (denial) {
      return context.json({ ok: false, error: denial.error }, denial.status);
    }

    const gate = getGateAuthKind(context);
    const refusal = checkConnectRpcRefusal(pluginId, method, gate);
    if (refusal !== null) {
      const suffix = refusal === "machine" ? " by a remote host" : "";
      return context.json(
        {
          ok: false,
          error: `plugin "${pluginId}" rpc method "${method}" can't be called through Cloudroom Connect${suffix}`,
        },
        403,
      );
    }

    const rawBody = await context.req.text();
    let input: unknown;
    if (rawBody.length > 0) {
      try {
        input = JSON.parse(rawBody);
      } catch {
        return context.json(
          {
            ok: false,
            error: {
              code: "invalid_json",
              message: "request body must be JSON (the rpc input)",
            },
          },
          400,
        );
      }
    }

    if (gate === "machine" && pluginId === "connect") {
      assertMachineConnectRpcAllowed(deps, context, method, input);
    }

    const caller = plugins.resolveRpcCaller(
      context.req.header(PLUGIN_RPC_CALLER_HEADER) ??
        context.req.header(LEGACY_PLUGIN_RPC_CALLER_HEADER),
    );
    if (!caller.ok) {
      return context.json(
        {
          ok: false,
          error: `the ${PLUGIN_RPC_CALLER_HEADER} token isn't a running plugin's caller token`,
        },
        403,
      );
    }

    // Look up handler after body consumption so mid-body reloads execute the fresh generation.
    const lookup = plugins.getRpcHandler(pluginId, method);
    if (lookup.outcome === "unknown-plugin") {
      return context.json(
        { ok: false, error: `unknown plugin "${pluginId}"` },
        404,
      );
    }
    if (lookup.outcome === "not-running") {
      return context.json(
        { ok: false, error: formatPluginNotRunningError(pluginId, lookup) },
        503,
      );
    }
    if (lookup.outcome === "not-found") {
      return context.json(
        {
          ok: false,
          error: {
            code: "unknown_method",
            message: `plugin "${pluginId}" has no rpc method "${method}"`,
          },
        },
        404,
      );
    }

    const outcome = await plugins.invokeRpcHandler(
      pluginId,
      method,
      lookup.value,
      input,
      caller.caller,
    );
    if (!outcome.ok) {
      return context.json(
        { ok: false, error: outcome.error },
        outcome.error.code === "invalid_input" ? 400 : 500,
      );
    }
    return context.json({ ok: true, result: outcome.result });
  });
}
