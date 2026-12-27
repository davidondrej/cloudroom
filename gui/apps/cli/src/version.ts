import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEV_FALLBACK = "0.0.0-dev";
const MAX_ASCENT = 8;

function extractAppVersion(pkgPath: string): string | null {
  try {
    const doc = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    if (
      (doc?.name === "room-runtime" || doc?.name === "bb-app") &&
      typeof doc.version === "string" &&
      doc.version.length > 0
    ) {
      return doc.version;
    }
  } catch {
    // Missing or unreadable manifest
  }
  return null;
}

export function resolveRoomAppVersion(opts: { env: NodeJS.ProcessEnv; fromDir: string }): string {
  const override = opts.env.ROOM_APP_VERSION?.trim() || opts.env.BB_APP_VERSION?.trim();
  if (override) return override;

  let dir = resolve(opts.fromDir);
  for (let hop = 0; hop < MAX_ASCENT; hop += 1) {
    const hit =
      extractAppVersion(join(dir, "package.json")) ??
      extractAppVersion(join(dir, "packages", "room-runtime", "package.json"));
    if (hit) return hit;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return DEV_FALLBACK;
}

export function resolveRoomCliVersion(): string {
  return resolveRoomAppVersion({ env: process.env, fromDir: dirname(fileURLToPath(import.meta.url)) });
}

export function formatCloudroomVersion(raw: string): string {
  if (raw.startsWith("0.0.0")) return "dev";
  const m = /^([1-9]\d*)\.0\.0$/.exec(raw);
  return m ? `v${m[1]}` : raw;
}
