import { join } from "node:path";
import {
  resolvePluginBuildToolchain,
  type PluginBuildToolchain,
} from "@cloudroom/plugin-build";
import type { PluginServiceDeps } from "./plugin-service-internal.js";

const inflightToolchains = new Map<string, Promise<PluginBuildToolchain>>();

export function getPluginBuildToolchain(
  args: Pick<PluginServiceDeps, "dataDir" | "logger">,
): Promise<PluginBuildToolchain> {
  const cached = inflightToolchains.get(args.dataDir);
  if (cached !== undefined) return cached;

  const task = resolvePluginBuildToolchain(join(args.dataDir, "plugins"), {
    onFetchStart: () => {
      args.logger.info(
        "downloading the plugin build toolchain (first plugin build on this machine)",
      );
    },
    onFetchDone: (elapsedMs) => {
      const seconds = Math.round(elapsedMs / 100) / 10;
      args.logger.info(`plugin build toolchain ready in ${seconds}s`);
    },
  }).catch((err: unknown) => {
    if (inflightToolchains.get(args.dataDir) === task) {
      inflightToolchains.delete(args.dataDir);
    }
    throw err;
  });

  inflightToolchains.set(args.dataDir, task);
  return task;
}
