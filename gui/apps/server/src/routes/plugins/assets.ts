// oxlint-disable-next-line no-restricted-imports -- reads server-local prebuilt plugin frontend bundles, not host workspaces.
import { readFile } from "node:fs/promises";
import type { Context, Hono } from "hono";
import type { PluginService } from "../../services/plugins/plugin-service.js";
import {
  hashedAssetCacheControl,
  pluginImageResponse,
} from "../plugin-image-response.js";
import { PluginBundleEncoder } from "./asset-compression.js";

const FRONTEND_BUNDLES = new Map<
  string,
  { contentType: string; kind: "css" | "js" }
>([
  ["app.css", { contentType: "text/css; charset=utf-8", kind: "css" }],
  ["app.js", { contentType: "text/javascript; charset=utf-8", kind: "js" }],
]);

type BrandingAssetKind = "icon" | "logo" | "logo-dark";

function parseBrandingKind(name: string): BrandingAssetKind | null {
  switch (name) {
    case "icon":
    case "logo":
    case "logo-dark":
      return name;
    default:
      return null;
  }
}

function respondNotFound(context: Context, error: string): Response {
  return context.json({ error, ok: false }, 404);
}

export function registerPluginAssetRoutes(
  app: Hono,
  plugins: PluginService,
): void {
  const encoder = new PluginBundleEncoder();

  app.get("/plugins/:id/assets/icons/:file", (context) => {
    const file = context.req.param("file");
    if (!file.endsWith(".svg") || file.length <= 4) {
      return respondNotFound(context, "plugin has no such icon");
    }
    const icon = plugins.getIconAsset(
      context.req.param("id"),
      file.slice(0, -4),
    );
    if (!icon) {
      return respondNotFound(context, "plugin has no such icon");
    }
    return pluginImageResponse(
      context,
      icon,
      hashedAssetCacheControl(context.req.query("h"), icon.hash),
    );
  });

  app.get("/plugins/:id/assets/:file", async (context) => {
    const pluginId = context.req.param("id");
    const file = context.req.param("file");
    const requestedHash = context.req.query("h");

    const brandingKind = parseBrandingKind(file);
    if (brandingKind !== null) {
      const branding = plugins.getBrandingAsset(pluginId, brandingKind);
      return branding
        ? pluginImageResponse(
            context,
            branding,
            hashedAssetCacheControl(requestedHash, branding.hash),
          )
        : respondNotFound(context, "plugin has no requested branding asset");
    }

    const spec = FRONTEND_BUNDLES.get(file);
    if (!spec) {
      return respondNotFound(context, "unknown plugin asset");
    }
    const bundle = plugins.getAppAsset(pluginId, spec.kind);
    if (!bundle) {
      return respondNotFound(context, "plugin has no loadable frontend bundle");
    }

    let raw: Buffer;
    try {
      raw = await readFile(bundle.path);
    } catch {
      return respondNotFound(context, "bundle file missing");
    }

    const encoded = await encoder.encode({
      acceptEncoding: context.req.header("accept-encoding"),
      assetKey: `${pluginId}:${spec.kind}`,
      cacheControl: hashedAssetCacheControl(requestedHash, bundle.hash),
      contentHash: bundle.hash,
      contentType: spec.contentType,
      raw,
    });
    return context.body(encoded.body, 200, encoded.headers);
  });
}
