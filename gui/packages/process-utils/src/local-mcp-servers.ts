import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

type Json = Record<string, unknown>;

/** Cloudroom adds these itself, so nobody picks or blocks them. */
const OWN_SERVERS = new Set(["cloudroom", "room-bridge", "bb-bridge"]);

const asObject = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : {};

function readText(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function readJson(file: string): Json | null {
  try {
    return asObject(JSON.parse(readText(file)));
  } catch {
    return null;
  }
}

/** The `[mcp_servers.name]` tables of a Codex config.toml, minus those with `enabled = false`. */
function readCodexServers(file: string): Json {
  const servers: Json = {};
  for (const table of readText(file).split(/^\s*(?=\[)/mu)) {
    const name = /^\[\s*mcp_servers\.(?:"([^"]+)"|([\w-]+))\s*\]/u.exec(table);
    if (name && !/^\s*enabled\s*=\s*false\b/mu.test(table)) {
      servers[name[1] ?? name[2]!] = {};
    }
  }
  return servers;
}

/**
 * The user's own MCP servers that Claude Code and Codex would start in `dirs`,
 * by the names those agents use. `includeDisabledPlugins` keeps Claude plugins
 * that a settings file turns off.
 */
export function listLocalMcpServers(args: {
  dirs: readonly string[];
  env?: NodeJS.ProcessEnv;
  includeDisabledPlugins?: boolean;
}): { name: string; sources: string[] }[] {
  const { dirs, env = process.env } = args;
  const home = env.HOME || homedir();
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const found = new Map<string, Set<string>>();
  const add = (source: string, servers: unknown, prefix = "") => {
    for (const key of Object.keys(asObject(servers))) {
      const name = prefix + key;
      if (OWN_SERVERS.has(name)) continue;
      found.set(name, (found.get(name) ?? new Set()).add(source));
    }
  };

  const claude =
    readJson(join(claudeDir, ".claude.json")) ??
    readJson(join(home, ".claude.json"));
  add("claude-user", claude?.mcpServers);
  for (const dir of dirs) {
    add("claude-project", asObject(asObject(claude?.projects)[dir]).mcpServers);
    add("claude-project", readJson(join(dir, ".mcp.json"))?.mcpServers);
    add("codex-config", readCodexServers(join(dir, ".codex", "config.toml")));
  }
  add(
    "codex-config",
    readCodexServers(
      join(env.CODEX_HOME || join(home, ".codex"), "config.toml"),
    ),
  );

  const enabled: Json = Object.assign(
    {},
    ...[
      join(claudeDir, "settings.json"),
      ...dirs.flatMap((dir) => [
        join(dir, ".claude", "settings.json"),
        join(dir, ".claude", "settings.local.json"),
      ]),
    ].map((file) => readJson(file)?.enabledPlugins),
  );
  const plugins = readJson(
    join(claudeDir, "plugins", "installed_plugins.json"),
  );
  for (const [id, installs] of Object.entries(asObject(plugins?.plugins))) {
    if (enabled[id] === false && !args.includeDisabledPlugins) continue;
    const root = [installs]
      .flat()
      .map((install) => asObject(install).installPath)
      .find((path) => typeof path === "string");
    if (!root) continue;
    const manifest = readJson(join(root, ".claude-plugin", "plugin.json"));
    const name = String(manifest?.name ?? "").trim() || id.split("@")[0];
    for (const entry of [".mcp.json", manifest?.mcpServers].flat()) {
      let servers = entry;
      if (typeof entry === "string") {
        const file = resolve(root, entry);
        if (!file.startsWith(resolve(root) + sep)) continue;
        const content = readJson(file);
        servers = content?.mcpServers ?? content;
      }
      add("claude-plugin", servers, `plugin:${name}:`);
    }
  }
  return [...found]
    .map(([name, sources]) => ({ name, sources: [...sources] }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
