import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scaffoldPlugin } from "../src/plugin-scaffold.js";
import {
  PLUGIN_LOCAL_SHIM_VERSIONS,
  PLUGIN_SHIMMED_TYPE_DEPENDENCIES,
} from "../src/generated/plugin-starter-files.generated.js";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
const appRoot = join(repoRoot, "apps", "app");
const pluginSdkRoot = join(repoRoot, "packages", "plugin-sdk");
const sharedUiRoot = join(repoRoot, "packages", "shared-ui");

const LOCAL_SHIM_TYPE_SOURCES: Readonly<Record<string, string>> = {
  "@radix-ui/react-alert-dialog": join(
    sharedUiRoot,
    "src",
    "lib",
    "alert-dialog-primitive.tsx",
  ),
  "@radix-ui/react-tooltip": join(
    sharedUiRoot,
    "src",
    "lib",
    "tooltip-primitive.tsx",
  ),
  "class-variance-authority": join(sharedUiRoot, "src", "lib", "cva.ts"),
  clsx: join(sharedUiRoot, "src", "lib", "clsx.ts"),
  sonner: join(sharedUiRoot, "src", "lib", "sonner.tsx"),
  "tailwind-merge": join(sharedUiRoot, "src", "lib", "tailwind-merge.ts"),
  vaul: join(sharedUiRoot, "src", "lib", "vaul.tsx"),
};

function workspacePackageRoot(name: string): string {
  for (const base of [appRoot, repoRoot, pluginSdkRoot]) {
    const candidate = join(base, "node_modules", name);
    try {
      readFileSync(join(candidate, "package.json"), "utf8");
      return candidate;
    } catch {}
  }
  throw new Error(`package not installed in the workspace: ${name}`);
}

async function installDeclaredDependencies(targetDir: string): Promise<void> {
  const manifest: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  } = JSON.parse(await readFile(join(targetDir, "package.json"), "utf8"));
  const names = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
  ]);
  const localShimEntries: Array<[string, string, string]> = [];
  for (const name of names) {
    const target = join(targetDir, "node_modules", name);
    await mkdir(dirname(target), { recursive: true });
    if (name === "@cloudroom-dev/plugin-sdk") {
      await execFileAsync(
        process.execPath,
        [
          join(pluginSdkRoot, "scripts", "pack-cloudroom-sdk.mjs"),
          "--stage",
          target,
        ],
        { cwd: pluginSdkRoot },
      );
      continue;
    }
    const localShimSource = LOCAL_SHIM_TYPE_SOURCES[name];
    if (localShimSource !== undefined) {
      localShimEntries.push([name, target, localShimSource]);
      continue;
    }
    const source =
      name === "@cloudroom/plugin-sdk"
        ? pluginSdkRoot
        : workspacePackageRoot(name);
    await symlink(source, target, "dir");
  }
  if (localShimEntries.length > 0) {
    const dtsStage = await mkdtemp(join(tmpdir(), "bb-local-shim-dts-"));
    try {
      const tsc = join(workspacePackageRoot("typescript"), "lib", "tsc.js");
      await execFileAsync(
        process.execPath,
        [
          tsc,
          "--ignoreConfig",
          ...localShimEntries.map(([, , src]) => src),
          "--declaration",
          "--emitDeclarationOnly",
          "--rootDir",
          join(sharedUiRoot, "src", "lib"),
          "--outDir",
          dtsStage,
          "--jsx",
          "react-jsx",
          "--moduleResolution",
          "bundler",
          "--module",
          "esnext",
          "--target",
          "es2022",
          "--strict",
          "--skipLibCheck",
        ],
        { cwd: sharedUiRoot },
      );
      for (const [name, target, localShimSource] of localShimEntries) {
        await mkdir(target, { recursive: true });
        const dtsBase = localShimSource
          .split(/[\\/]/)
          .pop()!
          .replace(/\.tsx?$/, ".d.ts");
        let dtsContent = await readFile(join(dtsStage, dtsBase), "utf8");
        dtsContent = dtsContent.replace(
          /from\s+(["'])\.\/clsx\1/g,
          "from $1clsx$1",
        );
        await writeFile(join(target, dtsBase), dtsContent);
        const dtsFile = `./${dtsBase}`;
        await writeFile(
          join(target, "package.json"),
          JSON.stringify({
            name,
            version: PLUGIN_LOCAL_SHIM_VERSIONS[name] ?? "0.0.0",
            types: dtsFile,
            exports: {
              ".": { types: dtsFile },
              "./types": { types: dtsFile },
            },
          }),
        );
      }
    } finally {
      await rm(dtsStage, { recursive: true, force: true });
    }
  }
}

async function runTsc(
  targetDir: string,
): Promise<{ ok: boolean; output: string }> {
  const tsc = join(workspacePackageRoot("typescript"), "lib", "tsc.js");
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [tsc, "--project", "tsconfig.json"],
      { cwd: targetDir },
    );
    return { ok: true, output: `${stdout}${stderr}` };
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string };
    return {
      ok: false,
      output: `${failed.stdout ?? ""}${failed.stderr ?? ""}`,
    };
  }
}

