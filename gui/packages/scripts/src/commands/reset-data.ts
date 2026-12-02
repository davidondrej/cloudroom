import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import {
  resolveRuntimeDataDir,
  resolveRuntimeMode,
} from "@cloudroom/config/runtime";
import { resolveContainedPath } from "@cloudroom/process-utils";
import { resolveDevDataDir } from "../lib/dev-restart-utils.js";
import { runMainIfEntrypoint } from "../lib/script-entry.js";
import {
  bold,
  confirmTypedWord,
  cyan,
  dim,
  endStep,
  green,
  log,
  yellow,
} from "../lib/script-helpers.js";

const prodDataDir = () =>
  resolveRuntimeDataDir({ env: process.env, homeDir: homedir(), mode: "prod" });

export function resolveResetTargets(flags: Set<string>): string[] {
  if (flags.has("--all")) {
    return [...new Set([resolve(prodDataDir()), resolve(resolveDevDataDir())])];
  }
  return [resolveRuntimeMode() === "dev" ? resolveDevDataDir() : prodDataDir()];
}

export function ensureSafeTargets(targets: string[]): void {
  const home = resolve(homedir());
  for (const target of targets) {
    if (!isAbsolute(target)) {
      throw new Error(`Refusing to remove non-absolute path: ${target}`);
    }
    const contained = resolveContainedPath({
      rootPath: home,
      candidatePath: resolve(target),
    });
    if (!contained) {
      throw new Error(`Refusing to remove unsafe path: ${target}`);
    }
  }
}

export function renderHelpText(): string {
  return [
    "",
    `  ${bold("cloudroom reset")}`,
    "",
    `  ${dim("Usage")}`,
    "    pnpm reset -- [--all] [--yes]",
    "",
    `  ${dim("Options")}`,
    "    --all   Remove prod and this checkout's dev data directories",
    "    --yes   Skip the interactive confirmation prompt",
    "",
    `  ${dim("Notes")}`,
    `    Removes Cloudroom-managed state directories (${dim("~/.gui-cloudroom")}, ${dim("~/.gui-cloudroom-dev/<checkout-instance>")}).`,
    "    Does not touch external provider config managed by other tools.",
    "    Production resets respect ROOM_DATA_DIR. Development resets always target this checkout's dev data directory.",
    "",
    "",
  ].join("\n");
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  const flags = new Set(argv);
  if (flags.has("--help") || flags.has("-h")) {
    process.stdout.write(renderHelpText());
    return;
  }

  process.stdout.write(`\n  ${bold("cloudroom reset")}\n`);
  const targets = resolveResetTargets(flags);
  ensureSafeTargets(targets);

  const confirmed =
    flags.has("--yes") ||
    (await confirmTypedWord({
      word: "reset",
      renderIntro: () => {
        process.stdout.write("\n");
        log(
          yellow("!"),
          "This will permanently delete Cloudroom-managed local data at:",
        );
        for (const t of targets) log(" ", dim(t));
        process.stdout.write("\n");
        log(" ", dim("External provider auth/config will be left untouched."));
        process.stdout.write("\n");
      },
    }));

  if (!confirmed) {
    process.stdout.write("\n");
    log(dim("●"), "Reset cancelled");
    process.stdout.write("\n");
    return;
  }

  process.stdout.write("\n");
  let removed = 0;
  for (const target of targets) {
    if (!existsSync(target)) {
      endStep(dim("–"), `${dim("skip")}  ${target} ${dim("(not found)")}`);
      continue;
    }
    rmSync(target, {
      force: true,
      recursive: true,
      maxRetries: 3,
      retryDelay: 100,
    });
    endStep(green("✓"), cyan(target));
    removed += 1;
  }

  process.stdout.write("\n");
  log(
    removed ? green("●") : dim("●"),
    removed
      ? bold("Reset complete")
      : "No managed data directories were present",
  );
  process.stdout.write("\n");
}

runMainIfEntrypoint(import.meta.url, main);
