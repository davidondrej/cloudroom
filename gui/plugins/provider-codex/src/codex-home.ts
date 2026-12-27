import path from "node:path";

export function resolveCodexHome(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const override = env.CODEX_HOME?.trim();
  const basePath =
    override && override.length > 0 ? override : path.join(homeDir, ".codex");
  return path.resolve(basePath);
}
