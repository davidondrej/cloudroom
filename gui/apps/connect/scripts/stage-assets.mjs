#!/usr/bin/env node
// Stages gui/apps/app/dist plus Cloud-capable built-in plugin UIs into .edge-assets without
// .br/.gz sidecars so Cloudflare Workers Static Assets serves the full PWA fallback bundle cleanly
// when a user's Mac is offline.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const distDir = resolve(import.meta.dirname, "../../app/dist");
const pluginsDir = resolve(import.meta.dirname, "../../../plugins");
const outDir = resolve(import.meta.dirname, "../.edge-assets");

// Built-in plugin frontends that work directly against Cloudroom Cloud while the Mac is offline.
const EDGE_PLUGINS = ["automations", "director", "secrets", "gpu", "push-notifications", "streamer-mode"];

try {
  const dirty = execFileSync("git", ["status", "--porcelain", "--", "../app"], { encoding: "utf8" }).trim();
  if (dirty) {
    console.warn("WARNING: gui/apps/app has uncommitted changes. For production deploys, build from a clean release commit.");
  }
} catch {
  // Ignore when git is unavailable.
}

if (!existsSync(resolve(distDir, "index.html"))) {
  console.error(`Missing ${resolve(distDir, "index.html")}. Run: pnpm --filter @cloudroom/app build`);
  process.exit(1);
}

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
await cp(distDir, outDir, {
  recursive: true,
  filter: (src) => !src.endsWith(".br") && !src.endsWith(".gz") && !src.endsWith(".map"),
});

const edgePlugins = [];
for (const id of EDGE_PLUGINS) {
  const pluginRoot = resolve(pluginsDir, id);
  const pkgPath = resolve(pluginRoot, "package.json");
  const builtDir = existsSync(resolve(pluginRoot, ".bundled-runtime/dist/app.js"))
    ? resolve(pluginRoot, ".bundled-runtime/dist")
    : resolve(pluginRoot, "dist");
  const jsPath = resolve(builtDir, "app.js");
  if (!existsSync(jsPath)) {
    console.error(`Missing edge plugin ${id}: ${jsPath}. Run: pnpm exec turbo run prepare:bundled --filter=room-plugin-${id}`);
    process.exit(1);
  }
  const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
  const manifest = pkg.room ?? pkg.bb;
  const jsBytes = await readFile(jsPath);
  const cssPath = resolve(builtDir, "app.css");
  const hasCss = existsSync(cssPath);
  const hash = createHash("sha256").update(jsBytes).digest("hex").slice(0, 16);
  const targetDir = resolve(outDir, "edge-plugins", id);
  await mkdir(targetDir, { recursive: true });
  await cp(jsPath, resolve(targetDir, "app.js"));
  if (hasCss) await cp(cssPath, resolve(targetDir, "app.css"));
  edgePlugins.push({
    id,
    version: typeof pkg.version === "string" ? pkg.version : "0.1.0",
    name: typeof manifest?.name === "string" ? manifest.name : id,
    description: typeof manifest?.description === "string" ? manifest.description : typeof pkg.description === "string" ? pkg.description : null,
    icon: typeof manifest?.branding?.icon === "string" ? manifest.branding.icon : null,
    hasCss,
    jsBytes: jsBytes.length,
    hash,
  });
}
await writeFile(resolve(outDir, "edge-plugins.json"), JSON.stringify({ plugins: edgePlugins }, null, 2));
console.log(`Staged PWA edge assets + ${edgePlugins.length} edge plugins from ${distDir} to ${outDir}`);
