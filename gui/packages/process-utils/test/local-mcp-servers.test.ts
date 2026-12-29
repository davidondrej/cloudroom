import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { listLocalMcpServers } from "../src/local-mcp-servers.js";

it("lists Claude user, project, and plugin servers and Codex ones, without disabled ones", () => {
  const root = mkdtempSync(join(tmpdir(), "local-mcp-"));
  const write = (file: string, content: unknown) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(
      join(root, file),
      typeof content === "string" ? content : JSON.stringify(content),
    );
  };
  const servers = (...names: string[]) => ({
    mcpServers: Object.fromEntries(names.map((name) => [name, {}])),
  });
  const plugin = (name: string, mcpServers?: unknown) =>
    write(`${name}/.claude-plugin/plugin.json`, { name, mcpServers });
  try {
    write(".claude/.claude.json", servers("shared", "userOnly", "cloudroom"));
    write("project/.mcp.json", servers("projOnly"));
    write(".claude/plugins/installed_plugins.json", {
      plugins: Object.fromEntries(
        ["my-plug", "off-plug"].map((name) => [
          `${name}@mkt`,
          [{ installPath: join(root, name) }],
        ]),
      ),
    });
    write(".claude/settings.json", {
      enabledPlugins: { "off-plug@mkt": false },
    });
    plugin("my-plug", ["./extra.json", "../project/.mcp.json", { inline: {} }]);
    write("my-plug/.mcp.json", servers("browser"));
    write("my-plug/extra.json", { file: {} });
    plugin("off-plug", { off: {} });
    write(
      ".codex/config.toml",
      `
[mcp_servers.shared]
command = "npx"

[mcp_servers.disabled_srv]
command = "npx"
enabled = false
`,
    );
    const args = { dirs: [join(root, "project")], env: { HOME: root } };

    expect(listLocalMcpServers(args)).toEqual([
      { name: "plugin:my-plug:browser", sources: ["claude-plugin"] },
      { name: "plugin:my-plug:file", sources: ["claude-plugin"] },
      { name: "plugin:my-plug:inline", sources: ["claude-plugin"] },
      { name: "projOnly", sources: ["claude-project"] },
      { name: "shared", sources: ["claude-user", "codex-config"] },
      { name: "userOnly", sources: ["claude-user"] },
    ]);
    // A bridge blocks these too: a turn may not load the settings that turn a plugin off.
    expect(
      listLocalMcpServers({ ...args, includeDisabledPlugins: true }),
    ).toContainEqual({
      name: "plugin:off-plug:off",
      sources: ["claude-plugin"],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
