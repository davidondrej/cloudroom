import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  nodeModeExecPath,
  omitNpmScriptPolicyEnv,
} from "@cloudroom/process-utils";
import toolchainLock from "../toolchain/package-lock.json" with { type: "json" };
import toolchainPkg from "../toolchain/package.json" with { type: "json" };
import { resolvePluginNpmCli } from "./npm-cli.js";

const execFileAsync = promisify(execFile);

export const NODE_ESM_REQUIRE_BANNER = [
  'import { createRequire as __createRequire } from "node:module";',
  'import { dirname as __pathDirname } from "node:path";',
  'import { fileURLToPath as __fileURLToPath } from "node:url";',
  "const require = __createRequire(import.meta.url);",
  "var __filename = __fileURLToPath(import.meta.url);",
  "var __dirname = __pathDirname(__filename);",
].join("\n");

// Fetched toolchains install the exact tree locked in toolchain/package-lock.json (#2158)
// so transitive versions honor the 48-hour release-age rule and stay visible to CVE scans.
// The lock omits `resolved` URLs so npm uses the caller's configured registry.
// To bump: edit toolchain/package.json, then run inside toolchain/:
//   node ../node_modules/npm/bin/npm-cli.js install --package-lock-only --ignore-scripts --min-release-age=2 --omit-lockfile-registry-resolved
// (Must use the repo-pinned npm 11; npm 10 ignores --min-release-age.)
export const PLUGIN_TOOLCHAIN_PINS = toolchainPkg.dependencies;

const LOCK_DIGEST = createHash("sha256")
  .update(JSON.stringify(toolchainLock))
  .digest("hex")
  .slice(0, 12);

const PIN_SIGNATURE = Object.entries(PLUGIN_TOOLCHAIN_PINS)
  .map(([k, v]) => `${k}@${v}`)
  .sort()
  .join(",");

export interface PluginBuildToolchain {
  esbuild: string;
  tailwindNode: string;
  tailwindOxide: string;
  tailwindCssDir: string;
}

export function toolchainCacheDir(baseDir: string): string {
  return join(
    baseDir,
    `toolchain-${Object.values(PLUGIN_TOOLCHAIN_PINS).join("-")}-${LOCK_DIGEST}`,
  );
}

function locatePackageRoot(req: NodeRequire, pkgName: string): string | null {
  let cursor: string;
  try {
    cursor = dirname(req.resolve(pkgName));
  } catch {
    return null;
  }
  for (let i = 0; i < 10; i += 1) {
    const manifestPath = join(cursor, "package.json");
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          name?: unknown;
        };
        if (parsed.name === pkgName) return cursor;
      } catch {
        return null;
      }
    }
    const up = dirname(cursor);
    if (up === cursor) return null;
    cursor = up;
  }
  return null;
}

function installedVersion(req: NodeRequire, pkgName: string): string | null {
  const root = locatePackageRoot(req, pkgName);
  if (!root) return null;
  try {
    const parsed = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    ) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

function loadToolchain(req: NodeRequire): PluginBuildToolchain | null {
  for (const [pkg, expected] of Object.entries(PLUGIN_TOOLCHAIN_PINS)) {
    if (installedVersion(req, pkg) !== expected) return null;
  }
  try {
    const tailwindCssDir = locatePackageRoot(req, "tailwindcss");
    if (!tailwindCssDir) return null;
    return {
      esbuild: pathToFileURL(req.resolve("esbuild")).href,
      tailwindNode: pathToFileURL(req.resolve("@tailwindcss/node")).href,
      tailwindOxide: pathToFileURL(req.resolve("@tailwindcss/oxide")).href,
      tailwindCssDir,
    };
  } catch {
    return null;
  }
}

async function readCachedToolchain(
  dir: string,
): Promise<PluginBuildToolchain | null> {
  try {
    const stamp = JSON.parse(
      await readFile(join(dir, ".room-toolchain.json"), "utf8"),
    ) as {
      pins?: unknown;
    };
    if (stamp.pins !== PIN_SIGNATURE) return null;
  } catch {
    return null;
  }
  return loadToolchain(createRequire(join(dir, "noop.js")));
}

export async function resolvePluginBuildToolchain(
  baseDir: string,
  options?: {
    onFetchStart?: () => void;
    onFetchDone?: (elapsedMs: number) => void;
    ignoreLocal?: boolean;
  },
): Promise<PluginBuildToolchain> {
  if (!options?.ignoreLocal) {
    const local = loadToolchain(createRequire(import.meta.url));
    if (local) return local;
  }

  const cacheDir = toolchainCacheDir(baseDir);
  const existing = await readCachedToolchain(cacheDir);
  if (existing) return existing;

  options?.onFetchStart?.();
  const started = Date.now();
  const stageDir = `${cacheDir}.staging-${randomUUID()}`;
  const promoteErr = () =>
    new Error(`could not install the plugin build toolchain into ${cacheDir}`);

  try {
    await mkdir(stageDir, { recursive: true });
    await Promise.all([
      writeFile(
        join(stageDir, "package.json"),
        `${JSON.stringify(toolchainPkg, null, 2)}\n`,
      ),
      writeFile(
        join(stageDir, "package-lock.json"),
        `${JSON.stringify(toolchainLock, null, 2)}\n`,
      ),
    ]);

    await execFileAsync(
      nodeModeExecPath(),
      [
        resolvePluginNpmCli(),
        "ci",
        "--prefix",
        stageDir,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
      ],
      { maxBuffer: 16 * 1024 * 1024, env: omitNpmScriptPolicyEnv(process.env) },
    );

    if (!loadToolchain(createRequire(join(stageDir, "noop.js")))) {
      throw new Error(
        "the downloaded plugin build toolchain is incomplete or misversioned",
      );
    }

    await writeFile(
      join(stageDir, ".room-toolchain.json"),
      `${JSON.stringify({ pins: PIN_SIGNATURE }, null, 2)}\n`,
    );
    await mkdir(dirname(cacheDir), { recursive: true });
    try {
      await rename(stageDir, cacheDir);
    } catch {
      if (!(await readCachedToolchain(cacheDir))) throw promoteErr();
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }

  const finalToolchain = loadToolchain(
    createRequire(join(cacheDir, "noop.js")),
  );
  if (!finalToolchain) throw promoteErr();
  options?.onFetchDone?.(Date.now() - started);
  return finalToolchain;
}
