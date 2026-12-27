import { resolve } from "node:path";
import appManifest from "../../room-runtime/package.json" with { type: "json" };
import {
  cleanupActiveBundledStagesSync,
  preparePluginRuntime,
} from "./prepare-plugin-runtime.js";
import { resolvePluginBuildToolchain } from "./toolchain.js";

if (process.argv.length !== 3 || process.argv[2] !== "prepare-bundled") {
  throw new Error(
    "Usage: room-plugin-build prepare-bundled (from a plugin directory)",
  );
}

const cleanupAndReraise = (signal: NodeJS.Signals) => {
  cleanupActiveBundledStagesSync();
  process.kill(process.pid, signal);
};
process.once("SIGINT", cleanupAndReraise);
process.once("SIGTERM", cleanupAndReraise);

const pluginDir = process.cwd();
const toolchain = await resolvePluginBuildToolchain(
  resolve(import.meta.dirname, "../node_modules/.room-toolchain"),
);

await preparePluginRuntime({
  sourceRoot: pluginDir,
  targetDir: resolve(pluginDir, ".bundled-runtime"),
  roomVersion: appManifest.version,
  shareZodWith: resolve(import.meta.dirname, "../../../apps/server"),
  toolchain,
});
