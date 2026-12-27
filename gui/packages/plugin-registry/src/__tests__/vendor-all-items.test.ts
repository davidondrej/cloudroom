import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildPluginApp,
  resolvePluginBuildToolchain,
} from "@cloudroom/plugin-build";

function testToolchain() {
  return resolvePluginBuildToolchain(
    path.join(os.tmpdir(), "bb-toolchain-unused"),
  );
}

const packageRoot = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const registryDir = path.join(packageRoot, "r");
let fixtureDir: string;

interface RegistryItemFile {
  content: string;
  target: string;
}

interface RegistryItem {
  name: string;
  files?: RegistryItemFile[];
}

beforeAll(async () => {
  fixtureDir = await mkdtemp(path.join(packageRoot, ".vendor-fixture-"));
});

afterAll(async () => {
  await rm(fixtureDir, { recursive: true, force: true });
});

describe("plugin component registry", () => {
  it("every item vendors into a plugin that bb plugin build compiles", async () => {
    const itemNames: string[] = [];
    for (const fileName of (await readdir(registryDir)).sort()) {
      if (fileName === "index.json") continue;
      const item = JSON.parse(
        await readFile(path.join(registryDir, fileName), "utf8"),
      ) as RegistryItem;
      itemNames.push(item.name);
      for (const file of item.files ?? []) {
        const target = path.join(fixtureDir, file.target);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, file.content);
      }
    }
    expect(itemNames.length).toBeGreaterThanOrEqual(50);

    const uiFiles = (
      await readdir(path.join(fixtureDir, "components", "ui"))
    ).filter((name) => name.endsWith(".tsx") || name.endsWith(".ts"));
    const imports = uiFiles
      .map(
        (name, i) =>
          `import * as m${i} from "./components/ui/${name.replace(/\.tsx?$/, "")}";`,
      )
      .join("\n");
    await writeFile(
      path.join(fixtureDir, "app.tsx"),
      `${imports}\n` +
        `const modules = [${uiFiles.map((_, i) => `m${i}`).join(", ")}];\n` +
        `export default function App() {\n` +
        `  return <div className="bg-background text-sm animate-in fade-in-0 rounded-lg">{modules.length}</div>;\n` +
        `}\n`,
    );
    await writeFile(
      path.join(fixtureDir, "package.json"),
      JSON.stringify(
        {
          name: "bb-plugin-registry-fixture",
          version: "0.0.0",
          type: "module",
          bb: {
            name: "Registry vendor fixture",
            description:
              "Verify every registry item can be vendored and bundled.",
            branding: { icon: "Package" },
            server: "./server.ts",
            app: "./app.tsx",
          },
        },
        null,
        2,
      ),
    );
    await writeFile(
      path.join(fixtureDir, "server.ts"),
      "export default function plugin() {}\n",
    );
    await writeFile(
      path.join(fixtureDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            jsx: "react-jsx",
            baseUrl: ".",
            paths: { "@/*": ["./*"] },
          },
        },
        null,
        2,
      ),
    );

    const result = await buildPluginApp(
      fixtureDir,
      "0.9.0-test",
      await testToolchain(),
    );

    const js = await readFile(result.jsPath, "utf8");
    expect(js).toContain("globalThis.__bbPluginRuntime");
    for (const slot of [
      "clsx",
      "radixDialog",
      "radixAlertDialog",
      "radixTooltip",
      "tailwindMerge",
      "vaul",
    ]) {
      expect(js).toContain(`.${slot}`);
    }
    expect(js).not.toMatch(/from\s*["']react["']/);

    const css = await readFile(result.cssPath, "utf8");
    expect(css).toContain(":where([data-room-plugin=registry-fixture])");
    expect(css).toMatch(/var\(--background\)/);
  });

  it("routes vendored alert-dialog and direct @radix-ui/react-alert-dialog imports to the same host slot", async () => {
    const mixDir = await mkdtemp(
      path.join(packageRoot, ".vendor-alert-dialog-mix-"),
    );
    try {
      const queue = ["alert-dialog"];
      const seen = new Set<string>();
      while (queue.length > 0) {
        const name = queue.pop()!;
        if (seen.has(name)) continue;
        seen.add(name);
        const item = JSON.parse(
          await readFile(path.join(registryDir, `${name}.json`), "utf8"),
        ) as RegistryItem & {
          dependencies?: string[];
          registryDependencies?: string[];
        };
        if (name === "alert-dialog") {
          expect(item.dependencies).toContain("@radix-ui/react-alert-dialog");
        }
        for (const file of item.files ?? []) {
          const target = path.join(mixDir, file.target);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, file.content);
        }
        for (const dep of item.registryDependencies ?? []) {
          queue.push(dep.replace(/^@bb\//, ""));
        }
      }

      await writeFile(
        path.join(mixDir, "app.tsx"),
        [
          `import { AlertDialog, AlertDialogTrigger } from "./components/ui/alert-dialog";`,
          `import { Root as DirectRoot, Trigger as DirectTrigger } from "@radix-ui/react-alert-dialog";`,
          `export { AlertDialog, AlertDialogTrigger, DirectRoot, DirectTrigger };`,
        ].join("\n"),
      );
      await writeFile(
        path.join(mixDir, "package.json"),
        JSON.stringify(
          {
            name: "bb-plugin-alert-dialog-mix",
            version: "0.0.0",
            type: "module",
            bb: {
              name: "AlertDialog mix fixture",
              description:
                "Verify vendored and direct alert-dialog share host slot.",
              branding: { icon: "Package" },
              server: "./server.ts",
              app: "./app.tsx",
            },
          },
          null,
          2,
        ),
      );
      await writeFile(
        path.join(mixDir, "server.ts"),
        "export default function plugin() {}\n",
      );
      await writeFile(
        path.join(mixDir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              jsx: "react-jsx",
              baseUrl: ".",
              paths: { "@/*": ["./*"] },
            },
          },
          null,
          2,
        ),
      );

      const built = await buildPluginApp(
        mixDir,
        "0.9.0-test",
        await testToolchain(),
      );
      const fakeRoot = () => null;
      const fakeTrigger = () => null;
      const noop = () => null;
      const host = globalThis as { __roomPluginRuntime?: unknown };
      const prev = host.__roomPluginRuntime;
      host.__roomPluginRuntime = {
        react: { forwardRef: (fn: unknown) => fn },
        jsxRuntime: { jsx: noop, jsxs: noop, Fragment: Symbol("frag") },
        clsx: {
          clsx: (...parts: unknown[]) => parts.filter(Boolean).join(" "),
        },
        tailwindMerge: { twMerge: (s: string) => s },
        radixAlertDialog: {
          Root: fakeRoot,
          Trigger: fakeTrigger,
          Portal: noop,
          Overlay: Object.assign(noop, { displayName: "AlertDialogOverlay" }),
          Content: Object.assign(noop, { displayName: "AlertDialogContent" }),
          Title: Object.assign(noop, { displayName: "AlertDialogTitle" }),
          Description: Object.assign(noop, {
            displayName: "AlertDialogDescription",
          }),
          Action: Object.assign(noop, { displayName: "AlertDialogAction" }),
          Cancel: Object.assign(noop, { displayName: "AlertDialogCancel" }),
        },
      };
      try {
        const mod = (await import(pathToFileURL(built.jsPath).href)) as Record<
          string,
          unknown
        >;
        expect(mod.AlertDialog).toBe(fakeRoot);
        expect(mod.DirectRoot).toBe(fakeRoot);
        expect(mod.AlertDialogTrigger).toBe(fakeTrigger);
        expect(mod.DirectTrigger).toBe(fakeTrigger);
      } finally {
        if (prev === undefined) delete host.__roomPluginRuntime;
        else host.__roomPluginRuntime = prev;
      }
    } finally {
      await rm(mixDir, { recursive: true, force: true });
    }
  });

  it("routes vendored drawer and direct vaul imports to the same host slot", async () => {
    const mixDir = await mkdtemp(path.join(packageRoot, ".vendor-drawer-mix-"));
    try {
      const queue = ["drawer"];
      const seen = new Set<string>();
      while (queue.length > 0) {
        const name = queue.pop()!;
        if (seen.has(name)) continue;
        seen.add(name);
        const item = JSON.parse(
          await readFile(path.join(registryDir, `${name}.json`), "utf8"),
        ) as RegistryItem & {
          dependencies?: string[];
          registryDependencies?: string[];
        };
        if (name === "drawer") {
          expect(item.dependencies).toContain("vaul");
        }
        for (const file of item.files ?? []) {
          const target = path.join(mixDir, file.target);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, file.content);
        }
        for (const dep of item.registryDependencies ?? []) {
          queue.push(dep.replace(/^@bb\//, ""));
        }
      }

      await writeFile(
        path.join(mixDir, "app.tsx"),
        [
          `import { DrawerPortal, DrawerClose } from "./components/ui/drawer";`,
          `import { Drawer as DirectDrawer } from "vaul";`,
          `export { DrawerPortal, DrawerClose, DirectDrawer };`,
        ].join("\n"),
      );
      await writeFile(
        path.join(mixDir, "package.json"),
        JSON.stringify(
          {
            name: "bb-plugin-drawer-mix",
            version: "0.0.0",
            type: "module",
            bb: {
              name: "Drawer mix fixture",
              description: "Verify vendored and direct vaul share host slot.",
              branding: { icon: "Package" },
              server: "./server.ts",
              app: "./app.tsx",
            },
          },
          null,
          2,
        ),
      );
      await writeFile(
        path.join(mixDir, "server.ts"),
        "export default function plugin() {}\n",
      );
      await writeFile(
        path.join(mixDir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              jsx: "react-jsx",
              baseUrl: ".",
              paths: { "@/*": ["./*"] },
            },
          },
          null,
          2,
        ),
      );

      const built = await buildPluginApp(
        mixDir,
        "0.9.0-test",
        await testToolchain(),
      );
      const fakePortal = () => null;
      const fakeClose = () => null;
      const noop = () => null;
      const fakeDrawer = {
        Root: noop,
        NestedRoot: noop,
        Trigger: Object.assign(noop, { displayName: "DrawerTrigger" }),
        Portal: fakePortal,
        Close: fakeClose,
        Overlay: Object.assign(noop, { displayName: "DrawerOverlay" }),
        Content: Object.assign(noop, { displayName: "DrawerContent" }),
        Handle: Object.assign(noop, { displayName: "DrawerHandle" }),
        Title: Object.assign(noop, { displayName: "DrawerTitle" }),
        Description: Object.assign(noop, { displayName: "DrawerDescription" }),
      };
      const host = globalThis as { __roomPluginRuntime?: unknown };
      const prev = host.__roomPluginRuntime;
      host.__roomPluginRuntime = {
        react: {
          forwardRef: (fn: unknown) => fn,
          createContext: () => ({ Provider: noop }),
          useContext: () => ({}),
        },
        jsxRuntime: { jsx: noop, jsxs: noop, Fragment: Symbol("frag") },
        clsx: {
          clsx: (...parts: unknown[]) => parts.filter(Boolean).join(" "),
        },
        tailwindMerge: { twMerge: (s: string) => s },
        vaul: { Drawer: fakeDrawer },
      };
      try {
        const mod = (await import(pathToFileURL(built.jsPath).href)) as Record<
          string,
          unknown
        >;
        expect(mod.DrawerPortal).toBe(fakePortal);
        expect(mod.DrawerClose).toBe(fakeClose);
        expect(mod.DirectDrawer).toBe(fakeDrawer);
      } finally {
        if (prev === undefined) delete host.__roomPluginRuntime;
        else host.__roomPluginRuntime = prev;
      }
    } finally {
      await rm(mixDir, { recursive: true, force: true });
    }
  });

  it("routes vendored utils, vendored cva, and direct clsx/tailwind-merge imports to the same host slots", async () => {
    const mixDir = await mkdtemp(path.join(packageRoot, ".vendor-utils-mix-"));
    try {
      for (const name of ["utils", "cva"]) {
        const item = JSON.parse(
          await readFile(path.join(registryDir, `${name}.json`), "utf8"),
        ) as RegistryItem & { dependencies?: string[] };
        expect(item.dependencies).toContain("clsx");
        if (name === "utils") {
          expect(item.dependencies).toContain("tailwind-merge");
        }
        for (const file of item.files ?? []) {
          const target = path.join(mixDir, file.target);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, file.content);
        }
      }
      await writeFile(
        path.join(mixDir, "app.tsx"),
        [
          `import { cn } from "./lib/utils";`,
          `import { cx as vendoredCx } from "./lib/cva";`,
          `import directClsxDefault, { clsx as directClsxNamed } from "clsx";`,
          `import { twMerge as directTwMerge, validators as directValidators } from "tailwind-merge";`,
          `export { cn, vendoredCx, directClsxDefault, directClsxNamed, directTwMerge, directValidators };`,
        ].join("\n"),
      );
      await writeFile(
        path.join(mixDir, "package.json"),
        JSON.stringify(
          {
            name: "bb-plugin-utils-mix",
            version: "0.0.0",
            type: "module",
            bb: {
              name: "Utils mix fixture",
              description:
                "Verify vendored utils/cva and direct clsx/tailwind-merge share host slots.",
              branding: { icon: "Package" },
              server: "./server.ts",
              app: "./app.tsx",
            },
          },
          null,
          2,
        ),
      );
      await writeFile(
        path.join(mixDir, "server.ts"),
        "export default function plugin() {}\n",
      );
      await writeFile(
        path.join(mixDir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              jsx: "react-jsx",
              baseUrl: ".",
              paths: { "@/*": ["./*"] },
            },
          },
          null,
          2,
        ),
      );

      const built = await buildPluginApp(
        mixDir,
        "0.9.0-test",
        await testToolchain(),
      );
      const calls: string[] = [];
      const clsxCalls: unknown[][] = [];
      const fakeClsx = (...parts: unknown[]) => {
        clsxCalls.push(parts);
        return parts.flat(Infinity).filter(Boolean).join(" ");
      };
      const fakeTwMerge = (s: string) => {
        calls.push(s);
        return `merged:${s}`;
      };
      const fakeValidators = { isAny: () => true };
      const host = globalThis as { __roomPluginRuntime?: unknown };
      const prev = host.__roomPluginRuntime;
      host.__roomPluginRuntime = {
        clsx: {
          default: fakeClsx,
          clsx: fakeClsx,
        },
        tailwindMerge: {
          twMerge: fakeTwMerge,
          validators: fakeValidators,
        },
      };
      try {
        const mod = (await import(pathToFileURL(built.jsPath).href)) as {
          cn: (...args: unknown[]) => string;
          vendoredCx: unknown;
          directClsxDefault: unknown;
          directClsxNamed: unknown;
          directTwMerge: unknown;
          directValidators: unknown;
        };
        expect(mod.directClsxDefault).toBe(fakeClsx);
        expect(mod.directClsxNamed).toBe(fakeClsx);
        expect(mod.vendoredCx).toBe(fakeClsx);
        expect(mod.directTwMerge).toBe(fakeTwMerge);
        expect(mod.directValidators).toBe(fakeValidators);
        expect(mod.cn("px-2", "px-4")).toBe("merged:px-2 px-4");
        expect(clsxCalls).toEqual([[["px-2", "px-4"]]]);
        expect(calls).toEqual(["px-2 px-4"]);
      } finally {
        if (prev === undefined) delete host.__roomPluginRuntime;
        else host.__roomPluginRuntime = prev;
      }
    } finally {
      await rm(mixDir, { recursive: true, force: true });
    }
  });

  it("routes vendored tooltip and direct @radix-ui/react-tooltip imports to the same host slot", async () => {
    const mixDir = await mkdtemp(
      path.join(packageRoot, ".vendor-tooltip-mix-"),
    );
    try {
      const queue = ["tooltip"];
      const seen = new Set<string>();
      while (queue.length > 0) {
        const name = queue.pop()!;
        if (seen.has(name)) continue;
        seen.add(name);
        const item = JSON.parse(
          await readFile(path.join(registryDir, `${name}.json`), "utf8"),
        ) as RegistryItem & {
          dependencies?: string[];
          registryDependencies?: string[];
        };
        if (name === "tooltip") {
          expect(item.dependencies).toContain("@radix-ui/react-tooltip");
        }
        for (const file of item.files ?? []) {
          const target = path.join(mixDir, file.target);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, file.content);
        }
        for (const dep of item.registryDependencies ?? []) {
          queue.push(dep.replace(/^@bb\//, ""));
        }
      }

      await writeFile(
        path.join(mixDir, "app.tsx"),
        [
          `import { TooltipProvider, Tooltip } from "./components/ui/tooltip";`,
          `import { Provider as DirectProvider, Root as DirectRoot } from "@radix-ui/react-tooltip";`,
          `export { TooltipProvider, Tooltip, DirectProvider, DirectRoot };`,
        ].join("\n"),
      );
      await writeFile(
        path.join(mixDir, "package.json"),
        JSON.stringify(
          {
            name: "bb-plugin-tooltip-mix",
            version: "0.0.0",
            type: "module",
            bb: {
              name: "Tooltip mix fixture",
              description:
                "Verify vendored and direct tooltip share host slot.",
              branding: { icon: "Package" },
              server: "./server.ts",
              app: "./app.tsx",
            },
          },
          null,
          2,
        ),
      );
      await writeFile(
        path.join(mixDir, "server.ts"),
        "export default function plugin() {}\n",
      );
      await writeFile(
        path.join(mixDir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              jsx: "react-jsx",
              baseUrl: ".",
              paths: { "@/*": ["./*"] },
            },
          },
          null,
          2,
        ),
      );

      const built = await buildPluginApp(
        mixDir,
        "0.9.0-test",
        await testToolchain(),
      );
      const fakeProvider = () => null;
      const fakeRoot = () => null;
      const noop = () => null;
      const host = globalThis as { __roomPluginRuntime?: unknown };
      const prev = host.__roomPluginRuntime;
      host.__roomPluginRuntime = {
        react: {
          createContext: () => ({}),
          forwardRef: (fn: unknown) => fn,
          useCallback: (fn: unknown) => fn,
          useContext: () => null,
          useLayoutEffect: noop,
          useRef: () => ({ current: null }),
        },
        jsxRuntime: { jsx: noop, jsxs: noop, Fragment: Symbol("frag") },
        clsx: {
          clsx: (...parts: unknown[]) => parts.filter(Boolean).join(" "),
        },
        tailwindMerge: { twMerge: (s: string) => s },
        radixTooltip: {
          Provider: fakeProvider,
          Root: fakeRoot,
          Trigger: Object.assign(noop, { displayName: "TooltipTrigger" }),
          Portal: noop,
          Content: Object.assign(noop, { displayName: "TooltipContent" }),
          Arrow: noop,
        },
      };
      try {
        const mod = (await import(pathToFileURL(built.jsPath).href)) as {
          TooltipProvider: unknown;
          Tooltip: unknown;
          DirectProvider: unknown;
          DirectRoot: unknown;
        };
        expect(mod.TooltipProvider).toBe(fakeProvider);
        expect(mod.DirectProvider).toBe(fakeProvider);
        expect(mod.Tooltip).toBe(fakeRoot);
        expect(mod.DirectRoot).toBe(fakeRoot);
      } finally {
        if (prev === undefined) delete host.__roomPluginRuntime;
        else host.__roomPluginRuntime = prev;
      }
    } finally {
      await rm(mixDir, { recursive: true, force: true });
    }
  });
});
