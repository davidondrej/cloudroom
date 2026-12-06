import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { build } from "esbuild";
import {
  buildPluginApp,
  sharedUiRelativeShim,
  runtimeShimPlugin,
  RUNTIME_SLOT_BY_SPECIFIER,
} from "./build-plugin-app.js";
import { RUNTIME_EXPORT_MANIFEST } from "./generated/runtime-export-manifest.generated.js";
import { resolvePluginBuildToolchain } from "./toolchain.js";

function testToolchain() {
  return resolvePluginBuildToolchain(join(tmpdir(), "bb-toolchain-unused"));
}

describe("plugin app runtime shim", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("re-derives @cloudroom/plugin-sdk/app exports for every rebuild", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-plugin-shim-"));
    tempDirs.push(dir);
    const facadePath = join(dir, "app-facade.mjs");
    const facadeUrl = pathToFileURL(facadePath).href;

    async function bundle(importName: string): Promise<string> {
      const result = await build({
        stdin: {
          contents: `import { ${importName} } from "@cloudroom/plugin-sdk/app"; export { ${importName} };`,
          loader: "js",
          resolveDir: dir,
        },
        bundle: true,
        format: "esm",
        platform: "browser",
        write: false,
        logLevel: "silent",
        plugins: [runtimeShimPlugin(facadeUrl)],
      });
      return result.outputFiles[0]?.text ?? "";
    }

    await writeFile(facadePath, "export const first = 1;\n");
    await expect(bundle("first")).resolves.toContain("first");

    await writeFile(
      facadePath,
      "export const first = 1; export const addedLater = 2;\n",
    );
    await expect(bundle("addedLater")).resolves.toContain("addedLater");
  });

  it("has an export-manifest entry for every non-SDK slot", () => {
    for (const specifier of Object.keys(RUNTIME_SLOT_BY_SPECIFIER)) {
      if (specifier.endsWith("/plugin-sdk/app")) continue;
      expect(RUNTIME_EXPORT_MANIFEST[specifier], specifier).toBeDefined();
    }
  });

  it("routes host-resident libraries to runtime slots and forwards real default exports", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-plugin-libs-"));
    tempDirs.push(dir);
    const result = await build({
      stdin: {
        contents: [
          `import clsx from "clsx";`,
          `import { twMerge } from "tailwind-merge";`,
          `import { cva } from "class-variance-authority";`,
          `import { Root as AlertDialogRoot, createAlertDialogScope } from "@radix-ui/react-alert-dialog";`,
          `import { Provider as TooltipProvider, Root as TooltipRoot, createTooltipScope } from "@radix-ui/react-tooltip";`,
          `import { Toaster as SonnerToaster, toast as sonnerToast, useSonner } from "sonner";`,
          `import { Drawer, Root as VaulRoot } from "vaul";`,
          `import { Icon } from "@cloudroom/shared-ui/icon";`,
          `import { useQuestionFormHost } from "@cloudroom/shared-ui/question-form-host";`,
          `export { clsx, twMerge, cva, AlertDialogRoot, createAlertDialogScope, TooltipProvider, TooltipRoot, createTooltipScope, SonnerToaster, sonnerToast, useSonner, Drawer, VaulRoot, Icon, useQuestionFormHost };`,
        ].join("\n"),
        loader: "js",
        resolveDir: dir,
      },
      bundle: true,
      format: "esm",
      platform: "browser",
      write: false,
      logLevel: "silent",
      plugins: [runtimeShimPlugin()],
    });
    const js = result.outputFiles[0]?.text ?? "";
    for (const slot of [
      "clsx",
      "tailwindMerge",
      "classVarianceAuthority",
      "radixAlertDialog",
      "radixTooltip",
      "sonner",
      "vaul",
      "sharedUiIcon",
      "questionFormHost",
    ]) {
      expect(js).toMatch(new RegExp(`runtime\\d*\\.${slot}\\b`));
    }

    const clsxFn = () => "clsx";
    const twMergeFn = () => "merged";
    const cvaFn = () => "cva";
    const alertDialogRootFn = () => null;
    const createAlertDialogScopeFn = () => () => ({});
    const tooltipProviderFn = () => null;
    const tooltipRootFn = () => null;
    const createTooltipScopeFn = () => () => ({});
    const sonnerToasterFn = () => null;
    const sonnerToastFn = Object.assign(() => "t1", { success: () => "t2" });
    const useSonnerFn = () => ({ toasts: [] });
    const vaulRootFn = () => null;
    const vaulDrawerObj = { Root: vaulRootFn };
    const IconComponent = () => null;
    const useQuestionFormHost = () => null;
    (globalThis as { __bbPluginRuntime?: unknown }).__bbPluginRuntime = {
      clsx: { default: clsxFn, clsx: clsxFn },
      tailwindMerge: { twMerge: twMergeFn },
      classVarianceAuthority: { cva: cvaFn },
      radixAlertDialog: {
        Root: alertDialogRootFn,
        createAlertDialogScope: createAlertDialogScopeFn,
      },
      radixTooltip: {
        Provider: tooltipProviderFn,
        Root: tooltipRootFn,
        createTooltipScope: createTooltipScopeFn,
      },
      sonner: {
        Toaster: sonnerToasterFn,
        toast: sonnerToastFn,
        useSonner: useSonnerFn,
      },
      vaul: {
        Drawer: vaulDrawerObj,
        Root: vaulRootFn,
      },
      sharedUiIcon: { Icon: IconComponent, ICON_NAMES: [] },
      questionFormHost: { useQuestionFormHost },
    };
    try {
      const bundlePath = join(dir, "bundle.mjs");
      await writeFile(bundlePath, js);
      const loaded = (await import(pathToFileURL(bundlePath).href)) as Record<
        string,
        unknown
      >;
      expect(loaded.clsx).toBe(clsxFn);
      expect(loaded.twMerge).toBe(twMergeFn);
      expect(loaded.cva).toBe(cvaFn);
      expect(loaded.AlertDialogRoot).toBe(alertDialogRootFn);
      expect(loaded.createAlertDialogScope).toBe(createAlertDialogScopeFn);
      expect(loaded.TooltipProvider).toBe(tooltipProviderFn);
      expect(loaded.TooltipRoot).toBe(tooltipRootFn);
      expect(loaded.createTooltipScope).toBe(createTooltipScopeFn);
      expect(loaded.SonnerToaster).toBe(sonnerToasterFn);
      expect(loaded.sonnerToast).toBe(sonnerToastFn);
      expect(loaded.useSonner).toBe(useSonnerFn);
      expect(loaded.Drawer).toBe(vaulDrawerObj);
      expect(loaded.VaulRoot).toBe(vaulRootFn);
      expect(loaded.Icon).toBe(IconComponent);
      expect(loaded.useQuestionFormHost).toBe(useQuestionFormHost);
    } finally {
      delete (globalThis as { __bbPluginRuntime?: unknown }).__bbPluginRuntime;
    }
  });

  it("shims shared-ui's relative icon, dimming, clsx, and tailwind-merge imports but bundles a plugin's own modules", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-plugin-icon-rel-"));
    tempDirs.push(dir);
    const sharedUiDir = join(dir, "node_modules", "@cloudroom", "shared-ui");
    const files: Record<string, string> = {
      [join(sharedUiDir, "package.json")]: JSON.stringify({
        name: "@cloudroom/shared-ui",
        type: "module",
        exports: {
          "./empty-state": "./src/components/ui/empty-state.tsx",
          "./icon": "./src/components/ui/icon.tsx",
          "./lib/utils": "./src/lib/utils.ts",
        },
      }),
      [join(sharedUiDir, "src", "components", "ui", "icon.tsx")]:
        `export function Icon() { return "shared-ui-hugeicons-map"; }\n`,
      [join(sharedUiDir, "src", "components", "ui", "empty-state.tsx")]:
        `import { Icon } from "./icon";\nimport { useBrowserDimmingModal } from "../../hooks/useBrowserDimmingModal";\nimport { cn } from "../../lib/utils";\nexport function EmptyState() { return [Icon, useBrowserDimmingModal, cn]; }\n`,
      [join(sharedUiDir, "src", "hooks", "useBrowserDimmingModal.ts")]:
        `export function useBrowserDimmingModal() { return "shared-ui-dimming-noop"; }\n`,
      [join(sharedUiDir, "src", "lib", "clsx.ts")]:
        `export function clsx() { return "shared-ui-clsx-body"; }\nexport default clsx;\n`,
      [join(sharedUiDir, "src", "lib", "tailwind-merge.ts")]:
        `export function twMerge() { return "shared-ui-twmerge-body"; }\n`,
      [join(sharedUiDir, "src", "lib", "utils.ts")]:
        `import { clsx } from "./clsx";\nimport { twMerge } from "./tailwind-merge";\nexport function cn(...inputs) { return twMerge(clsx(inputs)); }\n`,
      [join(dir, "components", "ui", "icon.tsx")]:
        `export function Icon() { return "plugin-owned-icon-map"; }\n`,
      [join(dir, "lib", "clsx.ts")]:
        `export function clsx() { return "plugin-owned-clsx"; }\n`,
      [join(dir, "lib", "tailwind-merge.ts")]:
        `export function twMerge() { return "plugin-owned-twmerge"; }\n`,
      [join(dir, "components", "ui", "button.tsx")]:
        `import { Icon } from "./icon";\nimport { clsx } from "../../lib/clsx";\nimport { twMerge } from "../../lib/tailwind-merge";\nexport function Button() { return [Icon, clsx, twMerge]; }\n`,
      [join(dir, "app.tsx")]:
        `import { EmptyState } from "@cloudroom/shared-ui/empty-state";\nimport { Button } from "./components/ui/button";\nexport { EmptyState, Button };\n`,
    };
    for (const [filePath, contents] of Object.entries(files)) {
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, contents);
    }
    const result = await build({
      entryPoints: [join(dir, "app.tsx")],
      bundle: true,
      format: "esm",
      platform: "browser",
      jsx: "automatic",
      write: false,
      logLevel: "silent",
      plugins: [runtimeShimPlugin()],
    });
    const js = result.outputFiles[0]?.text ?? "";
    expect(js).not.toContain("shared-ui-hugeicons-map");
    expect(js).toMatch(/runtime\d*\.sharedUiIcon\b/);
    expect(js).not.toContain("shared-ui-dimming-noop");
    expect(js).toMatch(/runtime\d*\.browserDimming\b/);
    expect(js).not.toContain("shared-ui-clsx-body");
    expect(js).toMatch(/runtime\d*\.clsx\b/);
    expect(js).not.toContain("shared-ui-twmerge-body");
    expect(js).toMatch(/runtime\d*\.tailwindMerge\b/);
    expect(js).toContain("plugin-owned-icon-map");
    expect(js).toContain("plugin-owned-clsx");
    expect(js).toContain("plugin-owned-twmerge");
  });

  it("routes only shared-ui's own icon, browser-dimming, clsx, and tailwind-merge modules", () => {
    const sharedUiComponent =
      "/repo/packages/shared-ui/src/components/ui/empty-state.tsx";
    const icon = "@cloudroom/shared-ui/icon";
    expect(sharedUiRelativeShim("./icon", sharedUiComponent)).toBe(icon);
    expect(sharedUiRelativeShim("./icon.js", sharedUiComponent)).toBe(icon);
    expect(
      sharedUiRelativeShim(
        "../components/ui/icon",
        "/repo/packages/shared-ui/src/hooks/use-thing.ts",
      ),
    ).toBe(icon);
    expect(
      sharedUiRelativeShim(
        "../../hooks/useBrowserDimmingModal",
        "/repo/packages/shared-ui/src/components/ui/dialog.tsx",
      ),
    ).toBe("@cloudroom/shared-ui/browser-dimming");
    expect(
      sharedUiRelativeShim(
        "./clsx",
        "/repo/packages/shared-ui/src/lib/utils.ts",
      ),
    ).toBe("clsx");
    expect(
      sharedUiRelativeShim("./clsx", "/repo/packages/shared-ui/src/lib/cva.ts"),
    ).toBe("clsx");
    expect(sharedUiRelativeShim("./clsx", "/plugins/acme/lib/utils.ts")).toBe(
      undefined,
    );
    expect(
      sharedUiRelativeShim(
        "./tailwind-merge",
        "/repo/packages/shared-ui/src/lib/utils.ts",
      ),
    ).toBe("tailwind-merge");
    expect(
      sharedUiRelativeShim(
        "../../lib/tooltip-primitive",
        "/repo/packages/shared-ui/src/components/ui/tooltip.tsx",
      ),
    ).toBe("@radix-ui/react-tooltip");
    expect(
      sharedUiRelativeShim(
        "../../lib/tooltip-primitive",
        "/plugins/acme/components/ui/tooltip.tsx",
      ),
    ).toBe(undefined);
    expect(
      sharedUiRelativeShim("./tailwind-merge", "/plugins/acme/lib/utils.ts"),
    ).toBe(undefined);
    expect(sharedUiRelativeShim("./button", sharedUiComponent)).toBe(undefined);
    expect(
      sharedUiRelativeShim("./icon", "/plugins/acme/components/ui/button.tsx"),
    ).toBe(undefined);
  });

  it("scopes Tailwind utilities while preserving imported CSS unscoped", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-plugin-css-"));
    tempDirs.push(dir);
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "bb-plugin-css-fixture",
        version: "0.0.0",
        bb: {
          name: "CSS fixture",
          description: "Verifies plugin CSS emission.",
          branding: { icon: "Paintbrush" },
          server: "./server.ts",
          app: "./app.ts",
        },
      }),
    );
    await writeFile(
      join(dir, "server.ts"),
      "export default function plugin() {}\n",
    );
    await writeFile(
      join(dir, "app.ts"),
      'import "./app.css";\n' +
        'export const utilityClass = "flex-col";\n' +
        'export const siblingClass = "[&~*]:hidden";\n',
    );
    await writeFile(
      join(dir, "app.css"),
      ".bb71-authored-decoration { text-decoration: underline; }\n",
    );

    const result = await buildPluginApp(
      dir,
      "0.9.0-test",
      await testToolchain(),
    );
    const css = await readFile(result.cssPath, "utf8");

    const scope = ":where([data-room-plugin=css-fixture])";
    expect(css).toContain(`${scope} .flex-col`);
    expect(css).toContain(`${scope}.flex-col`);
    const sibling = String.raw`.\[\&\~\*\]\:hidden`;
    expect(css).toContain(`${scope} ${sibling}`);
    expect(css).not.toContain(`${scope}${sibling}`);
    expect(css).not.toContain("@scope");
    expect(css).not.toContain(`${scope} .bb71-authored-decoration`);
    expect(css).toContain(".bb71-authored-decoration");
  });

  it("minifies app.js and app.css unless the caller asks for readable output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-plugin-minify-"));
    tempDirs.push(dir);
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "bb-plugin-minify-fixture",
        version: "0.0.0",
        bb: {
          name: "Minify fixture",
          description: "Verifies artifact minification.",
          branding: { icon: "Zap" },
          server: "./server.ts",
          app: "./app.ts",
        },
      }),
    );
    await writeFile(
      join(dir, "server.ts"),
      "export default function plugin() {}\n",
    );
    await writeFile(
      join(dir, "app.ts"),
      [
        "/*! fixture-legal-comment */",
        'import "./app.css";',
        "function computeFixtureLabel(fixtureInputValue: string) {",
        '  const fixtureLocalResult = [fixtureInputValue, "flex-col"].join(" ");',
        "  return fixtureLocalResult;",
        "}",
        'export default computeFixtureLabel("bb-minify");',
        "",
      ].join("\n"),
    );
    await writeFile(
      join(dir, "app.css"),
      ".bb71-authored {\n  color: hotpink;\n  margin: 0px;\n}\n",
    );
    const toolchain = await testToolchain();

    const minified = await buildPluginApp(dir, "0.9.0-test", toolchain);
    const minifiedJs = await readFile(minified.jsPath, "utf8");
    const minifiedCss = await readFile(minified.cssPath, "utf8");
    expect(minifiedJs).not.toContain("fixtureLocalResult");
    expect(minifiedJs).not.toContain("fixture-legal-comment");
    expect(minifiedJs).toContain("bb-minify");
    expect(minifiedCss).toContain(".flex-col{flex-direction:column}");
    expect(minifiedCss).toContain(".bb71-authored{color:#ff69b4;margin:0}");
    expect(minifiedCss).not.toContain("\n  ");

    const readable = await buildPluginApp(dir, "0.9.0-test", toolchain, {
      minify: false,
    });
    const readableJs = await readFile(readable.jsPath, "utf8");
    const readableCss = await readFile(readable.cssPath, "utf8");
    expect(readableJs).toContain("fixtureLocalResult");
    expect(readableCss).toMatch(/\.flex-col \{\n\s+flex-direction: column;/);
    expect(readableCss).toContain(".bb71-authored {");
    expect(readableJs.length).toBeGreaterThan(minifiedJs.length);
    expect(readableCss.length).toBeGreaterThan(minifiedCss.length);
  });

  it("scans bundled Tailwind content from a symlinked workspace dependency by filesystem identity", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-plugin-scan-"));
    tempDirs.push(dir);
    const uiPackageDir = join(dir, "packages", "fixture-ui");
    await mkdir(join(uiPackageDir, "src", "excluded"), { recursive: true });
    await mkdir(join(uiPackageDir, "actual-src"), { recursive: true });
    await writeFile(
      join(uiPackageDir, "package.json"),
      JSON.stringify({
        name: "fixture-ui",
        version: "0.0.0",
        type: "module",
        bb: { pluginTailwindContent: ["src/**/*", "!src/excluded/**/*"] },
      }),
    );
    await writeFile(
      join(uiPackageDir, "actual-src", "used.ts"),
      'export const usedClass = "tracking-widest";\n',
    );
    await symlink(
      "../actual-src/used.ts",
      join(uiPackageDir, "src", "used.ts"),
    );
    await writeFile(
      join(uiPackageDir, "src", "unused.ts"),
      'export const unusedClass = "tracking-tighter";\n',
    );
    await writeFile(
      join(uiPackageDir, "src", "excluded", "bundled-but-excluded.ts"),
      'export const excludedClass = "tracking-normal";\n',
    );
    const pluginDir = join(dir, "plugin");
    await mkdir(join(pluginDir, "node_modules"), { recursive: true });
    await symlink(uiPackageDir, join(pluginDir, "node_modules", "fixture-ui"));
    await writeFile(
      join(pluginDir, "package.json"),
      JSON.stringify({
        name: "bb-plugin-scan-fixture",
        version: "0.0.0",
        type: "module",
        bb: {
          name: "Scan fixture",
          description: "Verifies dependency content scanning.",
          branding: { icon: "Zap" },
          server: "./server.ts",
          app: "./app.ts",
        },
        dependencies: { "fixture-ui": "0.0.0" },
      }),
    );
    await writeFile(
      join(pluginDir, "server.ts"),
      "export default function plugin() {}\n",
    );
    await writeFile(
      join(pluginDir, "app.ts"),
      [
        'import { usedClass } from "fixture-ui/src/used.ts";',
        'import { excludedClass } from "fixture-ui/src/excluded/bundled-but-excluded.ts";',
        'export default [usedClass, excludedClass, "leading-loose"];',
        "",
      ].join("\n"),
    );
    await writeFile(
      join(pluginDir, "notes.ts"),
      'export const ownUnimported = "leading-tight";\n',
    );

    const aliasContainer = await mkdtemp(
      join(tmpdir(), "bb-plugin-scan-alias-"),
    );
    tempDirs.push(aliasContainer);
    const aliasedRoot = join(aliasContainer, "fixture");
    await symlink(dir, aliasedRoot);

    const result = await buildPluginApp(
      join(aliasedRoot, "plugin"),
      "0.9.0-test",
      await testToolchain(),
    );
    const css = await readFile(result.cssPath, "utf8");

    expect(css).toContain(".tracking-widest{");
    expect(css).toContain(".leading-loose{");
    expect(css).toContain(".leading-tight{");
    expect(css).not.toContain(".tracking-tighter{");
    expect(css).not.toContain(".tracking-normal{");
    expect(css).toMatch(/:root,:host\{[^}]*--tracking-widest:/);
    expect(css).not.toContain("--color-background:");
  });

  it.each([
    ["non-SVG XML", "<html/>", /<svg> root element/],
    ["malformed XML", "<svg><path></svg>", /not valid SVG XML/],
    [
      "entity declarations",
      '<!DOCTYPE svg [<!ENTITY mark "x">]><svg>&mark;</svg>',
      /must not contain a doctype declaration/,
    ],
  ])(
    "rejects %s in a path-shaped branding.icon before building",
    async (_case, icon, expectedError) => {
      const dir = await mkdtemp(join(tmpdir(), "bb-plugin-icon-"));
      tempDirs.push(dir);
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "bb-plugin-icon-fixture",
          version: "0.0.0",
          bb: {
            name: "Icon fixture",
            description: "Verifies compact icon validation.",
            branding: { icon: "./icon.svg" },
            server: "./server.ts",
            app: "./app.ts",
          },
        }),
      );
      await writeFile(
        join(dir, "server.ts"),
        "export default function plugin() {}\n",
      );
      await writeFile(join(dir, "app.ts"), "export default {};\n");
      await writeFile(join(dir, "icon.svg"), icon);

      await expect(
        buildPluginApp(dir, "0.9.0-test", await testToolchain()),
      ).rejects.toThrow(expectedError);
    },
  );
});