const SHIMMED_SPECIFIERS = [
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-runtime",
  ...Object.keys(PLUGIN_SHIMMED_TYPE_DEPENDENCIES),
  "@pierre/diffs/react",
];

it("pins every shimmed type package to the exact version the host runs (#906)", () => {
  for (const [name, pin] of Object.entries(PLUGIN_SHIMMED_TYPE_DEPENDENCIES)) {
    const localVersion = PLUGIN_LOCAL_SHIM_VERSIONS[name];
    if (localVersion !== undefined) {
      expect(pin, name).toBe(localVersion);
      continue;
    }
    const installed = JSON.parse(
      readFileSync(join(workspacePackageRoot(name), "package.json"), "utf8"),
    ).version;
    expect(pin, name).toBe(installed);
  }
});

describe("scaffold typechecks the runtime-shimmed imports (#2072)", () => {
  let workDir: string;
  let targetDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "bb-scaffold-shims-"));
    targetDir = join(workDir, "bb-plugin-toasty");
    await scaffoldPlugin({
      targetDir,
      packageName: "bb-plugin-toasty",
      roomVersion: "0.39.0",
    });
    await installDeclaredDependencies(targetDir);
  }, 60_000);

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('the documented `import { toast } from "sonner"` and every other shimmed specifier resolve', async () => {
    const appPath = join(targetDir, "app.tsx");
    const app = await readFile(appPath, "utf8");
    const firstImport = app.indexOf("\nimport ");
    expect(firstImport).toBeGreaterThan(-1);
    await writeFile(
      appPath,
      `${app.slice(0, firstImport + 1)}import { toast } from "sonner";\nimport clsxDefault, { clsx as clsxNamed, type ClassValue as ClsxValue, type ClassDictionary, type ClassArray } from "clsx";\nimport { cva, type VariantProps } from "class-variance-authority";\nimport { twMerge, twJoin, extendTailwindMerge, validators, type ClassNameValue, type ConfigExtension } from "tailwind-merge";\nimport { AlertDialog, AlertDialogContent, AlertDialogCancel, createAlertDialogScope, type AlertDialogProps } from "@radix-ui/react-alert-dialog";\nimport { TooltipProvider, Tooltip, TooltipTrigger, TooltipPortal, TooltipContent, TooltipArrow, createTooltipScope, type TooltipProps, type TooltipContentProps } from "@radix-ui/react-tooltip";\nimport { Drawer, type DialogProps as VaulDialogProps } from "vaul";\nconst sampleCva = cva("base", { variants: { tone: { ok: "text-green" } } });\ntype SampleProps = VariantProps<typeof sampleCva>;\nconst _sample: SampleProps = { tone: "ok" };\nconst _clsxDict: ClassDictionary = { ok: true };\nconst _clsxArr: ClassArray = ["a", 1n, _clsxDict];\nconst _clsxVal: ClsxValue = _clsxArr;\nconst _clsxOut: string = clsxDefault(_clsxVal) + clsxNamed("b");\nconst _twVal: ClassNameValue = ["px-2", false, "px-4"];\nconst _twExt: ConfigExtension<"custom", "brand"> = { extend: { classGroups: { custom: ["x"] } } };\nconst _merged: string = twMerge(twJoin(_twVal));\nconst _alertProps: AlertDialogProps = { defaultOpen: false };\nconst _tooltipProps: TooltipProps = { defaultOpen: false, delayDuration: 200 };\nconst _tooltipContentProps: TooltipContentProps = { side: "top", align: "center", sideOffset: 4 };\nconst _vaulProps: VaulDialogProps = { defaultOpen: false, direction: "bottom" };\nvoid [_sample, _clsxOut, _twExt, _merged, extendTailwindMerge, validators, _alertProps, _tooltipProps, _tooltipContentProps, _vaulProps, AlertDialog, AlertDialogContent, AlertDialogCancel, createAlertDialogScope, TooltipProvider, Tooltip, TooltipTrigger, TooltipPortal, TooltipContent, TooltipArrow, createTooltipScope, Drawer];\ntoast.success("hi");\n${app.slice(firstImport + 1)}`,
    );
    const lines = SHIMMED_SPECIFIERS.map(
      (specifier, i) => `import * as m${i} from "${specifier}";`,
    );
    lines.push(
      `export const all = [${SHIMMED_SPECIFIERS.map((_, i) => `m${i}`).join(", ")}];`,
    );
    await writeFile(
      join(targetDir, "components", "all-shims.ts"),
      `${lines.join("\n")}\n`,
    );

    const result = await runTsc(targetDir);

    const missing = [
      ...result.output.matchAll(/Cannot find module '([^']+)'/g),
    ].map((m) => m[1]);
    expect(missing, result.output).toEqual([]);
    expect(result.output).toBe("");
    expect(result.ok).toBe(true);
  }, 120_000);
});
