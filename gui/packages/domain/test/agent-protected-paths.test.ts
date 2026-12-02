import { describe, expect, it } from "vitest";
import { isAgentProtectedPath } from "../src/agent-protected-paths.js";

describe("isAgentProtectedPath", () => {
  it("matches Git, agent, editor, and shell settings at any depth", () => {
    for (const path of [
      ".git",
      ".git/config",
      ".git/hooks/pre-commit",
      "sub/.git",
      "vendor/lib/.git/modules/x/config",
      ".gitmodules",
      "deep/down/.gitconfig",
      ".mcp.json",
      ".ripgreprc",
      ".claude/settings.json",
      ".claude/commands/x.md",
      ".codex/config.toml",
      ".agents/skills/x/SKILL.md",
      ".vscode/settings.json",
      "app/.idea/workspace.xml",
      ".bashrc",
      "home/.zshenv",
    ]) {
      expect(isAgentProtectedPath(path), path).toBe(true);
    }
  });

  it("matches every spelling macOS or Windows treats as the same name", () => {
    for (const path of [
      ".GIT/config",
      ".Git",
      ".VSCode/tasks.json",
      ".git./config",
      ".git /config",
      ".git. . /config",
      ".g‌it/config",
      "﻿.git",
      ".git::$INDEX_ALLOCATION/config",
      ".mcp.json:stream",
      "GIT~1/config",
      "x/VSCODE~1",
      "x\\.git\\config",
    ]) {
      expect(isAgentProtectedPath(path), JSON.stringify(path)).toBe(true);
    }
  });

  it("leaves other files alone, including look-alikes", () => {
    for (const path of [
      "",
      ".",
      "results/model.pt",
      ".github/workflows/ci.yml",
      ".gitignore",
      ".gitattributes",
      "my.git",
      "notes.git/x",
      ".git-blame-ignore-revs",
      ".claude-plugin/plugin.json",
      ".codex-cache/x",
      ".agents-notes/x",
      ".vscode-test/x",
      "profile",
      "src/.envrc",
      "run~/x",
    ]) {
      expect(isAgentProtectedPath(path), path).toBe(false);
    }
  });
});
