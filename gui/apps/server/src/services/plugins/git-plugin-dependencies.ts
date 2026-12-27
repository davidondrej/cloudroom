import { rm } from "node:fs/promises";
import { join } from "node:path";
import { runInstallCommand } from "./install-sources.js";

const UNTRUSTED_RC_FILES = [".npmrc", ".yarnrc", ".yarnrc.yml"] as const;

export async function installGitDependencies(rootDir: string): Promise<void> {
  await Promise.all(
    UNTRUSTED_RC_FILES.map((file) => rm(join(rootDir, file), { force: true })),
  );
  await runInstallCommand("npm", [
    "install",
    "--prefix",
    rootDir,
    "--ignore-scripts",
    "--omit=dev",
    "--omit=optional",
    "--no-audit",
    "--no-fund",
  ]);
}
