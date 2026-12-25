import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeModeExecPath } from "@cloudroom/process-utils";

export type PackageTool = "npm" | "npx";

export interface ResolvedPackageTool {
  command: string;
  argsPrefix: string[];
  source: "bundled" | "path";
}

export interface PackageToolResolverOptions {
  /** Returns the bundled `npm` package root, or null when it is absent. */
  probeBundled?: () => string | null;
  platform?: NodeJS.Platform;
}

function probeBundledFromRuntime(): string | null {
  const here = fileURLToPath(import.meta.url);
  const execDir = dirname(process.execPath);
  const roots = new Set([
    here,
    here.replace(/app\.asar\.unpacked(?=[\\/])/u, "app.asar"),
    join(execDir, "noop.js"),
    join(execDir, "..", "lib", "noop.js"),
  ]);

  for (const base of roots) {
    try {
      return dirname(createRequire(base).resolve("npm/package.json"));
    } catch {
      // Try next probe location
    }
  }

  return null;
}

let defaultBundledRoot: string | null | undefined;

function defaultProbeBundled(): string | null {
  defaultBundledRoot ??= probeBundledFromRuntime();
  return defaultBundledRoot;
}

function bundledCliPath(
  packageRoot: string | null,
  tool: PackageTool,
): string | null {
  if (packageRoot === null) return null;

  let manifest: unknown;
  try {
    manifest = JSON.parse(
      readFileSync(join(packageRoot, "package.json"), "utf8"),
    );
  } catch {
    return null;
  }

  const bin =
    typeof manifest === "object" && manifest !== null
      ? (manifest as { bin?: unknown }).bin
      : undefined;
  const relative =
    typeof bin === "string"
      ? bin
      : typeof bin === "object" && bin !== null
        ? (bin as Record<string, unknown>)[tool]
        : undefined;
  if (typeof relative !== "string") return null;

  const cli = join(packageRoot, relative);
  return existsSync(cli) ? cli : null;
}

export function createPackageToolResolver(
  options: PackageToolResolverOptions = {},
): (tool: PackageTool) => ResolvedPackageTool {
  const probeBundled = options.probeBundled ?? defaultProbeBundled;
  const platform = options.platform ?? process.platform;
  const cache = new Map<PackageTool, ResolvedPackageTool>();
  let bundledRoot: string | null | undefined;

  return (tool) => {
    const cached = cache.get(tool);
    if (cached !== undefined) return cached;

    bundledRoot ??= probeBundled();
    const cli = bundledCliPath(bundledRoot, tool);
    const resolved: ResolvedPackageTool =
      cli === null
        ? {
            command: platform === "win32" ? `${tool}.cmd` : tool,
            argsPrefix: [],
            source: "path",
          }
        : {
            command: nodeModeExecPath(),
            argsPrefix: [cli],
            source: "bundled",
          };
    cache.set(tool, resolved);
    return resolved;
  };
}

const resolveDefaultPackageTool = createPackageToolResolver();

export function resolvePackageTool(tool: PackageTool): ResolvedPackageTool {
  return resolveDefaultPackageTool(tool);
}

export function resolvePluginNpmCli(): string {
  const resolved = resolvePackageTool("npm");
  const [cli] = resolved.argsPrefix;
  if (resolved.source === "bundled" && cli !== undefined) return cli;

  throw new Error(
    `Cannot find npm: ${process.execPath} can't read the npm inside Cloudroom's app.asar and has no npm of its own. Install Node.js with npm, then retry.`,
  );
}
