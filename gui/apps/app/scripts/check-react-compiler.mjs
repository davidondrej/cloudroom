import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import babel from "@rolldown/plugin-babel";
import { reactCompilerPreset } from "@vitejs/plugin-react";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Hot UI components and hooks where React Compiler bailouts cause visible click/typing lag.
const LOCKED_HOT_FILES = [
  "src/views/thread-detail/ThreadDetailView.tsx",
  "src/views/thread-detail/ThreadDetailPromptArea.tsx",
  "src/components/promptbox/NewThreadComposer.tsx",
  "src/components/promptbox/PromptBoxInternal.tsx",
  "src/components/ui/bottom-anchored-scroll-body.tsx",
  "src/components/thread/timeline/ThreadTimelineRows.tsx",
  "src/components/thread/timeline/useThreadTimelineController.ts",
  "src/components/sidebar/SidebarWindowedItems.tsx",
  "src/components/sidebar/windowing/use-sidebar-window.ts",
  "src/hooks/useThreadCreationOptions.ts",
];

const events = [];
const plugin = await babel({
  presets: [
    reactCompilerPreset({
      logger: {
        logEvent(_filename, event) {
          events.push(event);
        },
      },
    }),
  ],
});

const env = {
  name: "client",
  config: {
    command: "build",
    isProduction: true,
    consumer: "client",
    root: appDir,
  },
};
await plugin.configResolved({
  command: "build",
  isProduction: true,
  root: appDir,
  logger: console,
});
plugin.applyToEnvironment(env);

const failures = [];
let compiledFunctions = 0;

for (const relPath of LOCKED_HOT_FILES) {
  events.length = 0;
  const absPath = resolve(appDir, relPath);
  const code = await readFile(absPath, "utf8");
  const moduleType = relPath.endsWith(".tsx") ? "tsx" : "ts";
  await plugin.transform.handler.call(
    { environment: env },
    code,
    absPath,
    { moduleType },
  );

  const ok = events.filter((event) => event.kind === "CompileSuccess");
  const bad = events.filter(
    (event) =>
      event.kind === "CompileError" ||
      (event.kind === "CompileSkip" &&
        !String(event.reason ?? "").includes("use no memo")),
  );

  compiledFunctions += ok.length;
  if (ok.length === 0 && bad.length === 0) {
    failures.push(`${relPath}: React Compiler produced 0 compiled functions`);
  }
  for (const event of bad) {
    const loc =
      event.detail?.options?.details?.[0]?.loc?.start ??
      event.detail?.loc?.start ??
      event.fnLoc?.start;
    const where = loc ? `:${loc.line}:${loc.column}` : "";
    const reason =
      event.detail?.options?.reason ??
      event.detail?.reason ??
      event.reason ??
      event.kind;
    failures.push(`${relPath}${where} ${reason}`);
  }
}

if (failures.length > 0) {
  console.error("React Compiler bailouts detected in hot UI files:");
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log(
  `React Compiler guard passed: ${LOCKED_HOT_FILES.length} files, ${compiledFunctions} compiled functions, 0 bailouts.`,
);
