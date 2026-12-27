import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface PluginSdkDeclarations {
  root: string;
  app: string;
}

declare const __ROOM_PLUGIN_SDK_DTS_JSON__: string | undefined;

const REL_TYPES_DIR = join("packages", "plugin-sdk", "bundled-types");
const ROOT_DTS = "room-plugin-sdk.d.ts";
const APP_DTS = "room-plugin-sdk-app.d.ts";

let memo: Promise<PluginSdkDeclarations> | null = null;

function locateWorkspaceTypes(startDir: string): string | null {
  let cursor = startDir;
  while (true) {
    const candidate = join(cursor, REL_TYPES_DIR);
    if (existsSync(join(candidate, ROOT_DTS))) return candidate;
    const up = resolve(cursor, "..");
    if (up === cursor) return null;
    cursor = up;
  }
}

async function readDeclarations(): Promise<PluginSdkDeclarations> {
  if (typeof __ROOM_PLUGIN_SDK_DTS_JSON__ === "string") {
    const data: unknown = JSON.parse(__ROOM_PLUGIN_SDK_DTS_JSON__);
    if (
      typeof data === "object" &&
      data !== null &&
      "root" in data &&
      "app" in data &&
      typeof data.root === "string" &&
      typeof data.app === "string"
    ) {
      return { root: data.root, app: data.app };
    }
    throw new Error("Inlined plugin SDK declarations have an unexpected shape");
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const dir = locateWorkspaceTypes(here);
  if (!dir) {
    throw new Error(
      `Could not find ${REL_TYPES_DIR} above ${here}. Build the plugin SDK declarations first: pnpm exec turbo run build:types --filter=@cloudroom/plugin-sdk`,
    );
  }
  const [root, app] = await Promise.all([
    readFile(join(dir, ROOT_DTS), "utf8"),
    readFile(join(dir, APP_DTS), "utf8"),
  ]);
  return { root, app };
}

export function loadPluginSdkDeclarations(): Promise<PluginSdkDeclarations> {
  memo ??= readDeclarations();
  return memo;
}
