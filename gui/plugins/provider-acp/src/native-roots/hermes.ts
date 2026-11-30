import { existsSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type {
  AcpNativeRootsEnvironment,
  AcpNativeRootsResolver,
} from "./resolver.js";
import {
  configuredSkillRoot,
  readParsedFile,
  resolveConfiguredPath,
  resolveStoredPath,
  skillsRoot,
} from "./shared.js";

const HERMES_DIR_NAME = ".hermes";

const hermesSkillConfigSchema = z
  .object({
    skills: z
      .object({
        external_dirs: z.union([z.string(), z.array(z.string())]).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export function resolveHermesDir(
  homeDir: string,
  env: AcpNativeRootsEnvironment,
  platform: NodeJS.Platform = process.platform,
): string {
  const configured = env.HERMES_HOME?.trim();
  if (configured) {
    return resolveStoredPath(homeDir, configured);
  }
  const legacy = path.join(homeDir, HERMES_DIR_NAME);
  if (platform !== "win32") {
    return legacy;
  }
  const localAppData = env.LOCALAPPDATA?.trim();
  const native = path.join(
    localAppData
      ? resolveStoredPath(homeDir, localAppData)
      : path.join(homeDir, "AppData", "Local"),
    "hermes",
  );
  return !existsSync(native) && existsSync(legacy) ? legacy : native;
}

export const resolveHermesNativeRoots: AcpNativeRootsResolver = async (
  args,
) => {
  const hermesDir = resolveHermesDir(args.homeDir, args.env);
  const config = await readParsedFile(
    path.join(hermesDir, "config.yaml"),
    parseYaml,
    hermesSkillConfigSchema,
  );
  const configured = config?.skills?.external_dirs;
  const externalDirectories =
    typeof configured === "string" ? [configured] : (configured ?? []);
  return {
    skills: [
      skillsRoot({
        origin: "user",
        path: path.join(hermesDir, "skills"),
        recursive: true,
      }),
      ...externalDirectories.map((configuredPath) =>
        configuredSkillRoot({
          origin: "user",
          recursive: true,
          skillPath: resolveConfiguredPath({
            basePath: hermesDir,
            env: args.env,
            homeDir: args.homeDir,
            value: configuredPath,
          }),
        }),
      ),
    ],
  };
};
