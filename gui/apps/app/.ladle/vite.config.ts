import { readFileSync } from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, parseSync, type Plugin } from "vite";
import { resolveCurrentDevInstanceConfig } from "@cloudroom/config/runtime";
import { sharedUiEnvSeam } from "../vite-shared-ui-seam.js";
import { tailwindcss } from "../vite-tailwind.js";

const devInstance = resolveCurrentDevInstanceConfig(
  path.resolve(__dirname, "../../.."),
);
const proxyHeaders = { origin: devInstance.serverUrl };

function storyNamesPlugin(): Plugin {
  return {
    name: "cloudroom-story-names",
    configureServer(srv) {
      srv.watcher.add([
        path.resolve(__dirname, "../src"),
        path.resolve(__dirname, "../../../plugins"),
      ]);
    },
    load(id) {
      const [filePath, qs] = id.split("?");
      if (!filePath || qs !== "names") return;
      const { program, module } = parseSync(
        filePath,
        readFileSync(filePath, "utf8"),
      );

      let title: string | undefined;
      for (const stmt of program.body) {
        if (
          stmt.type !== "ExportDefaultDeclaration" ||
          stmt.declaration.type !== "ObjectExpression"
        )
          continue;
        for (const prop of stmt.declaration.properties) {
          if (
            prop.type === "Property" &&
            prop.key.type === "Identifier" &&
            prop.key.name === "title" &&
            prop.value.type === "Literal" &&
            typeof prop.value.value === "string"
          ) {
            title = prop.value.value;
          }
        }
      }

      const names: string[] = [];
      for (const stmt of module.staticExports) {
        for (const entry of stmt.entries) {
          if (
            entry.exportName.kind === "Name" &&
            entry.exportName.name &&
            !entry.isType
          ) {
            names.push(entry.exportName.name);
          }
        }
      }
      return `export default ${JSON.stringify({ title, names })}`;
    },
  };
}

export default defineConfig({
  root: __dirname,
  publicDir: "../public",
  plugins: [storyNamesPlugin(), sharedUiEnvSeam(), react(), tailwindcss()],
  cacheDir: "../node_modules/.vite/ladle",
  build: { outDir: "../build", emptyOutDir: true, target: "esnext" },
  worker: { format: "es" },
  resolve: {
    conditions: ["source"],
    dedupe: ["react", "react-dom"],
    alias: {
      "@cloudroom/plugin-sdk/app": path.resolve(
        __dirname,
        "./plugin-sdk-app.ts",
      ),
      "@radix-ui/react-tooltip": path.resolve(
        __dirname,
        "../../../packages/shared-ui/src/lib/tooltip-primitive.tsx",
      ),
      clsx: path.resolve(
        __dirname,
        "../../../packages/shared-ui/src/lib/clsx.ts",
      ),
      sonner: path.resolve(
        __dirname,
        "../../../packages/shared-ui/src/lib/sonner.tsx",
      ),
      "tailwind-merge": path.resolve(
        __dirname,
        "../../../packages/shared-ui/src/lib/tailwind-merge.ts",
      ),
      "@": path.resolve(__dirname, "../src"),
    },
  },
  server: {
    host: "0.0.0.0",
    port: 61000,
    allowedHosts: [".cloudroom.run"],
    proxy: {
      "/api": {
        target: devInstance.serverUrl,
        changeOrigin: true,
        headers: proxyHeaders,
      },
      "/ws": {
        target: devInstance.serverUrl,
        changeOrigin: true,
        ws: true,
        headers: proxyHeaders,
      },
    },
  },
});
