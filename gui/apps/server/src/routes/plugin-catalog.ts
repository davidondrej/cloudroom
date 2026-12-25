import {
  pluginCatalogInstallRequestSchema,
  pluginMarketplaceAddRequestSchema,
  pluginMarketplaceNameSchema,
  pluginMarketplaceRefreshRequestSchema,
} from "@cloudroom/server-contract";
import type { Context, Hono } from "hono";
import type { z } from "zod";
import { errorMessage } from "../services/lib/error-log-fields.js";
import type { PluginCatalogService } from "../services/plugin-catalog/plugin-catalog-service.js";
import { hashedAssetCacheControl } from "./plugin-image-response.js";

const CATALOG_ICON_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; sandbox";

function respondUnprocessable(context: Context, error: string): Response {
  return context.json({ error }, 422);
}

async function runValidatedAction<TInput>(args: {
  context: Context;
  execute: (input: TInput) => Promise<Record<string, unknown>>;
  invalidMessage: string;
  parse: () => Promise<TInput | null> | TInput | null;
}): Promise<Response> {
  const input = await args.parse();
  if (input === null) {
    return respondUnprocessable(args.context, args.invalidMessage);
  }
  try {
    return args.context.json(await args.execute(input));
  } catch (error) {
    return respondUnprocessable(args.context, errorMessage(error));
  }
}

async function runJsonCatalogAction<TSchema extends z.ZodType>(args: {
  context: Context;
  emptyDefault?: unknown;
  execute: (input: z.output<TSchema>) => Promise<Record<string, unknown>>;
  invalidMessage: string;
  schema: TSchema;
}): Promise<Response> {
  const raw: unknown = await args.context.req.json().catch(() => null);
  const checked = args.schema.safeParse(raw ?? args.emptyDefault ?? null);
  if (!checked.success) {
    return respondUnprocessable(args.context, args.invalidMessage);
  }
  try {
    return args.context.json(await args.execute(checked.data));
  } catch (error) {
    return respondUnprocessable(args.context, errorMessage(error));
  }
}

export function registerPluginCatalogRoutes(
  app: Hono,
  catalog: PluginCatalogService,
): void {
  app.get("/plugin-catalog", (context) =>
    context.json({ catalog: catalog.status() }),
  );

  app.get("/plugin-catalog/search", async (context) =>
    context.json({
      collections: catalog.collections(),
      results: await catalog.search(context.req.query("q") ?? ""),
    }),
  );

  app.get("/plugin-catalog/icons/:marketplace/:entryId", async (context) => {
    const icon = await catalog.icon(
      context.req.param("marketplace"),
      context.req.param("entryId"),
    );
    if (!icon) {
      return context.json({ error: "unknown catalog icon", ok: false }, 404);
    }
    return context.body(new Uint8Array(icon.bytes), 200, {
      "cache-control": hashedAssetCacheControl(
        context.req.query("h"),
        icon.hash,
      ),
      "content-security-policy": CATALOG_ICON_CSP,
      "content-type": icon.contentType,
      "x-content-type-options": "nosniff",
    });
  });

  app.get("/plugin-catalog/install-plan", (context) =>
    runValidatedAction({
      context,
      execute: async (selector) => ({
        plan: await catalog.installPlan(selector),
      }),
      invalidMessage: "expected ?entryId=<id>[&marketplace=<name>]",
      parse: () => {
        const marketplace = context.req.query("marketplace");
        const checked = pluginCatalogInstallRequestSchema.safeParse({
          entryId: context.req.query("entryId"),
          ...(marketplace !== undefined ? { marketplace } : {}),
        });
        return checked.success ? checked.data : null;
      },
    }),
  );

  app.post("/plugin-catalog/install", (context) =>
    runJsonCatalogAction({
      context,
      execute: async (payload) => ({
        ok: true as const,
        plugin: await catalog.install(payload),
      }),
      invalidMessage:
        'expected { "entryId": string, "marketplace"?: string, "confirmedSource"?: object }',
      schema: pluginCatalogInstallRequestSchema,
    }),
  );

  app.get("/marketplaces", (context) =>
    context.json({ marketplaces: catalog.listMarketplaces() }),
  );

  app.post("/marketplaces", (context) =>
    runJsonCatalogAction({
      context,
      execute: async (payload) => ({
        marketplace: await catalog.addMarketplace(payload.source),
        ok: true as const,
      }),
      invalidMessage: 'expected { "source": string }',
      schema: pluginMarketplaceAddRequestSchema,
    }),
  );

  app.post("/marketplaces/refresh", (context) =>
    runJsonCatalogAction({
      context,
      emptyDefault: {},
      execute: async (payload) => ({
        results: await catalog.refreshMarketplaces(payload),
      }),
      invalidMessage: 'expected { "name"?: string }',
      schema: pluginMarketplaceRefreshRequestSchema,
    }),
  );

  app.delete("/marketplaces/:name", (context) => {
    const rawName = context.req.param("name");
    return runValidatedAction({
      context,
      execute: async (name) => {
        const removed = await catalog.removeMarketplace(name);
        return {
          convertedPluginIds: removed.convertedPluginIds,
          ok: true as const,
        };
      },
      invalidMessage: `invalid marketplace name "${rawName}"`,
      parse: () => {
        const checked = pluginMarketplaceNameSchema.safeParse(rawName);
        return checked.success ? checked.data : null;
      },
    });
  });
}
